
/**
 * ENVIRONMENT VALIDATION & CONFIGURATION (Phase 8)
 *
 * Single source of truth for how the Express server reads its environment.
 * The server fails fast in production with one clear list of every missing or
 * misconfigured variable instead of surfacing confusing errors later (a
 * missing GROQ_API_KEY already crashes the Groq client constructor, a missing
 * PAYSTACK_SECRET_KEY silently sends `Bearer undefined` to Paystack, and a
 * placeholder JWT_SECRET would let anyone forge sessions).
 *
 * Rules by mode:
 *   - every mode: JWT_SECRET is mandatory;
 *   - production: GROQ_API_KEY, PAYSTACK_SECRET_KEY, APP_URL and CORS_ORIGIN
 *     are mandatory, and several values are additionally sanity-checked
 *     (placeholder/length checks for JWT_SECRET, http(s) APP_URL, no
 *     localhost CORS origins);
 *   - development/test: optional keys are tolerated so a local or CI run does
 *     not need real credentials.
 *
 * The module is side-effect free at import time: `config` is computed from the
 * current process.env, `validateEnvironment` is a pure function, and the
 * server decides when to call `assertValidEnvironment` (fail fast) vs merely
 * warn (non-production).
 */

const NORMALIZED_ENV_KEYS = [
  'NODE_ENV',
  'PORT',
  'JWT_SECRET',
  'SESSION_TTL_DAYS',
  'GROQ_API_KEY',
  'PAYSTACK_SECRET_KEY',
  'PAYSTACK_PLAN_CODE_STARTER',
  'PAYSTACK_PLAN_CODE_GROWTH',
  'PAYSTACK_PLAN_CODE_BUSINESS',
  'APP_URL',
  'CORS_ORIGIN',
  'DATABASE_URL',
  'DATA_DIR',
  'TRUST_PROXY',
  'PAYMENT_PROVIDER',
  'RESEND_API_KEY',
  'RESEND_WEBHOOK_SECRET',
  'EMAIL_FROM',
  'WHATSAPP_ACCESS_TOKEN',
  'WHATSAPP_PHONE_NUMBER_ID',
  'WHATSAPP_APP_SECRET',
  'WHATSAPP_BUSINESS_ACCOUNT_ID',
  'WHATSAPP_VERIFY_TOKEN',
  'GUEST_MODE',
  'EVALUATOR_MODE',
  'EVALUATOR_ALLOWED_ORIGIN',
];

const normalizeEnv = (env = process.env) => {
  const normalized = {};
  for (const key of NORMALIZED_ENV_KEYS) {
    const value = env[key];
    normalized[key] = typeof value === 'string' ? value.trim() : value;
  }
  return normalized;
};

export const GUEST_MODE_VALUES = Object.freeze(['off', 'internal', 'canary', 'on']);

export function normalizeGuestMode(value) {
  const mode = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!GUEST_MODE_VALUES.includes(mode)) return 'off';
  if (mode === 'canary' || mode === 'on') return 'off';
  return mode;
}

export const EVALUATOR_MODE_VALUES = Object.freeze(['off', 'public']);

export function normalizeEvaluatorMode(value) {
  const mode = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return EVALUATOR_MODE_VALUES.includes(mode) ? mode : 'off';
}

export function normalizeEvaluatorOrigin(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  const candidate = value.trim().replace(/\/+$/, '');
  try {
    const parsed = new URL(candidate);
    if (!['http:', 'https:'].includes(parsed.protocol)) return '';
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return '';
    if (parsed.pathname !== '' && parsed.pathname !== '/') return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

export function validateEvaluatorEnvironment(rawEnv = process.env) {
  const env = normalizeEnv(rawEnv);
  const errors = [];
  const rawMode = typeof env.EVALUATOR_MODE === 'string' ? env.EVALUATOR_MODE.trim().toLowerCase() : '';
  const mode = normalizeEvaluatorMode(rawMode);

  if (rawMode && !EVALUATOR_MODE_VALUES.includes(rawMode)) {
    errors.push('EVALUATOR_MODE must be off or public');
  }
  if (mode === 'public') {
    if (!env.EVALUATOR_ALLOWED_ORIGIN) {
      errors.push('EVALUATOR_ALLOWED_ORIGIN is required when EVALUATOR_MODE=public');
    } else if (!normalizeEvaluatorOrigin(env.EVALUATOR_ALLOWED_ORIGIN)) {
      errors.push('EVALUATOR_ALLOWED_ORIGIN must be an absolute http(s) origin without a path, query, or credentials');
    } else if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(normalizeEvaluatorOrigin(env.EVALUATOR_ALLOWED_ORIGIN))) {
      errors.push('EVALUATOR_ALLOWED_ORIGIN must not be a localhost origin');
    }
    if (normalizeGuestMode(env.GUEST_MODE) === 'internal') {
      errors.push('EVALUATOR_MODE=public must not be combined with GUEST_MODE=internal');
    }
  }

  return errors;
}

/**
 * Pure validation. Returns an array of human-readable problems (empty when the
 * environment is valid for the requested mode).
 */
export function validateEnvironment(rawEnv = process.env) {
  const env = normalizeEnv(rawEnv);
  const errors = [];

  const nodeEnv = (env.NODE_ENV || 'development').toLowerCase();
  const isProduction = nodeEnv === 'production';

  if (!env.JWT_SECRET) {
    errors.push('JWT_SECRET is required in every mode. Generate one with: node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'hex\'))"');
  } else if (isProduction) {
    if (env.JWT_SECRET.length < 32) {
      errors.push('JWT_SECRET must be at least 32 characters in production');
    }
    if (/replace-with|your-secret|changeme|placeholder/i.test(env.JWT_SECRET)) {
      errors.push('JWT_SECRET looks like a placeholder; generate a fresh random value');
    }
  }

  if (env.PORT !== undefined && env.PORT !== '') {
    const port = Number(env.PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      errors.push('PORT must be an integer between 1 and 65535');
    }
  }

  if (env.SESSION_TTL_DAYS !== undefined && env.SESSION_TTL_DAYS !== '') {
    const days = Number(env.SESSION_TTL_DAYS);
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      errors.push('SESSION_TTL_DAYS must be an integer between 1 and 365');
    }
  }

  if (isProduction) {
    if (!env.GROQ_API_KEY) {
      errors.push('GROQ_API_KEY is required in production (the Groq SDK refuses to start without it)');
    }
    if (!env.DATABASE_URL) {
      errors.push('DATABASE_URL is required in production (PostgreSQL connection string)');
    }
    if (!env.PAYSTACK_SECRET_KEY) {
      errors.push('PAYSTACK_SECRET_KEY is required in production (billing, webhooks and identity resolution all depend on it)');
    }
    if (!env.RESEND_API_KEY) {
      errors.push('RESEND_API_KEY is required in production (for email verification)');
    }
    if (!env.EMAIL_FROM) {
      errors.push('EMAIL_FROM is required in production (the sender address for verification emails)');
    }
    if (!env.APP_URL) {
      errors.push('APP_URL is required in production (used to build touchpoint links and the Paystack callback URL)');
    } else if (!/^https?:\/\/[^\s]+$/i.test(env.APP_URL)) {
      errors.push('APP_URL must be a valid http(s) URL');
    }
    if (!env.CORS_ORIGIN) {
      errors.push('CORS_ORIGIN is required in production (the browser origin(s) allowed to call the API)');
    } else if (env.CORS_ORIGIN.split(',').some((origin) => /^https?:\/\/localhost(:\d+)?$/.test(origin.trim()))) {
      errors.push('CORS_ORIGIN must not allow localhost origins in production');
    }
    // WhatsApp Cloud API is a first-class production channel: the deployment
    // must supply the full Meta credential set. The app secret signs inbound
    // webhooks, the verify token answers Meta's hub handshake, and the access
    // token + phone number id drive outbound messaging.
    if (!env.WHATSAPP_ACCESS_TOKEN) {
      errors.push('WHATSAPP_ACCESS_TOKEN is required in production (Meta Cloud API server-side access token for outbound messaging)');
    }
    if (!env.WHATSAPP_PHONE_NUMBER_ID) {
      errors.push('WHATSAPP_PHONE_NUMBER_ID is required in production (the Meta phone number id used for outbound messaging)');
    }
    if (!env.WHATSAPP_APP_SECRET) {
      errors.push('WHATSAPP_APP_SECRET is required in production (Meta app secret used to verify X-Hub-Signature-256 on inbound webhooks)');
    }
    if (!env.WHATSAPP_BUSINESS_ACCOUNT_ID) {
      errors.push('WHATSAPP_BUSINESS_ACCOUNT_ID is required in production (Meta WhatsApp Business Account id)');
    }
    if (!env.WHATSAPP_VERIFY_TOKEN) {
      errors.push('WHATSAPP_VERIFY_TOKEN is required in production (the token returned to Meta during webhook verification)');
    } else if (env.WHATSAPP_VERIFY_TOKEN.length < 8) {
      errors.push('WHATSAPP_VERIFY_TOKEN must be at least 8 characters in production');
    }
  }

  errors.push(...validateEvaluatorEnvironment(rawEnv));
  return errors;
}

/**
 * Throws with every validation problem when the environment is invalid.
 */
export function assertValidEnvironment(rawEnv = process.env) {
  const errors = validateEnvironment(rawEnv);
  if (errors.length > 0) {
    throw new Error(`Environment validation failed:\n${errors.map((error) => `  - ${error}`).join('\n')}`);
  }
}

/**
 * Resolves the Express `trust proxy` setting (hop count / proxy spec).
 *
 * express-rate-limit refuses to process a request that carries an
 * `X-Forwarded-For` header while `trust proxy` is still false — it throws
 * ERR_ERL_UNEXPECTED_X_FORWARDED_FOR. Render (and similar PAAS) always route
 * traffic through a reverse proxy that sets that header, so without a trust
 * proxy setting every rate-limited route 500s behind Render.
 *
 * The value is never the permissive boolean `true` (that would let any client
 * forge its IP and bypass the per-IP rate limiters); it is either a hop count
 * or an explicit proxy IP / CIDR list:
 *   - TRUST_PROXY=<n>           → hop count, e.g. "1" for Render's single hop
 *   - TRUST_PROXY=<ip|cidr,..>  → explicit trusted proxy addresses
 *   - TRUST_PROXY=0             → explicit opt-out (no proxy in front)
 *   - unset in production       → default to one hop (this project's only
 *                                 production target is Render, which sits
 *                                 directly in front of the app)
 *   - unset otherwise           → false (no proxy; do not trust forwarded
 *                                 headers, so they cannot be forged)
 */
export function resolveTrustProxy(rawEnv = process.env) {
  const env = normalizeEnv(rawEnv);
  const value = env.TRUST_PROXY;

  if (value === undefined || value === '') {
    const nodeEnv = (env.NODE_ENV || 'development').toLowerCase();
    return nodeEnv === 'production' ? 1 : false;
  }

  const hops = Number(value);
  if (Number.isInteger(hops) && hops > 0) return hops;
  if (hops === 0) return false;
  return value;
}

/**
 * Normalized, typed configuration derived from the current environment.
 */
export function loadConfig(rawEnv = process.env) {
  const env = normalizeEnv(rawEnv);
  const nodeEnv = (env.NODE_ENV || 'development').toLowerCase();
  const port = Number(env.PORT || 3001);
  const appUrl = (env.APP_URL || `http://localhost:${port}`).replace(/\/+$/, '');

  return {
    nodeEnv,
    isProduction: nodeEnv === 'production',
    isTest: nodeEnv === 'test',
    port,
    jwtSecret: env.JWT_SECRET,
    sessionTtlDays: Number(env.SESSION_TTL_DAYS || 7),
    groqApiKey: env.GROQ_API_KEY,
    paystackSecretKey: env.PAYSTACK_SECRET_KEY,
    resendApiKey: env.RESEND_API_KEY,
    resendWebhookSecret: env.RESEND_WEBHOOK_SECRET,
    emailFrom: env.EMAIL_FROM,
    appUrl,
    corsOrigins: (env.CORS_ORIGIN || 'http://localhost:3000')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
    databaseUrl: env.DATABASE_URL,
    trustProxy: env.TRUST_PROXY,
    paymentProvider: env.PAYMENT_PROVIDER || 'paystack',
    whatsappAccessToken: env.WHATSAPP_ACCESS_TOKEN,
    whatsappPhoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID,
    whatsappAppSecret: env.WHATSAPP_APP_SECRET,
    whatsappBusinessAccountId: env.WHATSAPP_BUSINESS_ACCOUNT_ID,
    whatsappVerifyToken: env.WHATSAPP_VERIFY_TOKEN,
    guestMode: normalizeGuestMode(env.GUEST_MODE),
    evaluatorMode: normalizeEvaluatorMode(env.EVALUATOR_MODE),
    evaluatorAllowedOrigin: normalizeEvaluatorOrigin(env.EVALUATOR_ALLOWED_ORIGIN),
    evaluatorConfigValid: validateEvaluatorEnvironment(env).length === 0,
  };
}

/**
 * The live config for this process. Computed at import time — tests set
 * process.env before importing the server, so this reflects their values.
 */
export const config = loadConfig(process.env);
