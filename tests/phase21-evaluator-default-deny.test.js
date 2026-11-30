import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { setupTestDb, cleanupTestDb } from './helpers/test-db.js';

const testPool = await setupTestDb();
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret-for-phase21-evaluator-default-deny';
process.env.GROQ_API_KEY = 'gsk_test_dummy';
process.env.PAYSTACK_SECRET_KEY = 'sk_test_dummy';
process.env.GUEST_MODE = 'off';
delete process.env.EVALUATOR_MODE;
delete process.env.EVALUATOR_ALLOWED_ORIGIN;
process.env.TRUST_PROXY = '1';

const { default: app } = await import('../server.js');
const { loadConfig, validateEnvironment } = await import('../config/env.js');

const server = app.listen(0);
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://localhost:${server.address().port}`;

after(async () => {
  server.close();
  await cleanupTestDb(testPool);
});

const q = async (sql, params = []) => (await testPool.query(sql, params)).rows;

const request = async (url, { method = 'GET', body, ip = '198.51.100.77' } = {}) => {
  const headers = { 'x-forwarded-for': ip, origin: 'http://localhost:3000' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(base + url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, body: json };
};

test('evaluator mode is disabled by default and invalid configuration fails closed', () => {
  assert.equal(loadConfig({}).evaluatorMode, 'off');
  assert.equal(loadConfig({ EVALUATOR_MODE: 'on' }).evaluatorMode, 'off');
  assert.equal(loadConfig({ EVALUATOR_MODE: 'canary' }).evaluatorMode, 'off');
  assert.equal(loadConfig({ EVALUATOR_MODE: 'bogus' }).evaluatorMode, 'off');
  assert.equal(validateEnvironment({ EVALUATOR_MODE: 'public' }).includes('EVALUATOR_ALLOWED_ORIGIN is required when EVALUATOR_MODE=public'), true);
  assert.equal(validateEnvironment({ EVALUATOR_MODE: 'public', EVALUATOR_ALLOWED_ORIGIN: 'https://localhost:3000' }).includes('EVALUATOR_ALLOWED_ORIGIN must not be a localhost origin'), true);
  assert.equal(validateEnvironment({ EVALUATOR_MODE: 'public', EVALUATOR_ALLOWED_ORIGIN: 'https://evaluator.example.com', GUEST_MODE: 'internal' }).includes('EVALUATOR_MODE=public must not be combined with GUEST_MODE=internal'), true);
});

test('external evaluator provisioning is denied when evaluator mode is not configured', async () => {
  const before = (await q('SELECT COUNT(*)::int AS n FROM guest_tenants'))[0].n;
  const res = await request('/v1/guest/sessions', { method: 'POST', body: {} });
  assert.equal(res.status, 403);
  assert.equal(res.body.error, 'GUEST_MODE_DISABLED');
  const after = (await q('SELECT COUNT(*)::int AS n FROM guest_tenants'))[0].n;
  assert.equal(after, before);
});

test('internal guest IP boundary is not opened by default evaluator configuration', async () => {
  const res = await request('/v1/guest/sessions', { method: 'POST', body: {}, ip: '10.21.0.5' });
  assert.equal(res.status, 403);
  assert.equal(res.body.error, 'GUEST_MODE_DISABLED');
});
