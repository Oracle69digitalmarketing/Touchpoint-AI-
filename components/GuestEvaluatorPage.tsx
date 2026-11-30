import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Bot, Clock, Loader2, LogOut, RefreshCw, Send, ShieldCheck } from 'lucide-react';
import { GuestApiError, guestService, guestStorage, GuestConversationMessage, GuestSession } from '../services/guest';

type Stage = 'intro' | 'workspace' | 'expired' | 'unavailable';

const errorMessage = (error: unknown): string => {
  if (error instanceof GuestApiError) return error.message;
  if (error instanceof Error) return error.message;
  return 'Something went wrong. Please try again.';
};

const formatRemaining = (ms: number): string => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${remainder}s`;
  if (minutes > 0) return `${minutes}m ${remainder}s`;
  return `${remainder}s`;
};

const GuestEvaluatorPage: React.FC = () => {
  const [stage, setStage] = useState<Stage>('intro');
  const [session, setSession] = useState<GuestSession | null>(null);
  const [messages, setMessages] = useState<GuestConversationMessage[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [starting, setStarting] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const scrollRef = useRef<HTMLDivElement>(null);

  const startTesting = useCallback(async () => {
    setStarting(true);
    setError(null);
    try {
      const created = await guestService.provision();
      guestStorage.save(created);
      guestStorage.clearConversationId();
      setSession(created);
      setConversationId(null);
      setMessages([]);
      setNow(Date.now());
      setStage('workspace');
    } catch (err) {
      if (err instanceof GuestApiError && err.status === 403) setStage('unavailable');
      else setError(errorMessage(err));
    } finally {
      setStarting(false);
    }
  }, []);

  useEffect(() => {
    const stored = guestStorage.load();
    if (!stored) return;
    let cancelled = false;
    guestService.validate(stored.token)
      .then((status) => {
        if (cancelled) return;
        setSession({
          ...stored,
          expiresAt: status.expiresAt,
          idleExpiresAt: status.idleExpiresAt,
          capabilities: status.capabilities,
        });
        setStage('workspace');
      })
      .catch((err) => {
        if (cancelled) return;
        if (err instanceof GuestApiError && err.status === 401) {
          guestStorage.clear();
          setStage('expired');
        } else if (err instanceof GuestApiError && err.status === 403) {
          setStage('unavailable');
        } else {
          guestStorage.clear();
          setStage('intro');
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!session || stage !== 'workspace') return;
    const saved = guestStorage.loadConversationId();
    if (!saved) return;
    let cancelled = false;
    guestService.listMessages(session.token, saved)
      .then((data) => {
        if (cancelled) return;
        setConversationId(data.conversationId);
        setMessages(data.messages || []);
      })
      .catch((err) => {
        if (cancelled) return;
        if (err instanceof GuestApiError && err.status === 401) {
          guestStorage.clear();
          setSession(null);
          setStage('expired');
        } else if (err instanceof GuestApiError && err.status === 404) {
          guestStorage.clearConversationId();
          setConversationId(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [session?.token, stage]);

  const remainingMs = useMemo(() => {
    if (!session) return 0;
    return Math.max(0, Math.min(Date.parse(session.expiresAt), Date.parse(session.idleExpiresAt)) - now);
  }, [session, now]);

  useEffect(() => {
    if (stage !== 'workspace' || !session) return;
    const clock = window.setInterval(() => setNow(Date.now()), 1000);
    const validator = window.setInterval(async () => {
      try {
        const status = await guestService.validate(session.token);
        setSession((current) => current ? {
          ...current,
          expiresAt: status.expiresAt,
          idleExpiresAt: status.idleExpiresAt,
          capabilities: status.capabilities,
        } : current);
      } catch (err) {
        if (err instanceof GuestApiError && err.status === 401) {
          guestStorage.clear();
          setSession(null);
          setStage('expired');
        }
      }
    }, 60000);
    return () => {
      window.clearInterval(clock);
      window.clearInterval(validator);
    };
  }, [session?.token, stage]);

  useEffect(() => {
    if (session && remainingMs <= 0) {
      guestStorage.clear();
      setSession(null);
      setStage('expired');
    }
  }, [remainingMs, session]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, stage]);

  const sendMessage = useCallback(async () => {
    const text = input.trim();
    if (!session || !text || sending) return;
    setInput('');
    setSending(true);
    setError(null);
    try {
      const result = await guestService.sendMessage({
        token: session.token,
        agentId: session.agentId,
        message: text,
        conversationId,
      });
      if (result.conversationId) {
        guestStorage.saveConversationId(result.conversationId);
        setConversationId(result.conversationId);
      }
      if (Array.isArray(result.messages)) {
        setMessages(result.messages);
      } else {
        setMessages((current) => [
          ...current,
          { role: 'user', text },
          { role: 'assistant', text: typeof result.reply === 'string' ? result.reply : 'Response received.' },
        ]);
      }
    } catch (err) {
      setInput(text);
      setError(errorMessage(err));
      if (err instanceof GuestApiError && err.status === 401) {
        guestStorage.clear();
        setSession(null);
        setStage('expired');
      }
    } finally {
      setSending(false);
    }
  }, [input, sending, session, conversationId]);

  const endSession = useCallback(async () => {
    if (session) {
      try {
        await guestService.revoke(session.token);
      } catch {
        guestStorage.clear();
      }
    }
    setSession(null);
    setConversationId(null);
    setMessages([]);
    setStage('expired');
  }, [session]);

  const restart = useCallback(async () => {
    guestStorage.clear();
    setSession(null);
    setConversationId(null);
    setMessages([]);
    setError(null);
    await startTesting();
  }, [startTesting]);

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <header className="border-b border-slate-800 bg-slate-950/80 backdrop-blur">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-6 py-5">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-indigo-500/15 text-indigo-300">
              <Bot className="h-5 w-5" />
            </div>
            <div>
              <div className="font-semibold">TouchPoint AI Evaluator</div>
              <div className="text-xs text-slate-400">Temporary demonstration workspace</div>
            </div>
          </div>
          <a href="/product" className="inline-flex items-center gap-2 text-sm text-slate-300 hover:text-white">
            <ArrowLeft className="h-4 w-4" /> Product overview
          </a>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-6 py-10">
        {stage === 'intro' && (
          <div className="grid gap-8 lg:grid-cols-[1.1fr_0.9fr]">
            <section className="rounded-3xl border border-slate-800 bg-slate-900/60 p-8 shadow-2xl">
              <div className="mb-6 inline-flex items-center gap-2 rounded-full border border-indigo-400/30 bg-indigo-500/10 px-3 py-1 text-xs font-medium text-indigo-200">
                <ShieldCheck className="h-3.5 w-3.5" /> No registration required
              </div>
              <h1 className="text-4xl font-semibold tracking-tight">Test TouchPoint AI in a private workspace</h1>
              <p className="mt-5 max-w-2xl text-slate-300">
                You are about to enter a temporary demonstration workspace provisioned only for this evaluation session.
                It is isolated from every other evaluator and from registered customer accounts.
              </p>
              <div className="mt-8 grid gap-3 sm:grid-cols-2">
                <div className="rounded-2xl border border-slate-800 bg-slate-950/60 p-4">
                  <div className="text-sm font-medium text-emerald-300">Available now</div>
                  <div className="mt-2 text-sm text-slate-400">Workspace bootstrap and AI chat with the provisioned Guest Assistant.</div>
                </div>
                <div className="rounded-2xl border border-slate-800 bg-slate-950/60 p-4">
                  <div className="text-sm font-medium text-amber-300">Not included</div>
                  <div className="mt-2 text-sm text-slate-400">Registration, login, registered workspace data, agent configuration, touchpoint configuration, billing and admin tools.</div>
                </div>
              </div>
              <div className="mt-8 flex flex-col gap-3 sm:flex-row sm:items-center">
                <button
                  type="button"
                  onClick={startTesting}
                  disabled={starting}
                  className="inline-flex items-center justify-center gap-2 rounded-xl bg-indigo-500 px-6 py-3 font-semibold text-white transition hover:bg-indigo-400 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {starting ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
                  {starting ? 'Provisioning…' : 'Start Testing'}
                </button>
                <span className="text-sm text-slate-400">No name, email, password or verification is requested.</span>
              </div>
              {error && <p className="mt-4 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-sm text-rose-200">{error}</p>}
            </section>

            <aside className="rounded-3xl border border-slate-800 bg-slate-900/40 p-8">
              <Clock className="h-6 w-6 text-indigo-300" />
              <h2 className="mt-4 text-lg font-semibold">Session lifetime</h2>
              <ul className="mt-4 space-y-3 text-sm text-slate-400">
                <li>Up to 12 hours total.</li>
                <li>Expires after 30 minutes of inactivity.</li>
                <li>Revoking the session stops access immediately.</li>
                <li>Temporary workspace data is removed by the cleanup process after the grace period.</li>
              </ul>
              <div className="mt-6 rounded-xl border border-slate-800 bg-slate-950/60 p-4 text-xs text-slate-400">
                Guest credentials are kept in this browser tab only and are sent exclusively to <code className="text-slate-200">/v1/guest/*</code>.
              </div>
            </aside>
          </div>
        )}

        {stage === 'workspace' && session && (
          <div className="grid gap-6 lg:grid-cols-[320px_1fr]">
            <aside className="space-y-5">
              <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
                <div className="text-xs uppercase tracking-wide text-slate-400">Temporary workspace</div>
                <div className="mt-2 font-semibold">Guest Workspace</div>
                <div className="mt-1 text-sm text-slate-400">Agent: {session.agentId.slice(0, 8)}…</div>
                <div className="mt-5 rounded-xl border border-slate-800 bg-slate-950/60 p-4">
                  <div className="flex items-center gap-2 text-xs text-slate-400"><Clock className="h-3.5 w-3.5" /> Time remaining</div>
                  <div className="mt-1 text-lg font-semibold text-indigo-200">{formatRemaining(remainingMs)}</div>
                </div>
              </div>
              <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
                <div className="text-sm font-medium">Supported capabilities</div>
                <ul className="mt-3 space-y-2 text-sm text-slate-400">
                  <li>AI conversation testing</li>
                  <li>Session validation</li>
                  <li>Immediate session revoke</li>
                </ul>
                <div className="mt-5 text-xs text-slate-500">Agent and touchpoint configuration are not available in evaluator mode.</div>
              </div>
              <button
                type="button"
                onClick={endSession}
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-slate-700 px-4 py-3 text-sm text-slate-200 hover:bg-slate-900"
              >
                <LogOut className="h-4 w-4" /> End evaluation session
              </button>
            </aside>

            <section className="flex min-h-[620px] flex-col rounded-2xl border border-slate-800 bg-slate-900/60">
              <div className="border-b border-slate-800 px-6 py-4">
                <div className="font-semibold">Guest Assistant</div>
                <div className="text-xs text-slate-400">Private evaluation conversation — isolated by your server-generated guest session.</div>
              </div>
              <div ref={scrollRef} className="flex-1 space-y-4 overflow-y-auto px-6 py-6">
                {messages.length === 0 && (
                  <div className="rounded-xl border border-slate-800 bg-slate-950/50 p-5 text-sm text-slate-400">
                    Ask a question to test the provisioned agent.
                  </div>
                )}
                {messages.map((message, index) => (
                  <div key={`${message.createdAt || 'message'}-${index}`} className={`flex ${message.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                    <div className={`max-w-[80%] rounded-2xl px-4 py-3 text-sm ${message.role === 'user' ? 'bg-indigo-500 text-white' : 'border border-slate-800 bg-slate-950/70 text-slate-200'}`}>
                      {message.text}
                    </div>
                  </div>
                ))}
              </div>
              {error && <div className="px-6 pb-2 text-sm text-rose-300">{error}</div>}
              <div className="border-t border-slate-800 p-4">
                <div className="flex gap-3">
                  <textarea
                    value={input}
                    onChange={(event) => setInput(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && !event.shiftKey) {
                        event.preventDefault();
                        void sendMessage();
                      }
                    }}
                    rows={2}
                    maxLength={2000}
                    placeholder="Ask the guest assistant a question…"
                    className="flex-1 resize-none rounded-xl border border-slate-700 bg-slate-950 px-4 py-3 text-sm text-slate-100 outline-none focus:border-indigo-400"
                  />
                  <button
                    type="button"
                    onClick={() => void sendMessage()}
                    disabled={sending || !input.trim()}
                    className="inline-flex w-14 items-center justify-center rounded-xl bg-indigo-500 text-white hover:bg-indigo-400 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
                  </button>
                </div>
              </div>
            </section>
          </div>
        )}

        {(stage === 'expired' || stage === 'unavailable') && (
          <div className="mx-auto max-w-2xl rounded-3xl border border-slate-800 bg-slate-900/60 p-8 text-center">
            <Clock className="mx-auto h-8 w-8 text-indigo-300" />
            <h1 className="mt-5 text-2xl font-semibold">
              {stage === 'expired' ? 'Evaluation session ended' : 'Evaluator access is unavailable'}
            </h1>
            <p className="mt-4 text-sm text-slate-400">
              {stage === 'expired'
                ? 'The temporary workspace has expired or was revoked. Start a new session to receive a fresh isolated workspace.'
                : 'Guest Mode is not enabled for this environment. No workspace was created.'}
            </p>
            {stage === 'expired' ? (
              <button
                type="button"
                onClick={() => void restart()}
                disabled={starting}
                className="mt-7 inline-flex items-center justify-center gap-2 rounded-xl bg-indigo-500 px-6 py-3 font-semibold text-white hover:bg-indigo-400 disabled:opacity-60"
              >
                {starting ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
                {starting ? 'Provisioning…' : 'Restart Testing'}
              </button>
            ) : (
              <a href="/product" className="mt-7 inline-flex rounded-xl border border-slate-700 px-6 py-3 text-sm text-slate-200 hover:bg-slate-900">
                Return to product overview
              </a>
            )}
          </div>
        )}
      </main>
    </div>
  );
};

export default GuestEvaluatorPage;
