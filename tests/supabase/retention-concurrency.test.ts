import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createPrismaClient } from "@/lib/db/client";
import type { Database } from "@/lib/db/types";
import type { AppUser } from "@/lib/auth/types";
import type { DocumentStorage } from "@/lib/services/documents";
import { loadAppUser } from "@/lib/services/users";
import { respondToQuote, sendQuote, submitQuoteRequest, transitionQuoteRequest } from "@/lib/services/quote-requests";
import { createShipmentForRequest, updateShipment } from "@/lib/services/shipments";
import { placeLegalHold } from "@/lib/services/legal-holds";
import { runRetention, type RetentionReport } from "@/lib/services/retention";
import { addUtcYears } from "@/lib/domain/retention";
import { DATABASE_URL, createUser, sql } from "./env";

/*
 * Retention against the REAL local Supabase Postgres, with truly parallel
 * transactions (PGlite runs one at a time). A legal hold placed while the job
 * is deleting a shipment's documents must wait for the document in progress and
 * then stop every further deletion: no file may be removed once the hold exists.
 */
let db: Database;
let holdDb: Database;
let staff: AppUser;
let admin: AppUser;
let customer: AppUser;
const policy = { approved: true, deliveredShipmentYears: 7, closedQuoteRequestMonths: 12 };

beforeAll(async () => {
  db = createPrismaClient(DATABASE_URL, 4);
  holdDb = createPrismaClient(DATABASE_URL, 2);
  const s = await createUser("staff", "retention.staff");
  const a = await createUser("admin", "retention.admin");
  const c = await createUser("customer", "retention.customer");
  staff = (await loadAppUser(db, s.id, s.email))!;
  admin = (await loadAppUser(db, a.id, a.email))!;
  customer = (await loadAppUser(db, c.id, c.email))!;
});
afterAll(async () => {
  await db?.$disconnect();
  await holdDb?.$disconnect();
});

async function deliveredShipmentWithDocuments(count: number) {
  const r = await submitQuoteRequest(
    db,
    {
      service: "parcels",
      originCountry: "IE",
      destinationCountry: "CM",
      items: [{ description: "Parcel", quantity: "1" }],
      contact: { name: "Retention Concurrency", email: customer.email!, phone: "+353 89 123 4567" },
      locale: "en",
      idempotencyKey: randomUUID(),
      privacyAccepted: true,
      website: "",
    },
    { user: customer, clientId: `retention-${randomUUID()}` },
    { available: true },
  );
  if (!r.ok) throw new Error(r.code);
  await transitionQuoteRequest(db, staff, { requestId: r.requestId, to: "UNDER_REVIEW" });
  await sendQuote(db, staff, { requestId: r.requestId, amount: "5000", currency: "EUR", validUntil: new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10) });
  await respondToQuote(db, customer, r.reference, true);
  const created = await createShipmentForRequest(db, staff, r.requestId);
  if (!created.ok) throw new Error(created.code);
  const [{ id }] = await sql<{ id: string }>("select id from public.shipments where reference = $1", [created.data!.reference]);
  await updateShipment(db, staff, { shipmentId: id, status: "IN_TRANSIT", etaVisible: false });
  await updateShipment(db, staff, { shipmentId: id, status: "DELIVERED", etaVisible: false });
  const [{ completed_at }] = await sql<{ completed_at: Date }>("select completed_at from public.shipments where id = $1", [id]);
  const docs: string[] = [];
  for (let i = 0; i < count; i++) {
    const [row] = await sql<{ id: string }>(
      "insert into public.documents (owner_type, owner_id, customer_id, storage_key, original_name, mime, size_bytes, uploaded_by) values ('shipment', $1, $2, $3, 'c.pdf', 'application/pdf', 1, $4) returning id",
      [id, customer.customerId, `concurrency/${randomUUID()}.pdf`, customer.id],
    );
    docs.push(row.id);
  }
  return { id, docs, now: new Date(addUtcYears(completed_at, 7).getTime() + 1000) };
}

const remaining = async (ids: string[]) => (await sql<{ id: string }>("select id from public.documents where id = any($1::uuid[])", [ids])).map((r) => r.id);

describe("legal holds and deletion running at the same time (real Postgres)", () => {
  it("a hold placed during a deletion run waits for the document in progress, then no further file is removed", async () => {
    const target = await deliveredShipmentWithDocuments(4);
    const removals: { key: string; startedAt: number }[] = [];
    let firstRemovalStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => (firstRemovalStarted = resolve));
    const storage: DocumentStorage = {
      upload: async () => undefined,
      signedUrl: async () => "",
      remove: async (key) => {
        removals.push({ key, startedAt: Date.now() });
        if (removals.length === 1) {
          firstRemovalStarted();
          await new Promise((r) => setTimeout(r, 800)); // a slow storage call while the first document's transaction holds the lock
        }
      },
    };
    const run = runRetention(db, storage, { policy, execute: true, executionEnabled: true, now: target.now }) as Promise<RetentionReport>;
    await firstStarted;
    const holdStart = Date.now();
    const hold = await placeLegalHold(holdDb, admin, { scope: "shipment", targetId: target.id, reason: "Concurrency check: dispute opened" });
    const holdPlacedAt = Date.now();
    const report = await run;

    expect(hold.ok).toBe(true);
    // The hold waited for the document whose deletion was in progress (the retention lock).
    expect(holdPlacedAt - holdStart).toBeGreaterThanOrEqual(500);
    // Nothing was removed after the hold existed; the in-progress document is the only possible deletion before it.
    expect(removals.filter((r) => r.startedAt > holdPlacedAt)).toEqual([]);
    expect(report.documentsDeleted).toBeGreaterThanOrEqual(1);
    expect(report.documentsDeleted + report.documentsSkipped).toBe(4);
    expect(report.documentsFailed).toBe(0);
    expect((await remaining(target.docs)).length).toBe(4 - report.documentsDeleted);
    // And a later run deletes nothing while the hold lasts.
    const later = (await runRetention(db, storage, { policy, execute: true, executionEnabled: true, now: target.now })) as RetentionReport;
    expect((await remaining(target.docs)).length).toBe(4 - report.documentsDeleted);
    expect(later.documentsDeleted).toBe(0);
  });

  it("parallel runs never delete the same document twice or fail on each other", async () => {
    const target = await deliveredShipmentWithDocuments(5);
    const removed: string[] = [];
    const storage: DocumentStorage = { upload: async () => undefined, signedUrl: async () => "", remove: async (key) => void removed.push(key) };
    const reports = (await Promise.all([1, 2, 3].map(() => runRetention(db, storage, { policy, execute: true, executionEnabled: true, now: target.now })))) as RetentionReport[];
    expect(await remaining(target.docs)).toEqual([]);
    expect(reports.reduce((n, r) => n + r.documentsFailed, 0)).toBe(0);
    // Each document's file was removed once, by whichever run held its lock first.
    expect(removed.length).toBe(5);
    expect(new Set(removed).size).toBe(5);
    expect(reports.reduce((n, r) => n + r.documentsDeleted, 0)).toBe(5);
  });
});
