/**
 * First path segments (after the language) of the pages in app/[locale]/(live).
 * They render per request with a nonce CSP from proxy.ts. Every other page is
 * static and gets publicPageCsp from next.config.ts.
 */
export const LIVE_SEGMENTS = [
  "quote",
  "track",
  "login",
  "register",
  "forgot-password",
  "reset-password",
  "portal",
  "admin",
  "dashboard",
] as const;
