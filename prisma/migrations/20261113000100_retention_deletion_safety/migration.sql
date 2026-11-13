-- Document retention: safe, recoverable deletion and staff-visible run reports (2026-11-13).
-- Additive and re-runnable; nothing is dropped or deleted.
--   1. documents.deletion_state: a document is first marked 'pending' (committed before any
--      storage change), then its file is moved to a private quarantine path ('quarantined'),
--      and only after a grace period (purge_after) is the quarantined file removed and the
--      record deleted. Pending and quarantined documents can be restored.
--   2. retention_reports: one row per retention run (dry run or execution) with document
--      ids, references, the rule applied and the outcome. Never file names. Staff read only.

-- ---------------------------------------------------------------------------
-- 1. Deletion state on documents
-- ---------------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from pg_type t join pg_namespace n on n.oid = t.typnamespace where n.nspname = 'public' and t.typname = 'document_deletion_state') then
    create type public.document_deletion_state as enum ('pending', 'quarantined');
  end if;
end
$$;
--> statement-breakpoint
alter table public.documents add column if not exists deletion_state public.document_deletion_state;
--> statement-breakpoint
alter table public.documents add column if not exists deletion_state_at timestamptz;
--> statement-breakpoint
alter table public.documents add column if not exists quarantine_key text;
--> statement-breakpoint
alter table public.documents add column if not exists purge_after timestamptz;
--> statement-breakpoint
alter table public.documents drop constraint if exists documents_deletion_state_complete;
--> statement-breakpoint
-- Each state carries exactly the fields it needs; the quarantine path is private and fixed.
alter table public.documents add constraint documents_deletion_state_complete check (
  (deletion_state is null and deletion_state_at is null and quarantine_key is null and purge_after is null)
  or (deletion_state = 'pending' and deletion_state_at is not null and quarantine_key = 'quarantine/' || id::text and purge_after is null)
  or (deletion_state = 'quarantined' and deletion_state_at is not null and quarantine_key = 'quarantine/' || id::text and purge_after is not null)
);
--> statement-breakpoint
create index if not exists documents_deletion_state_idx on public.documents (deletion_state) where deletion_state is not null;
--> statement-breakpoint
-- Visible to staff screens and used to hide pending documents from customers. Not writable by
-- API roles (they hold no UPDATE grant on documents); quarantine_key is not visible, like storage_key.
grant select (deletion_state, deletion_state_at, purge_after) on public.documents to authenticated;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- 2. Retention run reports (staff read; written and pruned by the server only)
-- ---------------------------------------------------------------------------
create table if not exists public.retention_reports (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  mode text not null,
  outcome text not null,
  refusal text,
  counts jsonb not null default '{}'::jsonb,
  items jsonb not null default '[]'::jsonb,
  items_total integer not null default 0,
  constraint retention_reports_mode check (mode in ('dry-run', 'execute')),
  constraint retention_reports_outcome check (outcome in ('ok', 'partial_failure', 'refused', 'failed')),
  constraint retention_reports_items check (jsonb_typeof(items) = 'array' and jsonb_array_length(items) <= 500 and items_total >= jsonb_array_length(items))
);
--> statement-breakpoint
create index if not exists retention_reports_created_idx on public.retention_reports (created_at desc);
--> statement-breakpoint
-- Reports are evidence: they are never changed. Old reports are pruned by the server.
create or replace function public.app_retention_reports_no_update() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception 'retention_reports cannot be changed' using errcode = 'insufficient_privilege';
end
$$;
--> statement-breakpoint
drop trigger if exists retention_reports_no_update on public.retention_reports;
--> statement-breakpoint
create trigger retention_reports_no_update before update on public.retention_reports
  for each row execute function public.app_retention_reports_no_update();
--> statement-breakpoint
alter table public.retention_reports enable row level security;
--> statement-breakpoint
drop policy if exists retention_reports_staff_select on public.retention_reports;
--> statement-breakpoint
create policy retention_reports_staff_select on public.retention_reports for select to authenticated using (public.app_is_staff());
--> statement-breakpoint
revoke all on public.retention_reports from anon, authenticated;
--> statement-breakpoint
grant select on public.retention_reports to authenticated;
