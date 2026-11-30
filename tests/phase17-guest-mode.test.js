import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setupTestDb, cleanupTestDb } from './helpers/test-db.js';

const testPool = await setupTestDb();
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret-for-phase17-guest-mode';
process.env.GROQ_API_KEY = 'gsk_test_dummy';
process.env.PAYSTACK_SECRET_KEY = 'sk_test_dummy';
process.env.GUEST_MODE = 'internal';
process.env.GUEST_RATE_LIMITS_ENABLED = '1';
process.env.TRUST_PROXY = '1';

const { default: app, _setGroqClient } = await import('../server.js');
const service = await import('../services/guest-mode.js');
const db = await import('../db-pg.js');
const { loadConfig } = await import('../config/env.js');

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
          choices: [{ message: { content: 'Guest reply' } }],
          usage: {},
        };
      },
    },
  },
});

let ipCounter = 0;
const freshIp = () => `10.17.1.${++ipCounter}`;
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
  headers = {},
} = {}) => {
  const finalHeaders = { ...headers, 'x-forwarded-for': ip };
  if (body !== undefined) finalHeaders['content-type'] = 'application/json';
  if (guestToken) finalHeaders.authorization = `Guest ${guestToken}`;
  if (bearerToken) finalHeaders.authorization = `Bearer ${bearerToken}`;
  const res = await fetch(base + url, {
    method,
    headers: finalHeaders,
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

let registeredToken;
let registeredBusinessId;

test('GUEST_MODE normalization fails closed for unset, invalid, canary, and on', () => {
  assert.equal(loadConfig({}).guestMode, 'off');
  assert.equal(loadConfig({ GUEST_MODE: 'not-a-mode' }).guestMode, 'off');
  assert.equal(loadConfig({ GUEST_MODE: 'canary' }).guestMode, 'off');
  assert.equal(loadConfig({ GUEST_MODE: 'on' }).guestMode, 'off');
  assert.equal(loadConfig({ GUEST_MODE: 'internal' }).guestMode, 'internal');
  assert.equal(loadConfig({ GUEST_MODE: ' Internal ' }).guestMode, 'internal');
});

test('external guest traffic is denied and creates no rows', async () => {
  const before = (await q('SELECT COUNT(*)::int AS n FROM guest_tenants'))[0].n;
  const res = await request('/v1/guest/sessions', {
    method: 'POST',
    body: {},
    ip: '203.0.113.44',
  });
  assert.equal(res.status, 403);
  assert.equal(res.body.error, 'GUEST_MODE_DISABLED');
  const after = (await q('SELECT COUNT(*)::int AS n FROM guest_tenants'))[0].n;
  assert.equal(after, before);
});

test('session creation generates all identity, token, and expiry values server-side', async () => {
  const session = await createGuest(freshIp());
  assert.ok(session.token);
  assert.equal(session.tokenType, 'Guest');
  assert.ok(Date.parse(session.expiresAt));
  assert.ok(Date.parse(session.idleExpiresAt));
  assert.ok(session.agentId);
  assert.deepEqual(session.capabilities, ['agent.chat', 'session.validate', 'session.revoke']);
  for (const key of ['businessId', 'tenantId', 'sessionId', 'userId', 'tokenHash', 'token']) {
    if (key === 'token') continue;
    assert.equal(Object.hasOwn(session, key), false);
  }

  const tokenHash = service.hashGuestToken(session.token);
  const sessions = await q('SELECT * FROM guest_sessions WHERE token_hash = $1', [tokenHash]);
  assert.equal(sessions.length, 1);
  assert.equal((await q('SELECT * FROM guest_sessions WHERE token_hash = $1', [session.token])).length, 0);

  const tenants = await q('SELECT * FROM guest_tenants WHERE id = $1', [sessions[0].tenant_id]);
  assert.equal(tenants.length, 1);
  const businessId = tenants[0].business_id;
  assert.equal(await count('users', 'business_id', businessId), 0);
  assert.equal(await count('sessions', 'business_id', businessId), 0);
  assert.equal(await count('agents', 'business_id', businessId), 1);
  assert.equal(await count('guest_usage_counters', 'session_id', sessions[0].id), 1);
  const subscriptions = await q('SELECT plan, status FROM subscriptions WHERE business_id = $1', [businessId]);
  assert.equal(subscriptions.length, 1);
  assert.equal(subscriptions[0].plan, 'Free');
  assert.equal(subscriptions[0].status, 'active');
});

test('client-supplied identity and expiry fields are rejected before creation', async () => {
  const before = (await q('SELECT COUNT(*)::int AS n FROM guest_tenants'))[0].n;
  const res = await request('/v1/guest/sessions?tenantId=foreign&plan=Enterprise', {
    method: 'POST',
    body: {
      businessId: crypto.randomUUID(),
      tenantId: crypto.randomUUID(),
      userId: crypto.randomUUID(),
      agentId: crypto.randomUUID(),
      plan: 'Enterprise',
      absoluteExpiresAt: new Date(Date.now() + 1000).toISOString(),
    },
    headers: { 'x-business-id': crypto.randomUUID() },
    ip: freshIp(),
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'INVALID_GUEST_FIELD');
  const after = (await q('SELECT COUNT(*)::int AS n FROM guest_tenants'))[0].n;
  assert.equal(after, before);
});

test('guest and registered credentials cannot cross-authenticate', async () => {
  const registered = await request('/v1/auth/register', {
    method: 'POST',
    body: {
      email: `guest-auth-${crypto.randomUUID()}@example.test`,
      password: 'password123',
      name: 'Guest Auth',
      businessName: 'Guest Auth Business',
    },
    ip: freshIp(),
  });
  assert.equal(registered.status, 201);
  registeredToken = registered.body.token;
  registeredBusinessId = registered.body.business.id;

  const guest = await createGuest(freshIp());
  const bearerOnGuest = await request('/v1/guest/session', { bearerToken: registeredToken, ip: freshIp() });
  assert.equal(bearerOnGuest.status, 401);
  assert.equal(bearerOnGuest.body.error, 'GUEST_SESSION_INVALID');

  const bearerOnCreate = await request('/v1/guest/sessions', {
    method: 'POST',
    body: {},
    bearerToken: registeredToken,
    ip: freshIp(),
  });
  assert.equal(bearerOnCreate.status, 401);
  assert.equal(bearerOnCreate.body.error, 'GUEST_SESSION_INVALID');

  const guestOnRegistered = await request('/v1/agents', { guestToken: guest.token, ip: freshIp() });
  assert.equal(guestOnRegistered.status, 401);

  const guestOnCreate = await request('/v1/guest/sessions', {
    method: 'POST',
    body: {},
    guestToken: guest.token,
    ip: freshIp(),
  });
  assert.equal(guestOnCreate.status, 401);
});

test('session validation extends idle expiry only and sets no registered request context', async () => {
  const guest = await createGuest(freshIp());
  const tokenHash = service.hashGuestToken(guest.token);
  const before = (await q('SELECT absolute_expires_at, idle_expires_at FROM guest_sessions WHERE token_hash = $1', [tokenHash]))[0];

  const res = await request('/v1/guest/session', { guestToken: guest.token, ip: freshIp() });
  assert.equal(res.status, 200);
  assert.equal(res.body.active, true);
  assert.deepEqual(res.body.capabilities, ['agent.chat', 'session.validate', 'session.revoke']);

  const after = (await q('SELECT absolute_expires_at, idle_expires_at FROM guest_sessions WHERE token_hash = $1', [tokenHash]))[0];
  assert.equal(new Date(after.absolute_expires_at).getTime(), new Date(before.absolute_expires_at).getTime());
  assert.ok(new Date(after.idle_expires_at).getTime() >= new Date(before.idle_expires_at).getTime());

  const middlewareReq = { headers: { authorization: `Guest ${guest.token}` }, ip: freshIp() };
  let middlewareError;
  await service.requireGuest(middlewareReq, {}, (error) => { middlewareError = error; });
  assert.equal(middlewareError, undefined);
  assert.ok(middlewareReq.guest.sessionId);
  assert.equal(Object.hasOwn(middlewareReq, 'user'), false);
  assert.equal(Object.hasOwn(middlewareReq, 'business'), false);
});

test('forged, absolute-expired, and idle-expired tokens return the same generic 401', async () => {
  const forged = await request('/v1/guest/session', { guestToken: 'not-a-real-token', ip: freshIp() });
  assert.equal(forged.status, 401);
  assert.equal(forged.body.error, 'GUEST_SESSION_INVALID');

  const absoluteToken = crypto.randomBytes(32).toString('base64url');
  const absoluteWorkspace = await db.createGuestWorkspace({
    tokenHash: service.hashGuestToken(absoluteToken),
  });
  await q(`
    UPDATE guest_tenants
    SET created_at = CURRENT_TIMESTAMP - INTERVAL '2 days',
        expires_at = CURRENT_TIMESTAMP - INTERVAL '1 day'
    WHERE id = $1
  `, [absoluteWorkspace.tenantId]);
  await q(`
    UPDATE guest_sessions
    SET created_at = CURRENT_TIMESTAMP - INTERVAL '2 days',
        absolute_expires_at = CURRENT_TIMESTAMP - INTERVAL '1 day',
        idle_expires_at = CURRENT_TIMESTAMP - INTERVAL '25 hours'
    WHERE id = $1
  `, [absoluteWorkspace.sessionId]);
  const absolute = await request('/v1/guest/session', { guestToken: absoluteToken, ip: freshIp() });
  assert.equal(absolute.status, 401);
  assert.deepEqual(absolute.body, forged.body);

  const idleToken = crypto.randomBytes(32).toString('base64url');
  const idleWorkspace = await db.createGuestWorkspace({
    tokenHash: service.hashGuestToken(idleToken),
    idleExpiresAt: new Date(Date.now() - 60 * 1000),
  });
  const idle = await request('/v1/guest/session', { guestToken: idleToken, ip: freshIp() });
  assert.equal(idle.status, 401);
  assert.deepEqual(idle.body, forged.body);
  assert.ok(idleWorkspace.sessionId);
});

test('termination is immediate and idempotent while the row exists', async () => {
  const guest = await createGuest(freshIp());
  const first = await request('/v1/guest/session', { method: 'DELETE', guestToken: guest.token, ip: freshIp() });
  assert.equal(first.status, 200);
  assert.equal(first.body.revoked, true);
  assert.ok(Date.parse(first.body.deletedAt));

  const second = await request('/v1/guest/session', { method: 'DELETE', guestToken: guest.token, ip: freshIp() });
  assert.equal(second.status, 200);
  assert.equal(second.body.revoked, true);

  const replay = await request('/v1/guest/session', { guestToken: guest.token, ip: freshIp() });
  assert.equal(replay.status, 401);
  assert.equal(replay.body.error, 'GUEST_SESSION_INVALID');

  const rows = await q('SELECT revoked_at, revoked_reason FROM guest_sessions WHERE token_hash = $1', [service.hashGuestToken(guest.token)]);
  assert.equal(rows.length, 1);
  assert.ok(rows[0].revoked_at);
  assert.equal(rows[0].revoked_reason, 'user');
});

test('guest agents and conversations stay inside the token-derived tenant', async () => {
  const guestA = await createGuest(freshIp());
  const guestB = await createGuest(freshIp());
  const registeredAgent = await db.createAgent(registeredBusinessId, { name: 'Registered Agent' });

  for (const agentId of [guestB.agentId, registeredAgent.id, crypto.randomUUID()]) {
    const res = await request(`/v1/guest/agents/${agentId}/messages`, {
      method: 'POST',
      body: { message: 'Hello' },
      guestToken: guestA.token,
      ip: freshIp(),
    });
    assert.equal(res.status, 404);
    assert.equal(res.body.error, 'AGENT_NOT_FOUND');
  }

  const created = await request(`/v1/guest/agents/${guestA.agentId}/messages`, {
    method: 'POST',
    body: { message: 'Hello', customerName: 'Ada', targetLanguage: 'en' },
    guestToken: guestA.token,
    ip: freshIp(),
  });
  assert.equal(created.status, 200);
  assert.ok(created.body.conversationId);
  const conversationId = created.body.conversationId;
  const beforeMessages = (await q('SELECT COUNT(*)::int AS n FROM conversation_messages WHERE conversation_id = $1', [conversationId]))[0].n;

  const foreignRead = await request(`/v1/guest/conversations/${conversationId}/messages`, {
    guestToken: guestB.token,
    ip: freshIp(),
  });
  assert.equal(foreignRead.status, 404);
  assert.equal(foreignRead.body.error, 'CONVERSATION_NOT_FOUND');

  const foreignWrite = await request(`/v1/guest/agents/${guestB.agentId}/messages`, {
    method: 'POST',
    body: { message: 'Steal', conversationId },
    guestToken: guestB.token,
    ip: freshIp(),
  });
  assert.equal(foreignWrite.status, 404);
  assert.equal(foreignWrite.body.error, 'CONVERSATION_NOT_FOUND');

  const missingRead = await request(`/v1/guest/conversations/${crypto.randomUUID()}/messages`, {
    guestToken: guestB.token,
    ip: freshIp(),
  });
  assert.equal(missingRead.status, 404);

  const ownRead = await request(`/v1/guest/conversations/${conversationId}/messages`, {
    guestToken: guestA.token,
    ip: freshIp(),
  });
  assert.equal(ownRead.status, 200);
  assert.equal(ownRead.body.conversationId, conversationId);
  const afterMessages = (await q('SELECT COUNT(*)::int AS n FROM conversation_messages WHERE conversation_id = $1', [conversationId]))[0].n;
  assert.equal(afterMessages, beforeMessages);
});

test('usage exhaustion returns 409 before creating a conversation or calling Groq', async () => {
  const guest = await createGuest(freshIp());
  const session = (await q('SELECT * FROM guest_sessions WHERE token_hash = $1', [service.hashGuestToken(guest.token)]))[0];
  const tenant = (await q('SELECT business_id FROM guest_tenants WHERE id = $1', [session.tenant_id]))[0];
  await q('UPDATE guest_usage_counters SET message_count = 50, agent_execution_count = 50 WHERE session_id = $1', [session.id]);
  const before = await count('conversations', 'business_id', tenant.business_id);
  groqCalls = 0;

  const res = await request(`/v1/guest/agents/${guest.agentId}/messages`, {
    method: 'POST',
    body: { message: 'Hello' },
    guestToken: guest.token,
    ip: freshIp(),
  });
  assert.equal(res.status, 409);
  assert.equal(res.body.error, 'GUEST_LIMIT_REACHED');
  assert.equal(groqCalls, 0);
  assert.equal(await count('conversations', 'business_id', tenant.business_id), before);
});

test('guest rate limiter configurations and live limits reject excess traffic', async () => {
  const configs = service.guestRateLimitConfigs;
  assert.equal(configs.create.limit, 5);
  assert.equal(configs.ip.limit, 30);
  assert.equal(configs.sessionValidate.limit, 60);
  assert.equal(configs.sessionChat.limit, 10);
  assert.equal(configs.sessionRevoke.limit, 10);

  const createIp = freshIp();
  const statuses = [];
  for (let index = 0; index < 6; index += 1) {
    const res = await request('/v1/guest/sessions', { method: 'POST', body: {}, ip: createIp });
    statuses.push(res.status);
    if (index === 5) assert.equal(res.body.error, 'RATE_LIMITED');
  }
  assert.deepEqual(statuses, [201, 201, 201, 201, 201, 429]);

  const guest = await createGuest(freshIp());
  const chatStatuses = [];
  for (let index = 0; index < 11; index += 1) {
    const res = await request(`/v1/guest/agents/${guest.agentId}/messages`, {
      method: 'POST',
      body: { message: 'Hello' },
      guestToken: guest.token,
      ip: freshIp(),
    });
    chatStatuses.push(res.status);
    if (index === 10) assert.equal(res.body.error, 'RATE_LIMITED');
  }
  assert.deepEqual(chatStatuses, [200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 429]);
});

test('nested client-supplied identity fields are rejected before creation', async () => {
  const before = (await q('SELECT COUNT(*)::int AS n FROM guest_tenants'))[0].n;
  const res = await request('/v1/guest/sessions', {
    method: 'POST',
    body: { context: { nested: { businessId: crypto.randomUUID() } } },
    ip: freshIp(),
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'INVALID_GUEST_FIELD');
  assert.equal((await q('SELECT COUNT(*)::int AS n FROM guest_tenants'))[0].n, before);
});

test('session rate limiters key from the token hash before authentication', () => {
  const token = crypto.randomBytes(32).toString('base64url');
  const req = { headers: { authorization: `Guest ${token}` }, ip: freshIp() };
  service.prepareGuestRateLimitKey(req, {}, (error) => assert.equal(error, undefined));
  assert.equal(req.guestRateLimitKey, service.hashGuestToken(token));
  assert.equal(service.guestRateLimitConfigs.sessionValidate.keyGenerator(req), req.guestRateLimitKey);

  const bearerReq = { headers: { authorization: 'Bearer not-a-guest-token' }, ip: '10.99.0.1' };
  service.prepareGuestRateLimitKey(bearerReq, {}, () => {});
  assert.notEqual(bearerReq.guestRateLimitKey, service.hashGuestToken('not-a-guest-token'));
});

test('guest credentials cannot access registered-only and billing/admin surfaces', async () => {
  const guest = await createGuest(freshIp());
  for (const path of [
    '/v1/agents',
    '/v1/business/channels',
    '/v1/billing/subscription',
    '/v1/identity/banks',
    '/v1/admin/overview',
    '/v1/orders',
    '/v1/commercial/actions',
  ]) {
    const res = await request(path, { guestToken: guest.token, ip: freshIp() });
    assert.equal(res.status, 401, `${path}: ${JSON.stringify(res.body)}`);
  }
});

test('cleanup selection excludes active guest data and deletes only verified expired guest data', async () => {
  const active = await db.createGuestWorkspace({ tokenHash: service.hashGuestToken(crypto.randomBytes(32).toString('base64url')) });
  const activeCandidates = await db.findGuestCleanupCandidates();
  assert.equal(activeCandidates.some((row) => row.tenant_id === active.tenantId || row.session_id === active.sessionId), false);

  const expired = await db.createGuestWorkspace({ tokenHash: service.hashGuestToken(crypto.randomBytes(32).toString('base64url')) });
  await q(`
    UPDATE guest_tenants
    SET created_at = CURRENT_TIMESTAMP - INTERVAL '2 hours',
        expires_at = CURRENT_TIMESTAMP - INTERVAL '1 hour'
    WHERE id = $1
  `, [expired.tenantId]);
  await q(`UPDATE guest_sessions SET revoked_at = CURRENT_TIMESTAMP - INTERVAL '1 hour', revoked_reason = 'expired' WHERE id = $1`, [expired.sessionId]);
  const candidates = await db.findGuestCleanupCandidates();
  assert.ok(candidates.some((row) => row.tenant_id === expired.tenantId));

  const result = await db.deleteVerifiedGuestBusiness(expired.tenantId);
  assert.equal(result.deleted, true);
  assert.equal(await count('guest_tenants', 'id', expired.tenantId), 0);
  assert.equal(await count('guest_sessions', 'id', expired.sessionId), 0);
  assert.equal(await count('businesses', 'id', expired.businessId), 0);
  assert.equal(await count('guest_tenants', 'id', active.tenantId), 1);
  assert.equal(await count('businesses', 'id', active.businessId), 1);
});
