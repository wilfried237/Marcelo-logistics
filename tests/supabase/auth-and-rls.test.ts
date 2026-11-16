import { describe, expect, it } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { DATABASE_URL, PASSWORD, SUPABASE_URL, adminClient, anonClient, createUser, signIn, sql, uniqueEmail } from "./env";

/* Executed against the REAL local Supabase stack: GoTrue, PostgREST, Storage, Postgres 17, Mailpit. */

const MAILPIT = "http://127.0.0.1:54324";

/**
 * Whether the local stack accepts public sign-ups (supabase/config.toml [auth] enable_signup).
 * Closed until the official registration launch (owner decision 2026-11-08); the open-registration
 * tests below run automatically once it is reopened.
 */
const settings = (await (await fetch(`${SUPABASE_URL}/auth/v1/settings`, { headers: { apikey: process.env.SUPABASE_ANON_KEY ?? "" } })).json()) as { disable_signup?: boolean };
const signupOpen = settings.disable_signup === false;

/** HTML of the latest email sent to the address by the local GoTrue (captured by Mailpit, never delivered). */
async function confirmationEmail(to: string): Promise<string> {
  for (let i = 0; i < 40; i++) {
    const res = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${to}"`)}`);
    const list = (await res.json()) as { messages?: { ID: string }[] };
    const id = list.messages?.[0]?.ID;
    if (id) return ((await (await fetch(`${MAILPIT}/api/v1/message/${id}`)).json()) as { HTML: string }).HTML;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`no email for ${to}`);
}

describe.skipIf(signupOpen)("Supabase Auth: public registration closed (until the official launch)", () => {
  it("rejects public sign-ups and creates no account", async () => {
    const email = uniqueEmail("closed");
    const { data, error } = await anonClient().auth.signUp({ email, password: PASSWORD, options: { data: { full_name: "Closed Signup" } } });
    expect(error).not.toBeNull();
    expect(error?.code).toBe("signup_disabled");
    expect(data.user).toBeNull();
    expect(await sql("select 1 from auth.users where email = $1", [email])).toHaveLength(0);
  });

  it("still lets staff invite users, who get the customer role whatever the invitation metadata says", async () => {
    const email = uniqueEmail("invite.closed");
    const { data, error } = await adminClient().auth.admin.inviteUserByEmail(email, { data: { full_name: "Invited", role: "admin" } });
    expect(error).toBeNull();
    const [row] = await sql<{ role: string }>("select role from public.profiles where id = $1", [data.user?.id]);
    expect(row.role).toBe("customer");
  });

  it("still lets existing users sign in", async () => {
    const user = await createUser("customer", "closed.login");
    const client = await signIn(user.email);
    expect((await client.auth.getUser()).data.user?.id).toBe(user.id);
  });
});

describe.skipIf(!signupOpen)("Supabase Auth: open registration (runs when sign-ups are reopened, C-03)", () => {
  it("open sign-up: unverified until the emailed cross-device link is used, then signs in", async () => {
    const email = uniqueEmail("signup");
    const redirect = "http://localhost:3000/api/auth/callback?next=%2Fen%2Fportal";
    const { data, error } = await anonClient().auth.signUp({ email, password: PASSWORD, options: { emailRedirectTo: redirect, data: { full_name: "Open Signup", locale: "en" } } });
    expect(error).toBeNull();
    expect(data.session).toBeNull(); // no session before verification
    expect(data.user?.email_confirmed_at ?? null).toBeNull();

    const before = await anonClient().auth.signInWithPassword({ email, password: PASSWORD });
    expect(before.error).not.toBeNull(); // "Email not confirmed"

    const html = await confirmationEmail(email);
    expect(html).toContain("Confirm your email address");
    const href = /href="([^"]*token_hash=[^"]*)"/.exec(html)?.[1]?.replaceAll("&amp;", "&");
    expect(href).toBeDefined();
    const link = new URL(href as string);
    expect(link.origin + link.pathname).toBe("http://localhost:3000/api/auth/callback"); // our callback, not the Supabase host
    expect(link.searchParams.get("next")).toBe("/en/portal");
    expect(link.searchParams.get("type")).toBe("email");

    const verified = await anonClient().auth.verifyOtp({ type: "email", token_hash: link.searchParams.get("token_hash") as string });
    expect(verified.error).toBeNull();
    expect(verified.data.user?.email_confirmed_at).toBeTruthy();
    const reused = await anonClient().auth.verifyOtp({ type: "email", token_hash: link.searchParams.get("token_hash") as string });
    expect(reused.error).not.toBeNull(); // one-time link

    const client = await signIn(email);
    const { data: me } = await client.auth.getUser();
    expect(me.user?.id).toBe(data.user?.id);
  });

  it("open sign-up cannot escalate privileges: metadata roles are ignored and the role column is protected", async () => {
    const email = uniqueEmail("escalate");
    const { data, error } = await anonClient().auth.signUp({ email, password: PASSWORD, options: { data: { full_name: "Mallory", role: "admin", locale: "fr" } } });
    expect(error).toBeNull();
    const id = data.user?.id as string;
    const [row] = await sql<{ role: string; email: string; locale: string }>(
      "select p.role, c.email, c.preferred_locale as locale from public.profiles p join public.customers c on c.user_id = p.id where p.id = $1",
      [id],
    );
    expect(row).toEqual({ role: "customer", email, locale: "fr" });

    await sql("update auth.users set email_confirmed_at = now() where id = $1", [id]);
    const client = await signIn(email);
    await client.auth.updateUser({ data: { role: "admin" } }); // user metadata is user-writable: must not matter
    const attempt = await client.from("profiles").update({ role: "admin" }).eq("id", id);
    expect(attempt.error).not.toBeNull();
    const [after] = await sql<{ role: string }>("select role from public.profiles where id = $1", [id]);
    expect(after.role).toBe("customer");
    const staffOnly = await client.from("audit_log").select("id").limit(1);
    expect(staffOnly.data ?? []).toEqual([]);
  });

  it("signing up again with a registered address gives no session and cannot take over the account", async () => {
    const user = await createUser("customer", "dupe");
    // GoTrue may answer "user_already_exists"; the app's register action maps every such
    // answer to the same "check your email" response, so the form does not reveal accounts.
    const { data } = await anonClient().auth.signUp({ email: user.email, password: `${PASSWORD}-other` });
    expect(data.session).toBeNull();
    expect(data.user?.id === user.id && data.user?.email_confirmed_at ? "leaked" : "ok").toBe("ok");
    const takeover = await anonClient().auth.signInWithPassword({ email: user.email, password: `${PASSWORD}-other` });
    expect(takeover.error).not.toBeNull();
    const original = await signIn(user.email); // password unchanged
    expect((await original.auth.getUser()).data.user?.id).toBe(user.id);
  });
});

describe("Supabase Auth (local GoTrue)", () => {
  it("signs in with valid credentials and rejects wrong passwords with a generic error", async () => {
    const user = await createUser("customer", "login");
    const client = await signIn(user.email);
    const { data } = await client.auth.getUser();
    expect(data.user?.id).toBe(user.id);
    const wrong = await anonClient().auth.signInWithPassword({ email: user.email, password: "wrong-password-123" });
    const unknown = await anonClient().auth.signInWithPassword({ email: uniqueEmail("nobody"), password: "wrong-password-123" });
    expect(wrong.error?.message).toBe(unknown.error?.message); // no account enumeration
  });

  it("enforces the 12-character minimum on password updates", async () => {
    const user = await createUser("customer", "pwpolicy");
    const client = await signIn(user.email);
    const { error } = await client.auth.updateUser({ password: "short-pw" });
    expect(error).not.toBeNull();
  });

  it("recovery tokens work once; invalid and reused tokens are refused", async () => {
    const user = await createUser("customer", "recovery");
    const { data, error } = await adminClient().auth.admin.generateLink({ type: "recovery", email: user.email });
    expect(error).toBeNull();
    const tokenHash = data.properties?.hashed_token as string;
    const first = await anonClient().auth.verifyOtp({ type: "recovery", token_hash: tokenHash });
    expect(first.error).toBeNull();
    expect(first.data.user?.id).toBe(user.id);
    const reused = await anonClient().auth.verifyOtp({ type: "recovery", token_hash: tokenHash });
    expect(reused.error).not.toBeNull();
    const invalid = await anonClient().auth.verifyOtp({ type: "recovery", token_hash: "0".repeat(56) });
    expect(invalid.error).not.toBeNull();
  });

  it("sign-out revokes the refresh token", async () => {
    const user = await createUser("customer", "signout");
    const client = await signIn(user.email);
    const { data: session } = await client.auth.getSession();
    const refreshToken = session.session?.refresh_token as string;
    await client.auth.signOut();
    const reuse = await anonClient().auth.refreshSession({ refresh_token: refreshToken });
    expect(reuse.error).not.toBeNull();
  });

  it("invited users get a customer profile and no elevated role", async () => {
    const email = uniqueEmail("invite");
    const { data, error } = await adminClient().auth.admin.inviteUserByEmail(email);
    expect(error).toBeNull();
    const [profile] = await sql<{ role: string; email: string }>(
      "select p.role, c.email from public.profiles p join public.customers c on c.user_id = p.id where p.id = $1",
      [data.user?.id],
    );
    expect(profile).toEqual({ role: "customer", email });
  });
});

describe("Row Level Security through the real PostgREST API", () => {
  it("isolates customers and hides staff identifiers", async () => {
    const a = await createUser("customer", "rls.a");
    const b = await createUser("customer", "rls.b");
    await sql(
      `insert into public.quote_requests (reference, customer_id, service_code, origin_country, destination_country, items, locale)
       values ($1, $2, 'parcels', 'IE', 'CM', '[{"description":"x","quantity":1}]', 'en')`,
      [`QR${Math.random().toString(36).replace(/[^a-z]/g, "").toUpperCase().replace(/[^A-Z]/g, "A").padEnd(6, "A").slice(0, 6)}`, b.customerId],
    );
    const clientA = await signIn(a.email);
    const own = await clientA.from("quote_requests").select("id, customer_id");
    expect(own.error).toBeNull();
    expect(own.data?.every((r) => r.customer_id === a.customerId)).toBe(true);
    const customers = await clientA.from("customers").select("id");
    expect(customers.data?.map((c) => c.id)).toEqual([a.customerId]);
    const audit = await clientA.from("audit_log").select("id");
    expect(audit.data).toEqual([]);
    const hidden = await clientA.from("quotes").select("created_by");
    expect(hidden.error?.code).toBe("42501"); // column not granted
  });

  it("denies anonymous table access and self-promotion", async () => {
    const anon = await anonClient().from("customers").select("id");
    expect(anon.error?.code).toBe("42501");
    const user = await createUser("customer", "escalate");
    const client = await signIn(user.email);
    const update = await client.from("profiles").update({ role: "admin" }).eq("id", user.id);
    expect(update.error?.code).toBe("42501");
    const rpc = await client.rpc("admin_set_user_role", { p_user_id: user.id, p_role: "admin" });
    expect(rpc.error?.message).toMatch(/forbidden/);
    const [{ role }] = await sql<{ role: string }>("select role from public.profiles where id = $1", [user.id]);
    expect(role).toBe("customer");
  });

  it("stops a customer from changing, deleting or messaging on another customer's records (Stage 4)", async () => {
    const a = await createUser("customer", "write.a");
    const b = await createUser("customer", "write.b");
    const reference = `QR${randomUUID().replace(/[^a-z]/gi, "").toUpperCase().replace(/[01890]/g, "A").slice(0, 6).padEnd(6, "B")}`;
    const [request] = await sql<{ id: string }>(
      `insert into public.quote_requests (reference, customer_id, service_code, origin_country, destination_country, items, locale)
       values ($1, $2, 'parcels', 'IE', 'CM', '[{"description":"x","quantity":1}]', 'en') returning id`,
      [reference, b.customerId],
    );
    const clientA = await signIn(a.email);

    // Another customer's profile: update matches no row (RLS), so nothing changes.
    const profile = await clientA.from("customers").update({ name: "Hijacked", phone: "+353 1 000 0000" }).eq("id", b.customerId).select("id");
    expect(profile.data ?? []).toEqual([]);
    // Another customer's request: customers have no update policy on requests, and no delete grant at all.
    const status = await clientA.from("quote_requests").update({ status: "CANCELLED", cancellation_reason: "x" }).eq("id", request.id).select("id");
    expect(status.data ?? []).toEqual([]);
    const removed = await clientA.from("quote_requests").delete().eq("id", request.id).select("id");
    expect(removed.error ?? (removed.data ?? []).length === 0).toBeTruthy();
    // A message on someone else's request is refused by the insert policy.
    const message = await clientA.from("case_messages").insert({ quote_request_id: request.id, author_kind: "customer", author_id: a.id, internal: false, kind: "customer_reply", body: "hello" });
    expect(message.error?.code).toBe("42501");
    // Re-assigning a customer record to oneself is not possible either (user_id is not updatable).
    const takeover = await clientA.from("customers").update({ user_id: a.id }).eq("id", b.customerId);
    expect(takeover.error?.code).toBe("42501");

    const [after] = await sql<{ name: string; status: string; messages: number }>(
      `select c.name, r.status::text, (select count(*)::int from public.case_messages m where m.quote_request_id = r.id) messages
         from public.quote_requests r join public.customers c on c.id = r.customer_id where r.id = $1`,
      [request.id],
    );
    expect(after).toEqual({ name: "Test write.b", status: "SUBMITTED", messages: 0 });
  });

  it("'sign out on all devices' revokes the account's other sessions (Stage 4)", async () => {
    const user = await createUser("customer", "global.signout");
    const phone = await signIn(user.email);
    const laptop = await signIn(user.email);
    const phoneSession = (await phone.auth.getSession()).data.session!;
    expect((await laptop.auth.signOut({ scope: "global" })).error).toBeNull();
    // The other device's refresh token no longer works, so its session cannot be renewed.
    const refreshed = await anonClient().auth.refreshSession({ refresh_token: phoneSession.refresh_token });
    expect(refreshed.error).not.toBeNull();
    expect(refreshed.data.session).toBeNull();
  });

  it("exposes only the allowlisted public tracking function to anon", async () => {
    const { data, error } = await anonClient().rpc("public_track_shipment", { p_reference: "MLAAAAAAAAAA" });
    expect(error).toBeNull();
    expect(data).toBeNull();
    const rateLimit = await anonClient().rpc("app_rate_limit_hit", { p_key: "x", p_window_seconds: 60, p_max: 1 });
    expect(rateLimit.error).not.toBeNull();
  });

  it("function EXECUTE allow-list (security review Gate 2E): only public tracking for anon, helpers for signed-in users, nothing for PUBLIC", async () => {
    // Effective privileges in this database (the complete per-function list is in tests/db/function-privileges.test.ts).
    const [grants] = await sql<{ public_n: number; anon: string[]; global_default: string | null }>(`
      select (select count(*)::int from pg_proc p where p.pronamespace = 'public'::regnamespace
                and exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0 and a.privilege_type = 'EXECUTE')) as public_n,
             (select coalesce(array_agg(p.proname::text order by p.proname), '{}') from pg_proc p where p.pronamespace = 'public'::regnamespace and has_function_privilege('anon', p.oid, 'execute')) as anon,
             (select defaclacl::text from pg_default_acl where defaclrole = 'postgres'::regrole and defaclnamespace = 0 and defaclobjtype = 'f') as global_default`);
    expect(grants).toEqual({ public_n: 0, anon: ["public_track_shipment"], global_default: "{postgres=X/postgres}" });

    // Through the real Data API: the two Gate 2E findings are refused for anon and for a signed-in customer.
    const key = `gate2f-probe-${randomUUID()}`;
    const enqueue = { p_template: "staff_contact", p_audience: "staff", p_entity: "contact_enquiries", p_entity_id: randomUUID(), p_key: key, p_recipient: "attacker@example.test", p_locale: "en", p_payload: {} };
    const customer = await createUser("customer", "rpc");
    const signedIn = await signIn(customer.email);
    for (const client of [anonClient(), signedIn]) {
      expect((await client.rpc("app_enqueue_email", enqueue)).error).not.toBeNull();
      expect((await client.rpc("app_link_respond_to_quote", { p_quote_request_id: randomUUID(), p_accept: true })).error).not.toBeNull();
    }
    expect(await sql("select 1 from public.email_deliveries where idempotency_key = $1", [key])).toHaveLength(0);

    // Helpers: refused for anon, available to signed-in users (used by staff through the database triggers).
    for (const [fn, args] of [
      ["app_shipment_transition_allowed", { p_from: "BOOKED", p_to: "IN_TRANSIT" }],
      ["app_quote_line_amount", { p_kind: "charge", p_quantity: 2, p_unit: 1500 }],
    ] as const) {
      expect((await anonClient().rpc(fn, args)).error, `${fn} as anon`).not.toBeNull();
      expect((await signedIn.rpc(fn, args)).error, `${fn} signed in`).toBeNull();
    }
    expect((await anonClient().rpc("app_quote_lines_total", { p_quote_id: randomUUID() })).error).not.toBeNull();
  });
});

describe("Storage (private bucket)", () => {
  it("lets only the service role read objects; clients cannot list or download", async () => {
    const owner = await createUser("customer", "storage");
    const key = `${owner.customerId}/quote_request/${crypto.randomUUID()}.pdf`;
    const pdf = new TextEncoder().encode("%PDF-1.7\n%test\n");
    const up = await adminClient().storage.from("customer-documents").upload(key, pdf, { contentType: "application/pdf" });
    expect(up.error).toBeNull();

    const anonDownload = await anonClient().storage.from("customer-documents").download(key);
    expect(anonDownload.error).not.toBeNull();
    const ownerClient = await signIn(owner.email);
    const ownerDownload = await ownerClient.storage.from("customer-documents").download(key);
    expect(ownerDownload.error).not.toBeNull(); // even the owner goes through the app's checked signed URL
    const list = await ownerClient.storage.from("customer-documents").list(owner.customerId);
    expect(list.data ?? []).toEqual([]);
    const publicUrl = await fetch(anonClient().storage.from("customer-documents").getPublicUrl(key).data.publicUrl);
    expect(publicUrl.ok).toBe(false);

    const signed = await adminClient().storage.from("customer-documents").createSignedUrl(key, 60);
    expect(signed.error).toBeNull();
    const res = await fetch(signed.data!.signedUrl);
    expect(res.ok).toBe(true);
    expect(await res.text()).toContain("%PDF-1.7");

    const disallowed = await adminClient().storage.from("customer-documents").upload(`${owner.customerId}/x.html`, new TextEncoder().encode("<script>"), { contentType: "text/html" });
    expect(disallowed.error).not.toBeNull(); // bucket allow-list: PDF, JPEG, PNG only
  });
});

describe("concurrency on real Postgres sessions", () => {
  it("two administrators demoting each other cannot remove the last administrator", async () => {
    // Make these two the only administrators in the local database, and give the
    // role back to the existing administrators (e.g. the seeded demo admin) afterwards.
    const a = await createUser("admin", "admin.a");
    const b = await createUser("admin", "admin.b");
    const others = (await sql<{ id: string }>("select id from public.profiles where role = 'admin' and id not in ($1, $2)", [a.id, b.id])).map((r) => r.id);
    try {
      await sql(
        "begin; select set_config('app.role_change','allowed', true); update public.profiles set role = 'staff' where role = 'admin' and id not in ($1, $2); commit;".replace(/\$1/, `'${a.id}'`).replace(/\$2/, `'${b.id}'`),
      );
      const session = async (actor: string, target: string) => {
        const client = new pg.Client({ connectionString: DATABASE_URL });
        await client.connect();
        try {
          await client.query("begin");
          await client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: actor, role: "authenticated" })]);
          await client.query("set local role authenticated");
          await client.query("select public.admin_set_user_role($1, 'staff')", [target]);
          await new Promise((r) => setTimeout(r, 300)); // hold the transaction open to force overlap
          await client.query("commit");
          return "ok";
        } catch (error) {
          await client.query("rollback").catch(() => undefined);
          return (error as Error).message;
        } finally {
          await client.end();
        }
      };
      const results = await Promise.all([session(a.id, b.id), session(b.id, a.id)]);
      const [{ admins }] = await sql<{ admins: number }>("select count(*)::int as admins from public.profiles where role = 'admin'");
      expect(admins).toBe(1);
      expect(results.filter((r) => r === "ok")).toHaveLength(1);
      expect(results.find((r) => r !== "ok")).toMatch(/forbidden|last_admin/);
    } finally {
      const restore = others.map((id) => `'${id}'`).join(",");
      if (restore) await sql(`begin; select set_config('app.role_change','allowed', true); update public.profiles set role = 'admin' where id in (${restore}); commit;`);
    }
  });
});
