import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const getUser = vi.fn(async () => ({ data: { user: null }, error: null }));
vi.mock("@supabase/ssr", () => ({ createServerClient: vi.fn(() => ({ auth: { getUser } })) }));

const { needsSessionRefresh, refreshSupabaseSession } = await import("@/lib/supabase/middleware");

const SESSION = "sb-abcdefghijklmnop-auth-token";

describe("needsSessionRefresh", () => {
  it.each([
    "/en/portal",
    "/fr/portal/quotes/MLQ123",
    "/en/admin",
    "/fr/admin/retention",
    "/en/dashboard",
    "/en/login",
    "/fr/register",
    "/en/forgot-password",
    "/fr/reset-password",
  ])("refreshes on signed-in or auth area %s when a session cookie is present", (path) => {
    expect(needsSessionRefresh(path, [SESSION])).toBe(true);
    expect(needsSessionRefresh(path, [`${SESSION}.0`, `${SESSION}.1`])).toBe(true);
  });

  it.each(["/", "/en", "/fr", "/en/faq", "/en/quote", "/fr/track/MLABC", "/en/portalx", "/en/administration", "/de/portal", "/portal", "/en/services/portal"])(
    "skips public path %s",
    (path) => {
      expect(needsSessionRefresh(path, [SESSION])).toBe(false);
    },
  );

  it.each([[[]], [["NEXT_LOCALE", "ml_consent"]], [[`${SESSION}-code-verifier`]], [["sb-auth-token"]], [[`x${SESSION}`]]])(
    "skips when no session cookie is present (%j)",
    (names) => {
      expect(needsSessionRefresh("/en/portal", names)).toBe(false);
    },
  );
});

describe("refreshSupabaseSession", () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env.SUPABASE_URL = "http://127.0.0.1:54321";
    process.env.SUPABASE_ANON_KEY = "anon-key-for-unit-tests-only";
    getUser.mockClear();
  });
  afterEach(() => {
    process.env = { ...env };
  });

  const request = (path: string, cookie?: string) =>
    new NextRequest(`http://localhost${path}`, cookie ? { headers: { cookie } } : undefined);

  it("validates the session on a signed-in area with a session cookie", async () => {
    await refreshSupabaseSession(request("/en/portal", `${SESSION}=x`), NextResponse.next());
    expect(getUser).toHaveBeenCalledTimes(1);
  });

  it("makes no Supabase call for anonymous visitors or public pages", async () => {
    await refreshSupabaseSession(request("/en/portal"), NextResponse.next());
    await refreshSupabaseSession(request("/en/faq", `${SESSION}=x`), NextResponse.next());
    expect(getUser).not.toHaveBeenCalled();
  });
});
