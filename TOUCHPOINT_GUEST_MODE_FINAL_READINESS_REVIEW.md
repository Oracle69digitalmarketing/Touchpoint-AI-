# TouchPoint AI — Guest Mode Final Readiness Review

**Review date:** 2026-11-28
**Review scope:** Independent, read-only readiness review of `TOUCHPOINT_GUEST_MODE_FEASIBILITY_AUDIT.md`, `TOUCHPOINT_GUEST_MODE_TECHNICAL_DESIGN.md`, `TOUCHPOINT_GUEST_MODE_IMPLEMENTATION_ROADMAP.md`, the P1 persistence implementation, and relevant repository controls.
**Review authority:** Review only. No implementation, migration, environment, configuration, deployment, Git, or database change was authorized.
**Evidence basis:** Direct repository inspection plus the supplied verification history. Long test suites were not rerun.

---

## A. Executive decision

**Decision: `CONDITIONAL APPROVE`**

Scope of approval: proceed only with gated P2/P3 implementation work, treating the current P1 persistence layer as internal infrastructure that must be wrapped by server-generated identity and default-deny routing. External staging exposure, canary enablement, and production enablement are not authorized.

Decision rationale:

1. The source design is coherent on the main security boundary: guest credentials use a separate `Guest` scheme, guest identity is resolved only from a server-generated token hash, `requireGuest` must set `req.guest` and never `req.user`/`req.business`, and guest routes must not be added to the registered workspace gate (`TOUCHPOINT_GUEST_MODE_TECHNICAL_DESIGN.md:75-80`, `:248-259`; `TOUCHPOINT_GUEST_MODE_IMPLEMENTATION_ROADMAP.md:132-136`).
2. Existing registered authentication is centralized and currently rejects non-`Bearer` schemes before JWT/session/user resolution (`server.js:504-533`), and the registered workspace gate is explicit (`server.js:1129-1141`). That gives the proposed separation a viable base.
3. P1 persistence is implemented and phase16-tested, including creation rollback, active-cap advisory locking, expiry/revocation filtering, locked usage counters, deletion direction, registered-business protection, and tenant wrappers (`db-pg.js:2949-3425`; `tests/phase16-guest-persistence.test.js:131-358`).
4. The externally visible Guest Mode surface, default-deny flag, guest rate limiters, cleanup job, monitoring, client integration, and rollout configuration are not implemented. They are release blockers, not reasons to reject the design.
5. The full regression suite remains INCOMPLETE rather than PASS. That does not block P2 implementation, but it blocks staging and production release.

Severity summary:

| Severity | Count | Finding IDs |
|---|---:|---|
| `CRITICAL` | 0 | None |
| `HIGH` | 4 | GMR-001, GMR-002, GMR-003, GMR-004 |
| `MEDIUM` | 5 | GMR-005, GMR-006, GMR-007, GMR-008, GMR-009 |
| `LOW` | 1 | GMR-010 |
| `INFORMATIONAL` | 1 | GMR-011 |

---

## B. Findings

### GMR-001 — `HIGH` — Guest API surface, default-deny flag, and guest rate limiters are not implemented

- **Evidence:** No `GUEST_MODE`, `requireGuest`, or `/v1/guest` route exists in `server.js`; the registered gate list omits guest prefixes (`server.js:1129-1141`) and unknown `/v1` routes return JSON 404 (`server.js:6367-6370`). Existing limiters are only general/AI/auth/public-chat/webhook limiters (`server.js:359-430`). `GUEST_MODE` is absent from normalized env keys and live config (`config/env.js:27-51`, `:199-230`) and from deployment env vars (`render.yaml:29-64`).
- **Why it matters:** There is currently no externally callable Guest Mode and no implemented kill switch. Exposing P2/P3 routes before the flag is implemented would violate the default-deny decision (`TOUCHPOINT_GUEST_MODE_TECHNICAL_DESIGN.md:640-644`; `TOUCHPOINT_GUEST_MODE_IMPLEMENTATION_ROADMAP.md:135`, `:378`).
- **Required action:** Implement server-side `GUEST_MODE` with default `off`, invalid/unset resolving to `off`, and route-level enforcement before any guest handler. Implement guest-specific limiters and mount them before `requireGuest`. Keep `/v1/guest` out of the registered `requireAuth` gate.
- **Blocks implementation:** No; this is the P2 implementation scope.
- **Blocks production release:** Yes.

### GMR-002 — `HIGH` — External cleanup worker, cron configuration, and failure notification are not implemented

- **Evidence:** Only P1 cleanup helpers exist (`db-pg.js:3326-3403`). `scripts/cleanup-pg.js:32-53` is a destructive full-wipe `TRUNCATE` requiring `DANGEROUS=1`, not an expiry sweep. `package.json:9-21` has no cleanup/cron script. `render.yaml:21-64` defines only one web service; there is no `cronJobs` section. Structured `guest_cleanup_failure` logs, retries at 30s/2m/10m, non-zero exit after exhausted retries, and Render failure notification are documented but absent (`TOUCHPOINT_GUEST_MODE_TECHNICAL_DESIGN.md:467-490`; `TOUCHPOINT_GUEST_MODE_IMPLEMENTATION_ROADMAP.md:213-242`).
- **Why it matters:** The design makes cleanup the external-release gate. Without it, guest data is effectively persistent after expiry and the 15-minute grace window has no enforcement mechanism.
- **Required action:** Implement the approved one-shot external cleanup script and cron job before any external exposure. Verify transaction-level deletion of the verified guest business, registered-business protection, retries, structured logs, non-zero exit, and operator-visible notification.
- **Blocks implementation:** No; P2/P3 implementation may proceed while routes remain flag-off/inaccessible.
- **Blocks production release:** Yes.

### GMR-003 — `HIGH` — Full regression suite is INCOMPLETE, not PASS

- **Evidence:** Supplied verification history reports the phase16 persistence suite as `10/10` passing with `node --test tests/phase16-guest-persistence.test.js`, but the full suite did not complete: the first attempt failed under host `NODE_ENV=production`/SSL and concurrency conditions; a serial retry with `NODE_ENV=test` reached `118 ok / 0 not ok` before hanging beyond 20 minutes with no final summary. The test script is `npm test` = `node --test tests/*.test.js` (`package.json:20`). Test DB setup requires `DATABASE_URL` and refuses local fallback (`tests/helpers/test-db.js:33-40`).
- **Why it matters:** A partial pass is not regression evidence. The hang root cause was not established during this review and must not be reported as a passing full suite.
- **Required action:** Before staging, complete a full suite run with `NODE_ENV=test`, serial execution if needed, and record a final summary with zero failures and no hang. Diagnose the hang rather than weakening tests.
- **Blocks implementation:** No.
- **Blocks production release:** Yes.

### GMR-004 — `HIGH` — P1 guest helpers accept caller-supplied identity and expiry inputs

- **Evidence:** `createGuestWorkspace` accepts `businessId`, `tenantId`, `sessionId`, `agentId`, `slug`, `tokenHash`, `absoluteExpiresAt`, `idleExpiresAt`, `expiresAt`, `clientIpHash`, `agentName`, and `maxActiveTenants` from the caller (`db-pg.js:2998-3012`) and inserts all of them (`db-pg.js:3044-3067`). `createGuestSession`, `touchGuestSession`, and lifecycle helpers likewise accept internal IDs without authentication (`db-pg.js:3089-3123`, `:3209-3246`). The approved contract requires server-generated IDs/tokens and no client tenant fields (`TOUCHPOINT_GUEST_MODE_TECHNICAL_DESIGN.md:230-238`, `:290`, `:324`; `TOUCHPOINT_GUEST_MODE_IMPLEMENTATION_ROADMAP.md:153`, `:159`).
- **Why it matters:** These helpers are safe only as internal DB primitives. If a P2 endpoint forwards request body values into them, an attacker could influence tenant/business identity, token hash, expiry, or active-cap behavior.
- **Required action:** P2 must wrap these helpers in a server-side service that generates all UUIDs/token/hash/expiry values, rejects `businessId`, `tenantId`, `userId`, `agentId`, and `plan` request fields, and never accepts identity from headers, body, query, or client hints. Add design §H test 2 before endpoint implementation.
- **Blocks implementation:** Yes, for any implementation exposing these helpers directly; no, if the server-side wrapper is implemented first.
- **Blocks production release:** Yes.

### GMR-005 — `MEDIUM` — Conversation/message helpers are not tenant-scoped

- **Evidence:** `getConversationById`, `addConversationMessage`, and `listConversationMessages` accept only a conversation/message ID and do not filter by `business_id` (`db-pg.js:689-732`). Existing registered AI chat performs an explicit business check before use (`server.js:2031-2037`), and the design requires the same check for guest handlers (`TOUCHPOINT_GUEST_MODE_TECHNICAL_DESIGN.md:261-267`, `:391`). P1 `getGuestConversation` adds the check, but it is only one read wrapper (`db-pg.js:3419-3424`).
- **Why it matters:** A future guest message-read or message-write handler that calls the unscoped helpers directly can become an IDOR path.
- **Required action:** P3 must resolve `req.guest.businessId` before every conversation/message access, return uniform 404 for foreign IDs, and add tests for cross-tenant conversation reads and writes.
- **Blocks implementation:** Conditional; blocks P3 implementation unless a tenant-checking wrapper is used for every access.
- **Blocks production release:** Yes.

### GMR-006 — `MEDIUM` — Cleanup candidate selection lacks the approved concurrency controls

- **Evidence:** `findGuestCleanupCandidates` uses a plain `pool.query` with `ORDER BY` and `LIMIT`, without `FOR UPDATE SKIP LOCKED`, sweep-level advisory lock, or retry metadata (`db-pg.js:3326-3349`). The approved design requires a sweep-level advisory lock and `FOR UPDATE SKIP LOCKED` (`TOUCHPOINT_GUEST_MODE_TECHNICAL_DESIGN.md:446`, `:469`) and the roadmap requires it in P4 (`TOUCHPOINT_GUEST_MODE_IMPLEMENTATION_ROADMAP.md:214`, `:238`).
- **Why it matters:** Concurrent cron invocations could select overlapping work. The current helper is not the worker, but it is the candidate primitive P4 will likely use.
- **Required action:** Implement locking in the P4 worker, not by silently relying on this helper. Add concurrency tests for duplicate processing and idempotency.
- **Blocks implementation:** No for P2/P3; yes for P4 external release.
- **Blocks production release:** Yes.

### GMR-007 — `MEDIUM` — Source documents conflict and the roadmap status is stale after P1

- **Evidence:** The audit recommends a synthetic `users` row, normal `sessions` row, short-TTL Bearer token, `req.user`/`req.business` population, and broader guest CRUD (`TOUCHPOINT_GUEST_MODE_FEASIBILITY_AUDIT.md:125-129`). The design/roadmap supersede that with no guest `users`/`sessions`, `Authorization: Guest`, `req.guest` only, no guest CRUD, and conversion deferred (`TOUCHPOINT_GUEST_MODE_TECHNICAL_DESIGN.md:75-80`, `:302`; `TOUCHPOINT_GUEST_MODE_IMPLEMENTATION_ROADMAP.md:56-64`, `:375-383`). The roadmap still says no implementation has occurred (`TOUCHPOINT_GUEST_MODE_IMPLEMENTATION_ROADMAP.md:5`) while P1 files exist (`migrations/017-guest-mode.sql:1-50`; `schema-pg.sql:26-75`; `db-pg.js:2949-3425`).
- **Why it matters:** An implementer following the audit §6 recommendation would reintroduce synthetic registered users/sessions and broad CRUD, violating the accepted MVP boundary.
- **Required action:** Treat `TOUCHPOINT_GUEST_MODE_IMPLEMENTATION_ROADMAP.md:375-383` and design §D/§I.2 as controlling decisions. Record P1 as implemented in a status annex before P2 begins; do not follow audit §6 as implementation guidance.
- **Blocks implementation:** Yes, unless the controlling decisions are explicitly acknowledged.
- **Blocks production release:** No.

### GMR-008 — `MEDIUM` — Backup residue is an accepted but undisclosed privacy limitation

- **Evidence:** Backups are full-database `pg_dump` files with no table or row filters (`scripts/backup.js:23-40`) and retain the newest 14 dumps (`scripts/backup.js:52-65`). Guest tables include business-linked guest rows (`migrations/017-guest-mode.sql:1-49`). The design acknowledges residue and requires disclosure (`TOUCHPOINT_GUEST_MODE_TECHNICAL_DESIGN.md:707`; `TOUCHPOINT_GUEST_MODE_IMPLEMENTATION_ROADMAP.md:381`).
- **Why it matters:** Live deletion does not remove deleted guest PII from existing dumps until rotation. The approved treatment is disclosure, not rewrite.
- **Required action:** Add an external-release disclosure/privacy note stating that deleted guest PII may remain in backups for up to the 14-dump window. Do not claim complete deletion from all storage layers.
- **Blocks implementation:** No.
- **Blocks production release:** Yes, as a disclosure condition.

### GMR-009 — `LOW` — P1 tests do not cover the migration runner or cleanup failure path

- **Evidence:** The upgrade test applies migration SQL directly and inserts `_schema_migrations` manually (`tests/phase16-guest-persistence.test.js:108-119`), while `scripts/apply-migration.js:37-58` remains unexercised. No tests cover cleanup retries, structured failure logs, non-zero exit, or operator notification; those are P4 requirements (`TOUCHPOINT_GUEST_MODE_IMPLEMENTATION_ROADMAP.md:232`, `:239-240`).
- **Why it matters:** P1 persistence is verified, but operational behavior is not.
- **Required action:** Add P4 tests for the real migration runner path, cleanup failure injection, retry behavior, and notification. Keep them separate from the already-passing P1 suite.
- **Blocks implementation:** No.
- **Blocks production release:** Yes, when P4 evidence is assembled.

### GMR-010 — `LOW` — Test helper has a duplicate truncation entry

- **Evidence:** `products` appears twice in `TABLES_TO_TRUNCATE` (`tests/helpers/test-db.js:52`, `:75`).
- **Why it matters:** It is harmless for current tests but reduces fixture clarity.
- **Required action:** Remove the duplicate during an authorized test-fixture cleanup; not required for Guest Mode security.
- **Blocks implementation:** No.
- **Blocks production release:** No.

### GMR-011 — `INFORMATIONAL` — P1 persistence evidence is positive and usable as a foundation

- **Evidence:** Migration/schema parity exists (`migrations/017-guest-mode.sql:1-50`; `schema-pg.sql:26-75`). Creation uses a transaction-scoped advisory lock, active cap, and rollback (`db-pg.js:2998-3087`; `tests/phase16-guest-persistence.test.js:131-171`). Session lookups fail closed on revocation/absolute/idle/tenant expiry (`db-pg.js:3183-3207`; `tests/phase16-guest-persistence.test.js:212-234`). Usage counters are row-locked and limit-checked (`db-pg.js:3262-3324`; `tests/phase16-guest-persistence.test.js:236-263`). Verified business deletion cascades guest rows while registered business protection is tested (`db-pg.js:3352-3403`; `tests/phase16-guest-persistence.test.js:265-343`). Tenant wrappers are tested (`db-pg.js:3405-3425`; `tests/phase16-guest-persistence.test.js:345-358`).
- **Why it matters:** The recommended implementation path can build on P1 instead of redesigning storage.
- **Required action:** Preserve these primitives and wrap them with server-enforced identity/flag/route controls.
- **Blocks implementation:** No.
- **Blocks production release:** No.

---

## B.2 Mandatory scenario assessment

| # | Scenario | Current status | Evidence and review conclusion |
|---:|---|---|---|
| 1 | Cross-tenant IDs | `PARTIAL` | P1 wrappers prevent cross-tenant agent/conversation access when the correct `tenantId` is supplied (`tests/phase16-guest-persistence.test.js:345-358`; `db-pg.js:3405-3425`). Existing registered handlers scope by `req.business.id` (for example `server.js:2031-2037`). P3 guest routes do not exist, so HTTP-level cross-tenant behavior is not release-verified. See GMR-005. |
| 2 | Registered Bearer token on guest endpoint | `NOT IMPLEMENTED` | No guest endpoint or `requireGuest` exists (`server.js:1129-1141`, `:6367-6370`). Design requires `requireGuest` to require scheme `Guest` and reject Bearer (`TOUCHPOINT_GUEST_MODE_TECHNICAL_DESIGN.md:248-259`, `:611`). Must be tested before release. See GMR-001. |
| 3 | Guest token on registered endpoint | `VERIFIED EXISTING` for current scheme | `requireAuth` requires exact `Bearer` scheme (`server.js:504-510`) and verifies JWT/session/user (`server.js:512-531`). An opaque guest token presented as `Bearer` fails JWT verification; presented as `Guest`, it is rejected before JWT verification. This must remain true after P2. |
| 4 | Injected `businessId` / `tenantId` / `ownerId` | `MIXED` | Registered handlers derive tenant from `req.business` (`server.js:504-533`, `:1129-1141`), but P1 helper APIs accept caller-supplied identity fields (`db-pg.js:2998-3012`). P2 must reject those fields and generate identity server-side. See GMR-004. |
| 5 | Revoked/expired/replayed token | `PARTIAL` | P1 `findGuestSession`/`findGuestSessionByTokenHash` filter revoked, absolute, idle, tenant status, and tenant expiry (`db-pg.js:3183-3207`); revoke and tenant-expiry behavior is tested (`tests/phase16-guest-persistence.test.js:212-234`). No HTTP middleware exists yet. |
| 6 | Concurrent session extend/consume | `PARTIAL` | Usage counter increments are row-locked and concurrency-tested (`db-pg.js:3262-3324`; `tests/phase16-guest-persistence.test.js:236-263`). `touchGuestSession` does not cap the new idle expiry to absolute/tenant expiry (`db-pg.js:3209-3220`), although request validation still fails closed. P3 must clamp or enforce the cap. |
| 7 | Cleanup during active request | `PROPOSED / NOT IMPLEMENTED` | Design uses a 15-minute grace window and request-time expiry checks (`TOUCHPOINT_GUEST_MODE_TECHNICAL_DESIGN.md:444`, `:459`); no cleanup worker exists. See GMR-002. |
| 8 | Cleanup restart/failure | `NOT IMPLEMENTED` | No one-shot cleanup script, cron, retry logs, non-zero failure exit, or notification exists (`package.json:9-21`; `render.yaml:21-64`; `scripts/cleanup-pg.js:32-53`). See GMR-002 and GMR-006. |
| 9 | Backup restore after deletion | `DOCUMENTED ACCEPTED LIMITATION` | Full dumps retain guest rows and 14 copies (`scripts/backup.js:23-65`); design requires disclosure (`TOUCHPOINT_GUEST_MODE_TECHNICAL_DESIGN.md:707`). No restore test was performed; do not claim complete deletion across backups. See GMR-008. |
| 10 | Guest reaching registered-only/billing/admin | `VERIFIED EXISTING + PROPOSED` | Current registered prefixes are protected (`server.js:1129-1141`) and admin routes add `requirePlatformOwner` (`server.js:548-556`, `:6073`, `:6145`, `:6172`, `:6225`, `:6279`, `:6325`). Future guest routes must remain under `/v1/guest/*` and must not set `req.user`/`req.business` (`TOUCHPOINT_GUEST_MODE_TECHNICAL_DESIGN.md:75-80`, `:302-307`). Not release-verified until P2/P3 tests exist. |
| 11 | Quota/storage/request exhaustion | `PARTIAL` | Existing general/AI/public-chat limiters exist but are skipped in test mode (`server.js:359-430`). Guest limiters and provider-call ordering are not implemented. P1 usage counters are locked (`db-pg.js:3262-3324`), and Free caps exist (`plan-limits.js:9-49`). Cost gate remains open. |
| 12 | Conversion replay / wrong-account transfer | `OUT OF MVP` | Conversion is explicitly deferred and not mounted (`TOUCHPOINT_GUEST_MODE_IMPLEMENTATION_ROADMAP.md:251-281`, `:377`; `TOUCHPOINT_GUEST_MODE_TECHNICAL_DESIGN.md:410-433`, `:561-595`). P1 includes `converted` status/reason support but no conversion route. No MVP release test is required for conversion. |

---

## C. Design and roadmap assessment

### C.1 Design coherence

- The technical design is internally consistent on the core security model: separate `Guest` scheme, no registered `users`/`sessions` for guests, `req.guest` only, token-hash-derived tenant, explicit guest allowlist, forward-cascade cleanup, and conversion deferred (`TOUCHPOINT_GUEST_MODE_TECHNICAL_DESIGN.md:17-29`, `:73-80`, `:248-267`, `:410-433`, `:561-595`).
- The roadmap correctly separates P2/P3 implementation from external exposure and makes P4 the release gate (`TOUCHPOINT_GUEST_MODE_IMPLEMENTATION_ROADMAP.md:23-48`, `:209-242`, `:324-358`).
- The resolved P0 decisions are adequate for implementation to proceed: default-deny `GUEST_MODE`, external one-shot Render Cron Job cleanup, structured logs plus non-zero exit plus scheduler notification, 14-dump backup residue disclosure, deferred conversion, and narrow MVP allowlist (`TOUCHPOINT_GUEST_MODE_IMPLEMENTATION_ROADMAP.md:375-383`).
- The feasibility audit contains superseded recommendations. Its synthetic user/session/Bearer-token approach (`TOUCHPOINT_GUEST_MODE_FEASIBILITY_AUDIT.md:125-127`) and broad CRUD allowlist (`:127-129`) must not be implemented. The later design and roadmap decisions control. See GMR-007.

### C.2 Roadmap status versus reality

| Phase | Roadmap description | Actual repository state | Review classification |
|---|---|---|---|
| P0 | Contract/decisions freeze | Decisions recorded in design/roadmap | COMPLETE as documentation |
| P1 | Persistence primitives | Migration, schema, helpers, fixtures, and phase16 tests present | IMPLEMENTED AND TESTED, not fully production-operational |
| P2 | Guest identity/session endpoints | Not implemented | NOT STARTED |
| P3 | Guest agent interaction | Not implemented | NOT STARTED |
| P4 | Cleanup and monitoring | Helpers only; no worker/cron/logs/notification | NOT STARTED |
| P5 | Conversion | Deferred; no route | OUT OF MVP |
| P6 | Client integration | Not implemented | NOT STARTED |
| P7 | Rollout/hardening | No deployment flag/cron; full suite incomplete | NOT STARTED / BLOCKED |

### C.3 Control classification

| Control area | Status | Evidence |
|---|---|---|
| Registered Bearer/JWT/session auth | `VERIFIED EXISTING` | `server.js:483-533` |
| Registered workspace prefix gate | `VERIFIED EXISTING` | `server.js:1129-1141` |
| Platform-owner DB authority | `VERIFIED EXISTING` | `server.js:535-556`; `db-pg.js:142-176` |
| Tenant-scoped agent helper | `VERIFIED EXISTING` | `db-pg.js:471-477` |
| Unscoped conversation/message helpers | `VERIFIED EXISTING GAP` | `db-pg.js:689-732` |
| Guest tables/constraints/indexes | `VERIFIED EXISTING` | `migrations/017-guest-mode.sql:1-50`; `schema-pg.sql:26-75` |
| Guest session expiry/revocation DB helpers | `VERIFIED EXISTING` | `db-pg.js:3183-3246` |
| Guest usage lock/counter | `VERIFIED EXISTING` | `db-pg.js:3262-3324` |
| Guest deletion direction and registered-business protection | `VERIFIED EXISTING` | `db-pg.js:3352-3403`; `tests/phase16-guest-persistence.test.js:265-343` |
| `requireGuest` / `/v1/guest/*` / guest limiters | `NOT IMPLEMENTED` | `server.js:1129-1141`, `:6367-6370`; `config/env.js:199-230` |
| `GUEST_MODE` feature flag/kill switch | `NOT IMPLEMENTED` | `config/env.js:27-51`, `:199-230`; `render.yaml:29-64` |
| External cleanup cron and monitoring | `NOT IMPLEMENTED` | `package.json:9-21`; `render.yaml:21-64` |
| Guest client/state separation | `NOT IMPLEMENTED` | Roadmap P6 scope (`TOUCHPOINT_GUEST_MODE_IMPLEMENTATION_ROADMAP.md:285-320`) |

---

## D. MVP boundary decision

The following boundary is accepted for this review.

| Capability | MVP decision | Rationale / evidence |
|---|---|---|
| Session create, validate, revoke | `IN` | Approved allowlist (`TOUCHPOINT_GUEST_MODE_TECHNICAL_DESIGN.md:302`; `TOUCHPOINT_GUEST_MODE_IMPLEMENTATION_ROADMAP.md:56`, `:382`). Must be flag-gated and rate-limited. |
| Starter-agent chat | `IN` | One server-provisioned agent only (`TOUCHPOINT_GUEST_MODE_TECHNICAL_DESIGN.md:235`, `:302`, `:541`). |
| Own-conversation message read | `IN` | Only with explicit `business_id === req.guest.businessId` checks (`TOUCHPOINT_GUEST_MODE_TECHNICAL_DESIGN.md:391`; GMR-005). |
| Guest-to-registered conversion | `OUT — DEFERRED` | Not mounted in MVP (`TOUCHPOINT_GUEST_MODE_IMPLEMENTATION_ROADMAP.md:251-281`, `:377`). |
| Guest CRUD façade: touchpoint/product/lead/booking CRUD | `OUT` | Explicitly excluded (`TOUCHPOINT_GUEST_MODE_IMPLEMENTATION_ROADMAP.md:64`, `:382`). |
| Multiple agents | `OUT` | Free limit is 1 agent (`plan-limits.js:9-16`) and design provisions exactly one server-controlled agent (`TOUCHPOINT_GUEST_MODE_TECHNICAL_DESIGN.md:235`, `:541`). |
| Administrative revocation UI | `OUT` | Design states no admin UI exists and it is not required for MVP (`TOUCHPOINT_GUEST_MODE_TECHNICAL_DESIGN.md:557`); operator bulk revocation remains a proposed script/kill-switch capability, not a UI. |
| Identity, billing, orders, commercial, webhooks, outbound email | `OUT` | Registered/provider-bound surfaces must not accept guest tokens (`TOUCHPOINT_GUEST_MODE_TECHNICAL_DESIGN.md:128`, `:302-307`; `TOUCHPOINT_GUEST_MODE_FEASIBILITY_AUDIT.md:153`). |
| True in-memory persistence with full product parity | `OUT` | Rejected as architectural reimplementation (`TOUCHPOINT_GUEST_MODE_FEASIBILITY_AUDIT.md:16`, `:139-141`, `:220`). |

---

## E. Implementation gates

### E.1 Before P2 implementation

1. Record P1 as implemented in a controlled status annex and confirm that design §D/§I.2 and roadmap §12 supersede audit §6 (GMR-007).
2. Wrap P1 helpers so all IDs, tokens, token hashes, slugs, and expiry values are server-generated (GMR-004).
3. Implement validated `GUEST_MODE` with default `off`, invalid/unset resolving to `off`, and no client-controlled enablement (GMR-001).
4. Implement `requireGuest` to require scheme `Guest`, fail closed with one generic 401, set only `req.guest`, and never set `req.user`/`req.business`.
5. Implement guest rate limiters before handlers and add tests with limiters enabled despite the `NODE_ENV=test` skip (`server.js:421-430`).
6. Clamp idle extension to the lesser of absolute expiry and tenant expiry (GMR-006 scenario 6; `db-pg.js:3209-3220`).
7. Keep `/v1/guest` out of the registered gate and keep `requireAuth` unchanged (`server.js:1129-1141`).

### E.2 Before P3 implementation

1. Add explicit tenant checks before every conversation/message read or write; do not call unscoped helpers directly (GMR-005).
2. Increment locked usage counters before any Groq call and enforce 50 messages/50 executions plus Free lead limits (`db-pg.js:3262-3324`; `plan-limits.js:9-49`).
3. Return uniform 404 for foreign/agent/conversation IDs and 409 for limit exhaustion as specified (`TOUCHPOINT_GUEST_MODE_TECHNICAL_DESIGN.md:365-391`).
4. Ensure no guest handler sets registered request context or reuses registered-only handlers by route alias.

### E.3 Before staging exposure

1. P2/P3 routes must remain externally inaccessible while `GUEST_MODE=off/internal`; prove with route and client-build checks.
2. Complete a full regression suite run with a final pass summary (GMR-003).
3. Implement and verify P4 cleanup: one-shot external job, advisory/row locks, 15-minute grace, explicit verified business deletion, idempotent retries, structured logs, non-zero exit, operator-visible notification, and registered-business protection (GMR-002, GMR-006, GMR-009).
4. Verify migration application through `scripts/apply-migration.js:37-58` on an upgrade path without manually inserting registry rows.
5. Confirm webhooks, billing, admin, identity, orders, commercial, and SPA routes are unchanged and still reject guest credentials.
6. Record the backup-residue disclosure (GMR-008).

### E.4 Before production enablement

1. P4 gate must pass with evidence; `canary` and `on` must not be used before then (`TOUCHPOINT_GUEST_MODE_TECHNICAL_DESIGN.md:643`, `:656-663`).
2. Demonstrate `GUEST_MODE=off` kill switch and bulk revocation behavior in staging.
3. Confirm monitoring thresholds, cleanup failure notification, rollback rehearsal, and health endpoint behavior (`TOUCHPOINT_GUEST_MODE_TECHNICAL_DESIGN.md:671-673`; `TOUCHPOINT_GUEST_MODE_IMPLEMENTATION_ROADMAP.md:344-352`).
4. Run `npm run build:prod` and the dist secret-leak scan; do not deploy with unbuilt or unverified client artifacts (`package.json:11-12`).
5. Keep conversion, guest CRUD, multiple agents, and admin revocation UI unmounted.

---

## F. Final recommendation

Proceed under `CONDITIONAL APPROVE` with P2 implementation only after GMR-004 and GMR-007 conditions are accepted, then P3 under the tenant-scoping and cost gates above. Do not expose any guest route externally until GMR-001, GMR-002, GMR-003, GMR-008, and GMR-009 are closed and the P4 gate is evidenced.

Critical/high findings and blockers: no `CRITICAL`; `HIGH` findings are GMR-001 (guest API/flag/limiters absent), GMR-002 (cleanup/monitoring absent), GMR-003 (full suite incomplete), and GMR-004 (caller-supplied identity inputs in P1 helpers). All four block production release; GMR-004 also blocks unsafe P2 exposure.

No changes were made during this review except the creation of this report. Existing working-tree changes and untracked files were preserved. After this report, stop and wait for explicit authorization before any implementation work.

---

## G. Current isolated-evaluator branch status (2026-11-30)

This section supersedes the historical "NOT IMPLEMENTED" status rows above for the `feat/isolated-evaluator` branch. The original review remains an accurate record as of 2026-11-28.

- GMR-001 is implemented in the branch: `/v1/guest/*` routes, `GUEST_MODE=internal` default-deny, `EVALUATOR_MODE=public` evaluator-only activation, guest rate limiters, and origin validation are present. Existing `GUEST_MODE=internal` remains internal-IP gated.
- GMR-002 is implemented in code and blueprint: `scripts/cleanup-guests.js`, `npm run cleanup:guests`, and a one-minute cron job are present in `render.evaluator.yaml`. Operator failure notification still requires a dashboard-configured recipient/channel; no recipient was invented.
- GMR-003 remains open: the full `npm test` suite was not completed. Focused phase16-21 runs passed `54/54` on 2026-11-30, but that is not a full-suite pass.
- GMR-004 is addressed at the HTTP boundary: server-generated identity, explicit rejection of client identity/expiry fields and headers, tenant-scoped agent/conversation access, and no registered `req.user`/`req.business` context.
- GMR-008 remains a procedural/documented blocker: restored backups can reintroduce expired guest rows; `TOUCHPOINT_EVALUATOR_DEPLOYMENT.md` requires evaluator access to stay disabled until restored guest data is reconciled.
- GMR-009 remains partially open: one-shot cleanup verification is implemented and tested, but deployed cron alerting is not configured or externally verified.
- Production `render.yaml` is unchanged. `render.evaluator.yaml` references only `touchpoint-ai-evaluator` and `touchpoint-ai-evaluator-db`; it does not reference production service credentials or the production database.
- Branch readiness: suitable for scoped publication and subsequent isolated Render setup only. No deployment, public access, or external verification is claimed by this repository state.
