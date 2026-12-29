import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppUser } from "@/lib/auth/types";

/* Legal hold server actions: admins only, whatever the form says. Collaborators mocked. */
const state = vi.hoisted(() => ({ user: null as AppUser | null, calls: [] as unknown[] }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next-intl/server", () => ({ getTranslations: async ({ namespace }: { namespace: string }) => (key: string) => `${namespace}.${key}` }));
vi.mock("@/lib/auth/session", () => ({ getCurrentUser: async () => state.user }));
vi.mock("@/lib/db/client", async (original) => ({ ...(await original<typeof import("@/lib/db/client")>()), getDb: () => ({}) }));
vi.mock("@/lib/supabase/admin", () => ({ createSupabaseAdminClient: () => ({}) }));
vi.mock("@/lib/email/dispatch", () => ({ deliverQueuedEmailsSoon: vi.fn() }));
vi.mock("@/lib/services/legal-holds", () => ({
  placeLegalHold: async (_db: unknown, user: AppUser, input: unknown) => (state.calls.push(["place", user.id, input]), { ok: true, data: { id: "h1" } }),
  releaseLegalHold: async (_db: unknown, user: AppUser, input: unknown) => (state.calls.push(["release", user.id, input]), { ok: true }),
}));

const { placeLegalHoldAction, releaseLegalHoldAction } = await import("@/app/[locale]/(live)/admin/actions");
const as = (role: AppUser["role"]): AppUser => ({ id: `00000000-0000-4000-8000-00000000000${role === "admin" ? 1 : role === "staff" ? 2 : 3}`, email: `${role}@example.test`, role, customerId: null });
const form = (fields: Record<string, string>) => {
  const fd = new FormData();
  fd.set("locale", "en");
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
};
const IDLE = { status: "idle" } as const;

beforeEach(() => {
  state.calls = [];
});

describe("legal hold actions", () => {
  it("refuse staff, customers and signed-out callers without calling the service", async () => {
    for (const user of [as("staff"), as("customer"), null]) {
      state.user = user;
      expect(await placeLegalHoldAction(IDLE, form({ scope: "shipment", targetId: "11111111-1111-4111-8111-111111111111", reason: "Attempt" }))).toEqual({ status: "error", message: "common.notAllowed" });
      expect(await releaseLegalHoldAction(IDLE, form({ holdId: "11111111-1111-4111-8111-111111111111", reason: "Attempt" }))).toEqual({ status: "error", message: "common.notAllowed" });
    }
    expect(state.calls).toEqual([]);
  });

  it("let admins place and release holds as themselves", async () => {
    state.user = as("admin");
    expect(await placeLegalHoldAction(IDLE, form({ scope: "shipment", targetId: "11111111-1111-4111-8111-111111111111", reason: "Customs inquiry" }))).toEqual({ status: "ok", message: "admin.legalHolds.placed" });
    expect(await releaseLegalHoldAction(IDLE, form({ holdId: "22222222-2222-4222-8222-222222222222", reason: "Closed" }))).toEqual({ status: "ok", message: "admin.legalHolds.released" });
    expect(state.calls.map((c) => (c as unknown[]).slice(0, 2))).toEqual([
      ["place", as("admin").id],
      ["release", as("admin").id],
    ]);
  });
});
