import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { fileURLToPath } from 'node:url';
import { setupTestDb, cleanupTestDb } from './helpers/test-db.js';

process.env.NODE_ENV = 'test';

const testPool = await setupTestDb();
const db = await import('../db-pg.js');
const __dirname = path.dirname(fileURLToPath(import.meta.url));

after(async () => {
  await cleanupTestDb(testPool);
});

const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
const future = (ms) => new Date(Date.now() + ms);
const past = (ms) => new Date(Date.now() - ms);
const q = async (sql, params = []) => (await testPool.query(sql, params)).rows;
const createWorkspace = (overrides = {}) => db.createGuestWorkspace({
  tokenHash: hash(crypto.randomUUID()),
  ...overrides,
});
const count = async (table, column, value) => {
  const rows = await q(`SELECT COUNT(*)::int AS n FROM ${table} WHERE ${column} = $1`, [value]);
  return rows[0].n;
};

test('fresh schema and all migrations create guest tables and indexes', async () => {
  const tables = await q(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'touchpoint_test'
       AND table_name = ANY($1)`,
    [['guest_tenants', 'guest_sessions', 'guest_usage_counters']]
  );
  assert.equal(tables.length, 3);

  const indexes = await q(
    `SELECT indexname FROM pg_indexes
     WHERE schemaname = 'touchpoint_test'
       AND indexname = ANY($1)`,
    [
      [
        'idx_guest_tenants_expiry',
        'idx_guest_tenants_converted',
        'idx_guest_sessions_expiry',
        'idx_guest_sessions_revoked',
      ],
    ]
  );
  assert.equal(indexes.length, 4);
});

test('upgrade path applies only migration 017 and leaves registered rows unchanged', async () => {
  const upgradeSchema = 'touchpoint_upgrade_test';
  const upgradePool = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    options: `-c search_path=${upgradeSchema}`,
  });
  try {
    await upgradePool.query(`DROP SCHEMA IF EXISTS ${upgradeSchema} CASCADE; CREATE SCHEMA ${upgradeSchema};`);
    const schemaPath = path.join(__dirname, '..', 'schema-pg.sql');
    const schema = fs.readFileSync(schemaPath, 'utf8')
      .replace(/^\s*CREATE\s+EXTENSION\s+IF\s+NOT\s+EXISTS\s+"uuid-ossp";\s*$/gim, '')
      .replace(/table_schema = 'public'/g, `table_schema = '${upgradeSchema}'`);
    await upgradePool.query(schema);
    await upgradePool.query('DROP TABLE IF EXISTS guest_usage_counters, guest_sessions, guest_tenants CASCADE');
    await upgradePool.query(`
      CREATE TABLE IF NOT EXISTS _schema_migrations (
        id SERIAL PRIMARY KEY,
        filename TEXT NOT NULL UNIQUE,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    const prior = [
      '012-email-outbox.sql',
      '013-email-events.sql',
      '014-email-suppressions.sql',
      '015-email-jobs.sql',
      '016-email-schema-compatibility.sql',
    ];
    for (const filename of prior) {
      await upgradePool.query('INSERT INTO _schema_migrations (filename) VALUES ($1)', [filename]);
    }

    const businessId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    const email = `upgrade-${crypto.randomUUID()}@example.test`;
    await upgradePool.query('INSERT INTO businesses (id, name, slug) VALUES ($1, $2, $3)', [businessId, 'Registered Upgrade', `registered-${businessId.slice(0, 8)}`]);
    await upgradePool.query(
      'INSERT INTO users (id, business_id, email, password_hash, name, role) VALUES ($1, $2, $3, $4, $5, $6)',
      [userId, businessId, email, 'not-a-real-hash', 'Upgrade Owner', 'owner']
    );
    await upgradePool.query(
      'INSERT INTO sessions (id, user_id, business_id, expires_at) VALUES ($1, $2, $3, $4)',
      [sessionId, userId, businessId, future(3600000)]
    );
    const before = await upgradePool.query(
      'SELECT id, name, slug FROM businesses WHERE id = $1',
      [businessId]
    );

    const migrationPath = path.join(__dirname, '..', 'migrations', '017-guest-mode.sql');
    await upgradePool.query(fs.readFileSync(migrationPath, 'utf8'));
    await upgradePool.query('INSERT INTO _schema_migrations (filename) VALUES ($1)', ['017-guest-mode.sql']);

    const tables = await upgradePool.query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = $1 AND table_name = ANY($2)`,
      [upgradeSchema, ['guest_tenants', 'guest_sessions', 'guest_usage_counters']]
    );
    assert.equal(tables.rows.length, 3);
    const recorded = await upgradePool.query('SELECT filename FROM _schema_migrations ORDER BY id');
    assert.deepEqual(recorded.rows.map((row) => row.filename), [...prior, '017-guest-mode.sql']);
    const after = await upgradePool.query(
      'SELECT id, name, slug FROM businesses WHERE id = $1',
      [businessId]
    );
    assert.deepEqual(after.rows, before.rows);
  } finally {
    await upgradePool.query(`DROP SCHEMA IF EXISTS ${upgradeSchema} CASCADE`);
    await upgradePool.end();
  }
});

test('creation transaction rolls back every row on duplicate token hash', async () => {
  const first = await createWorkspace();
  const businessId = crypto.randomUUID();
  const tenantId = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  const agentId = crypto.randomUUID();
  await assert.rejects(() => createWorkspace({
    businessId,
    tenantId,
    sessionId,
    agentId,
    slug: `rollback-${crypto.randomUUID()}`,
    tokenHash: first.tokenHash,
  }));
  assert.equal(await count('businesses', 'id', businessId), 0);
  assert.equal(await count('subscriptions', 'business_id', businessId), 0);
  assert.equal(await count('agents', 'id', agentId), 0);
  assert.equal(await count('guest_tenants', 'id', tenantId), 0);
  assert.equal(await count('guest_sessions', 'id', sessionId), 0);
  assert.equal(await count('guest_usage_counters', 'session_id', sessionId), 0);
});

test('global active tenant cap holds under concurrent creation attempts', async () => {
  const active = await q(`
    SELECT COUNT(*)::int AS n
    FROM guest_tenants gt
    JOIN guest_sessions gs ON gs.tenant_id = gt.id
    WHERE gt.status = 'active' AND gt.expires_at > CURRENT_TIMESTAMP
      AND gs.revoked_at IS NULL AND gs.absolute_expires_at > CURRENT_TIMESTAMP
      AND gs.idle_expires_at > CURRENT_TIMESTAMP
  `);
  const cap = active[0].n + 1;
  const results = await Promise.allSettled([
    createWorkspace({ maxActiveTenants: cap }),
    createWorkspace({ maxActiveTenants: cap }),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  const rejected = results.filter((result) => result.status === 'rejected');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.code, db.GUEST_SESSION_LIMIT_CODE);
});

test('constraints reject duplicate hashes, invalid FKs, inverted expiries, and pending_cleanup', async () => {
  const workspace = await createWorkspace();
  const extraBusinessId = crypto.randomUUID();
  await q('INSERT INTO businesses (id, name, slug) VALUES ($1, $2, $3)', [extraBusinessId, 'Constraint Business', `constraint-${extraBusinessId.slice(0, 8)}`]);

  await assert.rejects(() => q(
    'INSERT INTO guest_tenants (id, business_id, name, expires_at) VALUES ($1, $2, $3, $4)',
    [crypto.randomUUID(), workspace.businessId, 'Duplicate business', future(3600000)]
  ));
  await assert.rejects(() => q(
    'INSERT INTO guest_tenants (id, business_id, name, expires_at) VALUES ($1, $2, $3, $4)',
    [crypto.randomUUID(), crypto.randomUUID(), 'Missing business', future(3600000)]
  ));
  await assert.rejects(() => q(
    `INSERT INTO guest_tenants (id, business_id, name, created_at, expires_at)
     VALUES ($1, $2, $3, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP - INTERVAL '1 hour')`,
    [crypto.randomUUID(), extraBusinessId, 'Inverted tenant expiry']
  ));
  await assert.rejects(() => q(
    'UPDATE guest_sessions SET idle_expires_at = absolute_expires_at + INTERVAL \'1 hour\' WHERE id = $1',
    [workspace.sessionId]
  ));
  await assert.rejects(() => q(
    'UPDATE guest_tenants SET status = $1 WHERE id = $2',
    ['pending_cleanup', workspace.tenantId]
  ));

  const duplicateTenantId = crypto.randomUUID();
  await q(
    'INSERT INTO guest_tenants (id, business_id, name, expires_at) VALUES ($1, $2, $3, $4)',
    [duplicateTenantId, extraBusinessId, 'Duplicate token tenant', future(3600000)]
  );
  await assert.rejects(() => q(`
    INSERT INTO guest_sessions (
      id, tenant_id, token_hash, absolute_expires_at, idle_expires_at
    ) VALUES ($1, $2, $3, $4, $5)
  `, [crypto.randomUUID(), duplicateTenantId, workspace.tokenHash, future(3600000), future(600000)]));
});

test('session helpers find active sessions, slide idle expiry, and fail closed after revoke or tenant expiry', async () => {
  const workspace = await createWorkspace();
  const active = await db.findGuestSessionByTokenHash(workspace.tokenHash);
  assert.equal(active.id, workspace.sessionId);
  assert.equal(active.business_id, workspace.businessId);
  assert.equal((await db.findGuestSession(workspace.sessionId)).id, workspace.sessionId);
  const touched = await db.touchGuestSession(workspace.sessionId, { idleTtlSeconds: 60 });
  assert.ok(touched.idle_expires_at > new Date());
  assert.equal(await db.revokeGuestSession(workspace.sessionId, 'user'), true);
  assert.equal(await db.revokeGuestSession(workspace.sessionId, 'user'), false);
  assert.equal(await db.findGuestSessionByTokenHash(workspace.tokenHash), null);
  assert.equal((await db.getGuestSessionByTokenHash(workspace.tokenHash)).revoked_reason, 'user');

  const expiredTenant = await createWorkspace();
  await q(`
    UPDATE guest_tenants
    SET created_at = CURRENT_TIMESTAMP - INTERVAL '2 days',
        expires_at = CURRENT_TIMESTAMP - INTERVAL '1 day'
    WHERE id = $1
  `, [expiredTenant.tenantId]);
  assert.equal(await db.findGuestSessionByTokenHash(expiredTenant.tokenHash), null);
  assert.equal(await db.markGuestTenantExpired(expiredTenant.tenantId) !== null, true);
});

test('usage counter increments are checked and locked', async () => {
  const workspace = await createWorkspace();
  assert.equal((await db.getGuestUsageCounter(workspace.sessionId)).message_count, 0);
  const first = await db.incrementGuestUsageCounter({
    sessionId: workspace.sessionId,
    messages: 2,
    agentExecutions: 1,
    storageBytes: 100,
  });
  assert.equal(first.message_count, 2);
  assert.equal(first.agent_execution_count, 1);
  assert.equal(first.estimated_storage_bytes, 100);

  await assert.rejects(() => db.incrementGuestUsageCounter({
    sessionId: workspace.sessionId,
    messages: 2,
    maxMessages: 2,
  }), (error) => error.code === db.GUEST_USAGE_LIMIT_CODE);
  assert.equal((await db.getGuestUsageCounter(workspace.sessionId)).message_count, 2);

  const parallel = await Promise.allSettled([
    db.incrementGuestUsageCounter({ sessionId: workspace.sessionId, messages: 3, maxMessages: 5 }),
    db.incrementGuestUsageCounter({ sessionId: workspace.sessionId, messages: 3, maxMessages: 5 }),
  ]);
  assert.equal(parallel.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(parallel.filter((result) => result.status === 'rejected').length, 1);
  assert.equal((await db.getGuestUsageCounter(workspace.sessionId)).message_count, 5);
});

test('deleting a guest tenant leaves its business; verified business deletion cascades child rows', async () => {
  const tenantOnly = await createWorkspace();
  const conversation = await db.createGuestConversation({
    tenantId: tenantOnly.tenantId,
    agentId: tenantOnly.agentId,
    customerName: 'Tenant-only guest',
  });
  assert.equal(conversation.business_id, tenantOnly.businessId);
  assert.equal(await db.deleteGuestTenant(tenantOnly.tenantId), true);
  assert.equal(await count('businesses', 'id', tenantOnly.businessId), 1);
  assert.equal(await count('guest_sessions', 'tenant_id', tenantOnly.tenantId), 0);
  assert.equal(await count('guest_usage_counters', 'session_id', tenantOnly.sessionId), 0);
  assert.equal(await count('agents', 'business_id', tenantOnly.businessId), 1);
  assert.equal(await count('conversations', 'business_id', tenantOnly.businessId), 1);

  const workspace = await createWorkspace();
  await db.createGuestConversation({
    tenantId: workspace.tenantId,
    agentId: workspace.agentId,
    customerName: 'Deleted guest',
  });
  const result = await db.deleteVerifiedGuestBusiness(workspace.tenantId);
  assert.equal(result.deleted, true);
  assert.equal(await count('businesses', 'id', workspace.businessId), 0);
  assert.equal(await count('guest_tenants', 'id', workspace.tenantId), 0);
  assert.equal(await count('guest_sessions', 'id', workspace.sessionId), 0);
  assert.equal(await count('guest_usage_counters', 'session_id', workspace.sessionId), 0);
  assert.equal(await count('subscriptions', 'business_id', workspace.businessId), 0);
  assert.equal(await count('agents', 'id', workspace.agentId), 0);
});

test('registered businesses are never selected or deleted by guest cleanup helpers', async () => {
  const registered = await db.createBusiness('Protected Registered', `protected-${crypto.randomUUID()}`);
  const userId = crypto.randomUUID();
  const email = `protected-${crypto.randomUUID()}@example.test`;
  await q(
    'INSERT INTO users (id, business_id, email, password_hash, name, role) VALUES ($1, $2, $3, $4, $5, $6)',
    [userId, registered.id, email, 'not-a-real-hash', 'Protected Owner', 'owner']
  );
  await db.createSession({ id: crypto.randomUUID(), userId, businessId: registered.id, ttlSeconds: 3600 });

  const tenantId = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  await q(`
    INSERT INTO guest_tenants (
      id, business_id, name, status, created_at, last_activity_at, expires_at
    ) VALUES (
      $1, $2, $3, 'expired',
      CURRENT_TIMESTAMP - INTERVAL '2 days',
      CURRENT_TIMESTAMP - INTERVAL '2 days',
      CURRENT_TIMESTAMP - INTERVAL '1 day'
    )
  `, [tenantId, registered.id, 'Fake guest tenant']);
  await q(`
    INSERT INTO guest_sessions (
      id, tenant_id, token_hash, created_at, last_seen_at,
      absolute_expires_at, idle_expires_at, revoked_at, revoked_reason
    ) VALUES (
      $1, $2, $3,
      CURRENT_TIMESTAMP - INTERVAL '2 days',
      CURRENT_TIMESTAMP - INTERVAL '2 days',
      CURRENT_TIMESTAMP - INTERVAL '1 day',
      CURRENT_TIMESTAMP - INTERVAL '1 day',
      CURRENT_TIMESTAMP - INTERVAL '1 day',
      'expired'
    )
  `, [sessionId, tenantId, hash(crypto.randomUUID())]);
  await q('INSERT INTO guest_usage_counters (session_id) VALUES ($1)', [sessionId]);

  const candidates = await db.findGuestCleanupCandidates({ before: future(3600000) });
  assert.equal(candidates.some((row) => row.tenant_id === tenantId), false);
  await assert.rejects(() => db.deleteVerifiedGuestBusiness(tenantId), (error) => (
    error.code === db.GUEST_BUSINESS_REGISTERED_CODE
  ));
  assert.equal(await count('businesses', 'id', registered.id), 1);
  assert.equal(await count('users', 'id', userId), 1);
  assert.equal(await count('guest_tenants', 'id', tenantId), 1);
  assert.equal(await count('guest_sessions', 'id', sessionId), 1);
});

test('guest wrappers stay inside the resolved tenant', async () => {
  const first = await createWorkspace();
  const second = await createWorkspace();
  assert.ok(await db.getGuestAgent(first.tenantId, first.agentId));
  assert.equal(await db.getGuestAgent(first.tenantId, second.agentId), null);

  const conversation = await db.createGuestConversation({
    tenantId: first.tenantId,
    agentId: first.agentId,
    customerName: 'Wrapped guest',
  });
  assert.equal(conversation.business_id, first.businessId);
  assert.equal((await db.getGuestConversation(first.tenantId, conversation.id)).id, conversation.id);
  assert.equal(await db.getGuestConversation(second.tenantId, conversation.id), null);
});
