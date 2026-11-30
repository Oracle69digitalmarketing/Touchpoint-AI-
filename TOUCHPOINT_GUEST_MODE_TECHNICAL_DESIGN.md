# TouchPoint AI — Guest Mode Technical Design

**Source document:** `TOUCHPOINT_GUEST_MODE_FEASIBILITY_AUDIT.md`
**Classification:** B. MODERATE
**Feasibility decision:** Conditional GO
**Design status:** PROPOSED. No implementation, migration, schema change, dependency change, environment change, deployment, or Git operation was performed.

## Status legend

| Tag | Meaning |
|---|---|
| `VERIFIED EXISTING` | Directly observed in the repository during this inspection. |
| `PROPOSED` | Design decision for a future implementation; not present in code. |
| `NOT IMPLEMENTED` | Confirmed absent from the repository. |
| `UNKNOWN` | Not determinable from repository inspection; requires operational or product clarification. |

## Mandatory constraint compliance

| Mandatory decision | How this design satisfies it | Status |
|---|---|---|
| Dedicated guest-facing surface | All guest traffic uses `/v1/guest/*`; no existing `/v1` handler is reused by route aliasing. | `PROPOSED` |
| Server-generated guest identities | Guest ids are `crypto.randomUUID()`; guest credentials are 256-bit CSPRNG tokens generated and hashed server-side. | `PROPOSED` |
| Ephemeral guest tenant with enforced expiry/cleanup | `guest_tenants` + `guest_sessions` with absolute/idle expiry; cleanup explicitly deletes the verified guest `businesses` row after association checks, and domain rows cascade from that business. | `PROPOSED` |
| `requireAuth` not bypassed or weakened | Guest routes never mount `requireAuth`; guest tokens use scheme `Guest`, which `requireAuth` rejects at `server.js:508-510`. Existing `requireAuth` code is unchanged. | `VERIFIED EXISTING` + `PROPOSED` |
| Client-supplied tenant IDs never authorize | Tenant is resolved only from the hashed guest token → session → tenant → business chain. | `PROPOSED` |
| No in-memory full product parity | All guest state is PostgreSQL-backed with TTL; no in-memory domain store. Full Free-tier CRUD parity is out of initial scope. | `PROPOSED` |
| Existing authenticated business flows unchanged | Additive routes/services only; existing handlers, middleware, and `/v1/agents`, `/v1/touchpoints`, etc. remain as-is. | `PROPOSED` |
| Guest authorization independent of authenticated authorization | Guest Mode creates no `users` and no `sessions` rows and issues no JWT. Guest identity cannot satisfy `requireAuth`. | `PROPOSED` |
| Guest authorization must not grant access to authenticated business endpoints | Explicit allowlist under `/v1/guest/*`; privileged prefixes remain covered by `requireAuth`/`requirePlatformOwner`. | `VERIFIED EXISTING` + `PROPOSED` |

---

## A. Architecture

### A.1 System boundaries

| Boundary | Responsibility | Status |
|---|---|---|
| Guest client | Calls only `/v1/guest/*`; stores the opaque guest token separately from the registered JWT. | `PROPOSED` |
| Guest API prefix | `/v1/guest/sessions`, `/v1/guest/session`, `/v1/guest/agents/:agentId/messages`, `/v1/guest/conversations/:conversationId/messages`, `/v1/guest/session`. Conversion is deferred. P2/P3 routes are implementation-internal and externally inaccessible until the P4 cleanup/monitoring gate passes. | `PROPOSED` |
| Guest middleware | `requireGuest` resolves token hash → active guest session → guest tenant → business id. Sets `req.guest`, never `req.user`/`req.business`. | `PROPOSED` |
| Guest ledger | `guest_sessions`, `guest_tenants`, `guest_usage_counters` tables in PostgreSQL. | `PROPOSED` |
| Ephemeral tenant | A normal `businesses` row owned by exactly one `guest_tenants` row; all domain rows inherit its `business_id`. Cleanup deletes the business explicitly; deleting `guest_tenants` alone never deletes the business. | `PROPOSED` |
| Domain services | Existing tenant-scoped functions in `db-pg.js` and the shared conversation engine in `server.js`, called with the guest business id passed explicitly by guest handlers. | `VERIFIED EXISTING` |
| Cleanup worker | External one-shot Render Cron Job invoking a dedicated cleanup script; selects eligible guest tenants, verifies each guest business association, then explicitly deletes the guest business in a transaction so domain rows cascade. Concurrency uses transaction-scoped advisory locks and row locks; failures emit structured logs, non-zero exit status, and operator notification. | `PROPOSED` |
| Authenticated path | Existing `/v1/*` workspace routes behind `requireAuth` and `app.use('/v1/...', requireAuth)` (`server.js:1129-1141`). | `VERIFIED EXISTING` |
| Webhooks | HMAC/provider-signature verified public routes (`server.js:1096-1100`, `:4817-4834`, `:5957-5975`) remain untouched. | `VERIFIED EXISTING` |

### A.2 Relationship with existing TouchPoint AI architecture

- Runtime is one Express monolith with PostgreSQL: `server.js`, `db-pg.js:2,8-18`, `schema-pg.sql`, `migrations/001-016`, `render.yaml:3-16,29-33`. The README's SQLite description (`README.md:24-64`) is stale and is not an architecture input.
- Registered identity is centralized in `signToken()` (`server.js:483-497`), `requireAuth()` (`server.js:504-533`), and `createSession()/findSession()/revokeSession()` (`db-pg.js:196-230`).
- Tenant scoping comes from `req.business`, derived from the DB-loaded user (`server.js:524-531`, `db-pg.js:125-130,187-190`). No client-supplied `business_id` is used for tenant scoping in current handlers.
- The public touchpoint flow proves unauthenticated-but-scoped access is possible: `server.js:3101-3118`, `:3181-3210`, `:3397-3471`; tenant is resolved from a server-generated tracking id, and conversations are checked against that touchpoint (`:3438-3443`).
- Business-owned tables cascade from `businesses`: `schema-pg.sql:13-111`, `migrations/003:21`, `:33`, `006:39,82,102,115`, `007:24`, `008:34,59`, `009:32`, `010:67`, `012:10`, `015:12`. The FK direction is `guest_tenants.business_id → businesses.id`; deleting `guest_tenants` does not delete `businesses`. Direct `DELETE FROM businesses ...` cleanup is already used in test scripts (`scripts/verify-email-test.js:54`, `scripts/smoke-test-pg.js:176`), so the guest cleanup anchor is the verified guest `businesses` row.

### A.3 Reusable services and components

| Reusable asset | Use in Guest Mode | Status |
|---|---|---|
| `createAgent(businessId, data)`, `getAgentById(businessId, id)`, `listAgents`, `countAgents` (`db-pg.js:459-490`) | Server-provisioned starter agent and guest-scoped agent lookup. | `VERIFIED EXISTING` |
| `createTouchpoint({businessId, ...})`, `getTouchpointById(businessId, id)`, `countTouchpoints` (`db-pg.js:541-573`) | Optional later guest surface generation; no change to existing handlers. | `VERIFIED EXISTING` |
| `createConversation`, `getConversationById`, `addConversationMessage`, `listConversationMessages` (`db-pg.js:676-732`) | Guest conversation persistence with explicit business-id checks. | `VERIFIED EXISTING` |
| `runConversationEngine` (`server.js:3247`, called at `:3461` and `:5830`) | Shared Groq/sales engine for guest agent interaction. | `VERIFIED EXISTING` |
| `captureLeadFromConversation` (`server.js:2329-2419`) | Lead capture bounded by `PLAN_LIMITS` (`plan-limits.js:9-49`) using the guest business id. | `VERIFIED EXISTING` |
| `PLAN_LIMITS` and `count*` functions (`db-pg.js:487-490,570-573,808-811,931-934`) | Guest storage/feature caps. | `VERIFIED EXISTING` |
| `express-rate-limit` mount pattern (`server.js:368-430`) | Guest-specific captable rate limiters. | `VERIFIED EXISTING` |
| `revokeSession` / `revokeUserSessions` (`db-pg.js:213-230`) | Pattern for guest revocation endpoints and emergency kill switch. | `VERIFIED EXISTING` |
| `expireStaleBookings` (`db-pg.js:2449-2458`) | Pattern for lazy expiry of temporary state. | `VERIFIED EXISTING` |
| `startEmailPoller` (`services/email.js:590-635`) | Pattern for a re-entrancy guard only. Guest cleanup is not an in-process poller; it uses an external one-shot Render Cron Job. `alertOperator` exists (`services/email.js:123-145`) but the operator target is not currently wired in config, so failure reporting uses structured job logs, non-zero exit status, and scheduler notification, with email alerting added only when its recipient config is implemented and verified. | `VERIFIED EXISTING` |
| `scripts/apply-migration.js:22-57`, `tests/helpers/test-db.js:44-82` | Future migration registration and isolated test schema. | `VERIFIED EXISTING` |

### A.4 Separation between guest and authenticated environments

1. **Credential separation:** registered users use `Authorization: Bearer <JWT>`; guests use `Authorization: Guest <opaque-token>`. `requireAuth` explicitly rejects any non-`Bearer` scheme (`server.js:508-510`), so a guest token cannot authenticate a registered route.
2. **Record separation:** Guest Mode creates no `users` row and no `sessions` row. Consequently `findUserById`/`findSession` (`db-pg.js:125-130,205-210`) can never resolve a guest identity.
3. **Request-context separation:** `requireGuest` sets `req.guest = { sessionId, tenantId, businessId }`. It does not set `req.user` or `req.business`; guest handlers pass `req.guest.businessId` into existing tenant-scoped DB functions.
4. **Route separation:** guest routes are mounted under `/v1/guest/*`; the workspace gate list at `server.js:1129-1141` must not be extended with `/v1/guest`. Unknown `/v1` routes return JSON 404 (`server.js:6367-6370`).
5. **Authorization separation:** `requirePlatformOwner` (`server.js:548-556`) and `requireCapability` (`services/require-capability.js:42-98`) remain registered-only. Guest capability checks are an explicit guest allowlist, not the plan/capability resolver.
6. **Data separation:** every guest tenant has its own `businesses` id; all guest domain rows are written with that id and removed by cascade only after cleanup verifies and explicitly deletes that guest `businesses` row. Registered businesses are never eligible for guest cleanup.

### A.5 Architecture diagram

```mermaid
flowchart LR
    subgraph Client["Client"]
        RC[Registered UI<br/>App.tsx / AuthGate.tsx]
        GC[Guest UI<br/>PROPOSED]
    end

    subgraph Express["Express monolith (server.js)"]
        AUTH["requireAuth<br/>VERIFIED EXISTING<br/>Bearer JWT only"]
        GATE["Workspace auth gate<br/>/v1/agents, /v1/leads, ...<br/>VERIFIED EXISTING"]
        REG["Registered handlers<br/>VERIFIED EXISTING"]
        RG["/v1/guest/*<br/>PROPOSED"]
        GUEST["requireGuest<br/>PROPOSED<br/>Guest opaque token only"]
        RL["Guest rate limiters<br/>PROPOSED"]
        CLEAN["Guest cleanup Render Cron Job<br/>PROPOSED"]
    end

    subgraph Services["Domain services / helpers"]
        DFS["Tenant-scoped db-pg.js functions<br/>getAgentById(businessId,id), createConversation, ...<br/>VERIFIED EXISTING"]
        ENG["runConversationEngine + captureLeadFromConversation<br/>VERIFIED EXISTING"]
    end

    subgraph PG[("PostgreSQL")]
        USERS["users + sessions<br/>registered only<br/>VERIFIED EXISTING"]
        BIZ["businesses<br/>tenant rows"]
        GUESTT["guest_tenants + guest_sessions<br/>+ guest_usage_counters<br/>PROPOSED"]
        DATA["agents, touchpoints, conversations,<br/>messages, leads, products, bookings<br/>business_id FK -> businesses ON DELETE CASCADE"]
    end

    RC -->|Bearer JWT| AUTH --> GATE --> REG --> DFS
    GC -->|Guest token| RG --> RL --> GUEST --> DFS
    GUEST --> GUESTT
    GUESTT -->|business_id| BIZ
    DFS --> DATA
    REG --> USERS
    DFS --> ENG
    CLEAN -->|expired guest_tenants| GUESTT
    CLEAN -->|verified guest business id| BIZ
    BIZ -.explicit delete + cascade.-> DATA
    AUTH -.rejects Guest scheme.-> GC
```

---

## B. Data model

### B.1 Verified existing schema facts

- `businesses(id PK, name, slug UNIQUE, plan, ...)` — `schema-pg.sql:13-24`.
- `users(id PK, business_id NOT NULL FK → businesses ON DELETE CASCADE, email UNIQUE, password_hash NOT NULL, is_platform_owner BOOLEAN NOT NULL DEFAULT FALSE, ...)` — `schema-pg.sql:26-39`.
- `sessions(id PK, user_id NOT NULL FK → users ON DELETE CASCADE, business_id NOT NULL FK → businesses ON DELETE CASCADE, expires_at, revoked_at)` — `schema-pg.sql:41-48`; `findSession` filters `revoked_at IS NULL AND expires_at > CURRENT_TIMESTAMP` (`db-pg.js:205-210`).
- `agents`, `touchpoints`, `conversations`, `conversation_messages`, `leads` all carry `business_id` and cascade from `businesses` — `schema-pg.sql:50-147,149-171`.
- Email migrations add more business-scoped tables with `ON DELETE CASCADE` (`migrations/012:8-10`, `015:10-12`); `email_events` and `email_suppressions` are global ledgers without `business_id` (`migrations/013:8-19`, `014:7-15`).
- Migrations are applied explicitly and recorded in `_schema_migrations` (`scripts/apply-migration.js:22-57`), not automatically at server boot.

**Conclusion:** no guest table exists (`NOT IMPLEMENTED`), and `sessions.user_id NOT NULL` makes reuse of `sessions` for guests impossible without a synthetic `users` row. This design deliberately avoids that by using a separate ledger.

### B.2 Proposed tables

No migration files are created by this design document. The following is the specification for a future migration.

Cleanup anchor decision: `guest_tenants.business_id` references `businesses(id) ON DELETE CASCADE`, so deleting a guest `businesses` row cascades to the guest tenant and its dependent ledger rows. There is no FK from `businesses` back to `guest_tenants`; deleting `guest_tenants` never deletes the business. The cleanup worker must therefore verify the tenant/business association and explicitly delete the guest `businesses` row. Domain tables cascade from that business.

#### `guest_tenants` (PROPOSED)

| Column | Type | Constraints | Purpose |
|---|---|---|---|
| `id` | `TEXT` | `PRIMARY KEY`, server-generated `crypto.randomUUID()` | Stable internal tenant key; never sent to the client. |
| `business_id` | `TEXT` | `NOT NULL UNIQUE REFERENCES businesses(id) ON DELETE CASCADE` | The ephemeral tenant used by all domain rows. |
| `name` | `TEXT` | `NOT NULL` | Server-assigned display name (e.g. `Guest Workspace`), not client-controlled. |
| `status` | `TEXT` | `NOT NULL DEFAULT 'active' CHECK (status IN ('active','expired','revoked','converted','deleted'))` | Lifecycle marker; actual authority is the session expiry columns plus `expires_at`; `pending_cleanup` is never stored. |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT CURRENT_TIMESTAMP` | Creation audit. |
| `last_activity_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT CURRENT_TIMESTAMP` | Updated by guest middleware on successful validation. |
| `expires_at` | `TIMESTAMPTZ` | `NOT NULL`, `CHECK (expires_at > created_at)` | Hard deletion deadline for the tenant row. |
| `converted_to_business_id` | `TEXT` | `NULL REFERENCES businesses(id)` | Set only by the future supported conversion flow; conversion is deferred out of MVP. |
| `converted_at` | `TIMESTAMPTZ` | `NULL` | Conversion audit. |

#### `guest_sessions` (PROPOSED)

| Column | Type | Constraints | Purpose |
|---|---|---|---|
| `id` | `TEXT` | `PRIMARY KEY`, server-generated UUID | Internal session id. |
| `tenant_id` | `TEXT` | `NOT NULL UNIQUE REFERENCES guest_tenants(id) ON DELETE CASCADE` | One active session per guest tenant. |
| `token_hash` | `TEXT` | `NOT NULL UNIQUE` | SHA-256 of the opaque client credential; raw token is never stored. |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT CURRENT_TIMESTAMP` | Creation audit. |
| `last_seen_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT CURRENT_TIMESTAMP` | Idle timeout input. |
| `absolute_expires_at` | `TIMESTAMPTZ` | `NOT NULL`, `CHECK (absolute_expires_at > created_at)` | Maximum lifetime; never extended. |
| `idle_expires_at` | `TIMESTAMPTZ` | `NOT NULL` | Sliding idle deadline; extended only by successful authenticated guest requests. |
| `revoked_at` | `TIMESTAMPTZ` | `NULL` | Explicit revocation marker. |
| `revoked_reason` | `TEXT` | `NULL CHECK (revoked_reason IN ('user','operator','abuse','converted','expired'))` | Audit / monitoring. |
| `client_ip_hash` | `TEXT` | `NULL` | Salted hash for abuse correlation; no raw IP stored in the guest ledger. |

#### `guest_usage_counters` (PROPOSED)

| Column | Type | Constraints | Purpose |
|---|---|---|---|
| `session_id` | `TEXT` | `PRIMARY KEY REFERENCES guest_sessions(id) ON DELETE CASCADE` | One counter row per guest session. |
| `message_count` | `INTEGER` | `NOT NULL DEFAULT 0` | Hard cap on agent interactions. |
| `agent_execution_count` | `INTEGER` | `NOT NULL DEFAULT 0` | Groq execution cap. |
| `estimated_storage_bytes` | `INTEGER` | `NOT NULL DEFAULT 0` | Best-effort storage accounting. |
| `last_increment_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT CURRENT_TIMESTAMP` | Monitoring. |

### B.3 Session-to-tenant relationship and ownership

- `guest_sessions.tenant_id` is `UNIQUE`, so exactly one session maps to one ephemeral tenant (`PROPOSED`).
- `guest_tenants.business_id` is `UNIQUE`, so no two guest tenants share a registered-style business row (`PROPOSED`).
- Guest tenant → `businesses` → domain tables is the ownership chain. Application code must derive `businessId` from `req.guest` and pass it to `getAgentById(businessId, id)`, `createConversation({businessId, ...})`, etc. (`db-pg.js:471-477,676-687`).
- Guest rows never reference `users`, `sessions`, `subscriptions` ownership, or a registered business id. `converted_to_business_id` is the only allowed cross-reference and is set only by the server-side conversion flow.
- Guest ids are UUID strings to match existing id conventions (`db-pg.js:56-57,111-115,541-542`). The guest token is not an id and is not guessable from one.

### B.4 Indexes (PROPOSED)

| Index | Purpose |
|---|---|
| `UNIQUE (token_hash)` on `guest_sessions` | Constant-time session lookup; already required by column constraint. |
| `idx_guest_sessions_expiry ON guest_sessions (absolute_expires_at, idle_expires_at)` | Cleanup sweep and expiry queries. |
| `idx_guest_sessions_revoked ON guest_sessions (revoked_at) WHERE revoked_at IS NOT NULL` | Revocation audits and emergency revoke. |
| `idx_guest_tenants_expiry ON guest_tenants (expires_at, status)` | Tenant cleanup scan. |
| `UNIQUE (business_id)` on `guest_tenants` | One guest tenant per business row. |
| `idx_guest_tenants_converted ON guest_tenants (converted_to_business_id) WHERE converted_to_business_id IS NOT NULL` | Conversion audit. |

### B.5 Lifecycle states

State is derived from columns; no separate state machine table is required. `PENDING_CLEANUP` is a logical selector used by the worker and is not a database status value. The `guest_tenants.status` CHECK remains limited to `('active','expired','revoked','converted','deleted')`, and the worker must never attempt to store `pending_cleanup`. `guest_tenants.expires_at` is the hard tenant deadline and must be checked alongside session expiry.

| Logical state | Derivation |
|---|---|
| `ACTIVE` | `guest_sessions.revoked_at IS NULL` AND `guest_sessions.absolute_expires_at > now()` AND `guest_sessions.idle_expires_at > now()` AND `guest_tenants.expires_at > now()` AND `guest_tenants.status='active'` |
| `IDLE_EXPIRED` | `revoked_at IS NULL` AND `absolute_expires_at > now()` AND `idle_expires_at <= now()` AND `guest_tenants.expires_at > now()` |
| `ABSOLUTE_EXPIRED` | `revoked_at IS NULL` AND (`absolute_expires_at <= now()` OR `guest_tenants.expires_at <= now()`) |
| `REVOKED` | `guest_sessions.revoked_at IS NOT NULL`; tenant status may be set to `revoked` only after a verified revocation cleanup pass |
| `PENDING_CLEANUP` | Non-active state whose relevant deadline (`revoked_at`, `idle_expires_at`, `absolute_expires_at`, or `guest_tenants.expires_at`, whichever applies) is older than the 15-minute cleanup grace window; derived by query only |
| `CONVERTED` | Guest session revoked with `revoked_reason='converted'` and tenant `status='converted'`; conversion is deferred and not part of the MVP |
| `DELETED` | Rows absent after explicit guest business deletion; domain rows removed by cascade from that business |

### B.6 Known data-model gaps

- No existing guest/temporary table (`NOT IMPLEMENTED`).
- No existing generic feature-flag table or framework was found; the approved mechanism is a validated server-side configuration value with default deny (§I.2), not a database flag or client flag.
- No existing bulk orphan-reconciliation mechanism for tenant rows (`NOT IMPLEMENTED`).
- `email_events` / `email_suppressions` are not business-scoped (`VERIFIED EXISTING`); guest design excludes outbound email flows, so guest data should never enter those ledgers.

---

## C. Authentication and authorization

### C.1 Guest session creation (PROPOSED)

1. Feature flag must allow guest creation (default deny; §I.2), and the P4 release gate must have passed before the endpoint is externally reachable.
2. Server generates `tenantId = crypto.randomUUID()`, `businessId = crypto.randomUUID()`, `sessionId = crypto.randomUUID()`, and `token = crypto.randomBytes(32).toString('base64url')` before the transaction. Only `sha256(token)` is stored, following the hashed-token precedent at `server.js:732`.
3. Inside one PostgreSQL transaction, the server acquires a transaction-scoped advisory lock for global guest creation, counts active guest tenants under the same lock, and rolls back with `429 GUEST_SESSION_LIMIT` if the 500-tenant cap is reached. The count uses `guest_tenants.status='active'`, `guest_tenants.expires_at > now()`, and a linked active `guest_sessions` row; no in-memory counter is authoritative.
4. Still inside that transaction, the server inserts the `businesses` row with a unique slug (`businessSlugExists` pattern at `db-pg.js:80-83`) and `plan='Free'` subscription via `createBusiness` (`db-pg.js:56-64`), then inserts the `guest_tenants`, `guest_sessions`, and `guest_usage_counters` rows with aligned expiry values, and creates one minimal server-controlled agent via `createAgent(guestBusinessId, ...)` (`db-pg.js:459-469`).
5. No client-supplied business id, user id, tenant id, agent id, or plan is accepted. No AI provider call is made during creation.
6. Commit is the single atomic success boundary. Any duplicate-key, FK, constraint, cap, or provider-side setup failure rolls back the entire transaction and returns an error; the raw token is returned only after commit.
7. Response returns the raw token once, the agent id, expiry timestamps, and capability hints. It does not return the tenant id, business id, or internal session id.

### C.2 Cryptographically secure credentials (PROPOSED)

- Token entropy: 256 bits from Node `crypto.randomBytes(32)` (`node:crypto` already imported at `server.js:9`).
- Transport: `Authorization: Guest <token>`; TLS enforced by deployment proxy (`README.md:116-126`, `render.yaml`).
- At rest: SHA-256 digest only. Lookup by indexed equality on `token_hash`.
- No JWT is signed for guests. Existing `JWT_SECRET` (`server.js:213`, `config/env.js:73-82`) remains registered-only.
- Token rotation is not part of initial scope; revocation + new session is the supported recovery path. Token rotation is `FUTURE / NOT IMPLEMENTED`.

### C.3 Server-side validation middleware (PROPOSED: `requireGuest`)

Validation order:

1. Require `Authorization` header with scheme exactly `Guest` and a non-empty token. Any `Bearer` token presented to a guest route is treated as invalid guest credentials, not as a registered login.
2. Hash the token and query `guest_sessions JOIN guest_tenants` where `token_hash = $1`, `revoked_at IS NULL`, `absolute_expires_at > now()`, `idle_expires_at > now()`, `guest_tenants.expires_at > now()`, and tenant `status='active'`.
3. On miss/expiry: return `401 GUEST_SESSION_INVALID` with the same generic body for forged, expired and revoked tokens to avoid oracle behavior.
4. On success: atomically update `last_seen_at`, `idle_expires_at` (subject to absolute cap), and tenant `last_activity_at`; increment usage counters where applicable.
5. Set `req.guest = { sessionId, tenantId, businessId }`. Do not set `req.user` or `req.business`.
6. Call `next()` only for guest handlers.

`requireAuth` remains unchanged (`server.js:504-533`) and is never called on guest routes. The workspace gate (`server.js:1129-1141`) remains unchanged and is not extended with `/v1/guest`.

### C.4 Tenant isolation (PROPOSED)

- `requireGuest` is the only source of `businessId` for guest handlers.
- All resource lookups use tenant-scoped helpers: `getAgentById(req.guest.businessId, id)` (`db-pg.js:471-477`), `getTouchpointById(businessId, id)` (`:550-557`), `getLeadById(businessId, id)` and CRM helpers (`:1033-1093`).
- Conversation access requires `conversation.business_id === req.guest.businessId`, mirroring the authenticated check at `server.js:2031-2035` and the public-touchpoint check at `:3438-3443`.
- Guest handlers must not call `getConversationById(id)` without the business check; `getConversationById` itself is not tenant-scoped (`db-pg.js:689-699`).
- Referencing a resource id belonging to another tenant returns `404`, not `403`, to avoid confirming existence.

### C.5 Expiration and revocation (PROPOSED)

- Absolute session expiry, idle expiry, tenant `expires_at`, and revocation are checked on every request (§C.3).
- `POST /v1/guest/session/revoke` (or `DELETE /v1/guest/session`) sets `revoked_at` and `revoked_reason='user'`; tenant status is not set to a non-allowed value.
- Operator/abuse revocation sets `revoked_reason='operator'` or `'abuse'`; cleanup-expired sessions use `revoked_reason='expired'`. The same update primitive supports an emergency global kill switch (`PROPOSED`, `NOT IMPLEMENTED` today).
- Revocation is immediate; no refresh token is issued. A new guest session creates a new tenant and new identity.

### C.6 Privilege escalation prevention (PROPOSED + VERIFIED EXISTING)

| Control | Evidence / status |
|---|---|
| Guest tokens use `Guest` scheme; `requireAuth` accepts only `Bearer` | `server.js:508-510` — `VERIFIED EXISTING` |
| No guest `users` row, so `findUserById(payload.sub)` cannot resolve a guest | `server.js:524-527`, `db-pg.js:125-130` — `VERIFIED EXISTING` behaviour, `PROPOSED` guest design |
| No guest `sessions` row, so `findSession(payload.sid)` cannot resolve a guest | `server.js:519-522`, `db-pg.js:205-210` — `VERIFIED EXISTING` behaviour, `PROPOSED` guest design |
| `is_platform_owner` remains DB-authoritative for registered users; guest has no user row | `server.js:535-556`, `db-pg.js:135-140` — `VERIFIED EXISTING` |
| Guest routes do not mount `requireCapability` or `requirePlatformOwner` | `services/require-capability.js:42-98` — `PROPOSED` routing decision |
| Guest handlers use explicit tenant allowlist; no fall-through to registered handlers | `server.js:6367-6370` JSON 404 for unknown `/v1` — `VERIFIED EXISTING` + `PROPOSED` |

### C.7 IDOR and tenant-enumeration protection (PROPOSED)

- Resource ids are UUIDs (`crypto.randomUUID()`); tracking ids remain 16-hex CSPRNG values (`server.js:2628-2644`), never derived from tenant ids.
- No endpoint accepts `businessId`, `tenantId`, `userId`, or `ownerId` in body/query/header for authorization. Any such field is ignored and must fail validation if present.
- Uniform `404` for unknown/foreign agent, conversation, touchpoint and lead ids.
- No guest-facing list endpoint that enumerates tenants, users, or businesses. Admin routes remain platform-owner only (`server.js:6073-6373`).
- Token hash lookups are indexed; rate limits prevent brute-force probing (§F).

---

## D. API design

All endpoints below are `PROPOSED`. Common conventions:

- P2/P3 endpoint contracts are defined here, but the routes must remain flag-off/not externally mounted until the P4 cleanup and monitoring gate passes. P7 is the only phase that may expose them externally.
- Approved MVP capability allowlist: `POST /v1/guest/sessions`, `GET /v1/guest/session`, `DELETE /v1/guest/session`, `POST /v1/guest/agents/:agentId/messages`, and `GET /v1/guest/conversations/:conversationId/messages`. No conversion, admin, identity, billing, order, commercial, webhook, touchpoint CRUD, product CRUD, lead CRUD, or outbound email capability is exposed.
- All routes are under `/v1/guest/*` and pass through the existing general API limiter (`app.use('/v1', apiLimiter)`, `server.js:423`) plus the guest-specific limiters defined below.
- JSON body limit remains `100kb` (`server.js:356-357`); parse errors return `400`, oversized bodies `413` (`server.js:6388-6393`).
- Guest credential format: `Authorization: Guest <opaque-token>`.
- Error body shape: `{ "error": "CODE", "message": "..." }`, with no tenant ids or internal row ids in guest-visible errors.
- Guest authorization never grants access to `/v1/agents`, `/v1/touchpoints`, `/v1/leads`, `/v1/analytics`, `/v1/billing`, `/v1/identity`, `/v1/admin`, `/v1/orders`, `/v1/commercial`, or `/v1/business` — those remain registered-only (`server.js:1129-1141`, `:548-556`).

### D.1 Create guest session

| Field | Value |
|---|---|
| Method / route | `POST /v1/guest/sessions` |
| Authentication | None; public, feature-flag gated. No registered token accepted. |
| Rate limit | `PROPOSED`: 5 requests / IP / hour; global cap 500 active guest tenants; failure counter per IP. Existing `authLimiter` is 20/15min (`server.js:388-394`) but is not reused. |
| Tenant scoping | Server creates a new tenant; no client input can select or influence an existing tenant. |

Request:

```json
{}
```

Optional, non-authoritative hints (server may ignore): `displayName` (≤80 chars), `locale` (`^[a-z]{2,8}$`). No `businessId`, `tenantId`, `userId`, `agentId`, or `plan` is accepted.

Response `201`:

```json
{
  "token": "<base64url 256-bit>",
  "tokenType": "Guest",
  "expiresAt": "2026-11-27T14:00:00.000Z",
  "idleExpiresAt": "2026-11-27T02:30:00.000Z",
  "agentId": "<uuid>",
  "capabilities": ["agent.chat", "session.validate", "session.revoke"]
}
```

Validation rules (`PROPOSED`): reject any body containing tenant/business/user/plan keys with `400 INVALID_GUEST_FIELD`; reject malformed locale; reject when feature flag disabled or global cap reached.

Errors: `400 INVALID_GUEST_FIELD`, `403 GUEST_MODE_DISABLED`, `429 GUEST_SESSION_LIMIT`, `503 GUEST_BACKEND_UNAVAILABLE`.

### D.2 Validate guest session

| Field | Value |
|---|---|
| Method / route | `GET /v1/guest/session` |
| Authentication | `requireGuest` |
| Rate limit | `PROPOSED`: 60 requests / session / minute. |
| Tenant scoping | Tenant derived from token only; response contains no tenant id. |

Response `200`:

```json
{
  "active": true,
  "expiresAt": "2026-11-27T14:00:00.000Z",
  "idleExpiresAt": "2026-11-27T02:35:00.000Z",
  "capabilities": ["agent.chat", "session.validate", "session.revoke"]
}
```

Errors: `401 GUEST_SESSION_INVALID` (forged/expired/revoked), `429 RATE_LIMITED`.

### D.3 Guest agent interaction

| Field | Value |
|---|---|
| Method / route | `POST /v1/guest/agents/:agentId/messages` |
| Authentication | `requireGuest` |
| Rate limit | `PROPOSED`: 10 messages / session / minute; 30 requests / IP / minute; hard cap 50 messages and 50 Groq executions per session. Existing public-chat limiter is 30/min (`server.js:400-406`) and AI limiter 20/min (`:379-385`). |
| Tenant scoping | `getAgentById(req.guest.businessId, req.params.agentId)` must succeed; conversation must belong to same business and agent. |

Request:

```json
{
  "message": "What services do you offer?",
  "conversationId": "<uuid optional>",
  "customerName": "Ada",
  "targetLanguage": "en"
}
```

Validation (`PROPOSED`, aligned with existing public chat at `server.js:3404-3431`): `message` required, trimmed, ≤2000 chars; `customerName` ≤120 chars; `targetLanguage` ISO-like `^[a-z]{2,8}$`; `conversationId` UUID string when present. Unknown/foreign `conversationId` returns `404` with the same body as a missing resource.

Response `200`: same shape as `runConversationEngine` (`server.js:3247`, `:3461`) including assistant reply and conversation state; no other tenant data.

Errors: `400 VALIDATION_FAILED`, `401 GUEST_SESSION_INVALID`, `404 AGENT_NOT_FOUND` / `CONVERSATION_NOT_FOUND`, `409 GUEST_LIMIT_REACHED`, `429 RATE_LIMITED`, `502 AGENT_UNAVAILABLE`.

Supporting endpoint `GET /v1/guest/conversations/:conversationId/messages` (`PROPOSED`) returns messages only when `conversation.business_id === req.guest.businessId`; uses `listConversationMessages` (`db-pg.js:726-732`). Same auth, rate limit and tenant rules.

### D.4 Terminate guest session

| Field | Value |
|---|---|
| Method / route | `DELETE /v1/guest/session` (alias `POST /v1/guest/session/revoke` is `PROPOSED` for clients that cannot send DELETE) |
| Authentication | `requireGuest` |
| Rate limit | `PROPOSED`: 10 requests / session / minute. |
| Tenant scoping | Only the token-derived session can be revoked. |

Response `200`:

```json
{ "revoked": true, "deletedAt": "<estimated cleanup timestamp>" }
```

Errors: `401 GUEST_SESSION_INVALID`, `429 RATE_LIMITED`. Revocation is idempotent for an already-revoked but still-present session; if the row is gone, return `401`.

### D.5 Guest-to-registered-account conversion (PROPOSED, DEFERRED — NOT IN MVP)

| Field | Value |
|---|---|
| Method / route | `POST /v1/guest/session/convert` |
| Authentication | Both `Authorization: Bearer <registered JWT>` via unchanged `requireAuth` **and** `Authorization: Guest <token>` via `requireGuest` (guest token may be supplied in `X-Guest-Token` if dual Authorization headers are impractical; either way both identities are server-verified). |
| Rate limit | `PROPOSED`: 1 successful conversion per guest session; 5 attempts / IP / hour. |
| Tenant scoping | Source tenant from guest token; destination tenant from `req.business.id` loaded by `requireAuth`. No client-supplied tenant id is used. |

Request:

```json
{ "confirm": true }
```

Response `200`:

```json
{ "converted": true, "copied": { "agents": 1, "conversations": 1, "leads": 0 }, "guestSessionRevoked": true }
```

Rules: destination must be a newly registered account that has completed normal registration/verification; the guest token is never reused as a login credential; conversion must re-check `PLAN_LIMITS` for the destination plan; the whole copy runs in one transaction; on success the guest session is revoked with reason `converted` and the guest tenant is scheduled for immediate cleanup. Full mechanics in §G. P0 decision: conversion is deferred and this route is not part of the MVP, not mounted, and not included in the P2/P3 external surface.

Errors: `400 CONVERSION_CONFIRM_REQUIRED`, `401` for either missing/invalid credential, `409 GUEST_SESSION_EXPIRED`, `409 CONVERSION_LIMIT_EXCEEDED`, `409 ALREADY_CONVERTED`, `429 RATE_LIMITED`.

---

## E. Session lifecycle

### E.1 Lifecycle sequence

`Create → Active → Expired/Revoked → Cleanup → Deleted` (`PROPOSED`). `PENDING_CLEANUP` is derived by query, not stored in `guest_tenants.status`.

1. **Create:** §C.1; row states are `active`; `guest_tenants.expires_at` is set in the same transaction as the session absolute expiry.
2. **Active:** each valid request extends `idle_expires_at` only, capped by `absolute_expires_at` and `guest_tenants.expires_at`.
3. **Expired/Revoked:** middleware stops accepting the token; no status value outside the database CHECK is written.
4. **Cleanup:** the external one-shot Render Cron Job acquires the sweep-level advisory lock, selects eligible tenants with `FOR UPDATE SKIP LOCKED`, and for each tenant opens a transaction. It re-locks the `guest_tenants` row, verifies that its `business_id` references an existing business with no registered `users` or `sessions` rows and that the business is the one associated with this guest tenant, sets allowed status (`expired` or `revoked`) and session `revoked_reason='expired'` where needed, deletes the `guest_sessions` row (counters cascade), then explicitly deletes the verified guest `businesses` row. Deleting that business cascades to `guest_tenants` and all business-owned domain rows.
5. **Deleted:** no guest rows remain; registered businesses are never selected or deleted by guest cleanup.

Corrected guest-business cleanup sequence: verify association first, delete guest session ledger second, explicitly delete the guest business third, rely only then on forward cascades, and assert that no `guest_tenants`, `guest_sessions`, or business-owned rows for that id remain.

### E.2 Concrete initial TTL values (PROPOSED)

| Setting | Initial value | Rationale / trade-off |
|---|---|---|
| Absolute session TTL | 12 hours | Long enough for a meaningful trial; bounds maximum data residency. `guest_tenants.expires_at` is set to the same timestamp in the creation transaction. |
| Idle timeout | 30 minutes | Abandoned browsers stop counting as live quickly; longer reduces accidental logouts. |
| Stored cleanup status | Never `pending_cleanup` | `PENDING_CLEANUP` is derived from expiry/revocation plus grace. Allowed stored tenant statuses remain `active`, `expired`, `revoked`, `converted`, `deleted`. |
| Absolute lifetime extension | Never | Prevents an active client from keeping data indefinitely. |
| Cleanup grace after expiry | 15 minutes | Allows in-flight requests to finish and gives monitoring a window to see the expired state before deletion. |
| Cleanup frequency | Every 1 minute | Bounds worst-case deletion delay (~27h from creation with 12h TTL + grace). Higher frequency increases DB load; lower frequency increases retention. |
| Cleanup batch size | 500 tenants per tick | Avoids long locks and statement timeouts. |
| Cleanup retry | 3 attempts with 30s / 2m / 10m backoff | Handles transient DB errors without a hot retry loop. |
| Conversion window | Guest session must still be `ACTIVE` | Prevents resurrection of already-cleaned data. |

These are design defaults only. Existing registered sessions use `SESSION_TTL_DAYS` default 7 (`config/env.js:211`, validated at `:91-95`); guest TTL must not reuse or alter that setting.

### E.3 Retry behaviour and idempotency (PROPOSED)

- Cleanup ticks are idempotent: each tick acquires the sweep-level advisory lock, selects only rows still in a derived non-active state beyond the grace window, and uses `FOR UPDATE SKIP LOCKED` so concurrent invocations cannot process the same tenant.
- A failed delete leaves rows untouched for the next attempt; no partial delete is visible because each tenant cleanup is one transaction containing the session delete and explicit guest business delete.
- Failed ticks retry at 30s / 2m / 10m. After three failed attempts the script emits a structured `guest_cleanup_failure` log with batch id, tenant count, error class, retry count, and oldest pending age, exits non-zero, and triggers the configured Render Cron Job failure notification; no rows are silently dropped.
- Revocation endpoints are idempotent (`revoked_at` set once with the first reason preserved).

### E.4 Orphaned-record handling (PROPOSED)

| Condition | Handling |
|---|---|
| `guest_sessions` row without `guest_tenants` | FK prevents creation; if observed, delete session row and report a data-integrity failure through the cleanup failure channel. |
| `guest_tenants` row without `businesses` row | FK prevents creation; if observed, delete tenant row and report a data-integrity failure. |
| `businesses` row with no `guest_tenants` row | Treat as registered/unknown; never auto-delete. Report if created by a guest code path. |
| `businesses` row referenced by registered `users` or `sessions` | Hard skip for guest cleanup; report and abort that tenant's deletion. Registered businesses are never eligible. |
| Guest tenant past `expires_at` but still `active` status | Cleanup sets status to allowed value `expired` (or `revoked` when revoked), then explicitly deletes the verified guest business; middleware already rejects it. |
| Converted guest tenant with copied data | Conversion is deferred out of MVP. If implemented later, revoke session, delete the verified guest business after grace; destination data is owned by the registered business and is never deleted by guest cleanup. |
| No pre-existing guest orphans | `VERIFIED EXISTING`: no guest tables or guest code exist today. |

### E.5 Cleanup failure monitoring (PROPOSED)

- Emit structured JSON log fields: `guest_cleanup_success_total`, `guest_cleanup_failure_total`, `guest_cleanup_oldest_pending_age_seconds`, `guest_active_sessions`, `guest_expired_uncleaned`, `guest_creation_rate`, `guest_revoked_total`, plus `batch_id`, `tenant_id`, `business_id_hash`, `error_class`, and `attempt`.
- Approved execution/reporting path: Render Cron Job invokes the one-shot cleanup script every 1 minute; each tick logs structured JSON to the platform log stream; exhausted retries exit non-zero and trigger the Render Cron Job failure notification to the operator. No in-memory-only or unconfigured alert path satisfies the gate.
- P4 fails if three consecutive ticks emit failures, oldest pending age exceeds 1 hour, active sessions exceed the configured cap, or a non-zero cleanup exit does not produce an operator-visible notification.

---

## F. Abuse prevention

### F.1 Rate limiting

| Surface | Verified existing | Proposed guest limit |
|---|---|---|
| General `/v1` | 300 / 15min per IP (`server.js:368-376`, mounted `:423`) | Applies unchanged to guest routes. |
| AI | 20 / min per IP (`server.js:379-385`, mounted `:424`) | Guest agent calls additionally capped per session (10/min). |
| Public chat | 30 / min per IP (`server.js:400-406`, mounted `:425`) | Guest surface gets its own limiter; do not reuse `/v1/t` limits as a substitute. |
| Auth | 20 / 15min (`server.js:388-394`, mounted `:428-429`) | Conversion attempts: 5/IP/hour. |
| Session creation | none | 5/IP/hour + 500 global active tenants. The global cap is enforced transactionally with a PostgreSQL advisory lock, not by an in-memory counter. |
| Session validation | none | 60/session/min. |
| Agent interaction | none for guests | 10/session/min + 30/IP/min + 50 messages/session hard cap. |

Rate limiters are skipped when `NODE_ENV=test` (`server.js:421-430`); guest tests must explicitly enable or unit-test the limiter configuration rather than relying on the default suite.

### F.2 Session creation abuse (PROPOSED)

- Per-IP and global caps from §F.1.
- Reject any client-supplied tenant/business/user/plan field; this blocks "create many tenants into someone else's workspace" attempts.
- Hash `client_ip_hash` for correlation without storing raw IP in the guest ledger.
- No email verification or outbound email for guests, so verification-email bombing is not introduced.
- Global kill switch can disable creation immediately while allowing existing sessions to expire naturally (feature flag, §I.2).

### F.3 Automated bot traffic (PROPOSED)

- Uniform errors for invalid/foreign resources; no tenant enumeration oracle.
- UUID resource ids and opaque tokens; no sequential ids.
- Honeypot/timing heuristics may be added later (`FUTURE / NOT IMPLEMENTED`); no new dependency is introduced by this design.
- Abuse monitoring uses counters in §E.5; emergency revoke uses the same primitive as `revokeSession/revokeUserSessions` (`db-pg.js:213-230`).

### F.4 Request-size limits

- `VERIFIED EXISTING`: JSON and urlencoded bodies limited to `100kb` (`server.js:356-357`); oversized payloads return `413` (`server.js:6391-6393`).
- `VERIFIED EXISTING`: public chat message ≤2000 chars (`server.js:3404-3408`), customer name ≤120 chars (`:3410-3420`), language code pattern (`:3422-3431`), agent knowledge fields ≤20,000 chars (`server.js:2646-2693`).
- `PROPOSED`: guest messages inherit the 2000-char cap; guest server-provisioned agent knowledge is server-controlled and not client-supplied in the initial scope.

### F.5 Agent execution limits (PROPOSED)

- 50 messages and 50 Groq executions per guest session absolute cap; one assistant turn increments both counters.
- The usage-counter row is locked and incremented in a committed transaction before any Groq call; limit reached returns `409 GUEST_LIMIT_REACHED` and does not call the provider. Provider failures consume the increment with no refund.
- 10 messages/minute/session plus 30 requests/minute/IP; these are additional to the existing AI limiter, not substitutes for the hard cap.
- Reuse `PLAN_LIMITS` for chat-derived lead capture (`server.js:2337-2341,2387-2393`) so guest leads cannot exceed Free-tier lead count; no lead CRUD endpoint is in the MVP.
- Agent lookups are tenant-scoped (`db-pg.js:471-477`); no guest can execute another tenant's agent.

### F.6 Storage limits (PROPOSED)

- One server-provisioned agent per guest tenant (Free limit is 1: `plan-limits.js:10-16`).
- Future guest CRUD surface must enforce Free limits: 5 touchpoints, 5 products, 15 leads (`plan-limits.js:10-16`) using existing `count*` helpers.
- Cap conversation messages per session (initial proposal: 200) and estimated storage bytes in `guest_usage_counters`.
- Global cap on active guest tenants bounds aggregate database growth.

### F.7 Resource exhaustion (PROPOSED)

- Cleanup batches bounded to 500 tenants/tick; transactions per tenant avoid long locks.
- Rate limits applied before `requireGuest` to avoid DB work for floods.
- No unbounded in-memory guest cache; all state is queryable in PostgreSQL.
- Existing process safeguards remain: Helmet (`server.js:5`), CORS allowlist (`:335-348`), body limits (`:356-357`), JSON 404 for `/v1` (`:6367-6370`), graceful shutdown (`:6421-6438`).

### F.8 Abuse monitoring and emergency revocation (PROPOSED)

- Structured logs, non-zero exit status, operator notification, and thresholds from §E.5.
- Emergency revoke: bulk `UPDATE guest_sessions SET revoked_at = now(), revoked_reason='operator' WHERE ...` plus feature-flag disable; cleanup then uses the same explicit guest-business deletion sequence.
- No admin UI for guest revocation exists (`NOT IMPLEMENTED`); an operator script/API would be part of a later phase and is not required for MVP cleanup.

---

## G. Guest-to-registered-account conversion

### G.1 Supported conversion (PROPOSED, later phase)

Supported flow: a guest explicitly claims their own guest activity into a **newly registered** account using both server-verified credentials.

Steps:

1. User completes the existing registration flow (`POST /v1/auth/register` at `server.js:563-632`), email verification (`:634-644`), and login (`:674-703`). This creates a real `users` row, real `sessions` row and registered `businesses` row.
2. Client calls `POST /v1/guest/session/convert` with the registered Bearer token and the still-active guest token.
3. `requireAuth` loads `req.user`/`req.business` exactly as today (`server.js:504-533`). `requireGuest` resolves the source guest tenant independently. Neither identity is derived from the other.
4. Server verifies the guest session is `ACTIVE`, not already converted, and that source tenant ≠ destination business.
5. In one transaction: copy guest-owned rows (server-provisioned agent, touchpoints if any, conversations, messages, leads, products/funnel events if in scope) to new ids under `req.business.id`, remapping all foreign keys; re-check `PLAN_LIMITS` for the destination plan (`plan-limits.js:9-49`); set `converted_to_business_id`/`converted_at`; revoke guest session with reason `converted`; schedule immediate guest cleanup.
6. Return only counts and completion status. The guest token is invalidated and never accepted again.

Controls:

- No client-supplied tenant id is read or trusted; source comes from `requireGuest`, destination from `requireAuth`.
- No cross-tenant transfer: the only copy direction is guest tenant → newly registered tenant belonging to the authenticating user.
- Guest credentials are never reused: the registered account uses its own email/password and JWT/session.
- No other business's data is readable during conversion: all reads use the guest business id and all writes use `req.business.id`.
- The guest tenant is deleted after conversion; destination data persists under normal registered rules.

**Status:** `PROPOSED` / `NOT IMPLEMENTED` / `DEFERRED OUT OF MVP`. P0 decision: conversion is not a release blocker and must not be mounted or exposed with P2/P3. Existing `assignLeadUser` and `createCrmNote` already verify that a user belongs to the same business before writing (`db-pg.js:1033-1093`), which is the correct pattern for any future remapping work.

### G.2 Not supported / future possibilities

| Scenario | Status | Reason |
|---|---|---|
| Merge guest data into an existing registered business by supplied business id | NOT SUPPORTED | Client-supplied tenant id would authorize cross-tenant transfer. |
| Use a guest token as a permanent login credential | NOT SUPPORTED | Guest identity is temporary and has no user row by design. |
| Convert after guest expiry/cleanup | NOT SUPPORTED | Source data is intentionally deleted. |
| Guest-to-guest transfer | NOT SUPPORTED | No ownership proof beyond each guest's own token. |
| Email-claimed guest session / signed invite handoff | FUTURE / NOT IMPLEMENTED | Requires additional token design and verification not covered here. |
| Conversion into a platform owner/admin business | NOT SUPPORTED by design | Guest capability set never grants admin/founder access (`server.js:548-556`). |

---

## H. Testing and acceptance criteria

All tests below are `PROPOSED`. Existing test infrastructure: `tests/helpers/test-db.js:1-25,33-82` uses schema `touchpoint_test`, applies `schema-pg.sql` and migrations `012-016`; future guest migration must be added to `MIGRATION_FILES` and guest tables to `TABLES_TO_TRUNCATE`. Existing auth/isolation patterns: `tests/phase2-auth.test.js:61-72,205-220`, `tests/phase4-public-touchpoints.test.js:263-314`, `tests/phase5-leads.test.js:114-123,291-328`, `tests/phase8-deploy.test.js:98-112`, `tests/phase14-platform-owner.test.js:96-217`.

| # | Test case | Acceptance criterion |
|---|---|---|
| 1 | Session creation | One transaction creates one `guest_tenants`, one `guest_sessions`, one `businesses`, one Free subscription, one `guest_usage_counters`, and one server-provisioned agent; advisory lock covers active-count check and insert; response contains no tenant/business/user id; raw token is not stored in DB. |
| 2 | Creation field validation | Requests containing `businessId`, `tenantId`, `userId`, `agentId` or `plan` are rejected with `400 INVALID_GUEST_FIELD`; no extra rows created. |
| 3 | Session validation | Active token returns `200` and extends only `idle_expires_at`; `absolute_expires_at` unchanged. |
| 4 | Absolute expiry | Token past `absolute_expires_at` returns `401` even if idle timeout was recently refreshed. |
| 5 | Idle expiry | Token past `idle_expires_at` but before absolute expiry returns `401`. |
| 6 | Revocation | `DELETE /v1/guest/session` sets `revoked_at`; subsequent calls return `401`; idempotent for still-present revoked rows. |
| 7 | Unauthorized access | Guest token sent to every registered prefix (`/v1/agents`, `/v1/touchpoints`, `/v1/leads`, `/v1/analytics`, `/v1/billing`, `/v1/identity`, `/v1/admin`, `/v1/orders`, `/v1/commercial`, `/v1/business`, `/v1/ai`) returns `401`; registered Bearer token sent to `/v1/guest/*` returns `401`. |
| 8 | Cross-tenant access | Guest A cannot read/mutate Guest B or registered tenant agents, conversations, touchpoints, leads or bookings by id; all return `404`. |
| 9 | Forged tenant ids | Supplying another tenant's id in body/query/header never changes the resolved `req.guest.businessId`; audit query shows writes only to the token-derived business. |
| 10 | Session replay | A revoked/expired/deleted token cannot be replayed; token hash lookup misses after cleanup; no second tenant is created. |
| 11 | Cleanup success | After TTL + grace, worker verifies the tenant/business association, deletes the guest session, explicitly deletes the guest `businesses` row, and confirms cascade deletion of `guest_tenants` and domain rows; registered businesses remain unchanged. |
| 12 | Cleanup failure | Injected DB error leaves rows intact for retry, emits structured failure log and non-zero exit after exhausted retries, and no partial cascade is visible; after retries succeed, rows are deleted. |
| 13 | Orphan handling | Synthetic orphan fixtures, including a business with registered `users`/`sessions`, are detected and reported; no registered business is deleted by guest cleanup. |
| 14 | Rate limits | With limiters enabled (not `NODE_ENV=test` skip), creation, validation and agent interaction limits return `429` and do not invoke downstream DB/Groq work. |
| 15 | Agent execution limits | Counters are locked and incremented before any Groq call; the 51st message/execution returns `409 GUEST_LIMIT_REACHED` without calling the AI provider, and provider failures consume the increment with no refund. |
| 16 | Storage limits | Free-tier caps (1 agent, 5 touchpoints, 5 products, 15 leads) are enforced for any future guest CRUD surface using existing `count*` helpers. |
| 17 | Webhook integrity | Existing HMAC-verified webhooks remain public and signature-checked; guest tokens have no effect (`tests/phase8-deploy.test.js:164-184`). |
| 18 | Conversion success (future, deferred) | If conversion is later implemented: both credentials required; copy occurs only from guest token tenant to authenticated user's business; FK remap valid; guest session revoked; destination data persists after guest cleanup. Not an MVP release test. |
| 19 | Conversion negatives (future, deferred) | If conversion is later implemented: missing/invalid guest token, missing/invalid JWT, expired guest, foreign business id, plan-limit breach and repeat conversion are rejected without copying or mutating rows. Not an MVP release test. |
| 20 | Fresh and upgraded DB | New migration applies to fresh schema and upgrades an existing DB via `scripts/apply-migration.js:37-60`; test helper migration list updated; constraints reject `pending_cleanup` status and missing/duplicated guest associations. |

---

## I. Migration and rollout strategy

### I.1 Database migration sequence (PROPOSED; no migration files created now)

1. Add migration `017-guest-mode.sql` creating `guest_tenants`, `guest_sessions`, `guest_usage_counters` with the constraints/indexes from §B. Make it idempotent (`CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`) consistent with existing migrations (`migrations/012-016`).
2. Mirror the tables into `schema-pg.sql` so fresh installs match upgraded installs.
3. Add the migration filename to `tests/helpers/test-db.js:76-82` and the new tables to `TABLES_TO_TRUNCATE` (`:44-73`).
4. Add guest tables to `scripts/cleanup-pg.js:32-50` only if full-wipe semantics should include them; do not use full truncate as the guest expiry mechanism.
5. Deploy code with `GUEST_MODE=off`, then enable and verify the external Render Cron Job cleanup, then enable P2/P3 endpoints only after the P4 gate passes.

Migration order must be: migration first (backward compatible: no existing rows/columns changed), then application code that reads/writes the new tables. No existing table or column is altered in the initial design. The cleanup contract is part of P1/P4 acceptance: the FK direction remains `guest_tenants → businesses`, so implementation must not rely on backward cascade, must not store `pending_cleanup`, and must not delete a business unless its guest-tenant association is verified and no registered `users`/`sessions` reference it.

### I.2 Feature flag strategy (PROPOSED; P0 DECISION RESOLVED)

- Mechanism: a validated server-side configuration value (`GUEST_MODE`) with allowed values `off`, `internal`, `canary`, `on`; default and any invalid/unset value resolve to `off`. It is evaluated only on the server; no client flag, body field, query value, or plan check can enable Guest Mode.
- Semantics: `off` blocks session creation and causes `requireGuest` to reject all guest routes; `internal` allows only non-external test traffic while P2/P3 remain externally inaccessible; `canary` and `on` are not permitted until the P4 cleanup/monitoring gate passes and P7 explicitly enables them.
- Kill switch: setting `GUEST_MODE=off` blocks new sessions immediately and can bulk-revoke existing guest sessions with `revoked_reason='operator'` (§F.8). Registered flows are unaffected.
- P0 decisions recorded here: feature flag semantics are server-side default-deny; scheduler is an external one-shot Render Cron Job; failure reporting is structured logs plus non-zero exit plus scheduler notification; backup treatment follows the existing 14-dump window with disclosure; conversion is deferred; MVP capability allowlist is §D.1-D.4 only.

### I.3 Staging validation (PROPOSED)

- Fresh database: apply `schema-pg.sql` + all migrations; confirm guest tables present.
- Upgraded database: apply only the new migration; confirm `_schema_migrations` entry and no changes to registered data.
- Run full existing suite (`package.json:20`) plus §H guest suite.
- Confirm `GUEST_MODE=off/internal` keeps P2/P3 guest routes externally inaccessible; no browser/client or public origin can reach them before the P4 gate.
- Run rate-limit tests with limiters enabled despite the `NODE_ENV=test` skip (`server.js:421-430`).
- Verify production-shaped CORS/body limits and SPA/public routes remain unchanged (`server.js:335-357,6372-6382`).

### I.4 Production rollout (PROPOSED)

1. Apply migration during a low-traffic window; verify health endpoint (`/v1/health`, `server.js:2508-2523`, `render.yaml:28`).
2. Deploy guest code with `GUEST_MODE=off`; P2/P3 routes remain externally inaccessible; confirm registered 401/isolation tests still pass.
3. Enable the approved external one-shot Render Cron Job cleanup schedule and verify the §E.5 structured logs, retry behavior, non-zero failure exit, and operator notification before any external guest traffic.
4. Set `GUEST_MODE=internal` only for non-external staging/internal traffic; watch §E.5 fields.
5. Only after P4 passes, set `canary` then `on`; keep `off` kill switch ready.

### I.5 Rollback plan (PROPOSED)

- Immediate: set `GUEST_MODE=off` and bulk-revoke guest sessions; P2/P3 become externally inaccessible; registered traffic continues.
- Code rollback: redeploy previous image; guest rows remain but are unreachable. Keep the external cleanup cron enabled or execute a one-off cleanup so data does not linger.
- Schema rollback: drop guest tables only after code rollback, cleanup completion, and backup verification. Dropping tables deletes guest data permanently; treat as a destructive, separately approved operation.
- Do not roll back by weakening `requireAuth` or by pointing guest traffic at registered handlers.

### I.6 Monitoring and operational alerts (PROPOSED)

Structured logs and scheduler notifications cover: guest creation rate spike, active-session cap reached, expired-uncleaned count, cleanup failures with non-zero exit, oldest pending age, rate-limit 429 spike, agent-execution cap hits, and any guest token observed on a registered route (should be impossible and indicates a routing defect). Conversion telemetry is deferred with the conversion route.

---

## J. Implementation breakdown (design-level)

| Phase | Scope | Dependencies | Files likely to change | Verification checkpoint | Rollback |
|---|---|---|---|---|---|
| 0. Contract freeze | Confirm endpoint contracts, TTL values, flag semantics, MVP allowlist, conversion deferral, backup treatment, scheduler, and failure reporting. | Product/security sign-off on §I.2 decisions. | This design document only. | Written acceptance of §D, §E, and §I.2 values. | None; design-only. |
| 1. Persistence | Guest tables, indexes, DB helpers, creation transaction/advisory lock, test fixtures. | Phase 0. | New migration under `migrations/`; `schema-pg.sql`; `db-pg.js`; `tests/helpers/test-db.js`; `scripts/cleanup-pg.js`. | Fresh + upgraded DB tests; explicit guest-business deletion cascade and registered-business protection proven. | Drop new tables after verifying no guest rows/code. |
| 2. Identity surface | `requireGuest`, create/validate/revoke endpoints, server-side default-deny flag. | Phase 1. | `server.js`; new guest middleware/service module; `config/env.js` only if flag configuration is added; tests. | §H tests 1-7, 10; guest token rejected by `requireAuth`; routes externally inaccessible. | Flag off; remove routes/middleware. |
| 3. Agent interaction | Guest message endpoint, conversation ownership checks, locked AI usage counters. | Phase 2. | `server.js`; `db-pg.js` if helper gaps found; new guest service module; tests. | §H tests 8, 14-16; engine not called after cap; routes externally inaccessible. | Flag off; disable guest route mount. |
| 4. Cleanup & monitoring | External one-shot Render Cron Job, advisory/row locks, explicit guest-business deletion, retries, structured failure reporting, orphan handling. | Phases 1-3. | New cleanup script; `package.json` script if needed; `render.yaml` only when deployment config for the cron is approved; tests. | §H tests 11-13; failure injection produces non-zero exit and operator-visible notification. This is the external-release gate. | Stop cron; rows expire logically until manual cleanup; keep P2/P3 inaccessible. |
| 5. Conversion (deferred) | Not in MVP; future dual-auth claim flow, transactional copy, limit checks. | Not a release dependency; would require a later product decision. | `server.js`; new conversion service; `db-pg.js`; tests if approved later. | §H tests 18-19 only if implemented later. | Not mounted; no rollback state. |
| 6. Client integration | Guest UI state, separate token storage, kill-switch aware messaging. | Phase 4 gate; conversion is not included. | `App.tsx`, `components/AuthGate.tsx`, `services/auth.ts`, `types.ts`, guest entry component; tests. | Guest token never enters registered token key; registered UI unchanged; UI surface matches MVP allowlist. | Revert client changes; server flag off. |
| 7. Rollout | Staging, canary, production enable, alert tuning. | All previous phases. | Deployment configuration only if scheduler/monitoring requires it. | §I staging/production checklist; existing suite green. | Flag off + bulk revoke; schema rollback separately approved. |

No completion claim is made for any phase; this is a proposed sequence only.

---

## K. Threat model and OWASP evaluation

| ID | Attack scenario | Control | Residual risk | Status |
|---|---|---|---|---|
| T1 | **OWASP A01 broken access control:** attacker sends guest token to `/v1/agents` or `/v1/leads`. | Guest scheme is not `Bearer`; `requireAuth` rejects at `server.js:508-510`; guest routes not added to gate `:1129-1141`. | Misrouting during implementation could expose a handler; mitigated by §H test 7. | `VERIFIED EXISTING` + `PROPOSED` |
| T2 | **BOLA:** guest guesses another agent/conversation id. | UUIDs; `getAgentById(businessId,id)` (`db-pg.js:471-477`); explicit conversation business check (pattern at `server.js:2031-2035,3438-3443`); uniform 404. | If a handler forgets the business check, IDOR possible; mitigated by §H tests 8-9. | `PROPOSED` |
| T3 | **IDOR via client-supplied tenant id:** request body includes `businessId` of a registered tenant. | No tenant id accepted anywhere; `requireGuest` is sole source; validation rejects tenant fields. | Future endpoint could accidentally accept it; mitigated by §H test 9 and code review gate. | `PROPOSED` |
| T4 | **Session fixation:** attacker fixes a known guest token for a victim. | Token is server-generated 256-bit value, never accepted from client input; raw token stored only as hash; new session creates new tenant. | Client-side token theft still possible; mitigated by TLS and separate storage. | `PROPOSED` |
| T5 | **Session replay:** reused revoked/expired token. | Revocation and expiry checked against DB on every request; cleanup deletes rows; no refresh token. | Replay within the valid window if token is stolen; bounded by 12h/30m TTL. | `PROPOSED` |
| T6 | **Cross-tenant data leakage:** guest lead/notification data visible to registered users or other guests. | Guest tenant is separate `businesses` row; all lead/notification functions are business-scoped (`server.js:2329-2419`, `db-pg.js:1033-1093`); cleanup explicitly deletes the verified guest business and domain rows cascade. | Global `email_events`/`email_suppressions` ledgers have no business id (`migrations/013,014`); MVP excludes email flows and lead CRUD. | `VERIFIED EXISTING` + `PROPOSED` |
| T7 | **Privilege escalation:** guest obtains founder/admin capability. | No guest `users`/`sessions`/JWT; `is_platform_owner` DB-only (`server.js:535-556`); guest never mounts `requireCapability`/`requirePlatformOwner`. | Operator error adding guest to admin gate; mitigated by §H test 7. | `VERIFIED EXISTING` + `PROPOSED` |
| T8 | **Resource exhaustion / financial abuse:** bot creates sessions and drains Groq quota. | Creation rate cap, advisory-lock-protected active tenant cap, row-locked per-session message/execution counters checked before Groq calls, existing AI/public-chat rate limits (`server.js:379-406`), storage counters. | Distributed IP rotation can bypass per-IP caps; global cap, per-session hard cap, and kill switch bound damage. | `VERIFIED EXISTING` + `PROPOSED` |
| T9 | **Inadequate session expiration:** guest data lives forever. | Absolute + idle + tenant expiry, 15min grace, 1min external cleanup cron, explicit guest business deletion, retries and non-zero failure reporting. | Cron or notification failure could leave rows; P4 gate blocks external release until proven, retries + manual sweep remain required. | `PROPOSED` |
| T10 | **Backup/privacy residue:** deleted guest PII persists in dumps. | Approved treatment: live guest data is deleted; no special backup rewrite; existing 14-dump backup window continues. | `scripts/backup.js:52-65` retains 14 dumps, so guest PII can remain in backups until rotation; this limitation must be disclosed before external release. | `VERIFIED EXISTING` + `RESOLVED` |
| T11 | **Tenant enumeration:** probing ids or usage to map tenants. | UUIDs, opaque token, uniform 404, no guest list endpoints, rate limits. | Timing side channels remain theoretical; keep errors uniform. | `PROPOSED` |
| T12 | **Conversion abuse:** attacker claims another guest's activity. | Conversion is deferred and not mounted in MVP. If implemented later: requires both registered JWT and exact guest token; source from `requireGuest`, destination from `requireAuth`; single-use and revocation. | If guest token is shared after future enablement, holder can claim that guest's data; bounded by short TTL and explicit confirm. | `DEFERRED` |

---

## Final design decision

**B. MODERATE — CONDITIONAL GO.** The existing monolith provides tenant-scoped persistence, server-generated identifiers, shared AI execution, plan limits, revocation primitives and a proven unauthenticated-but-scoped pattern. The missing pieces for the MVP are a separate guest identity ledger, independent middleware, a restricted `/v1/guest/*` surface, and a real externally scheduled cleanup worker with explicit guest-business deletion and monitoring. Conversion controls are deferred. None of those require changing the registered-user authorization model.

This document is a design only. No source files, migrations, schema files, dependencies, environment variables, deployment configuration, Git staging/commits, pushes, or production data were changed.
