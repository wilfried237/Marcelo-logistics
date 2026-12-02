import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { isHttpsDeployment } from "@/lib/config/https";
import { sessionCookieOptions } from "@/lib/supabase/cookie-options";

describe("isHttpsDeployment", () => {
  it("is true on Vercel, as before", () => {
    expect(isHttpsDeployment({ VERCEL: "1" })).toBe(true);
    expect(isHttpsDeployment({ VERCEL: "1", APP_HTTPS: "false" })).toBe(true);
  });

  it("is true on other hosts only with APP_HTTPS=true", () => {
    expect(isHttpsDeployment({ APP_HTTPS: "true" })).toBe(true);
    for (const value of ["1", "TRUE", "yes", "", "false"]) expect(isHttpsDeployment({ APP_HTTPS: value })).toBe(false);
  });

  it("is false locally (neither variable set)", () => {
    expect(isHttpsDeployment({})).toBe(false);
    expect(isHttpsDeployment({ VERCEL: "0" })).toBe(false);
  });

  it("drives the Secure flag of the session cookie", () => {
    expect(sessionCookieOptions(isHttpsDeployment({ APP_HTTPS: "true" })).secure).toBe(true);
    expect(sessionCookieOptions(isHttpsDeployment({})).secure).toBe(false);
  });

  it("is the only HTTPS switch in next.config.ts, proxy.ts and the cookie options", () => {
    for (const file of ["next.config.ts", "proxy.ts", "lib/supabase/cookie-options.ts"]) {
      const source = readFileSync(file, "utf8");
      expect(source, file).toContain("isHttpsDeployment(");
      expect(source, file).not.toMatch(/process\.env\.VERCEL\s*===/);
    }
  });
});
