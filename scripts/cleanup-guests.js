import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from '../db-pg.js';

export const GUEST_CLEANUP_RETRY_DELAYS_MS = Object.freeze([30_000, 120_000, 600_000]);
export const GUEST_CLEANUP_GRACE_MS = 15 * 60 * 1000;

const SWEEP_LOCK_KEY = 0x47455354;
const DEFAULT_BATCH_SIZE = 500;

const defaultLogger = (level, event, fields) => {
  const line = JSON.stringify({ timestamp: new Date().toISOString(), level, event, ...fields });
  if (level === 'error') process.stderr.write(`${line}\n`);
  else process.stdout.write(`${line}\n`);
};

const defaultNotify = async (payload) => {
  defaultLogger('error', 'guest_cleanup_notification', {
    batch_id: payload.batchId,
    channel: 'render_cron_job_failure',
    operator_notification_required: true,
    retry_count: payload.attempts,
    error_class: payload.errorClass,
  });
};

export function businessIdHash(businessId) {
  if (!businessId) return null;
  return crypto.createHash('sha256').update(String(businessId)).digest('hex').slice(0, 16);
}

export async function revokeAllGuestSessions({
  reason = 'operator',
  dbPool = pool,
  logger = defaultLogger,
} = {}) {
  if (!['operator', 'abuse', 'user', 'converted', 'expired'].includes(reason)) {
    throw new Error(`Invalid guest revocation reason: ${reason}`);
  }
  const batchId = crypto.randomUUID();
  const res = await dbPool.query(`
    UPDATE guest_sessions gs
    SET revoked_at = CURRENT_TIMESTAMP, revoked_reason = $1
    FROM guest_tenants gt
    WHERE gs.tenant_id = gt.id
      AND gt.status <> 'converted'
      AND gs.revoked_at IS NULL
  `, [reason]);
  logger('info', 'guest_bulk_revoke', {
    batch_id: batchId,
    guest_revoked_total: res.rowCount,
    reason,
  });
  return { batchId, revoked: res.rowCount, reason };
}

async function collectMetrics(dbPool, cutoff) {
  const res = await dbPool.query(`
    SELECT
      (SELECT COUNT(*)::int FROM guest_sessions gs
        JOIN guest_tenants gt ON gt.id = gs.tenant_id
        WHERE gt.status = 'active' AND gs.revoked_at IS NULL
          AND gs.absolute_expires_at > CURRENT_TIMESTAMP
          AND gs.idle_expires_at > CURRENT_TIMESTAMP
          AND gt.expires_at > CURRENT_TIMESTAMP) AS guest_active_sessions,
      (SELECT COUNT(*)::int FROM guest_sessions gs
        JOIN guest_tenants gt ON gt.id = gs.tenant_id
        WHERE gt.status <> 'converted'
          AND (
            gt.expires_at < $1 OR gs.absolute_expires_at < $1
            OR gs.idle_expires_at < $1 OR gs.revoked_at < $1
            OR (gt.status IN ('expired', 'revoked') AND gt.last_activity_at < $1)
          )) AS guest_expired_uncleaned,
      (SELECT COUNT(*)::int FROM guest_sessions WHERE revoked_at IS NOT NULL) AS guest_revoked_total,
      (SELECT COUNT(*)::int FROM guest_sessions WHERE created_at >= CURRENT_TIMESTAMP - INTERVAL '1 hour') AS guest_creation_rate,
      (SELECT COALESCE(MAX(EXTRACT(EPOCH FROM (
        CURRENT_TIMESTAMP - LEAST(
          gt.expires_at,
          gs.absolute_expires_at,
          gs.idle_expires_at,
          COALESCE(gs.revoked_at, CURRENT_TIMESTAMP)
        )
      ))), 0)::int FROM guest_sessions gs
        JOIN guest_tenants gt ON gt.id = gs.tenant_id
        WHERE gt.status <> 'converted'
          AND (
            gt.expires_at < $1 OR gs.absolute_expires_at < $1
            OR gs.idle_expires_at < $1 OR gs.revoked_at < $1
            OR (gt.status IN ('expired', 'revoked') AND gt.last_activity_at < $1)
          )) AS guest_cleanup_oldest_pending_age_seconds
  `, [cutoff]);
  return res.rows[0] || {};
}

async function cleanupTenant({ candidate, dbPool, beforeDelete }) {
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [`guest-cleanup:${candidate.tenant_id}`]);
    const tenantRes = await client.query(`
      SELECT id, business_id, status FROM guest_tenants WHERE id = $1 FOR UPDATE
    `, [candidate.tenant_id]);
    const tenant = tenantRes.rows[0];
    if (!tenant) {
      await client.query('COMMIT');
      return { deleted: false, reason: 'tenant_gone', tenantId: candidate.tenant_id };
    }
    if (tenant.status === 'converted') {
      await client.query('COMMIT');
      return { deleted: false, reason: 'converted', tenantId: candidate.tenant_id };
    }
    if (tenant.status === 'deleted') {
      await client.query('COMMIT');
      return { deleted: false, reason: 'already_deleted', tenantId: candidate.tenant_id };
    }
    if (tenant.business_id !== candidate.business_id) {
      throw Object.assign(new Error('Guest tenant business association changed'), {
        code: 'GUEST_TENANT_ASSOCIATION_MISMATCH',
      });
    }
    const registeredRes = await client.query(`
      SELECT
        EXISTS (SELECT 1 FROM users u WHERE u.business_id = $1) AS has_users,
        EXISTS (SELECT 1 FROM sessions s WHERE s.business_id = $1) AS has_sessions
    `, [tenant.business_id]);
    if (registeredRes.rows[0].has_users || registeredRes.rows[0].has_sessions) {
      throw Object.assign(new Error('Guest business is referenced by registered users or sessions'), {
        code: 'GUEST_BUSINESS_REGISTERED',
      });
    }
    if (beforeDelete) await beforeDelete({ tenantId: candidate.tenant_id, businessId: tenant.business_id });

    await client.query('DELETE FROM guest_sessions WHERE tenant_id = $1', [candidate.tenant_id]);
    const deletedRes = await client.query(`
      DELETE FROM businesses
      WHERE id = $1
        AND NOT EXISTS (SELECT 1 FROM users u WHERE u.business_id = $1)
        AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.business_id = $1)
    `, [tenant.business_id]);
    if (deletedRes.rowCount !== 1) {
      throw Object.assign(new Error('Guest business deletion did not affect exactly one row'), {
        code: 'GUEST_BUSINESS_DELETE_MISMATCH',
      });
    }
    const remainingRes = await client.query(`
      SELECT
        (SELECT COUNT(*)::int FROM guest_tenants WHERE id = $1) AS tenants,
        (SELECT COUNT(*)::int FROM guest_sessions WHERE tenant_id = $1) AS sessions,
        (SELECT COUNT(*)::int FROM businesses WHERE id = $2) AS businesses
    `, [candidate.tenant_id, tenant.business_id]);
    const remaining = remainingRes.rows[0];
    if (remaining.tenants !== 0 || remaining.sessions !== 0 || remaining.businesses !== 0) {
      throw Object.assign(new Error('Guest cleanup cascade verification failed'), {
        code: 'GUEST_CLEANUP_VERIFICATION_FAILED',
      });
    }
    await client.query('COMMIT');
    return { deleted: true, tenantId: candidate.tenant_id, businessId: tenant.business_id };
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {}
    throw error;
  } finally {
    client.release();
  }
}

async function runSweepOnce({
  batchId,
  attempt,
  cutoff,
  batchSize,
  dbPool,
  logger,
  beforeDelete,
  onSweepLockAttempt,
}) {
  const lockClient = await dbPool.connect();
  let lockHeld = false;
  try {
    const lockRes = await lockClient.query('SELECT pg_try_advisory_lock($1) AS acquired', [SWEEP_LOCK_KEY]);
    const acquired = Boolean(lockRes.rows[0] && lockRes.rows[0].acquired);
    if (onSweepLockAttempt) await onSweepLockAttempt({ batchId, attempt, acquired });
    if (!acquired) {
      return {
        skipped: true,
        reason: 'sweep_lock_busy',
        batchId,
        attempt,
        deleted: [],
        errors: [],
        integrityFailures: [],
        metrics: await collectMetrics(dbPool, cutoff),
      };
    }
    lockHeld = true;

    await lockClient.query('BEGIN');
    await lockClient.query('SELECT pg_advisory_xact_lock($1)', [SWEEP_LOCK_KEY]);
    const candidatesRes = await lockClient.query(`
      SELECT gt.id AS tenant_id, gt.business_id, gs.id AS session_id, gt.expires_at
      FROM guest_tenants gt
      JOIN guest_sessions gs ON gs.tenant_id = gt.id
      WHERE gt.status <> 'converted'
        AND NOT EXISTS (SELECT 1 FROM users u WHERE u.business_id = gt.business_id)
        AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.business_id = gt.business_id)
        AND (
          gt.expires_at < $1
          OR gs.absolute_expires_at < $1
          OR gs.idle_expires_at < $1
          OR gs.revoked_at < $1
          OR (gt.status IN ('expired', 'revoked') AND gt.last_activity_at < $1)
        )
      ORDER BY gt.expires_at ASC
      LIMIT $2
      FOR UPDATE OF gt SKIP LOCKED
    `, [cutoff, batchSize]);
    const orphanRes = await lockClient.query(`
      DELETE FROM guest_sessions gs
      WHERE NOT EXISTS (SELECT 1 FROM guest_tenants gt WHERE gt.id = gs.tenant_id)
      RETURNING id, tenant_id
    `);
    const metrics = await collectMetrics(lockClient, cutoff);
    await lockClient.query('COMMIT');

    const candidates = candidatesRes.rows;
    const deleted = [];
    const skipped = [];
    const errors = [];
    for (const candidate of candidates) {
      try {
        const result = await cleanupTenant({ candidate, dbPool, beforeDelete });
        if (result.deleted) deleted.push(result);
        else skipped.push(result);
      } catch (error) {
        errors.push({
          tenantId: candidate.tenant_id,
          businessIdHash: businessIdHash(candidate.business_id),
          errorClass: error.code || error.name || 'Error',
          message: String(error.message || error).slice(0, 300),
        });
        logger('error', 'guest_cleanup_failure', {
          batch_id: batchId,
          attempt,
          tenant_id: candidate.tenant_id,
          business_id_hash: businessIdHash(candidate.business_id),
          error_class: error.code || error.name || 'Error',
          message: String(error.message || error).slice(0, 300),
        });
      }
    }
    const integrityFailures = orphanRes.rows.map((row) => ({
      sessionId: row.id,
      tenantId: row.tenant_id,
      errorClass: 'GUEST_ORPHAN_SESSION',
    }));
    return {
      skipped: false,
      batchId,
      attempt,
      candidates,
      deleted,
      skippedTenants: skipped,
      errors,
      integrityFailures,
      metrics,
    };
  } catch (error) {
    try {
      await lockClient.query('ROLLBACK');
    } catch {}
    throw error;
  } finally {
    if (lockHeld) {
      try {
        await lockClient.query('SELECT pg_advisory_unlock($1)', [SWEEP_LOCK_KEY]);
      } catch {}
    }
    lockClient.release();
  }
}

export async function runGuestCleanup({
  graceMs = GUEST_CLEANUP_GRACE_MS,
  batchSize = DEFAULT_BATCH_SIZE,
  now = new Date(),
  retryDelaysMs = GUEST_CLEANUP_RETRY_DELAYS_MS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  logger = defaultLogger,
  notify = defaultNotify,
  dbPool = pool,
  beforeDelete = null,
  onSweepLockAttempt = null,
} = {}) {
  if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error('batchSize must be a positive integer');
  if (!Number.isInteger(graceMs) || graceMs < 0) throw new Error('graceMs must be a non-negative integer');

  const batchId = crypto.randomUUID();
  const cutoff = new Date(now.getTime() - graceMs);
  const attemptsLimit = retryDelaysMs.length + 1;
  let lastResult = null;
  let delays = [];

  for (let attempt = 1; attempt <= attemptsLimit; attempt += 1) {
    try {
      const result = await runSweepOnce({ batchId, attempt, cutoff, batchSize, dbPool, logger, beforeDelete, onSweepLockAttempt });
      lastResult = result;
      if (result.skipped) {
        logger('info', 'guest_cleanup_skipped', {
          batch_id: batchId,
          attempt,
          reason: result.reason,
          guest_cleanup_oldest_pending_age_seconds: result.metrics.guest_cleanup_oldest_pending_age_seconds || 0,
        });
        return { ok: true, ...result, attempts: attempt, delays };
      }
      const failureCount = result.errors.length + result.integrityFailures.length;
      if (failureCount === 0) {
        logger('info', 'guest_cleanup_success', {
          batch_id: batchId,
          attempt,
          tenant_count: result.candidates.length,
          guest_cleanup_success_total: result.deleted.length,
          guest_cleanup_failure_total: 0,
          guest_cleanup_oldest_pending_age_seconds: result.metrics.guest_cleanup_oldest_pending_age_seconds || 0,
          guest_active_sessions: result.metrics.guest_active_sessions || 0,
          guest_expired_uncleaned: result.metrics.guest_expired_uncleaned || 0,
          guest_creation_rate: result.metrics.guest_creation_rate || 0,
          guest_revoked_total: result.metrics.guest_revoked_total || 0,
        });
        for (const failure of result.integrityFailures) {
          logger('error', 'guest_cleanup_failure', {
            batch_id: batchId,
            attempt,
            error_class: failure.errorClass,
            session_id: failure.sessionId,
            tenant_id: failure.tenantId,
          });
        }
        if (result.integrityFailures.length > 0) {
          await notify({
            batchId,
            attempts: attempt,
            errorClass: result.integrityFailures[0].errorClass,
            oldestPendingAge: result.metrics.guest_cleanup_oldest_pending_age_seconds || 0,
          });
        }
        return { ok: result.integrityFailures.length === 0, ...result, attempts: attempt, delays };
      }
      logger('error', 'guest_cleanup_failure', {
        batch_id: batchId,
        attempt,
        tenant_count: result.candidates.length,
        guest_cleanup_failure_total: failureCount,
        error_class: result.errors[0]?.errorClass || result.integrityFailures[0]?.errorClass || 'GUEST_CLEANUP_FAILURE',
        guest_cleanup_oldest_pending_age_seconds: result.metrics.guest_cleanup_oldest_pending_age_seconds || 0,
      });
      if (attempt <= retryDelaysMs.length) {
        const delay = retryDelaysMs[attempt - 1];
        delays.push(delay);
        await sleep(delay);
      }
    } catch (error) {
      lastResult = { errors: [{ errorClass: error.code || error.name || 'Error' }], metrics: {} };
      logger('error', 'guest_cleanup_failure', {
        batch_id: batchId,
        attempt,
        tenant_count: 0,
        guest_cleanup_failure_total: 1,
        error_class: error.code || error.name || 'Error',
        message: String(error.message || error).slice(0, 300),
        guest_cleanup_oldest_pending_age_seconds: 0,
      });
      if (attempt <= retryDelaysMs.length) {
        const delay = retryDelaysMs[attempt - 1];
        delays.push(delay);
        await sleep(delay);
      }
    }
  }

  const errorClass = lastResult?.errors?.[0]?.errorClass || 'GUEST_CLEANUP_FAILURE';
  const oldestPendingAge = lastResult?.metrics?.guest_cleanup_oldest_pending_age_seconds || 0;
  await notify({ batchId, attempts: attemptsLimit, errorClass, oldestPendingAge });
  logger('error', 'guest_cleanup_exhausted', {
    batch_id: batchId,
    attempts: attemptsLimit,
    retry_count: attemptsLimit,
    error_class: errorClass,
    tenant_count: lastResult?.candidates?.length || 0,
    guest_cleanup_oldest_pending_age_seconds: oldestPendingAge,
  });
  return {
    ok: false,
    batchId,
    attempts: attemptsLimit,
    delays,
    errorClass,
    ...lastResult,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain && process.argv.includes('--revoke-all')) {
  if (process.env.GUEST_REVOKE_CONFIRM !== '1') {
    defaultLogger('error', 'guest_bulk_revoke_refused', { reason: 'confirmation_required' });
    process.exitCode = 2;
  } else {
    try {
      await revokeAllGuestSessions({ reason: 'operator' });
      process.exitCode = 0;
    } catch (error) {
      defaultLogger('error', 'guest_bulk_revoke_failure', { error_class: error.code || error.name || 'Error' });
      process.exitCode = 1;
    } finally {
      await pool.end();
    }
  }
} else if (isMain) {
  const result = await runGuestCleanup();
  await pool.end();
  process.exitCode = result.ok ? 0 : 1;
}
