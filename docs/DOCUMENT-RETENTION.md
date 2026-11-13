# Document retention and legal holds

**Status (2026-11-13):** implemented on branch `feat/document-retention`, from production commit `05c40d1`. Tested on a local, isolated database and the local Supabase Storage only.

**Not deployed. Not migrated in production. Not activated.** Automatic deletion stays off until:
- the periods below have had professional legal review, and
- activation is approved separately (decision L-03 in [DECISIONS-REQUIRED.md](./DECISIONS-REQUIRED.md)).

Contents:
1. [Approved business preferences](#approved-business-preferences-subject-to-legal-review)
2. [Three locks before anything is deleted](#three-locks-before-anything-is-deleted)
3. [How a document is deleted](#how-a-document-is-deleted-mark-quarantine-remove)
4. [Database migrations](#database-migrations)
5. [Migration, rollback and compatibility](#migration-rollback-and-compatibility)
6. [Legal holds](#legal-holds)
7. [Run reports, monitoring and alerts](#run-reports-monitoring-and-alerts)
8. [Reconciliation and recovery procedures](#reconciliation-and-recovery-procedures)
9. [Backups: what is and is not protected](#backups-what-is-and-is-not-protected)
10. [Hosting limits (Vercel Hobby)](#hosting-limits-vercel-hobby)
11. [Staff screens](#staff-screens)
12. [Tests](#tests)
13. [Preview acceptance requirements](#preview-acceptance-requirements-before-any-production-release)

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

No period has been invented for these. The job reports them as "undecided" and never deletes them:

- documents of a **cancelled shipment**;
- documents **not linked** to an existing shipment or quote request;
- **customer requests for earlier deletion**. There is no way to delete a document early: API roles cannot change `documents.retention_until` or the deletion state, and no customer or staff deletion exists;
- **legal and customs exceptions** (use a legal hold meanwhile);
- a closed or delivered record **without a recorded date**.

### Owner decisions still pending (see [DECISIONS-REQUIRED.md](./DECISIONS-REQUIRED.md), L-03)

- **I1, uploads to old records:** a file uploaded to a record already past its period is eligible straight away. It would be quarantined at the next execution run and removed after the grace period. The recommendation is to reject such uploads; **not implemented**.
- **I5, quote closure date:** today `closed_at` is cleared when an expired request is reopened, and kept (earliest date) when an expired request is later cancelled. The recommendation is "latest closure, never cleared"; **the trigger is unchanged**.
- **Technical defaults to confirm:** the quarantine grace period (30 days) and how long run reports are kept (365 days), in [config/retention.ts](../config/retention.ts) (`retentionOperations`). Both can only delay a deletion, never bring one forward.

## Three locks before anything is deleted

1. `retentionPolicy.approved` in [config/retention.ts](../config/retention.ts) is `false` until legal sign-off. Changing it is a code change, reviewed and deployed.
2. `RETENTION_EXECUTION_ENABLED=true` in the deployment environment. It is unset in production.
3. An explicit call to `GET /api/cron/retention?mode=execute`. The scheduled call never adds it.

The scheduled job (`vercel.json`, daily at 04:15 UTC, ±59 minutes on Vercel Hobby) is therefore **always a dry run**. A dry run never touches storage.

## How a document is deleted: mark, quarantine, remove

Each step runs in its own database transaction. Each one takes the retention lock (shared with legal-hold placement and release) and the document row lock, then re-checks eligibility and holds before acting.

| Step | Database | Storage | If it fails |
|---|---|---|---|
| 0. Bucket check | – | The bucket must exist, be private and answer | The run stops before anything changes (job failed, staff alerted). |
| 1. Mark | `deletion_state = 'pending'`, **committed before any storage change** | Nothing | Nothing changed; retried next run. |
| 2. Quarantine | Under the lock: re-check, move the file, then `deletion_state = 'quarantined'`, `purge_after = now + 30 days` | File moved to the private path `quarantine/<document id>` (same private bucket) | The document stays `pending`. Its file is either still in place or already in quarantine; the next run finds it in either place and carries on. |
| 3. Remove for good | After `purge_after`, under the lock: re-check, remove the quarantined file, **confirm it is gone**, delete the record (audited, file name redacted) | Quarantined file removed | Removal failed: the document stays `quarantined` with its file. Record deletion failed after the file went: the record stays `quarantined` (never an ordinary document); the next run, finding no file, deletes it. |
| Restore | `deletion_state` cleared | File moved back from quarantine | The document keeps its state and reconciliation lists it. |

Behaviour of each state:

- **Hidden:** from the moment a document is `pending` it is hidden from customers (portal lists) and **cannot be downloaded by anyone**: the download route refuses it. Staff see its state.
- **Holds win at every step:** a document that is no longer eligible at any step is **restored automatically** at the next execution run, for example because a hold was placed. Its file is moved back. Removal for good always re-checks holds under the lock.
- **Admins can restore:** an admin can restore a pending or quarantined document from the shipment or quote page (two-step confirmation, audited as the admin). If it is still eligible and not held, the next execution run starts its deletion again, so place a hold to keep it.
- **Storage is never trusted blindly.** Verified against the real local Supabase Storage:
  - removing a missing file, or a file in a non-existent bucket, reports no error;
  - a listing of a non-existent bucket is empty.
  - So every run checks the bucket first, and every removal is followed by an existence check. The client's `exists()` cannot tell "missing" from "error", so existence is read from a folder listing that reports errors.
- **Inconsistent storage is reported, never forced.** A file in both places, or in neither, stops that document with a code (`both_present`, `file_missing`). Nothing is removed.
- **Time budget:** a run stops starting new documents after 240 seconds (`runBudgetMs`; Vercel Hobby functions stop at 300 seconds). The rest are reported as deferred and picked up next time. A run cut off mid-document leaves that document in a resumable state.

### Remaining failure scenarios

- **Storage is not transactional.** A move or a removal can succeed while the database transaction around it fails, for example on a timeout or a dropped connection. The design makes each such case recoverable:
  - a moved file belongs to a `pending` document (resumed or restored);
  - a removed file belongs to a `quarantined` record (deleted next run).
- **The unavoidable window.** If the final file removal succeeds and the record deletion then fails, the record stays `quarantined` with no file. If an admin then places a hold on it, the hold covers a document whose file is already gone.
  - The removal itself was legitimate: it happened under the lock after the final hold check.
  - Reconciliation lists it under "documents on legal hold without a file"; see the procedure below.
- **Operator access bypasses the application.** Anyone with the service-role key or the Supabase dashboard can still delete files or rows directly. Holds bind the application, not the platform's operators.

## Database migrations

Two additive, re-runnable migrations. **There are no down-migrations** (Prisma has none). Nothing is dropped or deleted.

### `20261113000000_document_retention`

| Change | Detail |
|---|---|
| `shipments.completed_at` | Set by the trigger `shipments_retention_dates` the first time a shipment becomes DELIVERED; never changed afterwards. Backfilled from the earliest audited change to DELIVERED. |
| `quote_requests.closed_at` | Set by the trigger `quote_requests_retention_dates` when a request enters EXPIRED, DECLINED or CANCELLED. Kept when it moves between closed statuses; cleared if it reopens (I5 pending). Backfilled from the latest audited move into a closed status. |
| `legal_holds` | Append-only: no delete, no truncate. The only update allowed is one release. Every insert and release is audited. RLS: staff and admins read; customers see nothing; API roles have no write grant. Holds are placed and released only through the admin-only `SECURITY DEFINER` functions. |
| `app_retention_lock()` | Transaction advisory lock shared by hold changes and every deletion step. Only the database owner can call it. |
| `documents.retention_until` | `authenticated` can no longer update it. |

**Backfill note:** filling a date updates the row, which also refreshes `updated_at` and writes an audit row.

### `20261113000100_retention_deletion_safety`

| Change | Detail |
|---|---|
| `documents.deletion_state` (`pending`, `quarantined`), `deletion_state_at`, `quarantine_key`, `purge_after` | Check constraint: each state carries exactly its fields, and `quarantine_key` is always `quarantine/<id>`. Readable by `authenticated` (except `quarantine_key`, like `storage_key`); not writable by API roles. |
| `retention_reports` | One row per run. RLS: staff read; no API write grants. An update trigger refuses any change. Pruned by the server after 365 days. |

## Migration, rollback and compatibility

- **Forward only.**
  - To undo a change, write and review a new forward migration.
  - **Never drop `legal_holds`, `retention_reports` or the deletion columns while they hold data.** Export them first (`supabase db dump --data-only`) and keep the export with the backups.
- **Stage 6 code on the new schema works:**
  - it selects explicit columns;
  - it never updates `retention_until`;
  - it has no retention schedule;
  - its policy has no periods, so it never deletes.
  
  This was checked by reading the Stage 6 code (`05c40d1`); no automated test runs Stage 6 code against the new schema.
- **Rolling the application back while documents are pending or quarantined is unsafe.** Stage 6 does not know the deletion states: it would list those documents and try to serve files that are in quarantine. Before any application rollback:
  1. run the storage check;
  2. restore every pending or quarantined document (admin restore, or an execution run after placing holds);
  3. confirm none remain: `select count(*) from public.documents where deletion_state is not null` must be 0.
- **Prisma:** migration status must show both migrations applied, and `npm run db:diff` must report no difference.

## Legal holds

Only admins place and release holds. Staff can view them; customers cannot. Every placement and release is audited with the admin, the time and the reason.

A hold on:
- a **shipment** covers its documents and those of the quote request it came from;
- a **quote request** covers its documents and those of the shipment created from it;
- a **document** covers that document.

Both record pages list every hold that affects them, each once, with what it applies to: this record, one of its documents, or the related shipment or quote request.

**Preservation requirements:**

- **Holds are never deleted.** The table is append-only, and holds remain after their documents are gone.
- **Any backup must include `legal_holds` and `audit_log`.**
- **Restoring a database backup can lose holds placed after that backup.** Before any restore:
  1. export the current `legal_holds` and `audit_log`;
  2. after the restore, compare;
  3. re-place every hold that is missing, through an admin, before any execution run.

  Keep execution disabled until this is done.
- Single-document holds are supported by the database and service but have no form yet. Holding the shipment or request is the broader, safe alternative.

## Run reports, monitoring and alerts

- **Report:** every run is saved to `retention_reports` and shown to staff at `/admin/retention`. This covers dry runs, executions, refusals and failures. Each report records:
  - the time, mode and outcome;
  - counts per state;
  - up to 500 documents, each with its id, record reference, record type, the rule applied (`delivered_shipment` / `closed_quote_request`), the end of its retention, the action, the outcome, and the failure stage and code.

  **Never file names or storage paths.** Reports cannot trigger anything: every execution recomputes eligibility.
- **Cron response:** the same report, protected by `CRON_SECRET`. Logs contain counts and ids only.
- **Job runs:** each run is recorded in `job_runs` as `retention`. A run with failed documents is marked failed (the error lists up to 10 ids with their stage) and queues one `staff_job_failure` email a day. The HTTP status is 500.
- **Job health** (`/admin/notifications`) warns when the job has never run, has not run for 36 hours, or its last run failed. Right after the first deployment it shows "never ran" until the first scheduled run.

## Reconciliation and recovery procedures

**Storage check** (`/admin/retention`, "Check storage now"; staff only):
- it is **read-only**: it never moves, restores or deletes anything;
- it compares every document record with the files in the private bucket;
- it reports ids and references, plus server-generated storage paths for files without a record (never file names).

| Finding | Meaning | Procedure |
|---|---|---|
| Document on legal hold without a file | Highest priority | Tell an admin at once. Look for the file in any other copy (the customer, email attachments, a storage backup). Record the outcome in the hold's reason by placing a new hold with the explanation. Never delete the record. |
| Record without a file | An ordinary document whose file is missing, or a quarantined record whose final step did not complete | Ordinary: find the cause (manual deletion, failed upload, restore from an old backup) and ask the customer for the file again. Quarantined and past its date: the next execution run deletes the record (expected). |
| File in the wrong place | In both places, or in quarantine while the record is ordinary | Do not delete either copy. Compare them (size, type) and decide manually which to keep. An admin restore resolves "quarantine only". |
| Deletion stuck before quarantine | `pending` for more than 24 hours: interrupted runs or storage errors | Check the latest run report for its failure stage and code. Fix storage, then let the next execution run resume, or restore it as an admin. |
| Document being deleted now on legal hold | Pending or quarantined, and a hold now covers it | The next execution run restores it automatically; an admin can restore it now. |
| Quarantined past its removal date | Execution is not running | Expected while execution is disabled. Restore if deletion is not going ahead. |
| Stored file without a record | Orphaned file | **Never deleted automatically.** Check the path: quarantine paths contain the document id (look it up in `audit_log`); document paths contain the customer id. Decide manually; keep it if in doubt. |

**Interrupted or failed run:**
1. Read the run report: the failed ids, stage and code.
2. Run the storage check.
3. Leave the documents in their state; the next run resumes them safely.
4. If execution must stop, set `RETENTION_EXECUTION_ENABLED` to false. Pending and quarantined documents stay hidden and restorable; restore them if needed.

## Backups: what is and is not protected

**Verified state (2026-11-13): no production backup has been made, and none has been restored or rehearsed** (see [DEPLOYMENT.md](./DEPLOYMENT.md), backup status). Do not assume one exists.

- **Supabase database backups do not include Storage files.** Supabase documents that *"Database backups do not include objects you store via the Storage API"*, and that *"Restoring an old backup does not restore objects you deleted after that backup."*
- **Supabase daily backups** are provided on Pro, Team and Enterprise projects (7, 14 and up to 30 days). The documentation does not list daily backups for free projects. It recommends regular `supabase db dump` exports instead. Which plan this project is on has not been checked.
- **Quarantined files are not a backup.** They live in the same bucket and are removed after the grace period.

**What a restore can break:**
- A database restored to an earlier point brings back records whose files were removed since then: records without a file.
- It also forgets records of files uploaded since then: files without a record.
- It also forgets legal holds placed since then.
- The storage check finds the first two; the hold procedure above covers the third.

**Affordable options (no paid service has been configured):**
1. **Database:** a scheduled `supabase db dump` (roles, schema and data, as in DEPLOYMENT.md), run from a trusted machine or a private CI job, stored encrypted where the owner controls it. Free apart from storage space.
2. **Files:** a periodic copy of the private bucket to owner-controlled encrypted storage. Use the Storage API, or the S3-compatible endpoint with a sync tool. Keep copies at least as long as the quarantine period, so a mistaken removal can be recovered.
3. **Keep each dump with the file copy taken at the same time.** Both contain personal data: encrypt them, restrict access, and apply the retention rules to the backups too.

**Minimum restore rehearsal before any production execution:**
1. Restore the database dump into a **new, empty** project, never over production.
2. Copy the bucket snapshot into it.
3. Run the storage check there: expect no findings.
4. Delete one test document through the full cycle (quarantine, then removal after back-dating its `purge_after` on that project only), then restore the snapshot. Confirm the check reports exactly the expected mismatch, and that the procedure above resolves it.
5. Confirm `legal_holds` and `audit_log` came back complete.
6. Record the time taken and any gaps.

## Hosting limits (Vercel Hobby)

The owner has decided to keep Vercel Hobby for now. Relevant limits, from Vercel's documentation and Terms (2026-11-13):

- Hobby is for **personal or non-commercial use only** (Terms, section 4). This is an owner and commercial matter for the whole site.
- Cron jobs run **at most once a day**, with **per-hour precision** (±59 minutes). More frequent schedules fail to deploy.
- Functions stop at **300 seconds**, hence the 240-second run budget.
- **Runtime logs are kept for 1 hour.** Run reports in the database are the lasting record.

**Alternatives for later (not evaluated in depth, prices to be verified at the time):**
- Vercel Pro: per-minute crons, longer logs, commercial use; billed per developer seat.
- A free external scheduler, such as a scheduled CI workflow calling the protected endpoint. This adds schedules, but does not change the Hobby terms.
- Another host with commercial use on a free or low-cost tier.

## Staff screens

- **Shipment and quote pages**, for each document:
  - its retention state (kept while active, retained until a date, period ended, on legal hold, or not decided with a reason);
  - its deletion state when one is in progress (deletion in progress, or in quarantine until a date), with no download link;
  - for admins, a restore button.
- **Legal holds section:** every related hold, with what it applies to.
  - Admins can place holds (on the record) and release them, with a mandatory reason.
  - Staff see the list read-only.
- **Retention page** (`/admin/retention`): the run reports, and the read-only storage check.

## Tests

| Suite | Storage | What it covers |
|---|---|---|
| `tests/unit/retention-rules.test.ts` | – | 7-year and 12-month arithmetic, every state and rule basis, exclusions, holds, unapproved configured policy |
| `tests/unit/legal-hold-actions.test.ts` | – | Staff, customers and signed-out users refused; admins act as themselves |
| `tests/unit/job-health.test.ts` | – | Retention monitoring: never ran, stale, failed |
| `tests/integration/retention.test.ts` (PGlite) | In-memory bucket with the behaviour verified on real Storage | Dates and backfill; holds (permissions, audit, append-only); rules end to end; refusals; mark → quarantine → removal after the grace period; hiding and download refusal; audit of each step; a failure at every stage (bucket check, existence check, move, record after move, removal, silent removal, record deletion after removal) and the retry; holds during pending and quarantine (automatic restore); admin restore; inconsistent storage; time budget; run reports (content, access, immutability, pruning, refusals, partial failure alert); reconciliation (each finding, read-only, staff only); holds shown on related records |
| `tests/supabase/retention-storage.test.ts` | **Real local Supabase Storage** | Removal; a removal error; removing a missing file; a missing bucket (silent removal, empty listing) caught by the bucket check; existence check errors; move and move-back; nested listing; quarantine → admin restore → quarantine → outage at start and partway → removal; reconciliation on the real bucket |
| `tests/supabase/retention-concurrency.test.ts` | **Real local Supabase Storage**, parallel connections | A hold placed during final removal waits for the document in progress; the others are restored, not removed. Parallel runs never move or remove the same file twice. |
| `tests/e2e-fullstack/retention.spec.ts` | Real local stack, browser | Staff read-only view EN/FR; admin places and releases a hold (audited), also shown on the quote page; retention page and storage check; customers refused; quarantined document without download; admin restore with confirmation (audited); phone layout and accessibility |

## Preview acceptance requirements (before any production release)

Each step needs separate approval. Execution happens on **Preview test data only**.

1. **Migrations:** both applied to an isolated Preview database. Evidence:
   - `prisma migrate status`;
   - `npm run db:diff` reports no difference;
   - re-running them changes nothing.
2. **Permissions:** as staff, API attempts to change `retention_until`, `deletion_state`, `legal_holds` and `retention_reports` are all refused; the hold functions refuse staff; a customer sees no holds and no reports.
3. **Dates:** a shipment going BOOKED → DELIVERED gets `completed_at` once. Request closing and reopening behaves as the I5 decision says.
4. **Dry run:** cron called manually with the secret.
   - The saved report matches the staff screens and contains no file names.
   - `job_runs` shows the run, and job health is green.
   - To test eligibility, back-date a test shipment's date **on Preview only**:
     ```sql
     begin;
     alter table public.shipments disable trigger shipments_retention_dates; -- the trigger otherwise keeps the existing date
     update public.shipments set completed_at = now() - interval '7 years 1 day' where reference = '<test reference>';
     alter table public.shipments enable trigger shipments_retention_dates;
     commit;
     ```
     Never run this on production.
5. **Holds:** placed and released through the UI (shipment and quote pages); staff read-only view; audit rows; the relationship labels.
6. **Execution on Preview test data only:** policy approved in a Preview-only build, `RETENTION_EXECUTION_ENABLED=true` on Preview only, `?mode=execute`. Check that:
   - files move to quarantine and documents are hidden;
   - a hold placed during quarantine leads to a restore;
   - admin restore works;
   - after back-dating the test document's `purge_after` (SQL, Preview only), removal and the audit entry are correct;
   - a storage failure produces a failed run, a staff alert and a successful retry;
   - the storage check is clean afterwards.
   
   Then switch execution off.
7. **Restore rehearsal** (above) and the storage check after it.
8. **Every suite re-run** on the Preview commit, with the totals attached.
9. **Before production:**
   - written legal review of the periods;
   - owner decisions on I1, I5, backups (C2) and hosting (C3);
   - a verified backup of the database and the files;
   - production keeps execution disabled until activation is approved.
