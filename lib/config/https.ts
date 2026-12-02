/**
 * Whether the deployment is served over HTTPS only, which enables HSTS,
 * upgrade-insecure-requests and Secure session cookies.
 *
 * Vercel always serves HTTPS (VERCEL=1). Other hosts opt in with
 * APP_HTTPS=true. Local `next start` is plain HTTP, where these settings
 * would break the site, so neither variable is set there.
 *
 * Deliberately free of "server-only" so next.config.ts can import it.
 */
export function isHttpsDeployment(env: Record<string, string | undefined> = process.env): boolean {
  return env.VERCEL === "1" || env.APP_HTTPS === "true";
}
