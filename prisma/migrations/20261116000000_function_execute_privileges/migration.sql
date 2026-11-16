-- Function EXECUTE privileges (security review Gate 2E, 2026-11-16). Forward-only, re-runnable,
-- privileges only: no table, data or function body changes.
--
-- Root cause: PostgreSQL gives PUBLIC the EXECUTE privilege on every new function (a *global*
-- default). 20261029000001_security_model ran
--   alter default privileges in schema public revoke execute on functions from public, ...
-- but a per-schema default can only ADD to the global defaults; it cannot remove the global
-- PUBLIC grant. Every function created after that migration (20261104000000_backend_mvp and the
-- retention migrations) was therefore executable by PUBLIC, i.e. by anon and authenticated,
-- including through the Data API.
--
-- This migration:
--   1. closes the two confirmed findings (app_enqueue_email, app_link_respond_to_quote);
--   2. sets the intended grants on the callable helpers (explicit allow-list);
--   3. removes the unintended grants from trigger-only functions (triggers fire regardless of
--      the writing role's EXECUTE privilege, as the security-model trigger functions already show);
--   4. fixes the global default for the role that owns every application function (postgres), so
--      future functions are not executable by PUBLIC unless granted explicitly.
-- The owner (postgres) and service_role keep EXECUTE on every function (server-side only).

-- ---------------------------------------------------------------------------
-- 1. Confirmed findings: server-side only (privileged connection or SECURITY DEFINER triggers)
-- ---------------------------------------------------------------------------
-- Callers: lib/email/outbox.ts, lib/services/documents.ts, lib/services/jobs.ts (privileged
-- connection) and the app_notify_* trigger functions (SECURITY DEFINER, owner postgres).
revoke execute on function public.app_enqueue_email(text, text, text, text, text, text, public.app_locale, jsonb) from public, anon, authenticated;
--> statement-breakpoint
-- Caller: lib/services/cases.ts respondViaLink (signed token and rate limit checked first, then
-- the privileged connection).
revoke execute on function public.app_link_respond_to_quote(uuid, boolean) from public, anon, authenticated;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- 2. Callable helpers: explicit allow-list
-- ---------------------------------------------------------------------------
-- Intentionally public (shipment tracking; returns public fields only). Unchanged: anon and
-- authenticated keep their explicit grant from the security model.
grant execute on function public.public_track_shipment(text) to anon, authenticated;
--> statement-breakpoint
-- Called by the SECURITY INVOKER trigger function app_enforce_shipment_transition when staff
-- change a shipment status (as authenticated), so authenticated keeps EXECUTE.
revoke execute on function public.app_shipment_transition_allowed(public.shipment_status, public.shipment_status) from public, anon;
--> statement-breakpoint
grant execute on function public.app_shipment_transition_allowed(public.shipment_status, public.shipment_status) to authenticated;
--> statement-breakpoint
-- Pure arithmetic; granted to authenticated by 20261104000000_backend_mvp (kept).
revoke execute on function public.app_quote_line_amount(public.quote_line_kind, numeric, bigint) from public, anon;
--> statement-breakpoint
grant execute on function public.app_quote_line_amount(public.quote_line_kind, numeric, bigint) to authenticated;
--> statement-breakpoint
-- Called by the SECURITY INVOKER trigger function app_enforce_quote_rules when staff save a quote
-- (as authenticated), so authenticated keeps EXECUTE; anon and PUBLIC lose it.
revoke execute on function public.app_quote_lines_total(uuid) from public, anon;
--> statement-breakpoint
grant execute on function public.app_quote_lines_total(uuid) to authenticated;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- 3. Trigger-only functions: no direct callers
-- ---------------------------------------------------------------------------
revoke execute on function public.app_enforce_case_message_rules() from public, anon, authenticated;
--> statement-breakpoint
revoke execute on function public.app_enforce_quote_line_rules() from public, anon, authenticated;
--> statement-breakpoint
revoke execute on function public.app_enforce_quote_request_extras() from public, anon, authenticated;
--> statement-breakpoint
revoke execute on function public.app_enforce_shipment_transition() from public, anon, authenticated;
--> statement-breakpoint
revoke execute on function public.app_notify_case_message() from public, anon, authenticated;
--> statement-breakpoint
revoke execute on function public.app_notify_contact() from public, anon, authenticated;
--> statement-breakpoint
revoke execute on function public.app_notify_quote_request() from public, anon, authenticated;
--> statement-breakpoint
revoke execute on function public.app_notify_role_change() from public, anon, authenticated;
--> statement-breakpoint
revoke execute on function public.app_notify_shipment() from public, anon, authenticated;
--> statement-breakpoint
revoke execute on function public.app_notify_shipment_event() from public, anon, authenticated;
--> statement-breakpoint
-- Retention (20261113000000_document_retention, 20261113000100_retention_deletion_safety).
revoke execute on function public.app_set_shipment_completed_at() from public, anon, authenticated;
--> statement-breakpoint
revoke execute on function public.app_set_quote_request_closed_at() from public, anon, authenticated;
--> statement-breakpoint
revoke execute on function public.app_enforce_legal_hold_rules() from public, anon, authenticated;
--> statement-breakpoint
revoke execute on function public.app_legal_holds_no_truncate() from public, anon, authenticated;
--> statement-breakpoint
revoke execute on function public.app_retention_reports_no_update() from public, anon, authenticated;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- 4. Global default for future functions created by the owner of all application functions
-- ---------------------------------------------------------------------------
-- No IN SCHEMA: this changes the global default, which the per-schema statement in the security
-- model could not. The per-schema defaults (service_role) are unchanged. Platform-managed defaults
-- of other roles (e.g. supabase_admin) cannot be changed by postgres; no application function is
-- owned by another role (enforced by tests/db/function-privileges.test.ts).
alter default privileges for role postgres revoke execute on functions from public;
