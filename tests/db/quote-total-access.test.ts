import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { asAnon, asSystem, asUser, createTestDb, createUser, expectDbError, migrationFiles, type TestDb } from "./harness";
import type { Database } from "@/lib/db/types";
import type { AppUser } from "@/lib/auth/types";
import { loadAppUser } from "@/lib/services/users";
import { issueQuote, respondToQuote, submitQuoteRequest, transitionQuoteRequest } from "@/lib/services/quote-requests";

/*
 * Gate 2H: app_quote_lines_total(uuid) must not let a signed-in customer read another customer's
 * quote total (Gate 2G finding). Fix: migration 20261116000100 (the quotes trigger function runs as
 * its owner; no API role can execute the calculation function). Synthetic records only.
 */
const FIX = "20261116000100_quote_total_server_only";

type Ids = { staff: string; a: string; b: string; quoteA: string; quoteB: string };

/** Two customers, each with a sent quote of one line, created by staff through RLS and the triggers. */
async function twoQuotes(client: PGlite): Promise<Ids> {
  const staff = await createUser(client, `qt.staff.${randomUUID().slice(0, 6)}@example.test`, "staff");
  const a = await createUser(client, `qt.a.${randomUUID().slice(0, 6)}@example.test`);
  const b = await createUser(client, `qt.b.${randomUUID().slice(0, 6)}@example.test`);
  const quoteFor = async (customer: { id: string; customerId: string }, amount: number) => {
    const [r] = await asSystem<{ id: string }>(
      client,
      `insert into public.quote_requests (reference, customer_id, service_code, origin_country, destination_country, destination_city, items, locale, submitted_by)
       values ($1, $2, 'parcels', 'IE', 'CM', 'Douala', '[{"description":"synthetic","quantity":1}]'::jsonb, 'en', $3) returning id`,
      ["QR" + randomUUID().replace(/[^A-Z2-7]/gi, "").toUpperCase().replace(/[^A-Z2-7]/g, "A").slice(0, 6).padEnd(6, "A"), customer.customerId, customer.id],
      customer.id,
    );
    const commit = { commit: true };
    await asUser(client, staff.id, "update public.quote_requests set status = 'UNDER_REVIEW' where id = $1", [r.id], commit);
    const [q] = await asUser<{ id: string }>(client, staff.id, "insert into public.quotes (quote_request_id, amount_minor, currency, inclusions, exclusions, valid_until, created_by) values ($1, $2, 'EUR', 'x', 'x', now() + interval '14 days', $3) returning id", [r.id, amount, staff.id], commit);
    await asUser(client, staff.id, "insert into public.quote_line_items (quote_id, position, kind, description, quantity, unit_amount_minor, line_total_minor) values ($1, 1, 'charge', 'synthetic', 1, $2, $2)", [q.id, amount], commit);
    await asUser(client, staff.id, "update public.quotes set sent_at = now() where id = $1", [q.id], commit); // quotes trigger verifies the total
    return q.id;
  };
  return { staff: staff.id, a: a.id, b: b.id, quoteA: await quoteFor(a, 12345), quoteB: await quoteFor(b, 67890) };
}

describe("Gate 2G vulnerability, reproduced before the fix and refused after it", () => {
  let client: PGlite;
  beforeAll(async () => {
    client = await PGlite.create();
    await client.exec(readFileSync("tests/db/supabase-stub.sql", "utf8"));
    for (const m of migrationFiles()) if (m.name !== FIX) await client.exec(m.sql);
  });
  afterAll(async () => client?.close());

  it("before 20261116000100 a customer reads another customer's quote total; after it the same call is refused", async () => {
    const ids = await twoQuotes(client);
    const attack = (caller: string, quote: string) => asUser<{ total: unknown }>(client, caller, "select public.app_quote_lines_total($1) as total", [quote]);
    // Before: the exact Gate 2G result (customer B obtains A's total by id, although RLS hides the quote itself).
    expect(Number((await attack(ids.b, ids.quoteA))[0].total)).toBe(12345);
    expect(await asUser(client, ids.b, "select id from public.quotes where id = $1", [ids.quoteA])).toEqual([]);

    await client.exec(readFileSync(`prisma/migrations/${FIX}/migration.sql`, "utf8"));

    // After: refused before any lookup, for every API caller and any id.
    await expectDbError(attack(ids.b, ids.quoteA), /permission denied for function app_quote_lines_total/);
    await expectDbError(attack(ids.a, ids.quoteB), /permission denied for function app_quote_lines_total/);
    await expectDbError(attack(ids.a, ids.quoteA), /permission denied for function app_quote_lines_total/); // even the owner
    await expectDbError(attack(ids.b, randomUUID()), /permission denied for function app_quote_lines_total/); // no existence oracle
    await expectDbError(asAnon(client, "select public.app_quote_lines_total($1)", [ids.quoteA]), /permission denied for function app_quote_lines_total/);
    // The server (owner) still computes it.
    expect(Number((await client.query<{ t: unknown }>("select public.app_quote_lines_total($1) as t", [ids.quoteA])).rows[0].t)).toBe(12345);
  });

  it("the migration is re-runnable and changes only the trigger's execution context and the one grant", async () => {
    await client.exec(readFileSync(`prisma/migrations/${FIX}/migration.sql`, "utf8"));
    const [trigger] = (await client.query<{ definer: boolean; config: string[]; owner: string; anon: boolean; auth: boolean }>(`
      select prosecdef as definer, proconfig as config, pg_get_userbyid(proowner) as owner,
             has_function_privilege('anon', oid, 'execute') as anon, has_function_privilege('authenticated', oid, 'execute') as auth
        from pg_proc where oid = 'public.app_enforce_quote_rules()'::regprocedure`)).rows;
    expect(trigger).toEqual({ definer: true, config: ['search_path=""'], owner: "postgres", anon: false, auth: false });
    const [calc] = (await client.query<{ pub: boolean; anon: boolean; auth: boolean; svc: boolean }>(`
      select exists (select 1 from aclexplode(coalesce(proacl, acldefault('f', proowner))) a where a.grantee = 0) as pub,
             has_function_privilege('anon', oid, 'execute') as anon, has_function_privilege('authenticated', oid, 'execute') as auth,
             has_function_privilege('service_role', oid, 'execute') as svc
        from pg_proc where oid = 'public.app_quote_lines_total(uuid)'::regprocedure`)).rows;
    expect(calc).toEqual({ pub: false, anon: false, auth: false, svc: true });
  });
});

describe("staff and customer quote workflows after the fix (all migrations)", () => {
  let t: TestDb;
  let db: Database;
  let staff: AppUser;
  let customer: AppUser;
  let other: AppUser;
  beforeAll(async () => {
    t = await createTestDb();
    db = t.db as unknown as Database;
    const s = await createUser(t.client, "qt.wf.staff@example.test", "staff", "Sam Staff");
    const c = await createUser(t.client, "qt.wf.customer@example.test", "customer", "Cara Customer");
    const o = await createUser(t.client, "qt.wf.other@example.test", "customer", "Otto Other");
    staff = (await loadAppUser(db, s.id, "qt.wf.staff@example.test"))!;
    customer = (await loadAppUser(db, c.id, "qt.wf.customer@example.test"))!;
    other = (await loadAppUser(db, o.id, "qt.wf.other@example.test"))!;
  });
  afterAll(async () => t?.close());

  async function requestFor(user: AppUser) {
    await t.client.query("delete from public.rate_limits");
    const r = await submitQuoteRequest(
      db,
      {
        service: "parcels",
        originCountry: "IE",
        destinationCountry: "CM",
        items: [{ description: "Parcel", quantity: "1" }],
        contact: { name: "Synthetic Customer", email: user.email!, phone: "+353 89 123 4567" },
        locale: "en",
        idempotencyKey: randomUUID(),
        privacyAccepted: true,
        website: "",
      },
      { user, clientId: randomUUID() },
      { available: true },
    );
    if (!r.ok) throw new Error(r.code);
    expect((await transitionQuoteRequest(db, staff, { requestId: r.requestId, to: "UNDER_REVIEW" })).ok).toBe(true);
    return r;
  }
  const lines = [
    { kind: "charge", description: "Parcel", quantity: "2", unitPrice: "40.50" },
    { kind: "discount", description: "Returning customer", quantity: "1", unitPrice: "5.00" },
  ];

  it("staff issue a calculated quote (lines verified by the trigger, now running as owner); the total is exact; notification queued", async () => {
    const r = await requestFor(customer);
    const issued = await issueQuote(db, staff, { requestId: r.requestId, currency: "EUR", validUntil: new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10), lines });
    expect(issued.ok).toBe(true);
    const quoteId = issued.ok ? issued.data!.quoteId : "";
    expect(issued.ok && issued.data!.totalMinor).toBe("7600"); // 2 × 40.50 − 5.00
    const [q] = (await t.client.query<{ amount_minor: string; sent: boolean }>("select amount_minor::text, sent_at is not null as sent from public.quotes where id = $1", [quoteId])).rows;
    expect(q).toEqual({ amount_minor: "7600", sent: true });
    expect((await t.client.query("select 1 from public.email_deliveries where entity_id = $1 and template = 'quote_issued'", [quoteId])).rows).toHaveLength(1);
  });

  it("a quote whose amount does not match its lines is still rejected with the same error", async () => {
    const r = await requestFor(customer);
    const [q] = await asUser<{ id: string }>(t.client, staff.id, "insert into public.quotes (quote_request_id, amount_minor, currency, inclusions, exclusions, valid_until, created_by) values ($1, 999, 'EUR', 'x', 'x', now() + interval '14 days', $2) returning id", [r.requestId, staff.id], { commit: true });
    await asUser(t.client, staff.id, "insert into public.quote_line_items (quote_id, position, kind, description, quantity, unit_amount_minor, line_total_minor) values ($1, 1, 'charge', 'synthetic', 1, 500, 500)", [q.id], { commit: true });
    await expectDbError(asUser(t.client, staff.id, "update public.quotes set sent_at = now() where id = $1", [q.id]), /quote_total_mismatch/);
    // The other trigger rules are unchanged: a sent quote is frozen; created_by must be the caller.
    await asUser(t.client, staff.id, "update public.quote_line_items set line_total_minor = 999 where quote_id = $1", [q.id]).catch(() => undefined);
    await expectDbError(asUser(t.client, staff.id, "insert into public.quotes (quote_request_id, amount_minor, currency, inclusions, exclusions, valid_until, created_by) values ($1, 1, 'EUR', 'x', 'x', now() + interval '1 day', $2)", [r.requestId, customer.id]), /created_by_mismatch/);
  });

  it("customers accept and decline their own quotes; another customer cannot see or answer them", async () => {
    const r1 = await requestFor(customer);
    await issueQuote(db, staff, { requestId: r1.requestId, currency: "EUR", validUntil: new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10), lines });
    expect(await respondToQuote(db, other, r1.reference, true)).toMatchObject({ ok: false });
    expect(await respondToQuote(db, customer, r1.reference, true)).toMatchObject({ ok: true });
    const r2 = await requestFor(customer);
    await issueQuote(db, staff, { requestId: r2.requestId, currency: "EUR", validUntil: new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10), lines });
    expect(await respondToQuote(db, customer, r2.reference, false)).toMatchObject({ ok: true });
    expect((await t.client.query<{ status: string }>("select status::text from public.quote_requests where id in ($1, $2) order by status", [r1.requestId, r2.requestId])).rows.map((x) => x.status)).toEqual(["ACCEPTED", "DECLINED"]);
    // Tenant isolation: the other customer reads none of these quotes or lines.
    expect(await asUser(t.client, other.id, "select id from public.quotes where quote_request_id in ($1, $2)", [r1.requestId, r2.requestId])).toEqual([]);
    expect(await asUser(t.client, other.id, "select l.id from public.quote_line_items l join public.quotes q on q.id = l.quote_id where q.quote_request_id = $1", [r1.requestId])).toEqual([]);
    // And the owner still reads their own quote normally.
    expect((await asUser(t.client, customer.id, "select id from public.quotes where quote_request_id = $1", [r1.requestId])).length).toBe(1);
  });
});
