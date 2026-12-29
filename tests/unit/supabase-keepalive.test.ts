import { describe, expect, it, vi } from "vitest";
import { configProblem, keepAlive } from "../../scripts/supabase-keepalive.mjs";

const URL_ = "https://abc.supabase.co";
const jwt = (role: string) => `x.${Buffer.from(JSON.stringify({ role })).toString("base64url")}.y`;

describe("supabase keepalive", () => {
  it("accepts only a complete configuration with the public key", () => {
    expect(configProblem(URL_, jwt("anon"))).toBeNull();
    expect(configProblem(URL_, "sb_publishable_abc")).toBeNull();
    expect(configProblem("", jwt("anon"))).toMatch(/repository secrets/);
    expect(configProblem("abc.supabase.co", jwt("anon"))).toMatch(/must look like/);
    for (const secret of [jwt("service_role"), "sb_secret_abc"]) {
      expect(configProblem(URL_, secret)).toMatch(/secret key/);
      expect(configProblem(URL_, secret)).not.toContain(secret);
    }
  });

  it("queries the read-only tracking function and retries a temporary failure", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => new Response("null"));
    fetchFn.mockResolvedValueOnce(new Response("", { status: 503 }));
    expect(await keepAlive({ url: `${URL_}/`, key: "k", fetchFn, retryDelayMs: 0 })).toBe(5);
    expect(fetchFn).toHaveBeenCalledTimes(6);
    expect(fetchFn.mock.calls[0][0]).toBe(`${URL_}/rest/v1/rpc/public_track_shipment`);
  });

  it("fails when the database keeps failing", async () => {
    const fetchFn = vi.fn(async () => new Response("", { status: 540 }));
    await expect(keepAlive({ url: URL_, key: "k", fetchFn, retryDelayMs: 0 })).rejects.toThrow("HTTP 540");
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });
});
