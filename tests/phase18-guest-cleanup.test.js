import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { setupTestDb, cleanupTestDb } from './helpers/test-db.js';

const execFileAsync = promisify(execFile);
const testPool = await setupTestDb();
const db = await import('../db-pg.js');
const cleanup = await import('../scripts/cleanup-guests.js');
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');

after(async () => {
  await db.pool.end();
  await cleanupTestDb(testPool);
});

const q = async (sql, params = []) => (await testPool.query(sql, params)).rows;
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');

async function expiredWorkspace() {
  const workspace = await db.createGuestWorkspace({ tokenHash: hash(crypto.randomUUID()) });
  await q(`
    UPDATE guest_tenants
    SET created_at = CURRENT_TIMESTAMP - INTERVAL '2 hours',
        expires_at = CURRENT_TIMESTAMP - INTERVAL '1 hour',
        last_activity_at = CURRENT_TIMESTAMP - INTERVAL '1 hour'
    WHERE id = $1
  `, [workspace.tenantId]);
  await q(`
    UPDATE guest_sessions
    SET created_at = CURRENT_TIMESTAMP - INTERVAL '2 hours',
        absolute_expires_at = CURRENT_TIMESTAMP - INTERVAL '1 hour',
        idle_expires_at = CURRENT_TIMESTAMP - INTERVAL '1 hour'
    WHERE id = $1
  `, [workspace.sessionId]);
  return workspace;
}

const silentLogger = () => {};
const failingNotify = async () => {
  throw new Error('notify must be injected in P4 tests');
};

function cleanupOptions(overrides = {}) {
  return {
    graceMs: 0,
    batchSize: 10,
    retryDelaysMs: [],
    logger: silentLogger,
    notify: failingNotify,
    ...overrides,
  };
}

test('real migration runner applies 017 through scripts/apply-migration.js', async () => {
  const schema = 'touchpoint_p4_migration_test';
  const migrationPool = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    options: `-c search_path=${schema}`,
  });
  try {
    await migrationPool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema};`);
    const schemaSql = fs.readFileSync(path.join(root, 'schema-pg.sql'), 'utf8')
      .replace(/^\s*CREATE\s+EXTENSION\s+IF\s+NOT\s+EXISTS\s+"uuid-ossp";\s*$/gim, '')
      .replace(/table_schema = 'public'/g, `table_schema = '${schema}'`);
    await migrationPool.query(schemaSql);
    await migrationPool.query('DROP TABLE IF EXISTS guest_usage_counters, guest_sessions, guest_tenants CASCADE');
    await migrationPool.query(`
      CREATE TABLE IF NOT EXISTS _schema_migrations (
        id SERIAL PRIMARY KEY,
        filename TEXT NOT NULL UNIQUE,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    const priorMigrations = fs.readdirSync(path.join(root, 'migrations'))
      .filter((name) => name.endsWith('.sql') && name !== '017-guest-mode.sql');
    for (const filename of priorMigrations) {
      await migrationPool.query('INSERT INTO _schema_migrations (filename) VALUES ($1)', [filename]);
    }

    const businessId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    await migrationPool.query('INSERT INTO businesses (id, name, slug) VALUES ($1, $2, $3)', [businessId, 'P4 Registered', `p4-registered-${businessId.slice(0, 8)}`]);
    await migrationPool.query(
      'INSERT INTO users (id, business_id, email, password_hash, name, role) VALUES ($1, $2, $3, $4, $5, $6)',
      [userId, businessId, `p4-${crypto.randomUUID()}@example.test`, 'not-a-real-hash', 'P4 Owner', 'owner']
    );
    await migrationPool.query(
      'INSERT INTO sessions (id, user_id, business_id, expires_at) VALUES ($1, $2, $3, CURRENT_TIMESTAMP + INTERVAL \'1 hour\')',
      [sessionId, userId, businessId]
    );

    await execFileAsync(process.execPath, [path.join(root, 'scripts', 'apply-migration.js')], {
      cwd: root,
      env: { ...process.env, PGOPTIONS: `-c search_path=${schema}` },
    });

    const applied = await migrationPool.query('SELECT filename FROM _schema_migrations ORDER BY filename');
    assert.ok(applied.rows.some((row) => row.filename === '017-guest-mode.sql'));
    const tables = await migrationPool.query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = $1 AND table_name = ANY($2)`,
      [schema, ['guest_tenants', 'guest_sessions', 'guest_usage_counters']]
    );
    assert.equal(tables.rows.length, 3);
    const registered = await migrationPool.query(
      'SELECT id, name, slug FROM businesses WHERE id = $1',
      [businessId]
    );
    assert.equal(registered.rows[0].id, businessId);
    const registeredSession = await migrationPool.query(
      'SELECT id FROM sessions WHERE id = $1 AND revoked_at IS NULL',
      [sessionId]
    );
    assert.equal(registeredSession.rows[0].id, sessionId);
  } finally {
    await migrationPool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await migrationPool.end();
  }
});

test('expired tenant is deleted with verified association and full cascade', async () => {
  const workspace = await expiredWorkspace();
  const logs = [];
  const result = await cleanup.runGuestCleanup(cleanupOptions({
    logger: (level, event, fields) => logs.push({ level, event, fields }),
  }));

  assert.equal(result.ok, true);
  assert.equal(result.deleted.length, 1);
  assert.equal(result.deleted[0].tenantId, workspace.tenantId);
  assert.equal((await q('SELECT 1 FROM businesses WHERE id = $1', [workspace.businessId])).length, 0);
  assert.equal((await q('SELECT 1 FROM guest_tenants WHERE id = $1', [workspace.tenantId])).length, 0);
  assert.equal((await q('SELECT 1 FROM guest_sessions WHERE id = $1', [workspace.sessionId])).length, 0);
  assert.equal((await q('SELECT 1 FROM guest_usage_counters WHERE session_id = $1', [workspace.sessionId])).length, 0);
  assert.equal((await q('SELECT 1 FROM agents WHERE id = $1', [workspace.agentId])).length, 0);

  const success = logs.find((entry) => entry.event === 'guest_cleanup_success');
  assert.ok(success);
  assert.equal(success.fields.guest_cleanup_success_total, 1);
  assert.ok(success.fields.guest_cleanup_oldest_pending_age_seconds > 0);
});

test('registered business reference is skipped and left intact', async () => {
  const workspace = await expiredWorkspace();
  const userId = crypto.randomUUID();
  await q(
    'INSERT INTO users (id, business_id, email, password_hash, name, role) VALUES ($1, $2, $3, $4, $5, $6)',
    [userId, workspace.businessId, `p4-protected-${crypto.randomUUID()}@example.test`, 'not-a-real-hash', 'Registered Owner', 'owner']
  );
  const result = await cleanup.runGuestCleanup(cleanupOptions());

  assert.equal(result.ok, true);
  assert.equal(result.deleted.length, 0);
  assert.equal((await q('SELECT 1 FROM businesses WHERE id = $1', [workspace.businessId])).length, 1);
  assert.equal((await q('SELECT 1 FROM guest_tenants WHERE id = $1', [workspace.tenantId])).length, 1);
  assert.equal((await q('SELECT 1 FROM guest_sessions WHERE id = $1', [workspace.sessionId])).length, 1);
});

test('exhausted retries emit structured failure, notify, and preserve rows', async () => {
  const workspace = await expiredWorkspace();
  const logs = [];
  const delays = [];
  let attempts = 0;
  let notifications = 0;
  const result = await cleanup.runGuestCleanup(cleanupOptions({
    retryDelaysMs: [1, 2, 3],
    sleep: async (ms) => { delays.push(ms); },
    logger: (level, event, fields) => logs.push({ level, event, fields }),
    notify: async () => { notifications += 1; },
    beforeDelete: async () => {
      attempts += 1;
      throw new Error('injected cleanup outage');
    },
  }));

  assert.equal(result.ok, false);
  assert.equal(attempts, 4);
  assert.deepEqual(delays, [1, 2, 3]);
  assert.equal(notifications, 1);
  assert.ok(logs.some((entry) => entry.event === 'guest_cleanup_failure'));
  assert.ok(logs.some((entry) => entry.event === 'guest_cleanup_exhausted'));
  assert.equal((await q('SELECT 1 FROM businesses WHERE id = $1', [workspace.businessId])).length, 1);
  assert.equal((await q('SELECT 1 FROM guest_tenants WHERE id = $1', [workspace.tenantId])).length, 1);
  assert.equal((await q('SELECT 1 FROM guest_sessions WHERE id = $1', [workspace.sessionId])).length, 1);
});

test('transient failure succeeds on retry without partial deletion', async () => {
  const workspace = await expiredWorkspace();
  let attempts = 0;
  const result = await cleanup.runGuestCleanup(cleanupOptions({
    retryDelaysMs: [0],
    beforeDelete: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('temporary outage');
    },
  }));

  assert.equal(result.ok, true);
  assert.equal(result.attempts, 2);
  assert.equal(result.deleted.length, 1);
  assert.equal((await q('SELECT 1 FROM businesses WHERE id = $1', [workspace.businessId])).length, 0);
});

test('concurrent sweeps skip duplicate work through advisory locks', async () => {
  const workspace = await expiredWorkspace();
  let started;
  let secondAttempted;
  const startedPromise = new Promise((resolve) => { started = resolve; });
  const secondAttemptPromise = new Promise((resolve) => { secondAttempted = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const options = cleanupOptions({
    retryDelaysMs: [],
    beforeDelete: async () => {
      started();
      await gate;
    },
    onSweepLockAttempt: async ({ acquired }) => {
      if (!acquired) secondAttempted();
    },
  });

  const first = cleanup.runGuestCleanup(options);
  await startedPromise;
  const second = cleanup.runGuestCleanup(options);
  await secondAttemptPromise;
  release();
  const [firstResult, secondResult] = await Promise.all([first, second]);

  assert.equal(firstResult.deleted.length, 1);
  assert.equal(secondResult.skipped, true);
  assert.equal(secondResult.reason, 'sweep_lock_busy');
  assert.equal((await q('SELECT 1 FROM guest_tenants WHERE id = $1', [workspace.tenantId])).length, 0);
});

test('bulk revoke invalidates guest sessions without touching registered sessions', async () => {
  const workspace = await db.createGuestWorkspace({ tokenHash: hash(crypto.randomUUID()) });
  const businessId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  await q('INSERT INTO businesses (id, name, slug) VALUES ($1, $2, $3)', [businessId, 'P4 Registered Revoke', `p4-revoke-${businessId.slice(0, 8)}`]);
  await q(
    'INSERT INTO users (id, business_id, email, password_hash, name, role) VALUES ($1, $2, $3, $4, $5, $6)',
    [userId, businessId, `p4-revoke-${crypto.randomUUID()}@example.test`, 'not-a-real-hash', 'Registered Owner', 'owner']
  );
  await q(
    'INSERT INTO sessions (id, user_id, business_id, expires_at) VALUES ($1, $2, $3, CURRENT_TIMESTAMP + INTERVAL \'1 hour\')',
    [sessionId, userId, businessId]
  );

  const result = await cleanup.revokeAllGuestSessions({ reason: 'operator' });
  assert.ok(result.revoked >= 1);
  const guest = await q('SELECT revoked_at, revoked_reason FROM guest_sessions WHERE id = $1', [workspace.sessionId]);
  assert.ok(guest[0].revoked_at);
  assert.equal(guest[0].revoked_reason, 'operator');
  const registered = await q('SELECT revoked_at FROM sessions WHERE id = $1', [sessionId]);
  assert.equal(registered[0].revoked_at, null);
});
