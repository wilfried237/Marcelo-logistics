import { describe, expect, it } from "vitest";
import nextConfig from "../../next.config";

describe("next.config", () => {
  it("limits image transformations to WebP at a few widths and one quality", () => {
    expect(nextConfig.images).toMatchObject({ formats: ["image/webp"], deviceSizes: [640, 828, 1200, 1920], qualities: [75] });
    expect(nextConfig.images?.minimumCacheTTL).toBeGreaterThanOrEqual(86400);
  });

  it("keeps the security headers on every path and caches unhashed public assets", async () => {
    const rules = await nextConfig.headers!();
    const all = rules.find((r) => r.source === "/:path*")!;
    expect(all.headers.map((h) => h.key)).toEqual(expect.arrayContaining(["X-Content-Type-Options", "X-Frame-Options", "Referrer-Policy"]));
    const assetRules = rules.filter((r) => r.headers.some((h) => h.key === "Cache-Control"));
    expect(assetRules.map((r) => r.source.split("/")[1])).toEqual(["brand", "images"]);
    for (const rule of assetRules) {
      expect(rule.headers).toEqual([{ key: "Cache-Control", value: expect.stringMatching(/^public, max-age=\d+/) }]);
      // Only files with an image extension: never pages, redirects or API routes.
      const pattern = new RegExp(`^${rule.source.replace(/:file\((.+)\)$/, "($1)")}$`);
      const base = `/${rule.source.split("/")[1]}`;
      expect(pattern.test(`${base}/logo.svg`)).toBe(true);
      expect(pattern.test(`${base}/photography/ship.webp`)).toBe(true);
      expect(pattern.test(`${base}/foo`)).toBe(false);
      expect(pattern.test(`${base}/report.pdf`)).toBe(false);
    }
  });
});
