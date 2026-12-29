#!/usr/bin/env node
// Daily database check, run by .github/workflows/supabase-keepalive.yml.
//
// Supabase pauses Free projects whose database gets too little activity over a
// week. This makes a few small read-only queries through the public API, calling
// Supabase directly rather than the website, so it still works when Vercel has
// paused the site. It only calls public_track_shipment(), the one function open
// to anonymous visitors, and never prints the answer: Actions logs are public.
import { setTimeout as sleep } from "node:timers/promises";

const QUERIES = 5;
const ATTEMPTS = 3;
/** Correct format, so the database really searches for it; not an issued reference. */
const PROBE_REFERENCE = "MLAAAAAAAAAA";

/** Checks the two settings. Returns a problem to report, or null. Never includes the values. */
export function configProblem(url, key) {
  if (!url || !key) return "add the repository secrets SUPABASE_URL and SUPABASE_ANON_KEY (Settings > Secrets and variables > Actions)";
  if (!/^https:\/\/[^/\s]+\/?$/.test(url)) return "SUPABASE_URL must look like https://<project>.supabase.co";
  let role = key.startsWith("sb_secret_") ? "service_role" : "anon";
  try {
    role = JSON.parse(Buffer.from(key.split(".")[1], "base64url").toString()).role ?? role;
  } catch {
    // Newer publishable keys are not JWTs.
  }
  if (role !== "anon") return "SUPABASE_ANON_KEY holds a secret key; use the public anon (publishable) key";
  return null;
}

async function query(url, key, fetchFn) {
  const response = await fetchFn(`${url.replace(/\/$/, "")}/rest/v1/rpc/public_track_shipment`, {
    method: "POST",
    headers: { apikey: key, "Content-Type": "application/json" },
    body: JSON.stringify({ p_reference: PROBE_REFERENCE }),
    signal: AbortSignal.timeout(20_000),
  });
  await response.arrayBuffer();
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
}

export async function keepAlive({ url, key, fetchFn = fetch, retryDelayMs = 10_000 }) {
  for (let done = 0; done < QUERIES; done++) {
    for (let attempt = 1; ; attempt++) {
      try {
        await query(url, key, fetchFn);
        break;
      } catch (error) {
        if (attempt === ATTEMPTS) throw error;
        await sleep(retryDelayMs);
      }
    }
  }
  return QUERIES;
}

async function main() {
  const url = process.env.SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_ANON_KEY?.trim();
  const problem = configProblem(url, key);
  if (problem) {
    console.error(`supabase-keepalive: ${problem}.`);
    process.exit(1);
  }
  try {
    console.log(`supabase-keepalive: OK, the database answered ${await keepAlive({ url, key })} queries.`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "unknown error";
    console.error(`supabase-keepalive: the database did not answer (${reason}). If the project is paused, restore it in the Supabase dashboard.`);
    process.exit(1);
  }
}

if (process.argv[1]?.endsWith("supabase-keepalive.mjs")) await main();
