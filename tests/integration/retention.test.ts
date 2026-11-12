import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { asSystem, asUser, createTestDb, createUser, expectDbError, type TestDb } from "../db/harness";
import type { Database } from "@/lib/db/types";
import { AuthorizationError, type AppUser } from "@/lib/auth/types";
import type { RetentionPolicy } from "@/config/retention";
import { retentionPolicy as configuredPolicy } from "@/config/retention";
import { addUtcMonths, addUtcYears } from "@/lib/domain/retention";
import { loadAppUser } from "@/lib/services/users";
import { issueQuote, respondToQuote, submitQuoteRequest, transitionQuoteRequest } from "@/lib/services/quote-requests";
import { createShipmentForRequest, updateShipment } from "@/lib/services/shipments";
import { listRecordDocumentsForStaff, type DocumentStorage } from "@/lib/services/documents";
import { listLegalHolds, placeLegalHold, releaseLegalHold } from "@/lib/services/legal-holds";
import { runRetention, runRetentionJob, type RetentionReport } from "@/lib/services/retention";
import { expireQuotes } from "@/lib/services/jobs";

/*
 * Document retention (approved 2026-11-13) on PGlite with every migration:
 * completion and closure dates, the 7-year and 12-month rules, legal holds,
 * dry runs, deletion with failure recovery, monitoring and permissions.
 * Time is moved forward through the job's `now` option; nothing waits 7 years.
 */
let t: TestDb;
let db: Database;
let staff: AppUser;
let admin: AppUser;
let customer: AppUser;
const DAY = 86_400_000;
const inDays = (n: number) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);
const policy: RetentionPolicy = { approved: true, deliveredShipmentYears: 7, closedQuoteRequestMonths: 12 };

class MemoryStorage implements DocumentStorage {
  files = new Set<string>();
  failing = new Set<string>();
  removeCalls: string[] = [];
  async upload(key: string) {
    this.files.add(key);
  }
  async remove(key: string) {
    this.removeCalls.push(key);
    if (this.failing.has(key)) throw new Error("storage unavailable");
    this.files.delete(key); // removing a missing file is not an error (as in Supabase)
  }
  async signedUrl() {
    return "";
  }
}

async function request(accept: boolean) {
  await t.client.query("delete from public.rate_limits");
  const r = await submitQuoteRequest(
    db,
    {
      service: "parcels",
      originCountry: "IE",
      destinationCountry: "CM",
      items: [{ description: "Parcel", quantity: "1" }],
      contact: { name: "Retention Customer", email: customer.email!, phone: "+353 89 123 4567" },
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
  await issueQuote(db, staff, { requestId: r.requestId, currency: "EUR", validUntil: inDays(10), lines: [{ kind: "charge", description: "Parcel", quantity: "1", unitPrice: "50.00" }] });
  if (accept) await respondToQuote(db, customer, r.reference, true);
  return r;
}

async function shipment(finalStatus: "BOOKED" | "DELIVERED" | "CANCELLED") {
  const r = await request(true);
  const created = await createShipmentForRequest(db, staff, r.requestId);
  if (!created.ok) throw new Error(created.code);
  const [{ id }] = (await t.client.query<{ id: string }>("select id from public.shipments where reference = $1", [created.data!.reference])).rows;
  if (finalStatus === "DELIVERED") {
    await updateShipment(db, staff, { shipmentId: id, status: "IN_TRANSIT", etaVisible: false });
    await updateShipment(db, staff, { shipmentId: id, status: "DELIVERED", etaVisible: false });
  }
  if (finalStatus === "CANCELLED") await updateShipment(db, staff, { shipmentId: id, status: "CANCELLED", etaVisible: false });
  return { id, reference: created.data!.reference, requestId: r.requestId, requestRef: r.reference };
}

let docCounter = 0;
async function doc(ownerType: "shipment" | "quote_request", ownerId: string, storage: MemoryStorage, name = "passport-scan.pdf") {
  const key = `${customer.customerId}/${ownerType}/${randomUUID()}.pdf`;
  const [row] = await asSystem<{ id: string }>(
    t.client,
    "insert into public.documents (owner_type, owner_id, customer_id, storage_key, original_name, mime, size_bytes, uploaded_by) values ($1, $2, $3, $4, $5, 'application/pdf', 100, $6) returning id",
    [ownerType, ownerId, customer.customerId, key, `${++docCounter}-${name}`, customer.id],
  );
  await storage.upload(key);
  return { id: row.id, key };
}

const exists = async (id: string) => (await t.client.query("select 1 from public.documents where id = $1", [id])).rows.length === 1;
const completedAt = async (shipmentId: string) => (await t.client.query<{ completed_at: Date | null }>("select completed_at from public.shipments where id = $1", [shipmentId])).rows[0].completed_at;
const closedAt = async (requestId: string) => (await t.client.query<{ closed_at: Date | null }>("select closed_at from public.quote_requests where id = $1", [requestId])).rows[0].closed_at;
const dry = async (now: Date) => (await runRetention(db, new MemoryStorage(), { policy, execute: false, executionEnabled: false, now })) as RetentionReport;
const listed = (report: RetentionReport) => report.eligible.map((e) => e.documentId);

beforeAll(async () => {
  t = await createTestDb();
  db = t.db as unknown as Database;
  const s = await createUser(t.client, "ret.staff@example.test", "staff", "Rita Staff");
  const a = await createUser(t.client, "ret.admin@example.test", "admin", "Adam Admin");
  const c = await createUser(t.client, "ret.customer@example.test", "customer", "Retention Customer");
  staff = (await loadAppUser(db, s.id, "ret.staff@example.test"))!;
  admin = (await loadAppUser(db, a.id, "ret.admin@example.test"))!;
  customer = (await loadAppUser(db, c.id, "ret.customer@example.test"))!;
});
afterAll(async () => t?.close());

describe("shipment completion date (shipments.completed_at)", () => {
  it("is empty until the shipment first becomes DELIVERED, then set once by the database", async () => {
    const s = await shipment("BOOKED");
    expect(await completedAt(s.id)).toBeNull();
    await updateShipment(db, staff, { shipmentId: s.id, status: "IN_TRANSIT", etaVisible: false });
    expect(await completedAt(s.id)).toBeNull();
    const before = Date.now();
    await updateShipment(db, staff, { shipmentId: s.id, status: "DELIVERED", etaVisible: false });
    const done = await completedAt(s.id);
    expect(done).not.toBeNull();
    expect(Math.abs(done!.getTime() - before)).toBeLessThan(60_000);
    // Later edits (ETA, visibility) never move it.
    await updateShipment(db, staff, { shipmentId: s.id, status: "DELIVERED", etaFrom: inDays(1), etaTo: inDays(2), etaVisible: true });
    expect((await completedAt(s.id))!.getTime()).toBe(done!.getTime());
    // Not even the privileged connection can change it.
    await asSystem(t.client, "update public.shipments set completed_at = '2000-01-01' where id = $1", [s.id]);
    expect((await completedAt(s.id))!.getTime()).toBe(done!.getTime());
  });

  it("cannot be written through the API roles, but staff and the owning customer can read it", async () => {
    const s = await shipment("DELIVERED");
    await expectDbError(asUser(t.client, staff.id, "update public.shipments set completed_at = now() where id = $1", [s.id]), /permission denied/);
    expect(await asUser(t.client, staff.id, "select completed_at from public.shipments where id = $1", [s.id])).toHaveLength(1);
    expect(await asUser(t.client, customer.id, "select completed_at from public.shipments where id = $1", [s.id])).toHaveLength(1);
    expect(await completedAt((await shipment("CANCELLED")).id)).toBeNull();
  });
});

describe("quote request closure date (quote_requests.closed_at)", () => {
  it("is set on expiry, cleared on reopening, set again on decline, and never reset by a later closed status", async () => {
    const open = await request(false);
    expect(await closedAt(open.requestId)).toBeNull();
    // Expire it (test-only time travel on the quote's validity).
    await t.client.exec("alter table public.quotes disable trigger quotes_rules");
    await t.client.query("update public.quotes set valid_until = now() - interval '1 minute', created_at = now() - interval '2 days' where quote_request_id = $1", [open.requestId]);
    await t.client.exec("alter table public.quotes enable trigger quotes_rules");
    await expireQuotes(db);
    const expiredAt = await closedAt(open.requestId);
    expect(expiredAt).not.toBeNull();
    // Reopened for a new quotation: open again, no closure date.
    await transitionQuoteRequest(db, staff, { requestId: open.requestId, to: "UNDER_REVIEW" });
    expect(await closedAt(open.requestId)).toBeNull();

    const declined = await request(false);
    await respondToQuote(db, customer, declined.reference, false);
    const declinedAt = await closedAt(declined.requestId);
    expect(declinedAt).not.toBeNull();
    // DECLINED -> CANCELLED: still closed, the clock is not reset.
    await transitionQuoteRequest(db, staff, { requestId: declined.requestId, to: "CANCELLED", reason: "Customer declined, closing the file" });
    expect((await closedAt(declined.requestId))!.getTime()).toBe(declinedAt!.getTime());
  });

  it("cannot be written through the API roles", async () => {
    const r = await request(false);
    await expectDbError(asUser(t.client, staff.id, "update public.quote_requests set closed_at = now() where id = $1", [r.requestId]), /permission denied/);
  });
});

describe("migration backfill and re-run", () => {
  it("fills completed_at and closed_at from the audit log for records that existed before, and is safe to run again", async () => {
    const s = await shipment("DELIVERED");
    const r = await request(false);
    await respondToQuote(db, customer, r.reference, false);
    const [deliveredAudit] = (await t.client.query<{ at: Date }>("select at from public.audit_log where entity = 'shipments' and entity_id = $1 and action = 'shipments.status_changed' and after ->> 'status' = 'DELIVERED'", [s.id])).rows;
    // Simulate rows from before the migration (no dates), then apply the migration again.
    await t.client.exec("alter table public.shipments disable trigger shipments_retention_dates; alter table public.quote_requests disable trigger quote_requests_retention_dates;");
    await t.client.query("update public.shipments set completed_at = null where id = $1", [s.id]);
    await t.client.query("update public.quote_requests set closed_at = null where id = $1", [r.requestId]);
    await t.client.exec("alter table public.shipments enable trigger shipments_retention_dates; alter table public.quote_requests enable trigger quote_requests_retention_dates;");
    await t.client.exec(readFileSync("prisma/migrations/20261113000000_document_retention/migration.sql", "utf8"));
    expect((await completedAt(s.id))!.getTime()).toBe(deliveredAudit.at.getTime());
    expect(await closedAt(r.requestId)).not.toBeNull();
  });
});

describe("legal holds", () => {
  it("admins place and release holds; every change is audited with the admin, the time and the reason", async () => {
    const s = await shipment("DELIVERED");
    const placed = await placeLegalHold(db, admin, { scope: "shipment", targetId: s.id, reason: "Customs inquiry 2026-44" });
    expect(placed.ok).toBe(true);
    const holdId = placed.ok ? placed.data!.id : "";
    const [row] = (await t.client.query<{ placed_by: string; reason: string; released_at: Date | null }>("select placed_by, reason, released_at from public.legal_holds where id = $1", [holdId])).rows;
    expect(row).toEqual({ placed_by: admin.id, reason: "Customs inquiry 2026-44", released_at: null });
    expect(await releaseLegalHold(db, admin, { holdId, reason: "Inquiry closed by customs" })).toEqual({ ok: true });
    const audit = (await t.client.query<{ action: string; actor: string; after: Record<string, unknown> }>("select action, actor, after from public.audit_log where entity = 'legal_holds' and entity_id = $1 order by id", [holdId])).rows;
    expect(audit.map((a) => [a.action, a.actor])).toEqual([
      ["legal_holds.insert", admin.id],
      ["legal_holds.update", admin.id],
    ]);
    expect(audit[0].after).toMatchObject({ reason: "Customs inquiry 2026-44", scope: "shipment" });
    expect(audit[1].after).toMatchObject({ release_reason: "Inquiry closed by customs" });
    // A released hold cannot be released again or changed.
    expect(await releaseLegalHold(db, admin, { holdId, reason: "again" })).toMatchObject({ ok: false, code: "not_found" });
  });

  it("staff can read holds but never place or release them; customers cannot see them", async () => {
    const s = await shipment("DELIVERED");
    await expect(placeLegalHold(db, staff, { scope: "shipment", targetId: s.id, reason: "Staff attempt" })).rejects.toBeInstanceOf(AuthorizationError);
    // Even calling the database function directly is refused.
    await expectDbError(asUser(t.client, staff.id, "select public.admin_place_legal_hold('shipment', $1, 'Staff attempt')", [s.id]), /forbidden/);
    await expectDbError(asUser(t.client, staff.id, "insert into public.legal_holds (scope, target_id, reason, placed_by) values ('shipment', $1, 'x y z', $2)", [s.id, staff.id]), /permission denied/);
    const placed = await placeLegalHold(db, admin, { scope: "shipment", targetId: s.id, reason: "Dispute with carrier" });
    const holdId = placed.ok ? placed.data!.id : "";
    await expect(releaseLegalHold(db, staff, { holdId, reason: "Staff attempt" })).rejects.toBeInstanceOf(AuthorizationError);
    await expectDbError(asUser(t.client, staff.id, "select public.admin_release_legal_hold($1, 'Staff attempt')", [holdId]), /forbidden/);
    await expectDbError(asUser(t.client, staff.id, "update public.legal_holds set released_at = now() where id = $1", [holdId]), /permission denied/);
    expect((await listLegalHolds(db, staff, [s.id])).map((h) => [h.id, h.reason, h.placedBy])).toEqual([[holdId, "Dispute with carrier", "Adam Admin"]]);
    expect(await asUser(t.client, customer.id, "select id from public.legal_holds")).toEqual([]);
    await expect(listLegalHolds(db, customer, [s.id])).rejects.toBeInstanceOf(AuthorizationError);
  });

  it("is append-only and validates reasons and targets", async () => {
    const s = await shipment("DELIVERED");
    expect(await placeLegalHold(db, admin, { scope: "shipment", targetId: s.id, reason: "x" })).toEqual({ ok: false, code: "invalid" });
    await expectDbError(asUser(t.client, admin.id, "select public.admin_place_legal_hold('shipment', $1, 'x')", [s.id]), /invalid_reason/);
    expect(await placeLegalHold(db, admin, { scope: "shipment", targetId: randomUUID(), reason: "Unknown target" })).toMatchObject({ ok: false, code: "not_found" });
    const placed = await placeLegalHold(db, admin, { scope: "shipment", targetId: s.id, reason: "Append-only check" });
    const holdId = placed.ok ? placed.data!.id : "";
    await expectDbError(asSystem(t.client, "delete from public.legal_holds where id = $1", [holdId]), /append-only/);
    await expectDbError(asSystem(t.client, "update public.legal_holds set reason = 'rewritten' where id = $1", [holdId]), /immutable_field/);
    await releaseLegalHold(db, admin, { holdId, reason: "Done here" });
    await expectDbError(asSystem(t.client, "update public.legal_holds set release_reason = 'changed' where id = $1", [holdId]), /immutable_field/);
  });
});

describe("retention rules (dry run)", () => {
  it("delivered shipment documents become eligible exactly 7 years after completion; uploads never reset the clock", async () => {
    const storage = new MemoryStorage();
    const s = await shipment("DELIVERED");
    const first = await doc("shipment", s.id, storage);
    const viaRequest = await doc("quote_request", s.requestId, storage); // the request became this shipment
    const reupload = await doc("shipment", s.id, storage, "passport-scan-v2.pdf"); // uploaded later, same clock
    const deleteAfter = addUtcYears((await completedAt(s.id))!, 7);
    const before = await dry(new Date(deleteAfter.getTime() - 1000));
    for (const d of [first, viaRequest, reupload]) expect(listed(before)).not.toContain(d.id);
    const after = await dry(new Date(deleteAfter.getTime() + 1000));
    for (const d of [first, viaRequest, reupload]) expect(listed(after)).toContain(d.id);
    expect(after.eligible.find((e) => e.documentId === reupload.id)).toEqual({ documentId: reupload.id, reference: s.reference, ownerType: "shipment", deleteAfter: deleteAfter.toISOString() });
    expect(after.eligible.find((e) => e.documentId === viaRequest.id)?.deleteAfter).toBe(deleteAfter.toISOString());
    // References only: never file names.
    expect(JSON.stringify(after)).not.toMatch(/passport|scan|\.pdf/);
  });

  it("closed quote requests that never became shipments: eligible 12 months after closure", async () => {
    const storage = new MemoryStorage();
    const r = await request(false);
    await respondToQuote(db, customer, r.reference, false); // DECLINED
    const d = await doc("quote_request", r.requestId, storage);
    const deleteAfter = addUtcMonths((await closedAt(r.requestId))!, 12);
    expect(listed(await dry(new Date(deleteAfter.getTime() - 1000)))).not.toContain(d.id);
    expect((await dry(new Date(deleteAfter.getTime() + 1000))).eligible.find((e) => e.documentId === d.id)).toMatchObject({ reference: r.reference, ownerType: "quote_request" });
  });

  it("never lists active shipments, open requests, cancelled shipments, unlinked documents or missing dates, however far ahead", async () => {
    const storage = new MemoryStorage();
    const farFuture = new Date(Date.now() + 200 * 365 * DAY);
    const active = await doc("shipment", (await shipment("BOOKED")).id, storage);
    const acceptedNoShipment = await doc("quote_request", (await request(true)).requestId, storage);
    const openRequest = await doc("quote_request", (await request(false)).requestId, storage);
    const cancelled = await doc("shipment", (await shipment("CANCELLED")).id, storage);
    // A document whose record no longer exists (test-only: bypass the owner check).
    await t.client.exec("alter table public.documents disable trigger documents_rules");
    const [unlinked] = (await t.client.query<{ id: string }>("insert into public.documents (owner_type, owner_id, customer_id, storage_key, original_name, mime, size_bytes, uploaded_by) values ('shipment', $1, $2, $3, 'u.pdf', 'application/pdf', 1, $4) returning id", [randomUUID(), customer.customerId, `u/${randomUUID()}.pdf`, customer.id])).rows;
    await t.client.exec("alter table public.documents enable trigger documents_rules");
    // Delivered but without a completion date (test-only: bypass the trigger).
    const undated = await shipment("DELIVERED");
    await t.client.exec("alter table public.shipments disable trigger shipments_retention_dates");
    await t.client.query("update public.shipments set completed_at = null where id = $1", [undated.id]);
    await t.client.exec("alter table public.shipments enable trigger shipments_retention_dates");
    const undatedDoc = await doc("shipment", undated.id, storage);

    const report = await dry(farFuture);
    for (const d of [active.id, acceptedNoShipment.id, openRequest.id, cancelled.id, unlinked.id, undatedDoc.id]) expect(listed(report)).not.toContain(d);
    const staffView = await listRecordDocumentsForStaff(db, staff, "shipment", (await t.client.query<{ owner_id: string }>("select owner_id from public.documents where id = $1", [cancelled.id])).rows[0].owner_id);
    expect(staffView[0].retention).toEqual({ kind: "undecided", reason: "cancelled_shipment" });
  });

  it("legal holds on the shipment, its quote request or the document itself exclude it; release makes it eligible again", async () => {
    const storage = new MemoryStorage();
    const s = await shipment("DELIVERED");
    const onShipment = await doc("shipment", s.id, storage);
    const onRequest = await doc("quote_request", s.requestId, storage);
    const when = new Date(addUtcYears((await completedAt(s.id))!, 7).getTime() + 1000);
    const hold = await placeLegalHold(db, admin, { scope: "quote_request", targetId: s.requestId, reason: "Dispute on the original quotation" });
    let report = await dry(when);
    expect(listed(report)).not.toContain(onShipment.id); // a hold on the request covers the shipment's documents
    expect(listed(report)).not.toContain(onRequest.id);
    expect(report.counts.held).toBeGreaterThanOrEqual(2);
    await releaseLegalHold(db, admin, { holdId: hold.ok ? hold.data!.id : "", reason: "Dispute settled" });
    const docHold = await placeLegalHold(db, admin, { scope: "document", targetId: onShipment.id, reason: "Evidence for a claim" });
    report = await dry(when);
    expect(listed(report)).not.toContain(onShipment.id);
    expect(listed(report)).toContain(onRequest.id);
    await releaseLegalHold(db, admin, { holdId: docHold.ok ? docHold.data!.id : "", reason: "Claim closed" });
    expect(listed(await dry(when))).toContain(onShipment.id);
  });

  it("shows staff the retention status of each document", async () => {
    const storage = new MemoryStorage();
    const s = await shipment("DELIVERED");
    await doc("shipment", s.id, storage);
    const [view] = await listRecordDocumentsForStaff(db, staff, "shipment", s.id);
    expect(view.retention).toEqual({ kind: "retained", deleteAfter: addUtcYears((await completedAt(s.id))!, 7) });
    await placeLegalHold(db, admin, { scope: "shipment", targetId: s.id, reason: "Status display check" });
    expect((await listRecordDocumentsForStaff(db, staff, "shipment", s.id))[0].retention).toEqual({ kind: "held" });
  });
});

describe("deletion (execute)", () => {
  let storage: MemoryStorage;
  let s: Awaited<ReturnType<typeof shipment>>;
  let when: Date;
  beforeEach(async () => {
    // Earlier tests leave eligible documents; run each test on a clean set.
    await t.client.exec("alter table public.documents disable trigger documents_audit");
    await t.client.query("delete from public.documents");
    await t.client.exec("alter table public.documents enable trigger documents_audit");
    storage = new MemoryStorage();
    s = await shipment("DELIVERED");
    when = new Date(addUtcYears((await completedAt(s.id))!, 7).getTime() + 1000);
  });
  const execute = (now = when, p = policy, store = storage) => runRetention(db, store, { policy: p, execute: true, executionEnabled: true, now }) as Promise<RetentionReport>;

  it("refuses to delete unless the policy is approved AND execution is enabled; the configured policy is not approved", async () => {
    await doc("shipment", s.id, storage);
    expect(configuredPolicy.approved).toBe(false);
    expect(await runRetention(db, storage, { policy: configuredPolicy, execute: true, executionEnabled: true, now: when })).toEqual({ refused: true, reason: "policy_not_approved" });
    expect(await runRetention(db, storage, { policy, execute: true, executionEnabled: false, now: when })).toEqual({ refused: true, reason: "execution_disabled" });
    expect(storage.removeCalls).toEqual([]);
  });

  it("deletes the file and the record, audits the deletion without the file name, and finds nothing more on a re-run", async () => {
    const d = await doc("shipment", s.id, storage);
    const report = await execute();
    expect(report).toMatchObject({ mode: "execute", documentsEligible: 1, documentsDeleted: 1, documentsFailed: 0 });
    expect(storage.files.has(d.key)).toBe(false);
    expect(await exists(d.id)).toBe(false);
    const [audit] = (await t.client.query<{ actor: string | null; before: Record<string, unknown> }>("select actor, before from public.audit_log where entity = 'documents' and entity_id = $1 and action = 'documents.delete'", [d.id])).rows;
    expect(audit.actor).toBeNull();
    expect(audit.before.original_name).toBe("[redacted]");
    expect(await execute()).toMatchObject({ documentsEligible: 0, documentsDeleted: 0 });
  });

  it("a storage failure keeps the record and file; the next run completes", async () => {
    const d = await doc("shipment", s.id, storage);
    storage.failing.add(d.key);
    expect(await execute()).toMatchObject({ documentsDeleted: 0, documentsFailed: 1, failedIds: [d.id] });
    expect(await exists(d.id)).toBe(true);
    expect(storage.files.has(d.key)).toBe(true);
    storage.failing.clear();
    expect(await execute()).toMatchObject({ documentsDeleted: 1, documentsFailed: 0 });
    expect(await exists(d.id)).toBe(false);
  });

  it("a record deletion failure after the file was removed keeps the record; the next run removes the absent file without error and deletes it", async () => {
    const d = await doc("shipment", s.id, storage);
    await t.client.exec(`
      create function public.test_fail_document_delete() returns trigger language plpgsql as $$ begin raise exception 'test_forced_failure'; end $$;
      create trigger test_fail_document_delete before delete on public.documents for each row when (old.id = '${d.id}') execute function public.test_fail_document_delete();`);
    try {
      expect(await execute()).toMatchObject({ documentsDeleted: 0, documentsFailed: 1 });
      expect(await exists(d.id)).toBe(true);
      expect(storage.files.has(d.key)).toBe(false); // the file went; storage is not transactional
    } finally {
      await t.client.exec("drop trigger test_fail_document_delete on public.documents; drop function public.test_fail_document_delete();");
    }
    expect(await execute()).toMatchObject({ documentsDeleted: 1, documentsFailed: 0 });
    expect(storage.removeCalls.filter((k) => k === d.key)).toHaveLength(2);
    expect(await exists(d.id)).toBe(false);
  });

  it("never deletes documents of active shipments or under a legal hold", async () => {
    const active = await doc("shipment", (await shipment("BOOKED")).id, storage);
    const held = await doc("shipment", s.id, storage);
    await placeLegalHold(db, admin, { scope: "document", targetId: held.id, reason: "Hold before execution" });
    const report = await execute(new Date(Date.now() + 100 * 365 * DAY));
    expect(report.documentsDeleted).toBe(0);
    expect(await exists(active.id)).toBe(true);
    expect(await exists(held.id)).toBe(true);
  });
});

describe("scheduled job and monitoring", () => {
  it("records each run; a partial failure marks the run failed and queues one staff alert", async () => {
    await t.client.exec("alter table public.documents disable trigger documents_audit");
    await t.client.query("delete from public.documents");
    await t.client.exec("alter table public.documents enable trigger documents_audit");
    const storage = new MemoryStorage();
    const s = await shipment("DELIVERED");
    const d = await doc("shipment", s.id, storage);
    const now = new Date(addUtcYears((await completedAt(s.id))!, 7).getTime() + 1000);

    const dryRun = await runRetentionJob(db, storage, { policy, execute: false, executionEnabled: false, now });
    expect(dryRun).toMatchObject({ mode: "dry-run", documentsEligible: 1 });
    const [ok] = (await t.client.query<{ job: string; ok: boolean; summary: Record<string, unknown> }>("select job, ok, summary from public.job_runs where job = 'retention' order by id desc limit 1")).rows;
    expect(ok).toMatchObject({ job: "retention", ok: true, summary: { mode: "dry-run", eligible: 1, deleted: 0 } });

    storage.failing.add(d.key);
    const failed = await runRetentionJob(db, storage, { policy, execute: true, executionEnabled: true, now });
    expect(failed).toMatchObject({ documentsFailed: 1 });
    const [run] = (await t.client.query<{ ok: boolean; error: string }>("select ok, error from public.job_runs where job = 'retention' order by id desc limit 1")).rows;
    expect(run.ok).toBe(false);
    expect(run.error).toContain(d.id);
    expect(run.error).not.toMatch(/passport|\.pdf/);
    const alerts = (await t.client.query("select 1 from public.email_deliveries where template = 'staff_job_failure' and payload ->> 'job' = 'retention'")).rows;
    expect(alerts).toHaveLength(1);
  });
});
