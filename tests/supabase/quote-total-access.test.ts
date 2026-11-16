import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createPrismaClient } from "@/lib/db/client";
import type { Database } from "@/lib/db/types";
import type { AppUser } from "@/lib/auth/types";
import { loadAppUser } from "@/lib/services/users";
import { issueQuote, submitQuoteRequest, transitionQuoteRequest } from "@/lib/services/quote-requests";
import { DATABASE_URL, anonClient, createUser, signIn, sql } from "./env";

/*
 * Gate 2H regression through the REAL Data API (PostgREST): app_quote_lines_total must not let a
 * signed-in customer read another customer's quote total (Gate 2G finding), while staff can still
 * issue calculated quotes. Synthetic records only.
 */
let db: Database;
let staff: AppUser;
const people: Record<"a" | "b", { user: AppUser; email: string }> = {} as never;

beforeAll(async () => {
  db = createPrismaClient(DATABASE_URL, 4);
  const s = await createUser("staff", "qt.staff");
  staff = (await loadAppUser(db, s.id, s.email))!;
  for (const k of ["a", "b"] as const) {
    const c = await createUser("customer", `qt.${k}`);
    people[k] = { user: (await loadAppUser(db, c.id, c.email))!, email: c.email };
  }
});
afterAll(async () => db?.$disconnect());

async function quoteFor(customer: AppUser, unitPrice: string) {
  const r = await submitQuoteRequest(
    db,
    {
      service: "parcels",
      originCountry: "IE",
      destinationCountry: "CM",
      items: [{ description: "Parcel", quantity: "1" }],
      contact: { name: "Synthetic Customer", email: customer.email!, phone: "+353 89 123 4567" },
      locale: "en",
      idempotencyKey: randomUUID(),
      privacyAccepted: true,
      website: "",
    },
    { user: customer, clientId: `qt-${randomUUID()}` },
    { available: true },
  );
  if (!r.ok) throw new Error(r.code);
  await transitionQuoteRequest(db, staff, { requestId: r.requestId, to: "UNDER_REVIEW" });
  const issued = await issueQuote(db, staff, { requestId: r.requestId, currency: "EUR", validUntil: new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10), lines: [{ kind: "charge", description: "Parcel", quantity: "1", unitPrice }] });
  if (!issued.ok) throw new Error(issued.code);
  return issued.data!;
}

describe("quote totals through the Data API (security review Gate 2G/2H)", () => {
  it("staff still issue calculated quotes; no customer can read any quote total through the calculation function", async () => {
    const qa = await quoteFor(people.a.user, "123.45");
    const qb = await quoteFor(people.b.user, "678.90");
    expect([qa.totalMinor, qb.totalMinor]).toEqual(["12345", "67890"]);
    const [{ n }] = await sql<{ n: number }>("select count(*)::int as n from public.email_deliveries where entity_id = any($1::text[]) and template = 'quote_issued'", [[qa.quoteId, qb.quoteId]]);
    expect(n).toBe(2);

    const a = await signIn(people.a.email);
    const b = await signIn(people.b.email);
    for (const [client, quoteId] of [
      [b, qa.quoteId], // the exact Gate 2G attack
      [a, qb.quoteId],
      [a, qa.quoteId], // even for the owner: the function is server-only
      [b, randomUUID()], // no existence oracle
      [anonClient(), qa.quoteId],
    ] as const) {
      const res = await client.rpc("app_quote_lines_total", { p_quote_id: quoteId });
      expect(res.error, `rpc for ${quoteId}`).not.toBeNull();
      expect(res.data).toBeNull();
    }
    // RLS is unchanged: B reads none of A's quote or lines; A reads their own quote.
    expect((await b.from("quotes").select("id").eq("id", qa.quoteId)).data).toEqual([]);
    expect((await b.from("quote_line_items").select("id").eq("quote_id", qa.quoteId)).data).toEqual([]);
    expect((await a.from("quotes").select("amount_minor").eq("id", qa.quoteId)).data).toEqual([{ amount_minor: 12345 }]);
  });
});
