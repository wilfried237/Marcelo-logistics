import { NextResponse, type NextRequest } from "next/server";
import { createServerClient } from "@supabase/ssr";
import { routing } from "../../i18n/routing";
import { sessionCookieOptions } from "./cookie-options";

/**
 * Areas whose server components read the session (portal, staff area, sign-in
 * pages, legacy /dashboard redirect). Public pages never read it, and server
 * actions or route handlers that do (e.g. the quote action, /api/documents)
 * can write refreshed cookies themselves.
 */
const SESSION_AREA = new RegExp(
  `^/(?:${routing.locales.join("|")})/(?:portal|admin|dashboard|login|register|forgot-password|reset-password)(?:/|$)`,
);

/** Supabase session cookie: sb-<project-ref>-auth-token, possibly chunked (.0, .1, …). */
const AUTH_COOKIE = /^sb-.+-auth-token(?:\.\d+)?$/;

/**
 * The refresh calls Supabase over the network, so the proxy only runs it when
 * a session cookie exists AND the page can use the session. Anonymous visitors
 * and public pages skip it.
 */
export function needsSessionRefresh(pathname: string, cookieNames: readonly string[]): boolean {
  return SESSION_AREA.test(pathname) && cookieNames.some((name) => AUTH_COOKIE.test(name));
}

/**
 * Refreshes the Supabase session cookie on the response produced by the locale
 * middleware. Authorisation is NOT decided here; pages and actions call
 * requireUser/requireRole on the server.
 */
export async function refreshSupabaseSession(request: NextRequest, response: NextResponse): Promise<NextResponse> {
  const url = process.env.SUPABASE_URL;
  const anonKey = process.env.SUPABASE_ANON_KEY;
  if (!url || !anonKey) return response;
  const names = request.cookies.getAll().map((cookie) => cookie.name);
  if (!needsSessionRefresh(request.nextUrl.pathname, names)) return response;
  const supabase = createServerClient(url, anonKey, {
    cookieOptions: sessionCookieOptions(),
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll: (list) => {
        for (const { name, value } of list) request.cookies.set(name, value);
        for (const { name, value, options } of list) response.cookies.set(name, value, options);
      },
    },
  });
  // Validates and, if needed, refreshes the access token.
  await supabase.auth.getUser();
  return response;
}
