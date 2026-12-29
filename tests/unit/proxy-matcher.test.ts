import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { LIVE_SEGMENTS } from "@/lib/security/areas";
import nextConfig from "../../next.config";

// The matchers must be literals in proxy.ts (Next.js analyses them statically),
// so the test reads them from the source file and interprets them as JavaScript does.
const source = readFileSync("proxy.ts", "utf8");
const block = /matcher:\s*\[([\s\S]+?)\n\s*\],/.exec(source)?.[1] ?? "";
const patterns = [...block.matchAll(/^\s*("(?:[^"\\]|\\.)+"),$/gm)].map((m) => JSON.parse(m[1]) as string);
const matchers = patterns.map((p) => new RegExp(`^${p.replace("/:path*", "(?:/.*)?")}$`));
const runs = (path: string) => matchers.some((m) => m.test(path));

const staticCsp = async (path: string) => {
  const rules = (await nextConfig.headers!()).filter((r) => r.headers.some((h) => h.key === "Content-Security-Policy"));
  return rules.some((r) => new RegExp(`^${r.source.replace(/:(?:locale|path)\(/g, "(")}$`).test(path));
};

const LIVE = ["/en/quote", "/fr/quote/view/abc", "/en/track", "/en/track/MLABC", "/en/login", "/fr/register", "/en/forgot-password", "/fr/reset-password", "/en/portal", "/fr/portal/quotes/QR1", "/en/admin/users", "/en/dashboard"];
const STATIC = ["/en", "/fr", "/en/faq", "/fr/services/vehicle", "/en/prices", "/fr/contact", "/en/does-not-exist", "/en/quotes", "/fr/trackers"];

describe("proxy matcher", () => {
  it("is defined", () => expect(patterns).toHaveLength(2));

  it.each(["/", "/quote", "/services/vehicle", "/apiary", "/api-docs", "/enquiry"])("redirects path without a language %s", (path) => {
    expect(runs(path)).toBe(true);
  });

  it.each(LIVE)("runs on live page %s, which gets no static policy", async (path) => {
    expect(runs(path)).toBe(true);
    expect(await staticCsp(path)).toBe(false);
  });

  it.each(STATIC)("skips static page %s, which gets the static policy", async (path) => {
    expect(runs(path)).toBe(false);
    expect(await staticCsp(path)).toBe(true);
  });

  it.each(["/api", "/api/track", "/api/auth/callback", "/_next/static/chunk.js", "/_vercel/insights", "/LOGO.png", "/favicon.ico", "/wp-admin", "/wp-login.php"])("skips %s", (path) => {
    expect(runs(path)).toBe(false);
  });

  it("lists exactly the live segments, and every live folder is a live segment", () => {
    expect(/\/\(en\|fr\)\/\(([^)]+)\)/.exec(patterns[1])?.[1].split("|").sort()).toEqual([...LIVE_SEGMENTS].sort());
    const root = "app/[locale]/(live)";
    const folders = [root, `${root}/(site)`, `${root}/(auth)`].flatMap((dir) =>
      readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith("(")).map((e) => e.name),
    );
    expect(folders.sort()).toEqual([...LIVE_SEGMENTS].sort());
  });
});
