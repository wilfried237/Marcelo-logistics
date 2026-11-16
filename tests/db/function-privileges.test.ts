import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { asAnon, asSystem, asUser, createTestDb, createUser, expectDbError, type TestDb } from "./harness";
import type { Database } from "@/lib/db/types";
import type { AppUser } from "@/lib/auth/types";
import { loadAppUser } from "@/lib/services/users";
import { issueQuote, respondToQuote, submitQuoteRequest, transitionQuoteRequest } from "@/lib/services/quote-requests";
import { createShipmentForRequest, updateShipment } from "@/lib/services/shipments";
import { respondViaLink } from "@/lib/services/cases";
import { createQuoteToken } from "@/lib/services/quote-links";
import { placeLegalHold } from "@/lib/services/legal-holds";

/*
 * Function EXECUTE privileges (security review Gate 2E; migration 20261116000000).
 * Effective privileges are read from the catalog (has_function_privilege / the ACL), not from
 * migration text. Every function in schema public must appear in the allow-list below, so a new
 * function cannot become callable by anon or authenticated without a deliberate test change.
 */

type Access = "anon" | "authenticated" | "server";
// "anon": callable without signing in (also by authenticated); "authenticated": signed-in users;
// "server": owner (postgres) and service_role only. Trigger functions are always "server".
const CALLABLE: Record<string, Access> = {
  "public_track_shipment(p_reference text)": "anon",
  "admin_place_legal_hold(p_scope legal_hold_scope, p_target uuid, p_reason text)": "authenticated",
  "admin_release_legal_hold(p_hold uuid, p_reason text)": "authenticated",
  "admin_set_user_role(p_user_id uuid, p_role user_role)": "authenticated",
  "app_current_role()": "authenticated",
  "app_is_admin()": "authenticated",
  "app_is_staff()": "authenticated",
  "app_owns_customer(p_customer_id uuid)": "authenticated",
  "app_quote_line_amount(p_kind quote_line_kind, p_quantity numeric, p_unit bigint)": "authenticated",
  "app_quote_lines_total(p_quote_id uuid)": "server", // server-only since 20261116000100 (Gate 2H)
  "app_quote_transition_allowed(p_from quote_status, p_to quote_status)": "authenticated",
  "app_shipment_transition_allowed(p_from shipment_status, p_to shipment_status)": "authenticated",
  "customer_respond_to_quote(p_quote_request_id uuid, p_accept boolean)": "authenticated",
  "app_enqueue_email(p_template text, p_audience text, p_entity text, p_entity_id text, p_key text, p_recipient text, p_locale app_locale, p_payload jsonb)": "server",
  "app_link_respond_to_quote(p_quote_request_id uuid, p_accept boolean)": "server",
  "app_expire_quotes()": "server",
  "app_rate_limit_hit(p_key text, p_window_seconds integer, p_max integer)": "server",
  "app_retention_lock()": "server",
};
const TRIGGER_FUNCTIONS = [
  "app_audit_log_append_only",
  "app_audit_row",
  "app_enforce_case_message_rules",
  "app_enforce_document_rules",
  "app_enforce_legal_hold_rules",
  "app_enforce_profile_rules",
  "app_enforce_quote_line_rules",
  "app_enforce_quote_request_extras",
  "app_enforce_quote_request_rules",
  "app_enforce_quote_rules",
  "app_enforce_shipment_event_rules",
  "app_enforce_shipment_rules",
  "app_enforce_shipment_transition",
  "app_handle_new_user",
  "app_handle_user_email_change",
  "app_legal_holds_no_truncate",
  "app_notify_case_message",
  "app_notify_contact",
  "app_notify_quote_request",
  "app_notify_role_change",
  "app_notify_shipment",
  "app_notify_shipment_event",
  "app_retention_reports_no_update",
  "app_set_quote_request_closed_at",
  "app_set_shipment_completed_at",
  "app_touch_updated_at",
];

type Fn = { signature: string; name: string; is_trigger: boolean; owner: string; public_exec: boolean; anon_exec: boolean; authenticated_exec: boolean; service_role_exec: boolean };
let t: TestDb;
let db: Database;
let fns: Fn[];

const catalog = async () =>
  (
    await t.client.query<Fn>(`
      select p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as signature, p.proname as name,
             p.prorettype = 'trigger'::regtype as is_trigger, pg_get_userbyid(p.proowner) as owner,
             exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0 and a.privilege_type = 'EXECUTE') as public_exec,
             has_function_privilege('anon', p.oid, 'execute') as anon_exec,
             has_function_privilege('authenticated', p.oid, 'execute') as authenticated_exec,
             has_function_privilege('service_role', p.oid, 'execute') as service_role_exec
        from pg_proc p where p.pronamespace = 'public'::regnamespace order by 1`)
  ).rows;

beforeAll(async () => {
  t = await createTestDb();
  db = t.db as unknown as Database;
  fns = await catalog();
});
afterAll(async () => t?.close());

describe("function EXECUTE privileges: complete allow-list", () => {
  it("covers every function in schema public, all owned by postgres", () => {
    const known = new Set([...Object.keys(CALLABLE), ...TRIGGER_FUNCTIONS.map((n) => `${n}()`)]);
    expect(fns.filter((f) => !known.has(f.signature)).map((f) => f.signature)).toEqual([]);
    expect([...known].filter((s) => !fns.some((f) => f.signature === s))).toEqual([]);
    expect(fns.filter((f) => f.owner !== "postgres").map((f) => f.signature)).toEqual([]);
    expect(fns.filter((f) => f.is_trigger).map((f) => f.name).sort()).toEqual([...TRIGGER_FUNCTIONS].sort());
  });

  it("no function is executable by PUBLIC", () => {
    expect(fns.filter((f) => f.public_exec).map((f) => f.signature)).toEqual([]);
  });

  it("anon and authenticated can execute exactly the allow-listed functions; the server role keeps everything", () => {
    for (const f of fns) {
      const access: Access = f.is_trigger ? "server" : CALLABLE[f.signature];
      expect({ fn: f.signature, anon: f.anon_exec, authenticated: f.authenticated_exec, service_role: f.service_role_exec }).toEqual({
        fn: f.signature,
        anon: access === "anon",
        authenticated: access === "anon" || access === "authenticated",
        service_role: true,
      });
    }
  });

  it("the two Gate 2E findings are closed: PUBLIC, anon and authenticated cannot execute them", async () => {
    for (const name of ["app_enqueue_email", "app_link_respond_to_quote"]) {
      const f = fns.find((x) => x.name === name)!;
      expect({ name, public: f.public_exec, anon: f.anon_exec, authenticated: f.authenticated_exec }).toEqual({ name, public: false, anon: false, authenticated: false });
    }
    const someone = await createUser(t.client, `fp.someone.${randomUUID().slice(0, 8)}@example.test`);
    const enqueue = "select public.app_enqueue_email('staff_contact', 'staff', 'contact_enquiries', gen_random_uuid()::text, 'fp-test-' || gen_random_uuid(), 'attacker@example.test', 'en', '{}'::jsonb)";
    await expectDbError(asAnon(t.client, enqueue), /permission denied for function app_enqueue_email/);
    await expectDbError(asUser(t.client, someone.id, enqueue), /permission denied for function app_enqueue_email/);
    await expectDbError(asAnon(t.client, "select public.app_link_respond_to_quote(gen_random_uuid(), true)"), /permission denied for function app_link_respond_to_quote/);
    await expectDbError(asUser(t.client, someone.id, "select public.app_link_respond_to_quote(gen_random_uuid(), true)"), /permission denied for function app_link_respond_to_quote/);
    expect((await t.client.query("select 1 from public.email_deliveries where idempotency_key like 'fp-test-%'")).rows).toHaveLength(0);
  });

  it("public tracking stays callable without signing in; helpers stay limited to signed-in users", async () => {
    const someone = await createUser(t.client, `fp.helper.${randomUUID().slice(0, 8)}@example.test`);
    expect(await asAnon(t.client, "select public.public_track_shipment('MLAAAAAAAAAA') as r")).toEqual([{ r: null }]);
    expect(await asUser(t.client, someone.id, "select public.app_shipment_transition_allowed('BOOKED', 'IN_TRANSIT') as ok")).toEqual([{ ok: true }]);
    expect(Number((await asUser<{ n: unknown }>(t.client, someone.id, "select public.app_quote_line_amount('charge', 2, 1500) as n"))[0].n)).toBe(3000);
    await expectDbError(asAnon(t.client, "select public.app_shipment_transition_allowed('BOOKED', 'IN_TRANSIT')"), /permission denied/);
    await expectDbError(asAnon(t.client, "select public.app_quote_line_amount('charge', 2, 1500)"), /permission denied/);
    await expectDbError(asAnon(t.client, "select public.app_quote_lines_total(gen_random_uuid())"), /permission denied/);
  });

  it("admin legal-hold, role and retention functions stay protected", async () => {
    const customer = await createUser(t.client, `fp.customer.${randomUUID().slice(0, 8)}@example.test`);
    for (const sql of ["select public.admin_place_legal_hold('shipment', gen_random_uuid(), 'reason')", "select public.admin_release_legal_hold(gen_random_uuid(), 'reason')", "select public.admin_set_user_role(gen_random_uuid(), 'admin')", "select public.app_retention_lock()"]) {
      await expectDbError(asAnon(t.client, sql), /permission denied/);
    }
    // Signed-in non-admins reach the function but its own check refuses them.
    await expectDbError(asUser(t.client, customer.id, "select public.admin_place_legal_hold('shipment', gen_random_uuid(), 'reason')"), /forbidden/);
    await expectDbError(asUser(t.client, customer.id, "select public.app_retention_lock()"), /permission denied/);
  });

  it("future functions created by postgres are not executable by PUBLIC, anon or authenticated (global default fixed)", async () => {
    // A disposable probe function, created inside a transaction that is always rolled back.
    await t.client.exec("begin; set local role postgres; create function public.zz_fp_default_probe() returns int language sql as 'select 1';");
    try {
      const [probe] = (
        await t.client.query<{ public_exec: boolean; anon_exec: boolean; authenticated_exec: boolean; service_role_exec: boolean }>(`
          select exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0 and a.privilege_type = 'EXECUTE') as public_exec,
                 has_function_privilege('anon', p.oid, 'execute') as anon_exec,
                 has_function_privilege('authenticated', p.oid, 'execute') as authenticated_exec,
                 has_function_privilege('service_role', p.oid, 'execute') as service_role_exec
            from pg_proc p where p.oid = 'public.zz_fp_default_probe()'::regprocedure`)
      ).rows;
      expect(probe).toEqual({ public_exec: false, anon_exec: false, authenticated_exec: false, service_role_exec: true });
      const [global] = (await t.client.query<{ acl: string | null }>("select defaclacl::text as acl from pg_default_acl where defaclrole = 'postgres'::regrole and defaclnamespace = 0 and defaclobjtype = 'f'")).rows;
      expect(global?.acl).toBe("{postgres=X/postgres}");
    } finally {
      await t.client.exec("rollback");
    }
    expect((await t.client.query("select 1 from pg_proc where proname = 'zz_fp_default_probe'")).rows).toHaveLength(0);
  });

  it("re-running the privilege migrations (in order) changes nothing", async () => {
    // 20261116000100 (Gate 2H) narrows a grant that 20261116000000 makes, so they are re-run in order.
    for (const m of ["20261116000000_function_execute_privileges", "20261116000100_quote_total_server_only"]) await t.client.exec(readFileSync(`prisma/migrations/${m}/migration.sql`, "utf8"));
    expect(await catalog()).toEqual(fns);
  });
});

describe("triggers and server-side workflows still work after the privilege change", () => {
  let staff: AppUser;
  let admin: AppUser;
  let customer: AppUser;
  beforeAll(async () => {
    const s = await createUser(t.client, "fp.staff@example.test", "staff", "Fiona Staff");
    const a = await createUser(t.client, "fp.admin@example.test", "admin", "Alan Admin");
    const c = await createUser(t.client, "fp.customer@example.test", "customer", "Carla Customer");
    staff = (await loadAppUser(db, s.id, "fp.staff@example.test"))!;
    admin = (await loadAppUser(db, a.id, "fp.admin@example.test"))!;
    customer = (await loadAppUser(db, c.id, "fp.customer@example.test"))!;
  });

  it("auth user triggers create the profile and customer, and sync email changes", async () => {
    const u = await createUser(t.client, `fp.new.${randomUUID().slice(0, 8)}@example.test`);
    expect(u.customerId).toBeTruthy();
    expect((await t.client.query("select role from public.profiles where id = $1", [u.id])).rows).toEqual([{ role: "customer" }]);
    await asSystem(t.client, "update auth.users set email = 'fp.changed@example.test' where id = $1", [u.id]);
    expect((await t.client.query("select email from public.customers where user_id = $1", [u.id])).rows).toEqual([{ email: "fp.changed@example.test" }]);
  });

  it("quote workflow as staff and customer (invoker trigger calls app_quote_lines_total as authenticated), notifications queued, link response via the server", async () => {
    await t.client.query("delete from public.rate_limits");
    const r = await submitQuoteRequest(
      db,
      {
        service: "parcels",
        originCountry: "IE",
        destinationCountry: "CM",
        items: [{ description: "Parcel", quantity: "1" }],
        contact: { name: "Carla Customer", email: customer.email!, phone: "+353 89 123 4567" },
        locale: "en",
        idempotencyKey: randomUUID(),
        privacyAccepted: true,
        website: "",
      },
      { user: customer, clientId: randomUUID() },
      { available: true },
    );
    if (!r.ok) throw new Error(r.code);
    expect((await transitionQuoteRequest(db, staff, { requestId: r.requestId, to: "UNDER_REVIEW" })).ok).toBe(true);
    const issued = await issueQuote(db, staff, { requestId: r.requestId, currency: "EUR", validUntil: new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10), lines: [{ kind: "charge", description: "Parcel", quantity: "1", unitPrice: "50.00" }] });
    expect(issued.ok).toBe(true);
    const quoteId = issued.ok ? issued.data!.quoteId : "";
    // quote_issued is queued against the quote; the others against the request.
    const templates = async () => (await t.client.query<{ template: string }>("select template from public.email_deliveries where entity_id in ($1, $2) order by created_at", [r.requestId, quoteId])).rows.map((x) => x.template);
    expect(await templates()).toEqual(expect.arrayContaining(["quote_received", "staff_new_request", "quote_under_review", "quote_issued"]));

    // Accept through the signed link: the server verifies the token, then calls app_link_respond_to_quote.
    const previous = process.env.QUOTE_LINK_SECRET;
    process.env.QUOTE_LINK_SECRET = "fp-test-secret-0123456789-0123456789-abcdef";
    try {
      const token = createQuoteToken(r.reference)!;
      expect(await respondViaLink(db, token, true, randomUUID())).toEqual({ ok: true, data: { status: "ACCEPTED" } });
    } finally {
      if (previous === undefined) delete process.env.QUOTE_LINK_SECRET;
      else process.env.QUOTE_LINK_SECRET = previous;
    }
    expect(await templates()).toEqual(expect.arrayContaining(["quote_accepted", "staff_quote_accepted"]));
  });

  it("shipment workflow as staff (invoker transition trigger), retention date trigger, legal-hold audit trigger, customer response function", async () => {
    await t.client.query("delete from public.rate_limits");
    const r = await submitQuoteRequest(
      db,
      {
        service: "parcels",
        originCountry: "IE",
        destinationCountry: "CM",
        items: [{ description: "Parcel", quantity: "1" }],
        contact: { name: "Carla Customer", email: customer.email!, phone: "+353 89 123 4567" },
        locale: "en",
        idempotencyKey: randomUUID(),
        privacyAccepted: true,
        website: "",
      },
      { user: customer, clientId: randomUUID() },
      { available: true },
    );
    if (!r.ok) throw new Error(r.code);
    await transitionQuoteRequest(db, staff, { requestId: r.requestId, to: "UNDER_REVIEW" });
    await issueQuote(db, staff, { requestId: r.requestId, currency: "EUR", validUntil: new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10), lines: [{ kind: "charge", description: "Parcel", quantity: "1", unitPrice: "80.00" }] });
    expect((await respondToQuote(db, customer, r.reference, true)).ok).toBe(true); // customer_respond_to_quote as authenticated
    const created = await createShipmentForRequest(db, staff, r.requestId);
    if (!created.ok) throw new Error(created.code);
    const [{ id }] = (await t.client.query<{ id: string }>("select id from public.shipments where reference = $1", [created.data!.reference])).rows;
    expect((await updateShipment(db, staff, { shipmentId: id, status: "IN_TRANSIT", etaVisible: false })).ok).toBe(true);
    expect((await updateShipment(db, staff, { shipmentId: id, status: "DELIVERED", etaVisible: false })).ok).toBe(true);
    expect((await updateShipment(db, staff, { shipmentId: id, status: "BOOKED", etaVisible: false })).ok).toBe(false); // transition rule still enforced
    expect((await t.client.query<{ done: boolean }>("select completed_at is not null as done from public.shipments where id = $1", [id])).rows).toEqual([{ done: true }]);
    expect((await t.client.query<{ template: string }>("select template from public.email_deliveries where entity_id = $1", [id])).rows.map((x) => x.template)).toContain("shipment_confirmed");
    const hold = await placeLegalHold(db, admin, { scope: "shipment", targetId: id, reason: "Trigger check after privilege change" });
    expect(hold.ok).toBe(true);
    expect((await t.client.query("select 1 from public.audit_log where entity = 'legal_holds' and action = 'legal_holds.insert' and actor = $1", [admin.id])).rows.length).toBeGreaterThan(0);
    // Public tracking through its intended function.
    expect((await asAnon<{ r: { status: string } | null }>(t.client, "select public.public_track_shipment($1) as r", [created.data!.reference]))[0].r?.status).toBe("DELIVERED");
  });
});
