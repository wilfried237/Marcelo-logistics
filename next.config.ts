import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";
import { publicPageCsp, securityHeaders } from "./lib/security/headers";
import { LIVE_SEGMENTS } from "./lib/security/areas";
import { routing } from "./i18n/routing";
import { isHttpsDeployment } from "./lib/config/https";

const headerOptions = {
  development: process.env.NODE_ENV === "development",
  // Vercel always serves HTTPS; other hosts opt in with APP_HTTPS=true. Local
  // `next start` is plain HTTP, where HSTS and upgrade-insecure-requests would
  // break the site.
  https: isHttpsDeployment(),
  supabaseUrl: process.env.SUPABASE_URL || undefined,
};
const headers = securityHeaders(headerOptions);

const locales = routing.locales.join("|");
// Every page except the live ones, whose nonce policy comes from proxy.ts.
const staticPages = `/:locale(${locales})/:path((?!(?:${LIVE_SEGMENTS.join("|")})(?:/|$)).*)`;
const staticPageCsp = [{ key: "Content-Security-Policy", value: publicPageCsp(headerOptions) }];

// Public files without a content hash in their name (logo, illustrations,
// photography): a day fresh, then served stale while the browser revalidates.
const publicAssetCache = { key: "Cache-Control", value: "public, max-age=86400, stale-while-revalidate=604800" };
const publicAssetExtensions = "svg|png|webp|jpe?g|ico";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // Only PUBLIC values are mapped for the browser. The anon key is designed to be
  // public; the service-role key and database URLs must never appear here.
  env: {
    NEXT_PUBLIC_SUPABASE_URL: process.env.SUPABASE_URL ?? "",
    NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.SUPABASE_ANON_KEY ?? "",
  },
  // Fewer variants means fewer image transformations. Only static-imported
  // photos are optimised (always with a vw-based `sizes`); the logo and
  // illustrations are SVGs served unoptimised. Static imports are content
  // hashed, so a long optimiser cache is safe.
  images: {
    formats: ["image/webp"],
    deviceSizes: [640, 828, 1200, 1920],
    imageSizes: [],
    qualities: [75],
    minimumCacheTTL: 2678400, // 31 days
  },
  async rewrites() {
    return {
      beforeFiles: [],
      afterFiles: [],
      // Only paths that match no page: the prebuilt, localised 404 (status 404).
      fallback: [{ source: `/:locale(${locales})/:path*`, destination: "/:locale/page-not-found" }],
    };
  },
  async headers() {
    return [
      { source: "/:path*", headers },
      { source: `/:locale(${locales})`, headers: staticPageCsp },
      { source: staticPages, headers: staticPageCsp },
      // Real files only (an extension is required), so a locale redirect for a path without one never gets a public cache header.
      { source: `/brand/:file(.+\\.(?:${publicAssetExtensions}))`, headers: [publicAssetCache] },
      { source: `/images/:file(.+\\.(?:${publicAssetExtensions}))`, headers: [publicAssetCache] },
    ];
  },
};

const withNextIntl = createNextIntlPlugin();
export default withNextIntl(nextConfig);
