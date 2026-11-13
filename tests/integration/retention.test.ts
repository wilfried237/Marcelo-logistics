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
import { documentDownloadUrl, listDocuments, listRecordDocuments, listRecordDocumentsForStaff, type DocumentStorage, type RetentionStorage } from "@/lib/services/documents";
import { listLegalHolds, listLegalHoldsForRecord, placeLegalHold, releaseLegalHold } from "@/lib/services/legal-holds";
import { quarantineKeyFor, restoreDocumentForAdmin, runRetention, runRetentionJob, type RetentionReport } from "@/lib/services/retention";
import { listRetentionReports, reconcileDocuments } from "@/lib/services/reconciliation";
import { retentionOperations } from "@/config/retention";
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

/**
 * In-memory bucket with the semantics verified on real Supabase Storage
 * (tests/supabase/retention-storage.test.ts): removing a missing file is not an
 * error; a move fails if the source is missing or the destination exists.
 * `failing` holds "op:key" (or "op:*") entries that throw, like a storage outage.
 */
class MemoryStorage implements DocumentStorage, RetentionStorage {
  files = new Set<string>();
  failing = new Set<string>();
  calls: string[] = [];
  private op(op: string, key: string) {
    this.calls.push(`${op}:${key}`);
    if (this.failing.has(`${op}:${key}`) || this.failing.has(`${op}:*`)) throw new Error("storage unavailable");
  }
  get writes() {
    return this.calls.filter((c) => /^(move|remove|upload):/.test(c));
  }
  async upload(key: string) {
    this.op("upload", key);
    this.files.add(key);
  }
  async remove(key: string) {
    this.op("remove", key);
    this.files.delete(key);
  }
  async exists(key: string) {
    this.op("exists", key);
    return this.files.has(key);
  }
  async move(from: string, to: string) {
    this.op("move", from);
    if (!this.files.has(from) || this.files.has(to)) throw new Error("storage move failed");
    this.files.delete(from);
    this.files.add(to);
  }
  async listKeys() {
    this.op("list", "*");
    return [...this.files];
  }
  async verify() {
    this.op("verify", "*");
  }
  async signedUrl() {
    return "signed";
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
const listed = (report: RetentionReport) => report.items.filter((i) => i.action === "quarantine").map((i) => i.documentId);
const item = (report: RetentionReport, id: string) => report.items.find((i) => i.documentId === id);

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
    expect(item(after, reupload.id)).toEqual({ documentId: reupload.id, reference: s.reference, ownerType: "shipment", basis: "delivered_shipment", deleteAfter: deleteAfter.toISOString(), action: "quarantine", outcome: "planned" });
    expect(item(after, viaRequest.id)?.deleteAfter).toBe(deleteAfter.toISOString());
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
    expect(item(await dry(new Date(deleteAfter.getTime() + 1000)), d.id)).toMatchObject({ reference: r.reference, ownerType: "quote_request", basis: "closed_quote_request", action: "quarantine" });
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
    expect(view.retention).toEqual({ kind: "retained", deleteAfter: addUtcYears((await completedAt(s.id))!, 7), basis: "delivered_shipment" });
    await placeLegalHold(db, admin, { scope: "shipment", targetId: s.id, reason: "Status display check" });
    expect((await listRecordDocumentsForStaff(db, staff, "shipment", s.id))[0].retention).toEqual({ kind: "held" });
  });
});

const deletionRow = async (id: string) =>
  (await t.client.query<{ deletion_state: string | null; purge_after: Date | null; quarantine_key: string | null }>("select deletion_state::text as deletion_state, purge_after, quarantine_key from public.documents where id = $1", [id])).rows[0] ?? null;
async function clearDocuments() {
  await t.client.exec("alter table public.documents disable trigger documents_audit");
  await t.client.query("delete from public.documents");
  await t.client.exec("alter table public.documents enable trigger documents_audit");
}
async function withFailingTrigger(sql: string, fn: () => Promise<void>) {
  await t.client.exec(`create function public.test_forced_failure() returns trigger language plpgsql as $$ begin raise exception 'test_forced_failure'; end $$; ${sql}`);
  try {
    await fn();
  } finally {
    await t.client.exec("drop trigger if exists test_forced_failure on public.documents; drop function public.test_forced_failure();");
  }
}

describe("deletion (execute): mark, quarantine, then remove for good after the grace period", () => {
  let storage: MemoryStorage;
  let s: Awaited<ReturnType<typeof shipment>>;
  let when: Date;
  let afterGrace: Date;
  beforeEach(async () => {
    // Earlier tests leave eligible documents; run each test on a clean set.
    await clearDocuments();
    storage = new MemoryStorage();
    s = await shipment("DELIVERED");
    when = new Date(addUtcYears((await completedAt(s.id))!, 7).getTime() + 1000);
    afterGrace = new Date(when.getTime() + (retentionOperations.quarantineDays + 1) * DAY);
  });
  const execute = (now = when, p = policy, store: RetentionStorage = storage, operations = retentionOperations) =>
    runRetention(db, store, { policy: p, execute: true, executionEnabled: true, now, operations }) as Promise<RetentionReport>;

  it("refuses unless the policy is approved AND execution is enabled; the configured policy is not approved", async () => {
    await doc("shipment", s.id, storage);
    const before = storage.calls.length;
    expect(configuredPolicy.approved).toBe(false);
    expect(await runRetention(db, storage, { policy: configuredPolicy, execute: true, executionEnabled: true, now: when })).toEqual({ refused: true, reason: "policy_not_approved" });
    expect(await runRetention(db, storage, { policy, execute: true, executionEnabled: false, now: when })).toEqual({ refused: true, reason: "execution_disabled" });
    expect(storage.calls.length).toBe(before);
  });

  it("quarantines first, hides the document, removes it only after the grace period, audits each step without the file name, then finds nothing more", async () => {
    const d = await doc("shipment", s.id, storage);
    expect(await execute()).toMatchObject({ mode: "execute", documentsEligible: 1, documentsQuarantined: 1, documentsPurged: 0, documentsFailed: 0 });
    expect(storage.files.has(d.key)).toBe(false);
    expect(storage.files.has(quarantineKeyFor(d.id))).toBe(true);
    const row = await deletionRow(d.id);
    expect(row).toMatchObject({ deletion_state: "quarantined", quarantine_key: `quarantine/${d.id}` });
    expect(row.purge_after!.getTime()).toBe(when.getTime() + retentionOperations.quarantineDays * DAY);

    // Hidden from the customer, not downloadable by anyone; staff see the state.
    expect((await listRecordDocuments(db, customer, "shipment", s.id)).map((x) => x.id)).not.toContain(d.id);
    expect((await listDocuments(db, customer)).map((x) => x.id)).not.toContain(d.id);
    expect(await documentDownloadUrl(db, storage, customer, d.id)).toBeNull();
    expect(await documentDownloadUrl(db, storage, staff, d.id)).toBeNull();
    expect((await listRecordDocumentsForStaff(db, staff, "shipment", s.id)).find((x) => x.id === d.id)?.deletion).toEqual({ state: "quarantined", purgeAfter: row.purge_after });

    // Each transition is audited (pending, then quarantined), never with the file name.
    const audit = (await t.client.query<{ action: string; state: string | null; before: unknown; after: unknown }>("select action, after ->> 'deletion_state' as state, before, after from public.audit_log where entity = 'documents' and entity_id = $1 order by id", [d.id])).rows;
    expect(audit.filter((a) => a.action === "documents.update").map((a) => a.state)).toEqual(["pending", "quarantined"]);
    expect(JSON.stringify(audit)).not.toMatch(/passport/);

    // Not before the grace period ends.
    expect(await execute(new Date(when.getTime() + (retentionOperations.quarantineDays - 1) * DAY))).toMatchObject({ documentsDue: 0, documentsPurged: 0 });
    expect(await exists(d.id)).toBe(true);
    expect(await execute(afterGrace)).toMatchObject({ documentsDue: 1, documentsPurged: 1, documentsFailed: 0 });
    expect(storage.files.has(quarantineKeyFor(d.id))).toBe(false);
    expect(await exists(d.id)).toBe(false);
    const [removed] = (await t.client.query<{ actor: string | null; before: Record<string, unknown> }>("select actor, before from public.audit_log where entity = 'documents' and entity_id = $1 and action = 'documents.delete'", [d.id])).rows;
    expect(removed.actor).toBeNull();
    expect(removed.before.original_name).toBe("[redacted]");
    expect(await execute(afterGrace)).toMatchObject({ documentsEligible: 0, documentsDue: 0, documentsPurged: 0 });
  });

  it("a storage failure while moving leaves the document pending (already committed, file in place); the next run completes", async () => {
    const d = await doc("shipment", s.id, storage);
    storage.failing.add(`move:${d.key}`);
    const report = await execute();
    expect(report).toMatchObject({ documentsQuarantined: 0, documentsFailed: 1, failedIds: [d.id] });
    expect(item(report, d.id)).toMatchObject({ outcome: "failed", stage: "move" });
    expect((await deletionRow(d.id)).deletion_state).toBe("pending");
    expect(storage.files.has(d.key)).toBe(true);
    expect(await documentDownloadUrl(db, storage, customer, d.id)).toBeNull();
    storage.failing.clear();
    expect(await execute()).toMatchObject({ documentsQuarantined: 1, documentsFailed: 0 });
  });

  it("storage that cannot answer changes nothing: no move, no removal; an unavailable bucket stops the run before anything", async () => {
    const d = await doc("shipment", s.id, storage);
    storage.failing.add("verify:*");
    await expect(execute()).rejects.toThrow("storage unavailable");
    expect(await deletionRow(d.id)).toMatchObject({ deletion_state: null }); // not even marked
    storage.failing.clear();
    storage.failing.add("exists:*");
    expect(item(await execute(), d.id)).toMatchObject({ outcome: "failed", stage: "check" });
    expect(storage.files.has(d.key)).toBe(true);
    expect(storage.writes.filter((w) => !w.startsWith("upload:"))).toEqual([]);
  });

  it("a database failure after the move keeps the document pending with its file in quarantine; the next run records it without moving again", async () => {
    const d = await doc("shipment", s.id, storage);
    await withFailingTrigger(
      `create trigger test_forced_failure before update on public.documents for each row when (new.deletion_state = 'quarantined' and old.id = '${d.id}') execute function public.test_forced_failure();`,
      async () => {
        expect(item(await execute(), d.id)).toMatchObject({ outcome: "failed", stage: "record" });
        expect((await deletionRow(d.id)).deletion_state).toBe("pending"); // never an ordinary document with a moved file
        expect(storage.files.has(quarantineKeyFor(d.id))).toBe(true);
      },
    );
    expect(item(await execute(), d.id)).toMatchObject({ outcome: "quarantined" });
    expect(storage.calls.filter((c) => c === `move:${d.key}`)).toHaveLength(1);
  });

  it("a removal failure keeps the document quarantined with its file; a removal that silently did nothing is caught; the next run completes", async () => {
    const d = await doc("shipment", s.id, storage);
    await execute();
    storage.failing.add(`remove:${quarantineKeyFor(d.id)}`);
    expect(item(await execute(afterGrace), d.id)).toMatchObject({ outcome: "failed", stage: "remove" });
    expect((await deletionRow(d.id)).deletion_state).toBe("quarantined");
    expect(storage.files.has(quarantineKeyFor(d.id))).toBe(true);
    storage.failing.clear();
    // Like Supabase with a misconfigured bucket: no error, nothing removed.
    const silent = new MemoryStorage();
    silent.files = storage.files;
    silent.remove = async () => undefined;
    expect(item(await execute(afterGrace, policy, silent), d.id)).toMatchObject({ outcome: "failed", stage: "remove", note: "still_present" });
    expect(await exists(d.id)).toBe(true);
    expect(await execute(afterGrace)).toMatchObject({ documentsPurged: 1 });
  });

  it("a record deletion failure after the file was removed leaves a quarantined record (never an ordinary one), reported by reconciliation; the next run deletes it", async () => {
    const d = await doc("shipment", s.id, storage);
    await execute();
    await withFailingTrigger(`create trigger test_forced_failure before delete on public.documents for each row when (old.id = '${d.id}') execute function public.test_forced_failure();`, async () => {
      expect(item(await execute(afterGrace), d.id)).toMatchObject({ outcome: "failed", stage: "record" });
    });
    expect((await deletionRow(d.id)).deletion_state).toBe("quarantined");
    expect(storage.files.has(quarantineKeyFor(d.id))).toBe(false);
    const check = await reconcileDocuments(db, storage, staff);
    expect(check.missingFiles.map((m) => [m.documentId, m.state])).toContainEqual([d.id, "quarantined"]);
    expect(item(await execute(afterGrace), d.id)).toMatchObject({ outcome: "purged", note: "file_already_absent" });
    expect(await exists(d.id)).toBe(false);
  });

  it("a legal hold placed during a deletion stops it: pending and quarantined documents are restored at the next run, never removed", async () => {
    const pending = await doc("shipment", s.id, storage);
    const other = await shipment("DELIVERED");
    const quarantined = await doc("shipment", other.id, storage);
    const later = new Date(addUtcYears((await completedAt(other.id))!, 7).getTime() + 1000);
    storage.failing.add(`move:${pending.key}`);
    await execute(later); // one marked pending (its move failed), the other quarantined
    storage.failing.clear();
    expect((await deletionRow(pending.id)).deletion_state).toBe("pending");
    expect((await deletionRow(quarantined.id)).deletion_state).toBe("quarantined");
    await placeLegalHold(db, admin, { scope: "document", targetId: pending.id, reason: "Hold while pending" });
    await placeLegalHold(db, admin, { scope: "shipment", targetId: other.id, reason: "Hold while quarantined" });

    const report = await execute(new Date(later.getTime() + (retentionOperations.quarantineDays + 1) * DAY));
    expect(report.documentsPurged).toBe(0);
    for (const d of [pending, quarantined]) {
      expect(item(report, d.id)).toMatchObject({ action: "restore", outcome: "restored" });
      expect(await deletionRow(d.id)).toMatchObject({ deletion_state: null, purge_after: null, quarantine_key: null });
      expect(storage.files.has(d.key)).toBe(true);
      expect(storage.files.has(quarantineKeyFor(d.id))).toBe(false);
    }
  });

  it("never touches documents of active shipments or under a legal hold", async () => {
    const active = await doc("shipment", (await shipment("BOOKED")).id, storage);
    const held = await doc("shipment", s.id, storage);
    await placeLegalHold(db, admin, { scope: "document", targetId: held.id, reason: "Hold before execution" });
    const report = await execute(new Date(Date.now() + 100 * 365 * DAY));
    expect(report).toMatchObject({ documentsQuarantined: 0, documentsPurged: 0 });
    for (const d of [active, held]) expect(await deletionRow(d.id)).toMatchObject({ deletion_state: null });
    expect(storage.writes.filter((w) => !w.startsWith("upload:"))).toEqual([]);
  });

  it("an admin can restore a document in quarantine (audited as the admin); staff cannot", async () => {
    const d = await doc("shipment", s.id, storage);
    await execute();
    await expect(restoreDocumentForAdmin(db, storage, staff, d.id)).rejects.toBeInstanceOf(AuthorizationError);
    expect(await restoreDocumentForAdmin(db, storage, admin, d.id)).toEqual({ ok: true });
    expect(storage.files.has(d.key)).toBe(true);
    expect(await deletionRow(d.id)).toMatchObject({ deletion_state: null });
    const [audit] = (await t.client.query<{ actor: string }>("select actor from public.audit_log where entity = 'documents' and entity_id = $1 and action = 'documents.update' order by id desc limit 1", [d.id])).rows;
    expect(audit.actor).toBe(admin.id);
    expect(await documentDownloadUrl(db, storage, customer, d.id)).toBe("signed");
    expect(await restoreDocumentForAdmin(db, storage, admin, d.id)).toEqual({ ok: false, code: "not_found" });
  });

  it("inconsistent storage is reported and never forced: missing file, file in both places, original back in place", async () => {
    const missing = await doc("shipment", s.id, storage);
    storage.files.delete(missing.key);
    expect(item(await execute(), missing.id)).toMatchObject({ outcome: "failed", stage: "move", note: "file_missing" });
    expect((await deletionRow(missing.id)).deletion_state).toBe("pending");

    await clearDocuments();
    const both = await doc("shipment", s.id, storage);
    await execute();
    storage.files.add(both.key); // a copy of the original reappeared
    expect(item(await execute(afterGrace), both.id)).toMatchObject({ outcome: "failed", note: "both_present" });
    expect(storage.files.has(quarantineKeyFor(both.id))).toBe(true);
    expect(storage.calls).not.toContain(`remove:${quarantineKeyFor(both.id)}`);

    await clearDocuments();
    const back = await doc("shipment", s.id, storage);
    await execute();
    storage.files.delete(quarantineKeyFor(back.id));
    storage.files.add(back.key); // an earlier restore moved the file back but was not recorded
    expect(item(await execute(afterGrace), back.id)).toMatchObject({ outcome: "restored", note: "original_present" });
    expect(await deletionRow(back.id)).toMatchObject({ deletion_state: null });
  });

  it("stops starting new documents when the run's time budget is spent; the rest are deferred, untouched", async () => {
    const d = await doc("shipment", s.id, storage);
    const report = await execute(when, policy, storage, { ...retentionOperations, runBudgetMs: -1 });
    expect(report).toMatchObject({ documentsDeferred: 1, documentsQuarantined: 0 });
    expect(item(report, d.id)).toMatchObject({ outcome: "deferred", note: "time_budget" });
    expect(await deletionRow(d.id)).toMatchObject({ deletion_state: null });
  });
});

describe("run reports (staff evidence) and monitoring", () => {
  it("saves every run (dry runs, refusals, partial failures) with ids, references and rules, never file names; staff only; never changed; pruned", async () => {
    await clearDocuments();
    const storage = new MemoryStorage();
    const s = await shipment("DELIVERED");
    const d = await doc("shipment", s.id, storage);
    const now = new Date(addUtcYears((await completedAt(s.id))!, 7).getTime() + 1000);
    const [old] = await asSystem<{ id: string }>(t.client, "insert into public.retention_reports (created_at, mode, outcome) values (now() - interval '400 days', 'dry-run', 'ok') returning id::text as id");

    expect(await runRetentionJob(db, storage, { policy, execute: false, executionEnabled: false, now })).toMatchObject({ mode: "dry-run", documentsEligible: 1 });
    const [ok] = (await t.client.query<{ job: string; ok: boolean; summary: Record<string, unknown> }>("select job, ok, summary from public.job_runs where job = 'retention' order by id desc limit 1")).rows;
    expect(ok).toMatchObject({ job: "retention", ok: true, summary: { mode: "dry-run", eligible: 1, purged: 0 } });
    const [latest] = await listRetentionReports(db, staff, 1);
    expect(latest).toMatchObject({ mode: "dry-run", outcome: "ok", itemsTotal: 1 });
    expect(latest.items).toEqual([expect.objectContaining({ documentId: d.id, reference: s.reference, basis: "delivered_shipment", action: "quarantine", outcome: "planned" })]);
    expect(JSON.stringify([latest.items, latest.counts])).not.toMatch(/passport|\.pdf/);
    expect(storage.writes.filter((w) => !w.startsWith("upload:"))).toEqual([]); // a dry run never touches storage
    // Pruned after reportRetentionDays.
    expect((await t.client.query("select 1 from public.retention_reports where id = $1", [old.id])).rows).toHaveLength(0);

    // Staff read only; customers see nothing; nobody changes a report.
    await expect(listRetentionReports(db, customer)).rejects.toBeInstanceOf(AuthorizationError);
    expect(await asUser(t.client, customer.id, "select id from public.retention_reports")).toEqual([]);
    await expectDbError(asUser(t.client, staff.id, "insert into public.retention_reports (mode, outcome) values ('execute', 'ok')"), /permission denied/);
    await expectDbError(asUser(t.client, staff.id, "delete from public.retention_reports"), /permission denied/);
    await expectDbError(asSystem(t.client, "update public.retention_reports set outcome = 'failed'"), /cannot be changed/);

    // A refused execution is recorded too.
    await runRetentionJob(db, storage, { policy: configuredPolicy, execute: true, executionEnabled: true, now });
    expect((await listRetentionReports(db, staff, 1))[0]).toMatchObject({ mode: "execute", outcome: "refused", refusal: "policy_not_approved" });

    // A partial failure: the run is failed, staff are alerted once, the report shows the stage.
    storage.failing.add(`move:${d.key}`);
    expect(await runRetentionJob(db, storage, { policy, execute: true, executionEnabled: true, now })).toMatchObject({ documentsFailed: 1 });
    const [run] = (await t.client.query<{ ok: boolean; error: string }>("select ok, error from public.job_runs where job = 'retention' order by id desc limit 1")).rows;
    expect(run.ok).toBe(false);
    expect(run.error).toContain(`${d.id} at move`);
    expect(run.error).not.toMatch(/passport|\.pdf/);
    expect((await t.client.query("select 1 from public.email_deliveries where template = 'staff_job_failure' and payload ->> 'job' = 'retention'")).rows).toHaveLength(1);
    const [failedReport] = await listRetentionReports(db, staff, 1);
    expect(failedReport).toMatchObject({ mode: "execute", outcome: "partial_failure" });
    expect(failedReport.items).toEqual([expect.objectContaining({ documentId: d.id, outcome: "failed", stage: "move" })]);
  });
});

describe("reconciliation (staff, read-only)", () => {
  it("finds missing files, held documents without files, stuck and overdue deletions, misplaced and orphan files, and changes nothing", async () => {
    await clearDocuments();
    const storage = new MemoryStorage();
    const s = await shipment("DELIVERED");
    const fine = await doc("shipment", s.id, storage);
    const missing = await doc("shipment", s.id, storage);
    storage.files.delete(missing.key);
    const heldMissing = await doc("shipment", s.id, storage);
    storage.files.delete(heldMissing.key);
    await placeLegalHold(db, admin, { scope: "document", targetId: heldMissing.id, reason: "Evidence for a claim" });
    const stuck = await doc("shipment", s.id, storage);
    await asSystem(t.client, "update public.documents set deletion_state = 'pending', deletion_state_at = now() - interval '2 days', quarantine_key = 'quarantine/' || id where id = $1", [stuck.id]);
    const overdue = await doc("shipment", s.id, storage);
    storage.files.delete(overdue.key);
    storage.files.add(quarantineKeyFor(overdue.id));
    await asSystem(t.client, "update public.documents set deletion_state = 'quarantined', deletion_state_at = now() - interval '40 days', quarantine_key = 'quarantine/' || id, purge_after = now() - interval '3 days' where id = $1", [overdue.id]);
    const misplaced = await doc("shipment", s.id, storage);
    storage.files.delete(misplaced.key);
    storage.files.add(quarantineKeyFor(misplaced.id));
    storage.files.add(`${customer.customerId}/shipment/${randomUUID()}.pdf`);
    const before = storage.writes.length;

    await expect(reconcileDocuments(db, storage, customer)).rejects.toBeInstanceOf(AuthorizationError);
    const r = await reconcileDocuments(db, storage, staff);
    const ids = (list: { documentId: string }[]) => list.map((i) => i.documentId).sort();
    expect(r.documentsChecked).toBe(6);
    expect(ids(r.missingFiles)).toEqual([missing.id, heldMissing.id].sort());
    expect(ids(r.heldMissingFiles)).toEqual([heldMissing.id]);
    expect(ids(r.stuckPending)).toEqual([stuck.id]);
    expect(ids(r.overdueQuarantine)).toEqual([overdue.id]);
    expect(ids(r.misplaced)).toEqual([misplaced.id]);
    expect(r.orphanFilesTotal).toBe(1);
    expect(r.orphanFiles[0].area).toBe("documents");
    expect(ids([...r.missingFiles, ...r.misplaced])).not.toContain(fine.id);
    expect(JSON.stringify(r)).not.toMatch(/passport/);
    expect(storage.writes.length).toBe(before); // read-only
    expect(await exists(missing.id)).toBe(true);
  });
});

describe("legal holds shown on related records", () => {
  it("the quote page lists holds on the request, its documents and the shipment created from it; the shipment page the reverse; each once", async () => {
    const storage = new MemoryStorage();
    const s = await shipment("DELIVERED");
    const requestDoc = await doc("quote_request", s.requestId, storage);
    const onShipment = await placeLegalHold(db, admin, { scope: "shipment", targetId: s.id, reason: "Shipment dispute" });
    const onRequest = await placeLegalHold(db, admin, { scope: "quote_request", targetId: s.requestId, reason: "Quotation dispute" });
    const onDoc = await placeLegalHold(db, admin, { scope: "document", targetId: requestDoc.id, reason: "Invoice evidence" });
    const id = (r: typeof onShipment) => (r.ok ? r.data!.id : "");

    const quotePage = await listLegalHoldsForRecord(db, staff, { scope: "quote_request", id: s.requestId, documentIds: [requestDoc.id] });
    expect(quotePage.map((h) => [h.id, h.relation, h.relatedReference]).sort()).toEqual(
      [
        [id(onShipment), "related_shipment", s.reference],
        [id(onRequest), "this_record", null],
        [id(onDoc), "document", null],
      ].sort(),
    );
    const shipmentPage = await listLegalHoldsForRecord(db, staff, { scope: "shipment", id: s.id, documentIds: [] });
    expect(shipmentPage.map((h) => [h.id, h.relation, h.relatedReference]).sort()).toEqual(
      [
        [id(onShipment), "this_record", null],
        [id(onRequest), "related_request", s.requestRef],
      ].sort(),
    );
    // The hold on the shipment covers the request's document too.
    expect((await listRecordDocumentsForStaff(db, staff, "quote_request", s.requestId))[0].retention).toEqual({ kind: "held" });
    await expect(listLegalHoldsForRecord(db, customer, { scope: "shipment", id: s.id, documentIds: [] })).rejects.toBeInstanceOf(AuthorizationError);
  });
});
