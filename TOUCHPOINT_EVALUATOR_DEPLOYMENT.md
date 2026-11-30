# TouchPoint AI Evaluator Deployment

This document covers the isolated, registration-free evaluator deployment only. It does not authorize or describe changes to the existing production `touchpoint-ai` Render service.

## Services

- Web service: `touchpoint-ai-evaluator`
- PostgreSQL database: `touchpoint-ai-evaluator-db`
- Cleanup cron job: `touchpoint-ai-evaluator-cleanup`
- Blueprint: `render.evaluator.yaml`
- Existing production blueprint: `render.yaml` (unchanged)

The evaluator code uses the dedicated route `/guest`. The existing internal Guest Mode (`GUEST_MODE=internal`) is unchanged and remains restricted to internal client IPs. Public evaluator access requires `EVALUATOR_MODE=public` plus a valid `EVALUATOR_ALLOWED_ORIGIN`.

## Required environment variables

Set these only on the evaluator service and evaluator cleanup cron job. Do not copy values from the production service or production database.

- `NODE_ENV=production`
- `DATABASE_URL` — evaluator database connection string only
- `TRUST_PROXY=1`
- `JWT_SECRET` — evaluator-only generated secret
- `GUEST_MODE=off`
- `EVALUATOR_MODE=public`
- `EVALUATOR_ALLOWED_ORIGIN` — exact browser origin for `/guest`, for example the evaluator Render URL
- `APP_URL` — evaluator service URL
- `CORS_ORIGIN` — must include the same origin as `EVALUATOR_ALLOWED_ORIGIN`
- `GROQ_API_KEY`
- `PAYSTACK_SECRET_KEY`
- `RESEND_API_KEY`
- `EMAIL_FROM`
- `VITE_PAYSTACK_PUBLIC_KEY`
- `WHATSAPP_ACCESS_TOKEN`
- `WHATSAPP_PHONE_NUMBER_ID`
- `WHATSAPP_APP_SECRET`
- `WHATSAPP_BUSINESS_ACCOUNT_ID`
- `WHATSAPP_VERIFY_TOKEN`

The cleanup cron requires `NODE_ENV`, `DATABASE_URL`, and the same evaluator-only `JWT_SECRET`.

`EVALUATOR_MODE` defaults to `off`. `public` is the only activating value. Invalid values fail closed. `EVALUATOR_ALLOWED_ORIGIN` must be an absolute http(s) origin with no path, query, credentials, or localhost host in production. `EVALUATOR_MODE=public` must not be combined with `GUEST_MODE=internal`.

## Database bootstrap

Use only the evaluator database connection string.

1. Create the separate Render PostgreSQL database `touchpoint-ai-evaluator-db`.
2. Set `DATABASE_URL` for the evaluator service and cleanup cron to that database only.
3. Run the evaluator bootstrap once against that database:

   ```sh
   DATABASE_URL='<evaluator-database-url>' npm run bootstrap:evaluator-db
   ```

The bootstrap applies `schema-pg.sql`, ensures `_schema_migrations`, then applies and records `migrations/017-guest-mode.sql`. It does not apply the unrelated email migrations. The production database is never referenced by this command.

## Cleanup

- Schedule: `* * * * *`
- Command: `npm run cleanup:guests`
- The cleanup worker uses advisory locks, `FOR UPDATE ... SKIP LOCKED`, bounded batches, retries, structured logs, and a non-zero exit status on failure.
- Configure Render cron failure alerts in the dashboard to the operator notification channel chosen by the owner. No recipient address is stored in this repository.

## Restore procedure

Before restoring an evaluator database backup:

1. Set `EVALUATOR_MODE=off` on the evaluator service or suspend the service so no public guest traffic can create or consume sessions.
2. Restore the backup into the evaluator database only.
3. Run `DATABASE_URL='<evaluator-database-url>' npm run bootstrap:evaluator-db` to ensure guest tables and migration records exist.
4. Run `DATABASE_URL='<evaluator-database-url>' npm run cleanup:guests`.
5. Confirm no expired active guest tenants remain:

   ```sql
   SELECT COUNT(*)::int AS expired_active
   FROM guest_tenants
   WHERE status = 'active' AND expires_at <= CURRENT_TIMESTAMP;
   ```

6. Confirm no active session references an expired or revoked tenant:

   ```sql
   SELECT COUNT(*)::int AS invalid_active_sessions
   FROM guest_sessions s
   JOIN guest_tenants t ON t.id = s.tenant_id
   WHERE s.revoked_at IS NULL
     AND (s.absolute_expires_at <= CURRENT_TIMESTAMP
       OR s.idle_expires_at <= CURRENT_TIMESTAMP
       OR t.status <> 'active');
   ```

7. Restore `EVALUATOR_MODE=public` only after both counts are zero.

## Required Render dashboard actions

1. Create the separate PostgreSQL database `touchpoint-ai-evaluator-db`.
2. Create the separate web service from `render.evaluator.yaml`.
3. Set all `sync: false` environment variables with evaluator-only values.
4. Confirm the evaluator service URL matches `APP_URL`, `CORS_ORIGIN`, and `EVALUATOR_ALLOWED_ORIGIN`.
5. Bootstrap the evaluator database using the command above.
6. Confirm the cleanup cron job runs `npm run cleanup:guests` every minute.
7. Configure cleanup failure alerting to an owner-selected channel.
8. Verify `/v1/health`, then verify `/guest` from an external browser before declaring public access available.

No deployment or public access is implied by this branch alone.
