import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asUser, createTestDb, createUser, type TestDb } from "../db/harness";
import { insertRequest, quoteRequest } from "../db/fixtures";
import { checkCronAuth, expireQuotes } from "@/lib/services/jobs";

let t: TestDb;
let staff: { id: string };
let customer: { id: string; customerId: string };
let refCounter = 0;
const ref = () => `QRJ${"ABCDEFGHIJKLMNOPQRSTUVWXYZ"[refCounter++ % 26]}${"ABCDEFGHIJKLMNOPQRSTUVWXYZ"[Math.floor(refCounter / 26) % 26]}AAA`;

beforeAll(async () => {
  t = await createTestDb();
  staff = await createUser(t.client, "jobs.staff@example.test", "staff");
  customer = await createUser(t.client, "jobs.customer@example.test");
});
afterAll(async () => t?.close());

const status = async (id: string) => (await t.client.query<{ status: string }>("select status from public.quote_requests where id = $1", [id])).rows[0].status;
/** Test-only time travel: sent quotes are immutable, so the guard trigger is paused for this superuser update. */
const expireNow = async (requestId: string) => {
  await t.client.exec("alter table public.quotes disable trigger quotes_rules");
  await t.client.query("update public.quotes set valid_until = now() - interval '1 minute', created_at = now() - interval '2 days' where quote_request_id = $1", [requestId]);
  await t.client.exec("alter table public.quotes enable trigger quotes_rules");
};

describe("cron authentication", () => {
  const secret = "s".repeat(40);
  it("is disabled without a sufficiently long secret", () => {
    expect(checkCronAuth(`Bearer ${secret}`, undefined)).toBe("disabled");
    expect(checkCronAuth("Bearer short", "short")).toBe("disabled");
  });
  it("accepts only the exact bearer token", () => {
    expect(checkCronAuth(`Bearer ${secret}`, secret)).toBe("ok");
    expect(checkCronAuth(`Bearer ${secret}x`, secret)).toBe("unauthorised");
    expect(checkCronAuth(secret, secret)).toBe("unauthorised");
    expect(checkCronAuth(null, secret)).toBe("unauthorised");
  });
});

describe("quote expiry", () => {
  it("expires only QUOTED requests whose quotes are past their validity, idempotently", async () => {
    const due = await insertRequest(t.client, customer.customerId, ref());
    await quoteRequest(t.client, due, staff.id);
    await expireNow(due);
    const stillValid = await insertRequest(t.client, customer.customerId, ref());
    await quoteRequest(t.client, stillValid, staff.id);
    const accepted = await insertRequest(t.client, customer.customerId, ref());
    await quoteRequest(t.client, accepted, staff.id);
    await asUser(t.client, customer.id, "select public.customer_respond_to_quote($1, true)", [accepted], { commit: true });
    await expireNow(accepted);
    const cancelled = await insertRequest(t.client, customer.customerId, ref());
    await quoteRequest(t.client, cancelled, staff.id);
    await asUser(t.client, staff.id, "update public.quote_requests set status = 'CANCELLED', cancellation_reason = 'test' where id = $1", [cancelled], { commit: true });
    await expireNow(cancelled);

    expect(await expireQuotes(t.db)).toEqual({ expired: 1 });
    expect(await status(due)).toBe("EXPIRED");
    expect(await status(stillValid)).toBe("QUOTED");
    expect(await status(accepted)).toBe("ACCEPTED");
    expect(await status(cancelled)).toBe("CANCELLED");
    expect(await expireQuotes(t.db)).toEqual({ expired: 0 });

    const audit = await t.client.query<{ actor: string | null; after: { status: string } }>(
      "select actor, after from public.audit_log where entity = 'quote_requests' and entity_id = $1 and action = 'quote_requests.status_changed' order by id desc limit 1",
      [due],
    );
    expect(audit.rows[0]).toMatchObject({ actor: null, after: { status: "EXPIRED" } });
    // Since the retention migration the closure time is recorded with the status (quote_requests.closed_at).
    expect(Object.keys(audit.rows[0].after as object).sort()).toEqual(["closed_at", "status"]);
  });
});

// Document retention: tests/integration/retention.test.ts (Stage 6 retention).

describe("authentication attempt limits", () => {
  it("limit attempts per email, cap reset emails, and fail closed", async () => {
    const { authAttemptAllowed } = await import("@/lib/services/auth-limits");
    const results: boolean[] = [];
    for (let i = 0; i < 11; i++) results.push(await authAttemptAllowed(t.db, "login", `10.0.0.${i}`, "victim@example.test"));
    expect(results.slice(0, 10).every(Boolean)).toBe(true);
    expect(results[10]).toBe(false); // 10 attempts per email per 10 minutes
    const resets: boolean[] = [];
    for (let i = 0; i < 4; i++) resets.push(await authAttemptAllowed(t.db, "reset", `10.0.1.${i}`, "reset@example.test"));
    expect(resets).toEqual([true, true, true, false]); // 3 reset emails per address per hour
    const registrations: boolean[] = [];
    for (let i = 0; i < 4; i++) registrations.push(await authAttemptAllowed(t.db, "register", `10.0.2.${i}`, "signup@example.test"));
    expect(registrations).toEqual([true, true, true, false]); // 3 sign-up (confirmation) emails per address per hour
    const flood: boolean[] = [];
    for (let i = 0; i < 21; i++) flood.push(await authAttemptAllowed(t.db, "register", "10.0.3.1", `flood${i}@example.test`));
    expect(flood.slice(0, 20).every(Boolean)).toBe(true);
    expect(flood[20]).toBe(false); // 20 attempts per client per 10 minutes, whatever the address
    const broken = new Proxy(t.db, { get: (target, prop, r) => (prop === "$queryRaw" ? () => Promise.reject(new Error("db down")) : Reflect.get(target, prop, r)) });
    expect(await authAttemptAllowed(broken, "login", "10.0.0.99", "x@example.test")).toBe(false);
  });
});

describe("job health for staff (Stage 6)", () => {
  it("reads the runs through RLS, flags stuck and stale jobs, and changes nothing", async () => {
    const { getJobHealth } = await import("@/lib/services/jobs");
    const { createUser } = await import("../db/harness");
    const { loadAppUser } = await import("@/lib/services/users");
    const db = t.db as unknown as Parameters<typeof getJobHealth>[0];
    const s = await createUser(t.client, `health.staff.${Date.now()}@example.test`, "staff", "Health Staff");
    const c = await createUser(t.client, `health.customer.${Date.now()}@example.test`, "customer", "Health Customer");
    const staffUser = (await loadAppUser(db, s.id, null))!;
    const customerUser = (await loadAppUser(db, c.id, null))!;
    await expect(getJobHealth(db, customerUser)).rejects.toThrow();

    await t.client.query("delete from public.job_runs");
    await t.client.query(
      `insert into public.job_runs (job, started_at, finished_at, ok) values
         ('expire-quotes', now() - interval '2 hours', now() - interval '119 minutes', true),
         ('process-emails', now() - interval '40 hours', now() - interval '40 hours', true),
         ('process-emails', now() - interval '20 minutes', null, null)`,
    );
    const before = (await t.client.query("select count(*)::int n from public.job_runs")).rows[0];
    const health = await getJobHealth(db, staffUser);
    expect(health.state).toBe("failed");
    expect(health.jobs.find((j) => j.job === "expire-quotes")).toMatchObject({ state: "ok" });
    expect(health.jobs.find((j) => j.job === "process-emails")).toMatchObject({ state: "failed", stuckRuns: 1, noRecentSuccess: true });
    expect(health.recent).toHaveLength(3);
    expect((await t.client.query("select count(*)::int n from public.job_runs")).rows[0]).toEqual(before);
    expect((await t.client.query<{ n: number }>("select count(*)::int n from public.job_runs where finished_at is null")).rows[0].n).toBe(1); // not "repaired"
  });
});
