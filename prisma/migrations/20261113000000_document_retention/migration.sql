-- Document retention (approved 2026-11-13). One additive migration:
--   1. shipments.completed_at: set by the database when a shipment first becomes DELIVERED.
--   2. quote_requests.closed_at: set when a request becomes EXPIRED, DECLINED or CANCELLED;
--      cleared if an EXPIRED request is reopened; never reset by a later closed status.
--   3. legal_holds: append-only holds on a shipment, quote request or document, placed and
--      released only by admins through audited functions; staff can read them.
--   4. API roles may no longer change documents.retention_until (no path to early deletion).
-- Neither date column is writable by API roles; both are visible to them (staff screens).
-- Nothing is dropped or deleted. Re-running is safe.

-- ---------------------------------------------------------------------------
-- 1. Shipment completion date
-- ---------------------------------------------------------------------------
alter table public.shipments add column if not exists completed_at timestamptz;
--> statement-breakpoint


create or replace function public.app_set_shipment_completed_at() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    new.completed_at := case when new.status = 'DELIVERED' then now() end;
    return new;
  end if;
  -- Set once, the first time the shipment becomes DELIVERED; never changed afterwards
  -- (DELIVERED is final, see app_shipment_transition_allowed).
  if new.status = 'DELIVERED' and old.status <> 'DELIVERED' and old.completed_at is null then
    new.completed_at := now();
  else
    new.completed_at := old.completed_at;
  end if;
  return new;
end
$$;
--> statement-breakpoint
drop trigger if exists shipments_retention_dates on public.shipments;
--> statement-breakpoint

-- Backfill runs while the trigger is absent (also on a re-run), then the trigger is created.
-- Existing delivered shipments (none in production at the time of writing): the time of the
-- first change to DELIVERED, from the append-only audit log. Without such a row the date stays
-- empty, and an empty date never makes a document eligible for deletion.
update public.shipments s
   set completed_at = (
     select min(a.at) from public.audit_log a
      where a.entity = 'shipments' and a.entity_id = s.id::text
        and a.action = 'shipments.status_changed' and a.after ->> 'status' = 'DELIVERED')
 where s.status = 'DELIVERED' and s.completed_at is null;
--> statement-breakpoint
create trigger shipments_retention_dates before insert or update on public.shipments
  for each row execute function public.app_set_shipment_completed_at();
--> statement-breakpoint
grant select (completed_at) on public.shipments to authenticated;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- 2. Quote request closure date
-- ---------------------------------------------------------------------------
alter table public.quote_requests add column if not exists closed_at timestamptz;
--> statement-breakpoint


create or replace function public.app_set_quote_request_closed_at() returns trigger
language plpgsql set search_path = '' as $$
declare
  v_closed constant text[] := array['EXPIRED', 'DECLINED', 'CANCELLED'];
begin
  if tg_op = 'INSERT' then
    new.closed_at := case when new.status::text = any (v_closed) then now() end;
    return new;
  end if;
  if new.status::text = any (v_closed) and not (old.status::text = any (v_closed)) then
    new.closed_at := now();                 -- closed now
  elsif new.status::text = any (v_closed) then
    new.closed_at := coalesce(old.closed_at, now()); -- still closed (e.g. EXPIRED -> CANCELLED): clock not reset
  else
    new.closed_at := null;                  -- open (e.g. EXPIRED reopened for a new quotation)
  end if;
  return new;
end
$$;
--> statement-breakpoint
drop trigger if exists quote_requests_retention_dates on public.quote_requests;
--> statement-breakpoint

-- Backfill runs while the trigger is absent (also on a re-run), then the trigger is created.
-- Existing closed requests: the latest move from an open status into a closed one, from the
-- audit log. Without such a row the date stays empty (never eligible).
update public.quote_requests r
   set closed_at = (
     select max(a.at) from public.audit_log a
      where a.entity = 'quote_requests' and a.entity_id = r.id::text
        and a.action = 'quote_requests.status_changed'
        and a.after ->> 'status' in ('EXPIRED', 'DECLINED', 'CANCELLED')
        and coalesce(a.before ->> 'status', '') not in ('EXPIRED', 'DECLINED', 'CANCELLED'))
 where r.status in ('EXPIRED', 'DECLINED', 'CANCELLED') and r.closed_at is null;
--> statement-breakpoint
create trigger quote_requests_retention_dates before insert or update on public.quote_requests
  for each row execute function public.app_set_quote_request_closed_at();
--> statement-breakpoint
grant select (closed_at) on public.quote_requests to authenticated;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- 3. Legal holds (append-only; admins place and release; staff read)
-- ---------------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from pg_type t join pg_namespace n on n.oid = t.typnamespace where n.nspname = 'public' and t.typname = 'legal_hold_scope') then
    create type public.legal_hold_scope as enum ('shipment', 'quote_request', 'document');
  end if;
end
$$;
--> statement-breakpoint
create table if not exists public.legal_holds (
  id uuid primary key default gen_random_uuid(),
  scope public.legal_hold_scope not null,
  target_id uuid not null,
  reason text not null,
  placed_by uuid not null references auth.users (id) on delete restrict,
  placed_at timestamptz not null default now(),
  released_by uuid references auth.users (id) on delete restrict,
  released_at timestamptz,
  release_reason text,
  constraint legal_holds_reason_len check (char_length(btrim(reason)) between 3 and 500),
  constraint legal_holds_release_complete check (
    (released_at is null and released_by is null and release_reason is null)
    or (released_at is not null and released_by is not null and char_length(btrim(release_reason)) between 3 and 500))
);
--> statement-breakpoint
create index if not exists legal_holds_active_target_idx on public.legal_holds (scope, target_id) where released_at is null;
--> statement-breakpoint

-- Append-only: no delete or truncate; the only update is a single release, which fills the
-- three release fields and changes nothing else.
create or replace function public.app_enforce_legal_hold_rules() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'legal_holds is append-only' using errcode = 'insufficient_privilege';
  end if;
  if row(new.id, new.scope, new.target_id, new.reason, new.placed_by, new.placed_at)
     is distinct from row(old.id, old.scope, old.target_id, old.reason, old.placed_by, old.placed_at)
     or old.released_at is not null then
    raise exception 'immutable_field' using errcode = 'P0001';
  end if;
  return new;
end
$$;
--> statement-breakpoint
drop trigger if exists legal_holds_rules on public.legal_holds;
--> statement-breakpoint
create trigger legal_holds_rules before update or delete on public.legal_holds
  for each row execute function public.app_enforce_legal_hold_rules();
--> statement-breakpoint
create or replace function public.app_legal_holds_no_truncate() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception 'legal_holds is append-only' using errcode = 'insufficient_privilege';
end
$$;
--> statement-breakpoint
drop trigger if exists legal_holds_no_truncate on public.legal_holds;
--> statement-breakpoint
create trigger legal_holds_no_truncate before truncate on public.legal_holds
  for each statement execute function public.app_legal_holds_no_truncate();
--> statement-breakpoint
drop trigger if exists legal_holds_audit on public.legal_holds;
--> statement-breakpoint
create trigger legal_holds_audit after insert or update or delete on public.legal_holds
  for each row execute function public.app_audit_row();
--> statement-breakpoint

alter table public.legal_holds enable row level security;
--> statement-breakpoint
drop policy if exists legal_holds_staff_select on public.legal_holds;
--> statement-breakpoint
create policy legal_holds_staff_select on public.legal_holds for select to authenticated using (public.app_is_staff());
--> statement-breakpoint
revoke all on public.legal_holds from anon, authenticated;
--> statement-breakpoint
grant select on public.legal_holds to authenticated;
--> statement-breakpoint

-- Serialises hold changes with document deletion (the retention job takes the same lock for
-- each document it deletes), so a hold can never be placed between the job's final check
-- and the deletion of a file it covers.
create or replace function public.app_retention_lock() returns void
language sql security definer set search_path = '' as $$
  select pg_advisory_xact_lock(hashtext('marchelo:document-retention'))
$$;
--> statement-breakpoint
revoke all on function public.app_retention_lock() from public;
--> statement-breakpoint

create or replace function public.admin_place_legal_hold(p_scope public.legal_hold_scope, p_target uuid, p_reason text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
begin
  if not public.app_is_admin() then
    raise exception 'forbidden' using errcode = 'P0001';
  end if;
  if p_reason is null or char_length(btrim(p_reason)) not between 3 and 500 then
    raise exception 'invalid_reason' using errcode = 'P0001';
  end if;
  if (p_scope = 'shipment' and not exists (select 1 from public.shipments where id = p_target))
     or (p_scope = 'quote_request' and not exists (select 1 from public.quote_requests where id = p_target))
     or (p_scope = 'document' and not exists (select 1 from public.documents where id = p_target)) then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  perform public.app_retention_lock();
  insert into public.legal_holds (scope, target_id, reason, placed_by)
  values (p_scope, p_target, btrim(p_reason), auth.uid())
  returning id into v_id;
  return v_id;
end
$$;
--> statement-breakpoint
create or replace function public.admin_release_legal_hold(p_hold uuid, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.app_is_admin() then
    raise exception 'forbidden' using errcode = 'P0001';
  end if;
  if p_reason is null or char_length(btrim(p_reason)) not between 3 and 500 then
    raise exception 'invalid_reason' using errcode = 'P0001';
  end if;
  perform public.app_retention_lock();
  update public.legal_holds
     set released_at = now(), released_by = auth.uid(), release_reason = btrim(p_reason)
   where id = p_hold and released_at is null;
  if not found then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
end
$$;
--> statement-breakpoint
revoke all on function public.admin_place_legal_hold(public.legal_hold_scope, uuid, text) from public;
--> statement-breakpoint
revoke all on function public.admin_release_legal_hold(uuid, text) from public;
--> statement-breakpoint
grant execute on function public.admin_place_legal_hold(public.legal_hold_scope, uuid, text) to authenticated;
--> statement-breakpoint
grant execute on function public.admin_release_legal_hold(uuid, text) to authenticated;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- 4. No API path to early deletion
-- ---------------------------------------------------------------------------
revoke update (retention_until) on public.documents from authenticated;
