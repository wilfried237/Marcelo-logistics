import type { NextRequest } from "next/server";
import createMiddleware from "next-intl/middleware";
import { routing } from "./i18n/routing";
import { refreshSupabaseSession } from "./lib/supabase/middleware";
import { contentSecurityPolicy, createNonce, forwardRequestHeaders } from "./lib/security/headers";
import { isHttpsDeployment } from "./lib/config/https";

const handleI18nRouting = createMiddleware(routing);

/**
 * Next.js 16 proxy (formerly middleware), Node.js runtime. Runs before
 * live pages and language redirects only (see config below): locale routing, session refresh (signed-in areas only, see
 * needsSessionRefresh) and the per-request CSP.
 */
export default async function proxy(request: NextRequest) {
  // Per-request CSP nonce: Next.js reads it from the request's CSP header and
  // adds it to its own scripts; the same policy is sent to the browser.
  const nonce = createNonce();
  const csp = contentSecurityPolicy({
    nonce,
    development: process.env.NODE_ENV === "development",
    https: isHttpsDeployment(),
    supabaseUrl: process.env.SUPABASE_URL || undefined,
  });

  const response = handleI18nRouting(request);
  // Refresh first: it may update the request cookies that pages must see.
  // Skipped (no network call) unless a session cookie is present on a signed-in area path.
  await refreshSupabaseSession(request, response);

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("content-security-policy", csp);
  // Redirects (e.g. "/" -> "/en") render nothing, so only rendered responses need the forwarded headers.
  if (response.status < 300 || response.status >= 400) forwardRequestHeaders(response, requestHeaders);
  response.headers.set("Content-Security-Policy", csp);
  return response;
}

export const config = {
  // Static public pages (/en, /fr/faq...) are NOT listed, so visiting them runs
  // no code. The proxy runs only for:
  // 1. paths without a language ("/", "/quote"), redirected to /{locale}/...;
  //    excluded: /api, Next.js internals, static files (any dot), paths that
  //    already have a language, and WordPress probes (/wp-admin, /wp-login).
  //    "(?:/|$)" is deliberately strict so /api-docs or /enquiry still count as pages;
  // 2. live pages, which need the session refresh and the CSP nonce. Keep the
  //    list equal to lib/security/areas.ts (tests/unit/proxy-matcher.test.ts).
  matcher: [
    "/((?!api(?:/|$)|_next|_vercel|wp-|en(?:/|$)|fr(?:/|$)|.*\\..*).*)",
    "/(en|fr)/(quote|track|login|register|forgot-password|reset-password|portal|admin|dashboard)/:path*",
  ],
};
