# TouchPoint AI — Guest Mode Implementation Roadmap

**Companion document:** `TOUCHPOINT_GUEST_MODE_TECHNICAL_DESIGN.md`
**Source audit:** `TOUCHPOINT_GUEST_MODE_FEASIBILITY_AUDIT.md`
**Status:** PROPOSED ROADMAP ONLY. No implementation has occurred. No phase below is claimed as started, complete, tested, deployed, or approved.

## 0. Purpose and boundaries

This roadmap sequences the work described in the technical design. It exists to coordinate review and planning, not to start implementation.

Execution boundaries for this document:

- No source-code modifications.
- No database migrations or schema changes.
- No dependency installation or upgrades.
- No environment-variable changes.
- No Git staging, commits, or pushes.
- No deployment or production database access.
- Existing working-tree changes and untracked files are preserved.

No duration, effort, or completion-date estimates are included. Verification checkpoints are acceptance gates, not elapsed-time claims.

## 1. Roadmap principles

1. **Additive only.** Existing registered handlers, `requireAuth` (`server.js:504-533`), the workspace gate (`server.js:1129-1141`), billing, admin and webhook routes stay unchanged.
2. **Identity separation first.** Guest credentials must never be able to satisfy `requireAuth`. Guest Mode creates no `users` and no `sessions` rows.
3. **Persistence before surface.** Guest tables and cleanup must exist before any guest endpoint is enabled.
4. **Default deny.** Feature flag starts off; enablement is a separate, explicit step.
5. **Isolation before parity.** Full Free-tier CRUD parity is not an initial objective; a narrow guest façade is validated first.
6. **Cleanup is a release gate.** No guest endpoint becomes externally available without a working expiry/deletion sweep and failure reporting.
7. **Forward-cascade only.** Cleanup verifies the guest tenant/business association and explicitly deletes the guest `businesses` row; deleting `guest_tenants` never deletes a business.
8. **P2/P3 are implementation phases, not exposure phases.** Their routes remain flag-off/not externally mounted until P4 cleanup and monitoring pass; P7 is the only external release phase.
9. **Evidence over assumptions.** Each phase ends with executable verification using `tests/helpers/test-db.js` (`touchpoint_test` schema, `tests/helpers/test-db.js:1-25,33-82`) and `npm test` (`package.json:20`).

## 2. Phase sequence at a glance

| Phase | Name | Produces | Main risk addressed |
|---|---|---|---|
| P0 | Contract and decisions freeze | Approved contracts and decisions | Ambiguous scope / operational unknowns |
| P1 | Persistence primitives | Guest tables, DB helpers, fixtures | Weak isolation / no cleanup anchor |
| P2 | Guest identity and session endpoints | `requireGuest`, create/validate/revoke | Auth confusion / token leakage |
| P3 | Guest agent interaction | Guest message endpoint with tenant checks | IDOR / AI cost abuse |
| P4 | Cleanup and monitoring | External cron cleanup, explicit guest-business deletion, retries, failure reporting | Inadequate expiry / privacy residue; external-release gate |
| P5 | Conversion (deferred) | No MVP artifact; future dual-auth claim flow | Cross-tenant transfer if implemented later |
| P6 | Client integration | Guest UI state and token separation | Token confusion / UX bypass |
| P7 | Rollout and hardening | Staging/canary/production gates | Uncontrolled exposure |

Phases are sequential in dependency. P6 can be prepared after the P4 gate; P5 is deferred and has no MVP parallel workstream. This is a planning choice, not an instruction to start.

---

## 3. P0 — Contract and decisions freeze

### Scope

- Confirm the endpoint contracts in design §D and record the approved MVP capability allowlist: session create, validate, revoke, starter-agent message, and own-conversation message read only.
- Confirm TTL values in design §E (absolute 12h, idle 30m, grace 15m, sweep 1m) and that `PENDING_CLEANUP` is derived, never stored.
- Record the resolved operational decisions:
  - Feature flag: validated server-side `GUEST_MODE` (`off`/`internal`/`canary`/`on`), default deny; no client flag; `internal` is non-external; `canary`/`on` only after P4.
  - Scheduler: external one-shot Render Cron Job invoking the dedicated cleanup script; not an in-process poller.
  - Failure reporting: structured JSON logs, non-zero exit after exhausted retries, and Render Cron Job failure notification; no in-memory-only alert path.
  - Backup treatment: live guest data is deleted; no backup rewrite; existing 14-dump retention (`scripts/backup.js:52-65`) continues and the residue is disclosed before external release.
  - Conversion: deferred out of MVP; not mounted or externally reachable with P2/P3.
- Confirm that full Free-tier CRUD parity is deferred and that no admin, identity, billing, order, commercial, webhook, touchpoint CRUD, product CRUD, lead CRUD, or outbound email capability is in the MVP.

### Dependencies

- Review and sign-off on `TOUCHPOINT_GUEST_MODE_FEASIBILITY_AUDIT.md` and `TOUCHPOINT_GUEST_MODE_TECHNICAL_DESIGN.md`.

### Files likely to change

- None. This phase is documentation and decision-only.

### Verification checkpoint

- Written decisions recorded in design §I.2 and reflected in the phase gates: feature flag semantics, cleanup scheduler, failure reporting path, backup treatment, conversion deferral, and MVP allowlist.

### Rollback considerations

- Not applicable; no runtime state is touched.

---

## 4. P1 — Persistence primitives

### Scope

- Add the future migration specified in design §B: `guest_tenants`, `guest_sessions`, `guest_usage_counters`; keep `guest_tenants.status` CHECK unchanged and never store `pending_cleanup`.
- Mirror tables in `schema-pg.sql` for fresh installs.
- Add tenant-scoped DB helpers following existing patterns:
  - session create/find/revoke analogous to `createSession`/`findSession`/`revokeSession` (`db-pg.js:196-230`);
  - tenant create/find/mark-expired/delete;
  - creation transaction helper using a transaction-scoped advisory lock for the global active-tenant cap;
  - usage-counter locked increment/check for AI limits;
  - guest-scoped wrappers only where they call existing tenant-scoped helpers such as `getAgentById(businessId, id)` (`db-pg.js:471-477`) and `createConversation` (`db-pg.js:676-687`).
- Register migration in test fixtures and cleanup lists.

### Dependencies

- P0 decisions on TTL and flag mechanism.
- Existing migration runner `scripts/apply-migration.js:22-57`.
- Existing cascade constraints: `schema-pg.sql:13-111`, `migrations/003-015`.

### Files likely to change

- `migrations/017-guest-mode.sql` (new, when implementation is authorized).
- `schema-pg.sql`.
- `db-pg.js`.
- `tests/helpers/test-db.js` (`MIGRATION_FILES` at `:76-82`, `TABLES_TO_TRUNCATE` at `:44-73`).
- `scripts/cleanup-pg.js` (only if full-wipe semantics should include guest tables; `:32-50`).

### Verification checkpoints

- Fresh database: `schema-pg.sql` + all migrations create expected guest tables and indexes.
- Upgraded database: only the new migration is applied, `_schema_migrations` records it, registered rows are unchanged.
- Creation transaction test: rollback leaves no `businesses`, `guest_tenants`, `guest_sessions`, counters, subscription, or agent rows; the global 500 cap holds under concurrent creation attempts via advisory lock.
- Cascade-direction test: deleting `guest_tenants` alone does not delete its `businesses` row; explicitly deleting the verified guest `businesses` row removes the tenant, session, counters, and all business-owned domain rows while a registered tenant remains intact.
- Registered-business protection test: a business referenced by registered `users` or `sessions` is never selected or deleted by guest cleanup helpers.
- Constraint test: duplicate `token_hash`, duplicate `business_id`, missing FK, inverted expiry timestamps, and `status='pending_cleanup'` are rejected.

### Rollback considerations

- Migration is backward compatible (new tables only, no alteration of existing tables/columns).
- Code rollback leaves unused tables; they are unreachable and can be dropped only after backup and explicit approval because dropping deletes guest data permanently.

---

## 5. P2 — Guest identity and session endpoints

### Scope

- Implement `requireGuest` per design §C.3, including tenant `expires_at` checks.
- Implement `POST /v1/guest/sessions`, `GET /v1/guest/session`, `DELETE /v1/guest/session` with creation committed as one transaction and global-cap advisory lock per design §C.1.
- Add guest rate limiters per design §F.1, mounted before guest route handlers.
- Add server-side `GUEST_MODE` default-deny flag; these routes remain flag-off/not externally mounted and are implementation-internal only until P4 passes.
- Ensure `requireAuth` is not called on guest routes and the gate at `server.js:1129-1141` is not extended with `/v1/guest`.

### Dependencies

- P1 tables and helpers.
- Existing rate-limit mount pattern (`server.js:368-430`) and body limits (`server.js:356-357`).
- Existing auth rejection behavior for non-Bearer schemes (`server.js:508-510`).

### Files likely to change

- `server.js` (new route mounts near the public/guest boundary; guest limiter definitions near `:368-430`).
- New guest middleware/service module (location to be decided during implementation review).
- `config/env.js` only if the approved flag mechanism reads a new configuration value; no environment values are changed by this roadmap.
- New tests modeled on `tests/phase2-auth.test.js:61-72,205-220` and `tests/phase8-deploy.test.js:98-112`.

### Verification checkpoints

- Guest token cannot authenticate any registered route; Bearer token cannot authenticate any guest route.
- P2 routes are not reachable from any public origin while `GUEST_MODE=off/internal`; no client build exposes an entry point.
- Response never contains tenant/business/user/session ids.
- Raw token is never stored; only its SHA-256 hash appears in `guest_sessions`.
- Forged, expired, idle-expired and revoked tokens all return the same generic `401 GUEST_SESSION_INVALID`.
- Revoke is immediate and idempotent for still-present rows.
- Feature flag off returns `403 GUEST_MODE_DISABLED` and creates no rows.

### Rollback considerations

- Disable flag to block new sessions and reject existing guest tokens.
- Remove guest route mounts/middleware; registered routes are unaffected.
- Any already-created guest rows remain for P4 cleanup or a one-off deletion.

---

## 6. P3 — Guest agent interaction

### Scope

- Implement `POST /v1/guest/agents/:agentId/messages` and `GET /v1/guest/conversations/:conversationId/messages` from the MVP allowlist in design §D.
- These P3 routes remain flag-off/not externally mounted until the P4 gate passes.
- Reuse `runConversationEngine` (`server.js:3247`, called at `:3461`) and existing conversation helpers (`db-pg.js:676-732`).
- Enforce tenant checks: `getAgentById(req.guest.businessId, agentId)` and conversation `business_id === req.guest.businessId`.
- Lock and increment `guest_usage_counters` before invoking Groq; enforce 50 messages and 50 executions per session, 10/min/session, 30/min/IP, and Free-tier lead limits via `PLAN_LIMITS` (`plan-limits.js:9-49`, `server.js:2337-2341,2387-2393`).
- Validate messages with the same rules as public chat (`server.js:3404-3431`).

### Dependencies

- P2 identity and middleware.
- Existing engine and lead capture.
- Abuse limits from design §F.

### Files likely to change

- `server.js` (guest route handlers).
- New guest interaction service module.
- `db-pg.js` only if a missing tenant-scoped helper is discovered.
- New tests modeled on `tests/phase4-public-touchpoints.test.js:263-314`, `tests/phase10-sales-agent.test.js`, `tests/phase11-sales-state-catalog.test.js`.

### Verification checkpoints

- Cross-tenant agent/conversation id returns `404`; no data is written to another business.
- P3 routes are not reachable from any public origin while `GUEST_MODE=off/internal`.
- Guest A cannot resume Guest B's conversation.
- Usage counters are incremented before Groq invocation; 51st message/execution returns `409` without invoking Groq, and provider failures consume the increment.
- Lead capture respects the guest tenant's Free plan limit and never writes lead PII to a registered tenant.
- Rate-limit tests run with limiters enabled despite the `NODE_ENV=test` skip (`server.js:421-430`).

### Rollback considerations

- Disable the guest interaction route via flag or route removal.
- Existing guest conversations remain owned by guest tenants and are cleaned up by P4; no registered data is affected.

---

## 7. P4 — Cleanup and monitoring

### Scope

- Implement the expiry sweep from design §E as an external one-shot Render Cron Job invoking a dedicated cleanup script every 1 minute; do not rely on an in-process poller.
- Use sweep-level transaction advisory locks plus `FOR UPDATE SKIP LOCKED` row selection for concurrency control; treat `PENDING_CLEANUP` as derived only and never store it.
- For each eligible tenant transaction: re-lock and verify the `guest_tenants` → `businesses` association, ensure no registered `users`/`sessions` reference the business, set only allowed status values and `revoked_reason='expired'` where needed, delete `guest_sessions` (counters cascade), then explicitly delete the verified guest `businesses` row so domain rows and `guest_tenants` cascade forward.
- Implement retries at 30s / 2m / 10m, idempotent batches, orphan handling rules (§E.4), structured JSON failure logs, non-zero exit after exhausted retries, and Render Cron Job failure notification.
- Provide operator bulk revocation/kill switch support (design §F.8).
- P4 is the release gate: P2/P3 may not be externally exposed until these controls pass.

### Dependencies

- P1 tables, P2 sessions, P3 data creation.
- Pattern from `expireStaleBookings` (`db-pg.js:2449-2458`); the email poller is only a re-entrancy reference, not the scheduling mechanism.
- P0 decision: external one-shot Render Cron Job; `render.yaml` currently defines only a web service (`render.yaml:21-64`) and any deployment change is a separate later implementation step.

### Files likely to change

- New one-shot cleanup script (for example `scripts/cleanup-guests.js`).
- No in-process worker and no `server.js` shutdown hook are part of the approved mechanism.
- `package.json` only if a new script entry is approved (`:9-21`).
- `render.yaml` only when the Render Cron Job deployment configuration is approved; not changed by this roadmap.
- New tests for cleanup success/failure/orphans, registered-business protection, concurrency, and failure notification.

### Verification checkpoints

- After TTL + grace, the cleanup script verifies the guest association, deletes the guest session, explicitly deletes the guest `businesses` row, and confirms the tenant and all cascaded rows are gone.
- Registered tenant rows and any business referenced by registered `users`/`sessions` are unchanged after every cleanup tick.
- Concurrent cleanup invocations do not process the same tenant twice because of advisory/row locks.
- Injected DB failure leaves rows intact, emits structured `guest_cleanup_failure` logs, exits non-zero after retries, triggers operator-visible notification, and is retried without partial deletion.
- Oldest pending age and cleanup failure reporting fire under test conditions.
- Bulk revoke invalidates all guest sessions without touching registered sessions.
- External exposure remains blocked until every P4 checkpoint passes.

### Rollback considerations

- Stop the external cleanup cron; guest sessions still fail closed by request-time expiry checks, but rows may remain until a manual cleanup.
- Do not rollback by deleting cleanup logic while guest endpoints remain enabled.

---

## 8. P5 — Conversion (deferred, not in MVP)

### Scope

- No MVP artifact. P0 decision: conversion is deferred and its route is not mounted or externally reachable.
- Design §G.1 is retained only as a future option; any later implementation still requires both registered JWT (`requireAuth`) and active guest token (`requireGuest`), transactional copy with FK remapping, `PLAN_LIMITS` re-check, revocation with reason `converted`, and the same explicit guest-business cleanup path.

### Dependencies

- Not a release dependency. If later approved, P2-P4 must be complete.
- Existing registration/verification/login flow (`server.js:563-632,634-644,674-703`).
- Existing same-business user checks pattern (`db-pg.js:1033-1093`).

### Files likely to change

- None for MVP.
- If later approved: `server.js`, a new conversion service, `db-pg.js` if remapping helpers are needed, and tests from design §H tests 18-19.

### Future verification checkpoints (not part of MVP release)

- Missing/invalid either credential rejects with `401` and performs no copy.
- Foreign `businessId` supplied by client is ignored/rejected; destination always `req.business.id`.
- Source data comes only from the guest token tenant; no other tenant is readable.
- Plan-limit breach produces `409 CONVERSION_LIMIT_EXCEEDED` and leaves both tenants unchanged.
- After guest cleanup, converted data remains under the registered business.
- Replay of the converted guest token returns `401`.

### Rollback considerations

- Not applicable for MVP because no conversion route exists.
- If implemented later: disable conversion route; already-converted data belongs to registered tenants and is not rolled back automatically; failed conversions must be atomic.

---

## 9. P6 — Client integration

### Scope

- Add a guest identity state to `AuthGate`/`App.tsx` without changing registered behavior.
- Store guest token separately from the registered JWT (`services/auth.ts:10-31`).
- Add a "Try Guest Mode" entry that calls `POST /v1/guest/sessions` only when the server flag allows it.
- Ensure guest UI never renders billing/identity/admin controls and never sends a Bearer token to guest endpoints.
- Clear guest-local state on terminate/expiry.

### Dependencies

- P2/P3 endpoints and the P4 cleanup/monitoring gate; conversion is deferred.
- Existing `AuthGate` states (`components/AuthGate.tsx:7-26,48-91`) and public `/product` pattern (`App.tsx:33-67`).

### Files likely to change

- `App.tsx`.
- `components/AuthGate.tsx`.
- `services/auth.ts`.
- `types.ts` (guest identity type; existing `AuthResponse` at `:18-22`).
- New guest entry component.
- Components that must be guest-safe: `components/Settings.tsx`, `components/SurfaceGenerator.tsx`, `components/AgentTrainingWizard.tsx` if a later guest CRUD surface is approved.

### Verification checkpoints

- Guest token never appears in `touchpoint.auth.token` (`services/auth.ts:10`).
- Registered login after a guest session does not inherit guest data; conversion is not available in MVP.
- Guest token expiry/termination clears guest-local state.
- Guest UI exposes only the MVP allowlist and no billing/identity/admin controls.
- Registered dashboard and `/admin` flows unchanged.

### Rollback considerations

- Revert client changes; server flag off makes guest endpoints unreachable.
- No registered token storage migration is introduced.

---

## 10. P7 — Rollout and hardening

### Scope

- Staging validation from design §I.3, including proof that P2/P3 were externally inaccessible before P4.
- Production sequence from design §I.4.
- Canary enablement and monitoring from §I.6 only after P4 passes; `GUEST_MODE=on` is never the initial production state.
- Final review of §K threat model controls and backup-residue disclosure.
- Correct stale SQLite documentation only if approved as part of implementation; it is not done by this roadmap.

### Dependencies

- All required earlier phases, including P4 cleanup and monitoring; P6 client integration. P5 conversion is deferred and not a dependency.

### Files likely to change

- Deployment configuration only if scheduler/monitoring changes are approved (`render.yaml`).
- Documentation (`README.md`) only if explicitly approved.
- No source changes in this phase unless a gate failure requires a fix and re-entry into the relevant phase.

### Verification checkpoints

- Existing full suite green (`package.json:20`).
- Guest suite from design §H green, including cleanup, registered-business protection, and failure-notification cases.
- P4 cleanup/monitoring gate passed and evidenced before any external enablement.
- `/v1/health` still public (`server.js:2508-2523`, `render.yaml:28`).
- Dist secret-leak scan passes (`scripts/verify-dist.js`).
- `GUEST_MODE=off` kill switch demonstrated in staging.
- Rollback rehearsal documented.

### Rollback considerations

- Flag off + bulk revoke is the immediate rollback.
- Code rollback reverts to registered-only behavior; guest rows remain until cleanup or approved deletion.
- Schema rollback (dropping guest tables) is destructive and separately approved.

---

## 11. Cross-phase risk gates

| Gate | Must be true before proceeding | Evidence |
|---|---|---|
| Isolation gate | No guest endpoint can supply a tenant id from client input. | Design §C.4/§C.7, tests §H 8-9 |
| Auth gate | Guest token rejected by `requireAuth`; Bearer rejected by `requireGuest`. | `server.js:508-510`, tests §H 7 |
| Transaction gate | Session creation is atomic and the global cap holds under concurrency via advisory lock. | Design §C.1, tests §H 1 |
| Cleanup gate | Expiry deletion explicitly removes the verified guest business, protects registered businesses, retries, and reports failure. | Design §E, tests §H 11-13 |
| Release gate | P2/P3 remain externally inaccessible until P4 cleanup and monitoring pass. | Design §D/§I.2, P4 verification |
| Cost gate | AI/storage caps are locked/incremented before Groq and enforced with limiters enabled. | Design §F, tests §H 14-16 |
| Conversion gate | Conversion remains unmounted in MVP; if enabled later, both credentials are verified and no cross-tenant copy occurs. | Design §G, P5 section, tests §H 18-19 if implemented |
| Rollout gate | Feature flag default deny, non-external `internal` stage, and kill switch demonstrated. | Design §I.2, P7 rehearsal |

## 12. Resolved P0 decisions and remaining release conditions

1. Conversion is deferred out of MVP; no conversion route is mounted or exposed.
2. Feature flag is validated server-side `GUEST_MODE`, default `off`, with `internal` non-external and `canary`/`on` only after P4.
3. Scheduled cleanup is an external one-shot Render Cron Job invoking a dedicated cleanup script; the in-process email poller is not the approved scheduler.
4. Cleanup failure reporting is structured JSON logs, non-zero exit after exhausted retries, and the Render Cron Job failure notification; email alerting is not a dependency until its recipient config is implemented and verified.
5. Backup treatment keeps the existing 14-dump window (`scripts/backup.js:52-65`), performs no backup rewrite, and requires disclosure that deleted guest PII may remain in backups until rotation.
6. MVP allows session create/validate/revoke, starter-agent chat, and own-conversation message read only; no guest CRUD façade, admin revocation UI, identity, billing, order, commercial, webhook, or outbound email capability.
7. No remaining design blocker prevents implementation. External release remains blocked until P4 cleanup/monitoring passes; that is a gate, not an unresolved design question.

## 13. Confirmation

This roadmap and its companion technical design are the only documents corrected in this step. No source files, migrations, schema files, dependency manifests, environment variables, deployment configuration, Git index/commits, pushes, or production data were modified. No implementation phase was started. Existing working-tree changes and untracked files were preserved.

---

## 14. Implementation status annex (P2/P3 authorization)

This annex records controlled implementation status for `TOUCHPOINT_GUEST_MODE_FINAL_READINESS_REVIEW.md` GMR-007. It does not change the approved scope or MVP boundary.

- P0 decisions remain controlling: default-deny `GUEST_MODE`, external one-shot cleanup, deferred conversion, narrow MVP allowlist, and backup-residue disclosure.
- The feasibility audit §6 synthetic `users`/`sessions`, short-TTL Bearer token, `req.user`/`req.business` population, and broad guest CRUD are explicitly superseded by this roadmap §12 and design §D/§I.2. They are not implementation guidance.
- P1 is recorded as implemented: `migrations/017-guest-mode.sql`, `schema-pg.sql`, guest persistence helpers in `db-pg.js`, test fixtures in `tests/helpers/test-db.js`, and `tests/phase16-guest-persistence.test.js` exist and were verified by the readiness review as phase16 `10/10` passing.
- P2 and P3 are implementation phases only. Their routes remain non-externally accessible while `GUEST_MODE` is `off` or `internal`. P4 cleanup/monitoring and P7 rollout remain required release gates.
- P5 conversion, guest CRUD facades, multiple agents, admin revocation UI, and registered-only billing/admin/identity/order/commercial/webhook capabilities remain unmounted for the MVP.

---

## 15. P4 implementation status annex

This annex records the controlled local implementation of `TOUCHPOINT_GUEST_MODE_IMPLEMENTATION_ROADMAP.md` §7. It does not enable Guest Mode externally, change production configuration, or claim that the P4 release gate is complete.

- `scripts/cleanup-guests.js` implements the approved one-shot sweep: sweep-level advisory lock, `FOR UPDATE SKIP LOCKED` candidate selection, per-tenant transaction re-lock and association verification, registered `users`/`sessions` hard skip, explicit `guest_sessions` delete followed by verified guest `businesses` delete, orphan-session cleanup, bounded batch size, structured JSON logs, and idempotent retries at 30s / 2m / 10m.
- `package.json` exposes `npm run cleanup:guests`. `render.yaml` was not modified; enabling the every-1-minute Render Cron Job remains a separate deployment-configuration authorization.
- Exhausted retries emit `guest_cleanup_failure` and `guest_cleanup_exhausted`, invoke the notification hook, and exit non-zero from the CLI so the Render Cron Job failure notification can fire. Email alerting remains non-dependency because `EMAIL_ALERT_TO` is not implemented in the configuration path.
- `scripts/cleanup-guests.js --revoke-all` provides explicit operator bulk revocation after `GUEST_REVOKE_CONFIRM=1`; it revokes guest sessions with reason `operator` and does not touch registered `sessions`.
- Privacy disclosure for external release: live guest rows are deleted by the sweep, but full-database `pg_dump` backups are not rewritten and the existing 14-dump retention window continues. Deleted guest PII may therefore remain in backups until rotation; cleanup must not be described as complete deletion from all storage layers, and any restore must re-run cleanup or delete restored guest rows before Guest Mode is re-enabled.
- `tests/phase18-guest-cleanup.test.js` exercises the real `scripts/apply-migration.js` path, successful verified deletion and cascade, registered-business protection, exhausted retries with structured logs and notification, transient retry success, concurrent-sweep lock skipping, oldest-pending metrics, and bulk revoke.
- Local verification after implementation: `tests/phase16-guest-persistence.test.js` `10/10`, `tests/phase17-guest-mode.test.js` `15/15`, `tests/phase18-guest-cleanup.test.js` `7/7`, and `npx tsc --noEmit` passed.
- GMR-003 regression diagnosis, run individually against the isolated `touchpoint_test` schema: `phase14-platform-owner` `7/8` because `/v1/auth/me` still returns `is_platform_owner` (pre-existing at HEAD, not Guest Mode related); `phase15-email-db` `0/13` because `services/email.js` calls a newer `recordEmailMessage` contract while `db-pg.js` exports the older `{ row, created }` contract and `EMAIL_ALERT_TO` is absent from `config/env.js`; `phase3-agents` `16/19` because its three late tests contain stale fixture assumptions (Growth allows 5 agents, register returns `business` rather than `business_id`, and an earlier test deletes the shared acme agent). These remain separate regressions; they were not caused by P4 and were not silently patched.
- The full `npm test` suite was not re-run to completion because of the previously recorded hang; bounded isolated runs were used instead. External exposure remains blocked until P4 deployment configuration and the separate regression fixes are authorized and verified.

## 16. Evaluator-mode implementation annex

This annex records the local implementation of the registration-free evaluator experience and the separate evaluator-only public access mode. Production `render.yaml` is unchanged; evaluator-specific deployment settings live in `render.evaluator.yaml`. No Render service or database was created by this branch.

- Exact evaluator path: `/guest`. `App.tsx` exports `isGuestEvaluatorRoute` and renders `GuestEvaluatorPage` outside `<AuthGate>`.
- Frontend changes: `components/GuestEvaluatorPage.tsx` explains the temporary isolated workspace, offers `Start Testing`, requests provisioning automatically on that action, shows no email/password/registration field, displays expiry/restart/revoke states, and exposes only AI chat with the provisioned `Guest Assistant`. `services/guest.ts` sends only `/v1/guest/*` requests with `Authorization: Guest <token>` and stores opaque guest credentials under separate `touchpoint.guest.*` session-storage keys; it never uses `touchpoint.auth.token`.
- Backend changes: Guest Mode services and `/v1/guest/*` routes reuse server-generated identity. Identity, tenant, business, token, agent, and expiries remain server-generated in `services/guest-mode.js`; registered `requireAuth` and Bearer-only behavior are unchanged.
- Evaluator-only public access: `EVALUATOR_MODE` defaults to `off`, accepts only `public` as an activating value, invalid values fail closed, and `public` requires a valid `EVALUATOR_ALLOWED_ORIGIN`. `EVALUATOR_MODE=public` must not be combined with `GUEST_MODE=internal`. `requireEvaluatorMode` validates the browser `Origin`, or `Referer` origin when `Origin` is absent, against the configured evaluator origin. Existing `GUEST_MODE=internal` remains unchanged and internal-IP gated.
- Operational safeguards: client identity/expiry fields and registered `Authorization` headers remain rejected; guest rate limits, 50-message/execution caps, 12h absolute TTL, 30m idle TTL, revocation, cleanup helper verification, and non-zero cleanup CLI exit remain in place. `npm run cleanup:guests` remains a one-shot worker; `render.evaluator.yaml` schedules it every minute for the dedicated evaluator deployment.
- Focused tests:
  - `tests/phase16-guest-persistence.test.js` covers schema, migration, caps, constraints, lifecycle, counters, cleanup safety, and tenant wrappers.
  - `tests/phase17-guest-mode.test.js` covers internal-only Guest Mode, server-generated identity, credential isolation, expiry, revocation, tenant scoping, limits, and registered-surface rejection.
  - `tests/phase18-guest-cleanup.test.js` covers the real migration runner, verified deletion, registered-business protection, retries, locks, and bulk revoke.
  - `tests/phase19-evaluator-mode.test.js` covers the evaluator UI/API contract and unchanged registered auth while running under internal Guest Mode; it does not exercise public evaluator activation.
  - `tests/phase20-evaluator-environment.test.js` covers evaluator config activation, default-deny behavior, public external provisioning, CORS/origin enforcement, per-IP limits, usage caps, tenant isolation, expiry, and revocation.
  - `tests/phase21-evaluator-default-deny.test.js` covers disabled-by-default behavior, invalid configuration failing closed, and the unchanged internal-IP boundary.
- Local verification on 2026-11-30:
  - `DATABASE_URL='postgres://radio@127.0.0.1:55432/touchpoint_tests' NODE_ENV=test node --test --test-concurrency=1 tests/phase16-guest-persistence.test.js tests/phase17-guest-mode.test.js tests/phase18-guest-cleanup.test.js tests/phase19-evaluator-mode.test.js tests/phase20-evaluator-environment.test.js tests/phase21-evaluator-default-deny.test.js` — `54 pass / 0 fail`.
  - `npx tsc --noEmit` — passed with no output.
  - `npm run build` — passed; Vite built `dist/index.html`, `dist/t.html`, and assets; only the existing chunk-size warning was emitted.
  - Full `npm test` was not run; the previously recorded suite hang remains undiagnosed. The pre-existing phase14/phase15/phase3 regressions recorded at line 414 remain separate and unresolved.
- Remaining external-access blockers: the owner must create the separate Render service/database, set evaluator-only secrets, bootstrap the database, configure cleanup failure alerting, and complete external verification. Production Guest Mode remains disabled and production `render.yaml` unchanged.
- Readiness decision: the branch is ready for scoped publication of the isolated evaluator configuration. It is not a deployment and does not create public access until the Render dashboard setup and external verification are completed.
