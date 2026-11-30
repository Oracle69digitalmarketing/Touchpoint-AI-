import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setupTestDb, cleanupTestDb } from './helpers/test-db.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const testPool = await setupTestDb();
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret-for-phase19-evaluator';
process.env.GROQ_API_KEY = 'gsk_test_dummy';
process.env.PAYSTACK_SECRET_KEY = 'sk_test_dummy';
process.env.GUEST_MODE = 'internal';
process.env.GUEST_RATE_LIMITS_ENABLED = '1';
process.env.TRUST_PROXY = '1';

const { default: app, _setGroqClient } = await import('../server.js');
const guestModeService = await import('../services/guest-mode.js');
const guestCleanup = await import('../scripts/cleanup-guests.js');

const server = app.listen(0);
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://localhost:${server.address().port}`;

after(async () => {
  server.close();
  await cleanupTestDb(testPool);
});

let groqCalls = 0;
_setGroqClient({
  chat: {
    completions: {
      async create() {
        groqCalls += 1;
        return {
          choices: [{ message: { content: 'Evaluator reply' } }],
          usage: {},
        };
      },
    },
  },
});

let ipCounter = 0;
const freshIp = () => `10.19.1.${++ipCounter}`;
const q = async (sql, params = []) => (await testPool.query(sql, params)).rows;
const count = async (table, column, value) => {
  const rows = await q(`SELECT COUNT(*)::int AS n FROM ${table} WHERE ${column} = $1`, [value]);
  return rows[0].n;
};

const request = async (url, {
  method = 'GET',
  body,
  guestToken,
  bearerToken,
  ip = freshIp(),
} = {}) => {
  const headers = { 'x-forwarded-for': ip };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (guestToken) headers.authorization = `Guest ${guestToken}`;
  if (bearerToken) headers.authorization = `Bearer ${bearerToken}`;
  const res = await fetch(base + url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, body: json };
};

const createGuest = async (ip = freshIp()) => {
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

test('evaluator guest entry provisions without registration or registered credentials', async () => {
  const res = await request('/v1/guest/sessions', { method: 'POST', body: {}, ip: freshIp() });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.tokenType, 'Guest');
  assert.ok(res.body.token);
  assert.ok(res.body.agentId);
  assert.deepEqual(res.body.capabilities, ['agent.chat', 'session.validate', 'session.revoke']);
  const session = await sessionFor(res.body);
  assert.equal(await count('users', 'id', session.user_id || 'none'), 0);
});

test('successful provisioning creates one isolated workspace with server-generated identity', async () => {
  const guest = await createGuest(freshIp());
  const session = await sessionFor(guest);
  const tenant = await tenantFor(guest);
  assert.notEqual(session.id, guest.token);
  assert.ok(tenant.business_id);
  assert.equal(await count('users', 'business_id', tenant.business_id), 0);
  assert.equal(await count('sessions', 'business_id', tenant.business_id), 0);
  assert.equal(await count('agents', 'business_id', tenant.business_id), 1);
  assert.equal(await count('guest_usage_counters', 'session_id', session.id), 1);
});

test('two evaluators receive different tenant identities', async () => {
  const first = await createGuest(freshIp());
  const second = await createGuest(freshIp());
  const firstTenant = await tenantFor(first);
  const secondTenant = await tenantFor(second);
  assert.notEqual(first.token, second.token);
  assert.notEqual(first.agentId, second.agentId);
  assert.notEqual(firstTenant.id, secondTenant.id);
  assert.notEqual(firstTenant.business_id, secondTenant.business_id);
});

test('cross-tenant agent and conversation access is rejected', async () => {
  const first = await createGuest(freshIp());
  const second = await createGuest(freshIp());
  const foreignAgent = await request(`/v1/guest/agents/${second.agentId}/messages`, {
    method: 'POST',
    body: { message: 'Hello' },
    guestToken: first.token,
    ip: freshIp(),
  });
  assert.equal(foreignAgent.status, 404);
  assert.equal(foreignAgent.body.error, 'AGENT_NOT_FOUND');

  const own = await request(`/v1/guest/agents/${first.agentId}/messages`, {
    method: 'POST',
    body: { message: 'Hello' },
    guestToken: first.token,
    ip: freshIp(),
  });
  assert.equal(own.status, 200);
  assert.ok(own.body.conversationId);

  const foreignConversation = await request(`/v1/guest/conversations/${own.body.conversationId}/messages`, {
    guestToken: second.token,
    ip: freshIp(),
  });
  assert.equal(foreignConversation.status, 404);
  assert.equal(foreignConversation.body.error, 'CONVERSATION_NOT_FOUND');
});

test('guest session expiry fails closed', async () => {
  const guest = await createGuest(freshIp());
  const session = await sessionFor(guest);
  await q(`
    UPDATE guest_tenants
    SET created_at = CURRENT_TIMESTAMP - INTERVAL '2 minutes',
        last_activity_at = CURRENT_TIMESTAMP - INTERVAL '2 minutes',
        expires_at = CURRENT_TIMESTAMP - INTERVAL '1 minute'
    WHERE id = $1
  `, [session.tenant_id]);
  await q(`
    UPDATE guest_sessions
    SET created_at = CURRENT_TIMESTAMP - INTERVAL '2 minutes',
        last_seen_at = CURRENT_TIMESTAMP - INTERVAL '2 minutes',
        absolute_expires_at = CURRENT_TIMESTAMP - INTERVAL '1 minute',
        idle_expires_at = CURRENT_TIMESTAMP - INTERVAL '1 minute'
    WHERE id = $1
  `, [session.id]);
  const res = await request('/v1/guest/session', { guestToken: guest.token, ip: freshIp() });
  assert.equal(res.status, 401);
  assert.equal(res.body.error, 'GUEST_SESSION_INVALID');
});

test('guest session revocation is immediate and replay fails', async () => {
  const guest = await createGuest(freshIp());
  const revoked = await request('/v1/guest/session', { method: 'DELETE', guestToken: guest.token, ip: freshIp() });
  assert.equal(revoked.status, 200);
  assert.equal(revoked.body.revoked, true);
  const replay = await request('/v1/guest/session', { guestToken: guest.token, ip: freshIp() });
  assert.equal(replay.status, 401);
  assert.equal(replay.body.error, 'GUEST_SESSION_INVALID');
});

test('rate limits and usage caps are enforced', async () => {
  const configs = guestModeService.guestRateLimitConfigs;
  assert.equal(configs.create.limit, 5);
  assert.equal(configs.sessionChat.limit, 10);

  const createIp = freshIp();
  const createStatuses = [];
  for (let index = 0; index < 6; index += 1) {
    const res = await request('/v1/guest/sessions', { method: 'POST', body: {}, ip: createIp });
    createStatuses.push(res.status);
  }
  assert.deepEqual(createStatuses, [201, 201, 201, 201, 201, 429]);

  const capped = await createGuest(freshIp());
  const cappedSession = await sessionFor(capped);
  await q('UPDATE guest_usage_counters SET message_count = 50, agent_execution_count = 50 WHERE session_id = $1', [cappedSession.id]);
  const cappedRequest = await request(`/v1/guest/agents/${capped.agentId}/messages`, {
    method: 'POST',
    body: { message: 'Hello' },
    guestToken: capped.token,
    ip: freshIp(),
  });
  assert.equal(cappedRequest.status, 409);
  assert.equal(cappedRequest.body.error, 'GUEST_LIMIT_REACHED');

  const limited = await createGuest(freshIp());
  const chatStatuses = [];
  for (let index = 0; index < 11; index += 1) {
    const res = await request(`/v1/guest/agents/${limited.agentId}/messages`, {
      method: 'POST',
      body: { message: 'Hello' },
      guestToken: limited.token,
      ip: freshIp(),
    });
    chatStatuses.push(res.status);
  }
  assert.deepEqual(chatStatuses, [200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 429]);
});

test('client-supplied identity, tenant and expiry fields are rejected', async () => {
  const before = (await q('SELECT COUNT(*)::int AS n FROM guest_tenants'))[0].n;
  const res = await request('/v1/guest/sessions?tenantId=foreign&plan=Enterprise', {
    method: 'POST',
    body: {
      businessId: crypto.randomUUID(),
      tenantId: crypto.randomUUID(),
      sessionId: crypto.randomUUID(),
      agentId: crypto.randomUUID(),
      plan: 'Enterprise',
      expiresAt: new Date(Date.now() + 1000 * 60 * 60).toISOString(),
    },
    ip: freshIp(),
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'INVALID_GUEST_FIELD');
  const after = (await q('SELECT COUNT(*)::int AS n FROM guest_tenants'))[0].n;
  assert.equal(after, before);
});

test('normal registered-user authentication remains unchanged', async () => {
  const registered = await request('/v1/auth/register', {
    method: 'POST',
    body: {
      email: `evaluator-${crypto.randomUUID()}@example.test`,
      password: 'password123',
      name: 'Evaluator Owner',
      businessName: 'Evaluator Registered Business',
    },
    ip: freshIp(),
  });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  const me = await request('/v1/auth/me', { bearerToken: registered.body.token, ip: freshIp() });
  assert.equal(me.status, 200);
  assert.equal(me.body.user.email.includes('@example.test'), true);

  const guest = await createGuest(freshIp());
  const guestOnRegistered = await request('/v1/auth/me', { guestToken: guest.token, ip: freshIp() });
  assert.equal(guestOnRegistered.status, 401);
});

test('guest workspace cleanup removes expired evaluator data', async () => {
  const guest = await createGuest(freshIp());
  const session = await sessionFor(guest);
  const tenant = await tenantFor(guest);
  await q(`
    UPDATE guest_tenants
    SET created_at = CURRENT_TIMESTAMP - INTERVAL '2 minutes',
        last_activity_at = CURRENT_TIMESTAMP - INTERVAL '2 minutes',
        expires_at = CURRENT_TIMESTAMP - INTERVAL '1 minute'
    WHERE id = $1
  `, [tenant.id]);
  await q(`
    UPDATE guest_sessions
    SET created_at = CURRENT_TIMESTAMP - INTERVAL '2 minutes',
        last_seen_at = CURRENT_TIMESTAMP - INTERVAL '2 minutes',
        absolute_expires_at = CURRENT_TIMESTAMP - INTERVAL '1 minute',
        idle_expires_at = CURRENT_TIMESTAMP - INTERVAL '1 minute'
    WHERE id = $1
  `, [session.id]);

  const result = await guestCleanup.runGuestCleanup({
    graceMs: 0,
    batchSize: 100,
    retryDelaysMs: [],
    sleep: async () => {},
    logger: () => {},
    notify: async () => {},
    dbPool: testPool,
  });
  assert.equal(result.ok, true);
  assert.equal(await count('guest_sessions', 'id', session.id), 0);
  assert.equal(await count('guest_tenants', 'id', tenant.id), 0);
  assert.equal(await count('businesses', 'id', tenant.business_id), 0);
});

test('evaluator frontend uses /guest and isolated guest credential storage', () => {
  const appSource = fs.readFileSync(path.join(root, 'App.tsx'), 'utf8');
  const guestServiceSource = fs.readFileSync(path.join(root, 'services/guest.ts'), 'utf8');
  const pageSource = fs.readFileSync(path.join(root, 'components/GuestEvaluatorPage.tsx'), 'utf8');

  assert.ok(appSource.includes("return normalized === '/guest';"));
  assert.ok(appSource.includes('return <GuestEvaluatorPage />;'));
  assert.ok(guestServiceSource.includes("const GUEST_TOKEN_KEY = 'touchpoint.guest.token';"));
  assert.ok(guestServiceSource.includes('Authorization: `Guest ${token}`'));
  assert.equal(guestServiceSource.includes("'touchpoint.auth.token'"), false);
  assert.equal(pageSource.includes('type="email"'), false);
  assert.equal(pageSource.includes('type="password"'), false);
});
