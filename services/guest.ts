const API_BASE = '/v1';
const GUEST_TOKEN_KEY = 'touchpoint.guest.token';
const GUEST_SESSION_KEY = 'touchpoint.guest.session';
const GUEST_CONVERSATION_KEY = 'touchpoint.guest.conversation';

export interface GuestSession {
  token: string;
  tokenType: string;
  expiresAt: string;
  idleExpiresAt: string;
  agentId: string;
  capabilities: string[];
}

export interface GuestSessionStatus {
  active: boolean;
  expiresAt: string;
  idleExpiresAt: string;
  capabilities: string[];
}

export interface GuestConversationMessage {
  role: string;
  text: string;
  createdAt?: string;
}

export interface GuestChatResponse {
  conversationId?: string;
  messages?: GuestConversationMessage[];
  [key: string]: unknown;
}

export class GuestApiError extends Error {
  status: number;
  code?: string;

  constructor(status: number, code: string | undefined, message: string) {
    super(message);
    this.name = 'GuestApiError';
    this.status = status;
    this.code = code;
  }
}

const parseResponse = async <T,>(res: Response): Promise<T> => {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new GuestApiError(res.status, data.error || data.code, data.error || data.message || `Request failed (${res.status})`);
  }
  return data as T;
};

const authHeaders = (token: string, json = false): Record<string, string> => {
  const headers: Record<string, string> = { Authorization: `Guest ${token}` };
  if (json) headers['Content-Type'] = 'application/json';
  return headers;
};

export const guestStorage = {
  save(session: GuestSession): void {
    sessionStorage.setItem(GUEST_TOKEN_KEY, session.token);
    sessionStorage.setItem(GUEST_SESSION_KEY, JSON.stringify({
      tokenType: session.tokenType,
      expiresAt: session.expiresAt,
      idleExpiresAt: session.idleExpiresAt,
      agentId: session.agentId,
      capabilities: session.capabilities,
    }));
  },
  load(): GuestSession | null {
    const token = sessionStorage.getItem(GUEST_TOKEN_KEY);
    if (!token) return null;
    const raw = sessionStorage.getItem(GUEST_SESSION_KEY);
    if (!raw) {
      sessionStorage.removeItem(GUEST_TOKEN_KEY);
      return null;
    }
    try {
      const stored = JSON.parse(raw) as Omit<GuestSession, 'token'>;
      if (!stored.agentId || !stored.expiresAt || !stored.idleExpiresAt) throw new Error('incomplete session');
      return { token, ...stored };
    } catch {
      this.clear();
      return null;
    }
  },
  clear(): void {
    sessionStorage.removeItem(GUEST_TOKEN_KEY);
    sessionStorage.removeItem(GUEST_SESSION_KEY);
    sessionStorage.removeItem(GUEST_CONVERSATION_KEY);
  },
  loadConversationId(): string | null {
    return sessionStorage.getItem(GUEST_CONVERSATION_KEY);
  },
  saveConversationId(conversationId: string): void {
    sessionStorage.setItem(GUEST_CONVERSATION_KEY, conversationId);
  },
  clearConversationId(): void {
    sessionStorage.removeItem(GUEST_CONVERSATION_KEY);
  },
};

export const guestService = {
  async provision(): Promise<GuestSession> {
    const res = await fetch(`${API_BASE}/guest/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    return parseResponse<GuestSession>(res);
  },
  async validate(token: string): Promise<GuestSessionStatus> {
    const res = await fetch(`${API_BASE}/guest/session`, {
      method: 'GET',
      headers: authHeaders(token),
    });
    return parseResponse<GuestSessionStatus>(res);
  },
  async revoke(token: string): Promise<{ revoked: boolean; deletedAt: string }> {
    const res = await fetch(`${API_BASE}/guest/session`, {
      method: 'DELETE',
      headers: authHeaders(token),
    });
    return parseResponse<{ revoked: boolean; deletedAt: string }>(res);
  },
  async sendMessage({
    token,
    agentId,
    message,
    conversationId,
  }: {
    token: string;
    agentId: string;
    message: string;
    conversationId: string | null;
  }): Promise<GuestChatResponse> {
    const res = await fetch(`${API_BASE}/guest/agents/${encodeURIComponent(agentId)}/messages`, {
      method: 'POST',
      headers: authHeaders(token, true),
      body: JSON.stringify({
        message,
        targetLanguage: 'en',
        ...(conversationId ? { conversationId } : {}),
      }),
    });
    return parseResponse<GuestChatResponse>(res);
  },
  async listMessages(token: string, conversationId: string): Promise<{ conversationId: string; messages: GuestConversationMessage[] }> {
    const res = await fetch(`${API_BASE}/guest/conversations/${encodeURIComponent(conversationId)}/messages`, {
      method: 'GET',
      headers: authHeaders(token),
    });
    return parseResponse<{ conversationId: string; messages: GuestConversationMessage[] }>(res);
  },
};
