-- app_quote_lines_total: server-only (security review Gate 2G/2H, 2026-11-16). Forward-only,
-- re-runnable, privileges and execution context only: no function body, table or data changes.
--
-- Finding: app_quote_lines_total(uuid) is SECURITY DEFINER with no authorisation check, so any
-- signed-in user who knew a quote's id could read its total through the Data API, bypassing RLS.
-- It was granted to authenticated (20261116000000) only because its one legitimate caller, the
-- quotes trigger function app_enforce_quote_rules, ran as the invoker (staff, as authenticated).
--
-- Fix: run that trigger function with its owner's rights, then no API role needs EXECUTE.
-- app_enforce_quote_rules is safe to run as definer: it already pins search_path = '' and uses
-- only schema-qualified names; it cannot be called directly (trigger function, no API grant); it
-- fires only on writes to public.quotes, which RLS and column grants restrict to staff; its only
-- read (the request's status) is visible to staff anyway; auth.uid() still reads the caller's JWT
-- claims, so the created_by check is unchanged. Its body and error codes are unchanged.

alter function public.app_enforce_quote_rules() security definer;
--> statement-breakpoint
revoke execute on function public.app_quote_lines_total(uuid) from public, anon, authenticated;
