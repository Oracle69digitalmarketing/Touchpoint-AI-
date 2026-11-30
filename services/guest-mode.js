import crypto from 'node:crypto';
import net from 'node:net';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { config } from '../config/env.js';
import {
  createGuestWorkspace,
  findGuestSessionByTokenHash,
  touchGuestActivity,
  GUEST_SESSION_LIMIT_CODE,
} from '../db-pg.js';

export const GUEST_ABSOLUTE_TTL_MS = 12 * 60 * 60 * 1000;
export const GUEST_IDLE_TTL_MS = 30 * 60 * 1000;
export const GUEST_CLEANUP_GRACE_MS = 15 * 60 * 1000;
export const GUEST_MAX_ACTIVE_TENANTS = 500;
export const GUEST_MAX_MESSAGES = 50;
export const GUEST_MAX_AGENT_EXECUTIONS = 50;
export const GUEST_CAPABILITIES = Object.freeze(['agent.chat', 'session.validate', 'session.revoke']);

const GUEST_FORBIDDEN_FIELDS = new Set([
  'businessid',
  'business_id',
  'tenantid',
  'tenant_id',
  'userid',
  'user_id',
  'ownerid',
  'owner_id',
  'agentid',
  'agent_id',
  'plan',
  'plancode',
  'plan_code',
  'tokenhash',
  'token_hash',
  'clientip',
  'client_ip',
  'clientiphash',
  'client_ip_hash',
  'absoluteexpiresat',
  'absolute_expires_at',
  'idleexpiresat',
  'idle_expires_at',
  'expiresat',
  'expires_at',
  'maxactivetenants',
  'max_active_tenants',
]);

const GUEST_FORBIDDEN_HEADERS = new Set([
  'x-business-id',
  'x-tenant-id',
  'x-user-id',
  'x-owner-id',
  'x-agent-id',
  'x-plan',
  'x-guest-mode',
  'x-guest-business-id',
  'x-guest-tenant-id',
  'x-guest-user-id',
  'x-guest-agent-id',
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LANGUAGE_RE = /^[a-z]{2,8}$/;

export function guestHttpError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.guestCode = code;
  return error;
}

export function hashGuestToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function hashClientIp(clientIp) {
  const value = typeof clientIp === 'string' ? clientIp : '';
  if (!value) return null;
  return crypto.createHmac('sha256', config.jwtSecret).update(value).digest('hex');
}

export function isInternalGuestIp(value) {
  if (typeof value !== 'string') return false;
  const ip = value.startsWith('::ffff:') ? value.slice(7) : value;
  const version = net.isIP(ip);
  if (!version) return false;
  if (ip === '::1' || ip === '127.0.0.1') return true;
  if (version === 4) {
    const parts = ip.split('.').map(Number);
    return parts[0] === 10
      || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
      || (parts[0] === 192 && parts[1] === 168)
      || (parts[0] === 169 && parts[1] === 254);
  }
  const lower = ip.toLowerCase();
  return lower.startsWith('fc')
    || lower.startsWith('fd')
    || lower.startsWith('fe8')
    || lower.startsWith('fe9')
    || lower.startsWith('fea')
    || lower.startsWith('feb');
}

export function requireGuestMode(req, res, next) {
  if (config.guestMode !== 'internal' || !isInternalGuestIp(req.ip)) {
    return next(guestHttpError(403, 'GUEST_MODE_DISABLED', 'Guest Mode is disabled'));
  }
  return next();
}

export function evaluatorAccessAllowed() {
  return config.evaluatorMode === 'public'
    && config.evaluatorConfigValid
    && Boolean(config.evaluatorAllowedOrigin);
}

function evaluatorRequestOrigin(req) {
  const headers = req.headers || {};
  const rawOrigin = typeof headers.origin === 'string' ? headers.origin.trim() : '';
  if (rawOrigin) return rawOrigin;
  const rawReferer = typeof headers.referer === 'string' ? headers.referer.trim() : '';
  if (!rawReferer) return '';
  try {
    return new URL(rawReferer).origin;
  } catch {
    return '';
  }
}

export function requireEvaluatorMode(req, res, next) {
  if (!evaluatorAccessAllowed()) {
    return next(guestHttpError(403, 'EVALUATOR_MODE_DISABLED', 'Evaluator Mode is disabled'));
  }
  if (evaluatorRequestOrigin(req) !== config.evaluatorAllowedOrigin) {
    return next(guestHttpError(403, 'EVALUATOR_ORIGIN_DENIED', 'Evaluator origin is not allowed'));
  }
  return next();
}

export function requireGuestAccess(req, res, next) {
  if (config.guestMode === 'internal') return requireGuestMode(req, res, next);
  if (evaluatorAccessAllowed()) return requireEvaluatorMode(req, res, next);
  return next(guestHttpError(403, 'GUEST_MODE_DISABLED', 'Guest Mode is disabled'));
}

export function rejectRegisteredAuthorization(req, res, next) {
  if (req.headers.authorization) {
    return next(guestHttpError(401, 'GUEST_SESSION_INVALID', 'Invalid guest credentials'));
  }
  return next();
}

function hasForbiddenGuestField(value, visited = new Set()) {
  if (!value || typeof value !== 'object' || visited.has(value)) return false;
  visited.add(value);
  for (const [key, nested] of Object.entries(value)) {
    if (GUEST_FORBIDDEN_FIELDS.has(key.toLowerCase()) || hasForbiddenGuestField(nested, visited)) {
      return true;
    }
  }
  return false;
}

export function rejectGuestIdentityInput(req, res, next) {
  if (hasForbiddenGuestField(req.body) || hasForbiddenGuestField(req.query)) {
    return next(guestHttpError(400, 'INVALID_GUEST_FIELD', 'Client-supplied guest identity fields are not allowed'));
  }
  for (const key of Object.keys(req.headers)) {
    if (GUEST_FORBIDDEN_HEADERS.has(key.toLowerCase())) {
      return next(guestHttpError(400, 'INVALID_GUEST_FIELD', 'Client-supplied guest identity fields are not allowed'));
    }
  }
  return next();
}

export function parseGuestToken(req) {
  const header = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
  const match = /^Guest\s+(\S+)$/.exec(header);
  if (!match) throw guestHttpError(401, 'GUEST_SESSION_INVALID', 'Invalid guest credentials');
  return match[1];
}

export async function requireGuest(req, res, next) {
  try {
    const tokenHash = hashGuestToken(parseGuestToken(req));
    const session = await findGuestSessionByTokenHash(tokenHash);
    if (!session) throw guestHttpError(401, 'GUEST_SESSION_INVALID', 'Invalid guest credentials');

    const activity = await touchGuestActivity({
      sessionId: session.id,
      tenantId: session.tenant_id,
      idleTtlSeconds: Math.floor(GUEST_IDLE_TTL_MS / 1000),
    });
    if (!activity) throw guestHttpError(401, 'GUEST_SESSION_INVALID', 'Invalid guest credentials');

    req.guest = {
      sessionId: session.id,
      tenantId: session.tenant_id,
      businessId: session.business_id,
      tokenHash,
      expiresAt: activity.absoluteExpiresAt,
      idleExpiresAt: activity.idleExpiresAt,
    };
    return next();
  } catch (error) {
    return next(error);
  }
}

export async function createGuestSessionForRequest({ clientIp = null } = {}) {
  const token = crypto.randomBytes(32).toString('base64url');
  const tokenHash = hashGuestToken(token);
  const now = Date.now();
  const absoluteExpiresAt = new Date(now + GUEST_ABSOLUTE_TTL_MS);
  const idleExpiresAt = new Date(now + GUEST_IDLE_TTL_MS);

  try {
    const workspace = await createGuestWorkspace({
      businessId: crypto.randomUUID(),
      tenantId: crypto.randomUUID(),
      sessionId: crypto.randomUUID(),
      agentId: crypto.randomUUID(),
      name: 'Guest Workspace',
      slug: `guest-${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
      tokenHash,
      absoluteExpiresAt,
      idleExpiresAt,
      expiresAt: absoluteExpiresAt,
      clientIpHash: hashClientIp(clientIp),
      agentName: 'Guest Assistant',
      maxActiveTenants: GUEST_MAX_ACTIVE_TENANTS,
    });

    return {
      token,
      tokenType: 'Guest',
      expiresAt: new Date(workspace.expiresAt).toISOString(),
      idleExpiresAt: new Date(workspace.idleExpiresAt).toISOString(),
      agentId: workspace.agentId,
      capabilities: [...GUEST_CAPABILITIES],
    };
  } catch (error) {
    if (error.code === GUEST_SESSION_LIMIT_CODE) {
      throw guestHttpError(429, 'GUEST_SESSION_LIMIT', 'Guest workspace limit reached');
    }
    throw guestHttpError(503, 'GUEST_BACKEND_UNAVAILABLE', 'Guest session creation is unavailable');
  }
}

export function validateGuestMessageFields(body) {
  const payload = body && typeof body === 'object' ? body : {};
  const message = typeof payload.message === 'string' ? payload.message.trim() : '';
  if (!message) throw guestHttpError(400, 'VALIDATION_FAILED', 'message is required');
  if (message.length > 2000) throw guestHttpError(400, 'VALIDATION_FAILED', 'message must be 2000 characters or fewer');

  let customerName = null;
  if (payload.customerName !== undefined && payload.customerName !== null) {
    if (typeof payload.customerName !== 'string') throw guestHttpError(400, 'VALIDATION_FAILED', 'customerName must be a string');
    customerName = payload.customerName.trim();
    if (customerName.length > 120) throw guestHttpError(400, 'VALIDATION_FAILED', 'customerName must be 120 characters or fewer');
    if (!customerName) customerName = null;
  }

  let targetLanguage = 'en';
  if (payload.targetLanguage !== undefined && payload.targetLanguage !== null) {
    if (typeof payload.targetLanguage !== 'string') throw guestHttpError(400, 'VALIDATION_FAILED', 'targetLanguage must be a string');
    targetLanguage = payload.targetLanguage.trim().toLowerCase();
    if (!LANGUAGE_RE.test(targetLanguage)) throw guestHttpError(400, 'VALIDATION_FAILED', 'targetLanguage must be an ISO language code');
  }

  let conversationId = null;
  if (payload.conversationId !== undefined && payload.conversationId !== null && payload.conversationId !== '') {
    if (typeof payload.conversationId !== 'string' || !UUID_RE.test(payload.conversationId)) {
      throw guestHttpError(400, 'VALIDATION_FAILED', 'conversationId must be a UUID');
    }
    conversationId = payload.conversationId;
  }

  return { message, customerName, targetLanguage, conversationId };
}

export function validateGuestConversationId(conversationId) {
  if (typeof conversationId !== 'string' || !UUID_RE.test(conversationId)) {
    throw guestHttpError(400, 'VALIDATION_FAILED', 'conversationId must be a UUID');
  }
  return conversationId;
}

function rateLimitHandler(req, res) {
  return res.status(429).json({ error: 'RATE_LIMITED', message: 'Too many guest requests, please slow down.' });
}

export function prepareGuestRateLimitKey(req, res, next) {
  try {
    req.guestRateLimitKey = hashGuestToken(parseGuestToken(req));
  } catch {
    req.guestRateLimitKey = ipKeyGenerator(req.ip || 'unknown');
  }
  return next();
}

function guestSessionRateLimitKey(req) {
  return req.guestRateLimitKey || ipKeyGenerator(req.ip || 'unknown');
}

export const guestRateLimitConfigs = Object.freeze({
  create: Object.freeze({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => ipKeyGenerator(req.ip || 'unknown'),
    handler: rateLimitHandler,
  }),
  ip: Object.freeze({
    windowMs: 60 * 1000,
    limit: 30,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => ipKeyGenerator(req.ip || 'unknown'),
    handler: rateLimitHandler,
  }),
  sessionChat: Object.freeze({
    windowMs: 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: guestSessionRateLimitKey,
    handler: rateLimitHandler,
  }),
  sessionValidate: Object.freeze({
    windowMs: 60 * 1000,
    limit: 60,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: guestSessionRateLimitKey,
    handler: rateLimitHandler,
  }),
  sessionRevoke: Object.freeze({
    windowMs: 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: guestSessionRateLimitKey,
    handler: rateLimitHandler,
  }),
});

export const guestCreateLimiter = rateLimit(guestRateLimitConfigs.create);
export const guestIpLimiter = rateLimit(guestRateLimitConfigs.ip);
export const guestChatSessionLimiter = rateLimit(guestRateLimitConfigs.sessionChat);
export const guestValidateSessionLimiter = rateLimit(guestRateLimitConfigs.sessionValidate);
export const guestRevokeSessionLimiter = rateLimit(guestRateLimitConfigs.sessionRevoke);
