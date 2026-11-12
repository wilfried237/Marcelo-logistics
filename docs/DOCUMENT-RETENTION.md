# Document retention and legal holds

**Status (2026-11-13):** implemented on branch `feat/document-retention` from production commit `05c40d1` and tested on a local, isolated database only. **Not deployed, not migrated in production, not activated.** Automatic deletion stays off until the periods below have had professional legal review and activation is approved separately (decision L-03 in [DECISIONS-REQUIRED.md](./DECISIONS-REQUIRED.md)).

## Approved business preferences (subject to legal review)

| Documents of | Kept until | Clock starts at |
|---|---|---|
| A delivered shipment | 7 years after completion | `shipments.completed_at`: the first time the shipment became DELIVERED |
| A quote request that never became a shipment | 12 months after closure | `quote_requests.closed_at`: when it became EXPIRED, DECLINED or CANCELLED |

- The clock never depends on the upload date, so re-uploading a file never resets it.
- Documents of an active shipment or an open quote request are never eligible.
- A legal hold suspends deletion until an admin releases it.
- A quote request that became a shipment follows the shipment's rule, whatever the request's own status.

### Not decided: never deleted

No period has been invented for these; the job reports them as "undecided" and never deletes them:

- documents of a **cancelled shipment**;
- documents **not linked** to an existing shipment or quote request;
- **customer requests for earlier deletion** (there is no way to delete a document early: API roles cannot change `documents.retention_until`, and no customer or staff deletion exists);
- **legal and customs exceptions** (use a legal hold meanwhile);
- a closed or delivered record **without a recorded date** (for example a record whose date could not be recovered from the audit log).

## Three locks before anything is deleted

1. `retentionPolicy.approved` in [config/retention.ts](../config/retention.ts) is `false` until legal sign-off (a code change, reviewed and deployed).
2. `RETENTION_EXECUTION_ENABLED=true` in the deployment environment (unset in production).
3. An explicit call to `GET /api/cron/retention?mode=execute`. The scheduled call never adds it.

The scheduled job (`vercel.json`, daily at 04:15 UTC, ±59 minutes on Vercel Hobby) is therefore **always a dry run**. Even with the policy unapproved, the dry run reports what *would* be eligible under the 7-year and 12-month periods.

## Database (migration `20261113000000_document_retention`)

The migration is a single file. It is additive and safe to re-run; nothing is dropped or deleted.

| Change | Detail |
|---|---|
| `shipments.completed_at` | Set by the trigger `shipments_retention_dates` the first time a shipment becomes DELIVERED; never changed afterwards. Backfilled from the earliest audited change to DELIVERED. |
| `quote_requests.closed_at` | Set by the trigger `quote_requests_retention_dates` when a request enters EXPIRED, DECLINED or CANCELLED. Kept when it moves between closed statuses; cleared if it reopens. Backfilled from the latest audited move into a closed status. |
| `legal_holds` | Append-only: no delete, no truncate. The only update allowed is one release, which fills `released_by`, `released_at` and `release_reason`. Fields: `scope` (`shipment`, `quote_request`, `document`), `target_id`, `reason` (3–500 characters), `placed_by`, `placed_at`. Every insert and release is written to `audit_log`. |
| Access | RLS: staff and admins can read holds; customers and anonymous users see nothing. API roles have no write grant on the table. Holds are placed and released only through `admin_place_legal_hold()` and `admin_release_legal_hold()`, which are `SECURITY DEFINER` and refuse anyone who is not an admin (`forbidden`). |
| `app_retention_lock()` | Takes a transaction advisory lock, shared by hold changes and by each document deletion, so they never run at the same time. Only the database owner can call it. |
| `documents.retention_until` | `authenticated` can no longer update it. |

Both dates are readable by staff screens but not writable by API roles. The backfills run before each trigger is created, so a re-run can still fill dates.

**Note on the backfill:** filling a date updates the row, which also refreshes `updated_at` and writes an audit row (`shipments.update` / `quote_requests.update`). Production had 0 shipments and 1 open request when this was written, so no production row would be backfilled.

## Deletion (`lib/services/retention.ts`)

Each eligible document is deleted in its own transaction:

1. take `app_retention_lock()`;
2. lock the document row (`for update`); if it is gone, skip it;
3. reload its facts (status, dates, active holds) and check eligibility again; if the document is no longer eligible, skip it;
4. remove the file from the private bucket. Storage errors are now checked: `remove()` used to ignore them, and a missing file is not an error, so a retry succeeds;
5. delete the row. The audit trigger records the deletion with the file name redacted.

Any error rolls the transaction back. The document is then counted as **failed** and logged by id only, and it is tried again on the next run. If the file was removed but deleting the row failed, the next run removes nothing (the file is already gone) and deletes the row.

A hold placed while a deletion is in progress waits for that document's transaction to finish. Every later document of the run sees the hold and is skipped. This is tested on real Postgres with parallel connections in [tests/supabase/retention-concurrency.test.ts](../tests/supabase/retention-concurrency.test.ts).

## Reports, monitoring and alerts

- **Report** (the cron response, protected by `CRON_SECRET`): mode, counts per state, and the eligible documents' **ids, owner reference, owner type and delete-after date**, up to 500. It never includes file names. Logs contain counts only.
- **Job runs:** each call is recorded in `job_runs` as `retention`. A run with any failed document is marked failed (the error lists up to 50 document ids) and queues one `staff_job_failure` email a day. The HTTP status is 500.
- **Job health** (`/admin/notifications`): `retention` is one of the scheduled jobs. It warns when the job has never run, has not run for 36 hours, or its last run failed.
  - Right after the first deployment, it will show "never ran" until the first scheduled run.

## Staff screens

- **Shipment and quote pages:** each document shows its retention state (kept while active, retained until a date, period ended, on legal hold, or not decided with a reason). While the policy is unapproved, the pages also say "Automatic deletion is not active yet".
- **Legal holds section:** lists active and released holds, with the reason, who placed or released each one and when.
  - Admins see a form to place a hold and a release form on each active hold, both with a mandatory reason.
  - Staff see the list read-only.
  - The server actions, the service and the database each refuse non-admins.
- Holds on a single document are supported by the database and service but have no form yet. Holds on a shipment cover all its documents, including those attached to its quote request.

## Tests

| Suite | What it covers |
|---|---|
| `tests/unit/retention-rules.test.ts` | 7-year and 12-month arithmetic (29 February, month ends), every state, exclusions, holds, unapproved configured policy |
| `tests/unit/legal-hold-actions.test.ts` | Staff, customers and signed-out users refused; admins act as themselves |
| `tests/unit/job-health.test.ts` | Retention monitoring: never ran, stale, failed |
| `tests/integration/retention.test.ts` (PGlite) | Completion and closure triggers, backfill and re-run, hold audit and permissions at service and database level, append-only, dates and exclusions end to end, deletion refusals, delete + audit + idempotency, storage failure and retry, row deletion failure and retry, held/active never deleted, dry-run report without file names, partial failure alert |
| `tests/supabase/retention-concurrency.test.ts` (real Postgres) | Hold during deletion; parallel runs never delete twice |
| `tests/e2e-fullstack/retention.spec.ts` (browser, local stack) | Staff read-only view EN/FR, admin places and releases a hold through the UI (audited), phone layout and accessibility |

## Before activation (each step needs separate approval)

1. Professional legal review of the periods and the open decisions above.
2. Preview: apply the migration to a Preview database, run the cron dry run, and check that the report matches the staff screens. To test eligibility without waiting years, back-date a test record's date **on the Preview database only**, as the database owner:
   ```sql
   begin;
   alter table public.shipments disable trigger shipments_retention_dates; -- the trigger otherwise keeps the existing date
   update public.shipments set completed_at = now() - interval '7 years 1 day' where reference = '<test reference>';
   alter table public.shipments enable trigger shipments_retention_dates;
   commit;
   ```
   Never run this on production.
3. Production: deploy (which applies the migration). Keep the dry run daily, and review the reports and job health.
4. Activation: set `approved: true` in `config/retention.ts` (code review and deploy), then set `RETENTION_EXECUTION_ENABLED=true`, then call `?mode=execute` manually once. Only after that, schedule execution.
