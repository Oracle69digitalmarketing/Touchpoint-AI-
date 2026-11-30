CREATE TABLE IF NOT EXISTS guest_tenants (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL UNIQUE REFERENCES businesses(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired', 'revoked', 'converted', 'deleted')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_activity_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TIMESTAMPTZ NOT NULL,
  converted_to_business_id TEXT REFERENCES businesses(id),
  converted_at TIMESTAMPTZ,
  CHECK (expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS idx_guest_tenants_expiry
  ON guest_tenants(expires_at, status);

CREATE INDEX IF NOT EXISTS idx_guest_tenants_converted
  ON guest_tenants(converted_to_business_id)
  WHERE converted_to_business_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS guest_sessions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL UNIQUE REFERENCES guest_tenants(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  absolute_expires_at TIMESTAMPTZ NOT NULL,
  idle_expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  revoked_reason TEXT CHECK (revoked_reason IN ('user', 'operator', 'abuse', 'converted', 'expired')),
  client_ip_hash TEXT,
  CHECK (absolute_expires_at > created_at),
  CHECK (idle_expires_at <= absolute_expires_at),
  CHECK (revoked_at IS NULL OR revoked_reason IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_guest_sessions_expiry
  ON guest_sessions(absolute_expires_at, idle_expires_at);

CREATE INDEX IF NOT EXISTS idx_guest_sessions_revoked
  ON guest_sessions(revoked_at)
  WHERE revoked_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS guest_usage_counters (
  session_id TEXT PRIMARY KEY REFERENCES guest_sessions(id) ON DELETE CASCADE,
  message_count INTEGER NOT NULL DEFAULT 0 CHECK (message_count >= 0),
  agent_execution_count INTEGER NOT NULL DEFAULT 0 CHECK (agent_execution_count >= 0),
  estimated_storage_bytes INTEGER NOT NULL DEFAULT 0 CHECK (estimated_storage_bytes >= 0),
  last_increment_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
