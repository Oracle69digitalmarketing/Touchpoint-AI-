import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setupTestDb, cleanupTestDb } from './helpers/test-db.js';

const ALLOWED_ORIGIN = 'https://evaluator.example.com';
const testPool = await setupTestDb();
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret-for-phase20-evaluator-environment';
process.env.GROQ_API_KEY = 'gsk_test_dummy';
process.env.PAYSTACK_SECRET_KEY = 'sk_test_dummy';
process.env.GUEST_MODE = 'off';
process.env.EVALUATOR_MODE = 'public';
process.env.EVALUATOR_ALLOWED_ORIGIN = ALLOWED_ORIGIN;
process.env.CORS_ORIGIN = ALLOWED_ORIGIN;
process.env.GUEST_RATE_LIMITS_ENABLED = '1';
process.env.TRUST_PROXY = '1';

const { default: app, _setGroqClient } = await import('../server.js');
const guestModeService = await import('../services/guest-mode.js');
const { loadConfig, validateEnvironment, normalizeEvaluatorMode, normalizeEvaluatorOrigin } = await import('../config/env.js');

const server = app.listen(0);
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://localhost:${server.address().port}`;

after(async () => {
  server.close();
  await cleanupTestDb(testPool);
});

_setGroqClient({
  chat: {
    completions: {
      async create() {
        return {
          choices: [{ message: { content: 'Evaluator reply' } }],
          usage: {},
        };
      },
    },
  },
});

let ipCounter = 0;
const externalIp = () => `203.0.113.${++ipCounter}`;
const q = async (sql, params = []) => (await testPool.query(sql, params)).rows;
const count = async (table, column, value) => {
  const rows = await q(`SELECT COUNT(*)::int AS n FROM ${table} WHERE ${column} = $1`, [value]);
  return rows[0].n;
};

const request = async (url, {
  method = 'GET',
  body,
  guestToken,
  ip = externalIp(),
  origin = ALLOWED_ORIGIN,
  headers = {},
} = {}) => {
  const finalHeaders = { ...headers, 'x-forwarded-for': ip };
  if (origin !== null) finalHeaders.origin = origin;
  if (body !== undefined) finalHeaders['content-type'] = 'application/json';
  if (guestToken) finalHeaders.authorization = `Guest ${guestToken}`;
  const res = await fetch(base + url, {
    method,
    headers: finalHeaders,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, body: json, headers: res.headers };
};

const createGuest = async (ip = externalIp()) => {
  const res = await request('/v1/guest/sessions', { method: 'POST', body: {}, ip });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body;
};

const sessionFor = async (guest) => {
  const rows = await q('SELECT * FROM guest_sessions WHERE token_hash = $1', [guestModeService.hashGuestToken(guest.token)]);
  assert.equal(rows.length, 1);
  return rows[0];
};

const tenantFor = async (guest) => {
  const session = await sessionFor(guest);
  const rows = await q('SELECT * FROM guest_tenants WHERE id = $1', [session.tenant_id]);
  assert.equal(rows.length, 1);
  return rows[0];
};

test('evaluator environment activates only for explicit valid public configuration', () => {
  assert.equal(normalizeEvaluatorMode(''), 'off');
  assert.equal(normalizeEvaluatorMode('bogus'), 'off');
  assert.equal(normalizeEvaluatorMode('public'), 'public');
  assert.equal(normalizeEvaluatorOrigin('https://evaluator.example.com/'), ALLOWED_ORIGIN);
  assert.equal(normalizeEvaluatorOrigin('https://evaluator.example.com/chat'), '');
  assert.equal(loadConfig({ EVALUATOR_MODE: 'public' }).evaluatorMode, 'public');
  assert.equal(loadConfig({ EVALUATOR_MODE: 'bogus' }).evaluatorMode, 'off');
  assert.equal(validateEnvironment({ EVALUATOR_MODE: 'bogus' }).includes('EVALUATOR_MODE must be off or public'), true);
  assert.equal(validateEnvironment({ EVALUATOR_MODE: 'public' }).includes('EVALUATOR_ALLOWED_ORIGIN is required when EVALUATOR_MODE=public'), true);
  assert.equal(loadConfig({ EVALUATOR_MODE: 'public', EVALUATOR_ALLOWED_ORIGIN: ALLOWED_ORIGIN }).evaluatorConfigValid, true);
});

test('public evaluator provisioning works from the configured external origin without registration', async () => {
  const ip = externalIp();
  const res = await request('/v1/guest/sessions', { method: 'POST', body: {}, ip });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);
  assert.equal(res.body.tokenType, 'Guest');
  assert.ok(res.body.token);
  assert.ok(res.body.agentId);
  assert.deepEqual(res.body.capabilities, ['agent.chat', 'session.validate', 'session.revoke']);
  const session = await sessionFor(res.body);
  const tenant = await tenantFor(res.body);
  assert.equal(await count('users', 'business_id', tenant.business_id), 0);
  assert.equal(await count('sessions', 'business_id', tenant.business_id), 0);
  assert.equal(session.client_ip_hash, crypto.createHmac('sha256', process.env.JWT_SECRET).update(ip).digest('hex'));
});

test('missing and foreign origins are rejected and create no guest rows', async () => {
  const before = (await q('SELECT COUNT(*)::int AS n FROM guest_tenants'))[0].n;
  const missing = await request('/v1/guest/sessions', { method: 'POST', body: {}, ip: externalIp(), origin: null });
  assert.equal(missing.status, 403);
  assert.equal(missing.body.error, 'EVALUATOR_ORIGIN_DENIED');
  const foreign = await request('/v1/guest/sessions', { method: 'POST', body: {}, ip: externalIp(), origin: 'https://attacker.example.com' });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.body.error, 'Not allowed by CORS');
  const after = (await q('SELECT COUNT(*)::int AS n FROM guest_tenants'))[0].n;
  assert.equal(after, before);
});

test('client-supplied identity fields and registered authorization are rejected in public evaluator mode', async () => {
  const before = (await q('SELECT COUNT(*)::int AS n FROM guest_tenants'))[0].n;
  const identity = await request('/v1/guest/sessions', {
    method: 'POST',
    body: {
      tenantId: crypto.randomUUID(),
      businessId: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 1000).toISOString(),
    },
    ip: externalIp(),
  });
  assert.equal(identity.status, 400);
  assert.equal(identity.body.error, 'INVALID_GUEST_FIELD');
  const registered = await request('/v1/guest/sessions', {
    method: 'POST',
    body: {},
    ip: externalIp(),
    headers: { authorization: 'Bearer registered-token' },
  });
  assert.equal(registered.status, 401);
  assert.equal(registered.body.error, 'GUEST_SESSION_INVALID');
  const after = (await q('SELECT COUNT(*)::int AS n FROM guest_tenants'))[0].n;
  assert.equal(after, before);
});

test('public evaluator provisioning is limited per external IP', async () => {
  const ip = externalIp();
  const statuses = [];
  for (let index = 0; index < 6; index += 1) {
    const res = await request('/v1/guest/sessions', { method: 'POST', body: {}, ip });
    statuses.push(res.status);
  }
  assert.deepEqual(statuses, [201, 201, 201, 201, 201, 429]);
});

test('public evaluator tenants cannot cross agent or conversation boundaries', async () => {
  const first = await createGuest(externalIp());
  const second = await createGuest(externalIp());
  const foreignAgent = await request(`/v1/guest/agents/${second.agentId}/messages`, {
    method: 'POST',
    body: { message: 'Hello' },
    guestToken: first.token,
    ip: externalIp(),
  });
  assert.equal(foreignAgent.status, 404);
  assert.equal(foreignAgent.body.error, 'AGENT_NOT_FOUND');

  const own = await request(`/v1/guest/agents/${first.agentId}/messages`, {
    method: 'POST',
    body: { message: 'Hello' },
    guestToken: first.token,
    ip: externalIp(),
  });
  assert.equal(own.status, 200, JSON.stringify(own.body));
  assert.ok(own.body.conversationId);

  const foreignConversation = await request(`/v1/guest/conversations/${own.body.conversationId}/messages`, {
    guestToken: second.token,
    ip: externalIp(),
  });
  assert.equal(foreignConversation.status, 404);
  assert.equal(foreignConversation.body.error, 'CONVERSATION_NOT_FOUND');
});

test('public evaluator usage caps reject further agent executions', async () => {
  const guest = await createGuest(externalIp());
  const session = await sessionFor(guest);
  await q('UPDATE guest_usage_counters SET message_count = 50, agent_execution_count = 50 WHERE session_id = $1', [session.id]);
  const res = await request(`/v1/guest/agents/${guest.agentId}/messages`, {
    method: 'POST',
    body: { message: 'Hello' },
    guestToken: guest.token,
    ip: externalIp(),
  });
  assert.equal(res.status, 409);
  assert.equal(res.body.error, 'GUEST_LIMIT_REACHED');
});

test('public evaluator sessions expire and revoke immediately', async () => {
  const guest = await createGuest(externalIp());
  const session = await sessionFor(guest);
  const revoked = await request('/v1/guest/session', { method: 'DELETE', guestToken: guest.token, ip: externalIp() });
  assert.equal(revoked.status, 200);
  assert.equal(revoked.body.revoked, true);
  const replay = await request('/v1/guest/session', { guestToken: guest.token, ip: externalIp() });
  assert.equal(replay.status, 401);
  assert.equal(replay.body.error, 'GUEST_SESSION_INVALID');

  const expiring = await createGuest(externalIp());
  const expiringSession = await sessionFor(expiring);
  const tenant = await tenantFor(expiring);
  await q('UPDATE guest_tenants SET created_at = NOW() - INTERVAL \'2 minutes\', last_activity_at = NOW() - INTERVAL \'2 minutes\', expires_at = NOW() - INTERVAL \'1 minute\' WHERE id = $1', [tenant.id]);
  await q('UPDATE guest_sessions SET created_at = NOW() - INTERVAL \'2 minutes\', last_seen_at = NOW() - INTERVAL \'2 minutes\', absolute_expires_at = NOW() - INTERVAL \'1 minute\', idle_expires_at = NOW() - INTERVAL \'1 minute\' WHERE id = $1', [expiringSession.id]);
  const expired = await request('/v1/guest/session', { guestToken: expiring.token, ip: externalIp() });
  assert.equal(expired.status, 401);
  assert.equal(expired.body.error, 'GUEST_SESSION_INVALID');
});
