import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/db/types";
import type { AppUser } from "@/lib/auth/types";
import { loadAppUser } from "@/lib/services/users";
import { respondToQuote, sendQuote, submitQuoteRequest, transitionQuoteRequest } from "@/lib/services/quote-requests";
import { createShipmentForRequest, updateShipment } from "@/lib/services/shipments";
import { addUtcYears } from "@/lib/domain/retention";
import { createDocumentStorage } from "@/lib/storage/document-storage";
import { SUPABASE_URL, adminClient, createUser, sql } from "./env";

/*
 * Shared set-up for retention tests on the REAL local Supabase stack (database and
 * the private Storage bucket). Every run is limited to the documents a test creates
 * (runRetention's documentIds), so nothing else in the local database is touched.
 */
export const BUCKET = "customer-documents";
export const storage = createDocumentStorage(adminClient, BUCKET);
/** Same bucket, invalid credentials: every call fails like a storage outage. */
export const brokenStorage = createDocumentStorage(() => createClient(SUPABASE_URL, "not-a-valid-key", { auth: { persistSession: false, autoRefreshToken: false } }), BUCKET);
export const policy = { approved: true, deliveredShipmentYears: 7, closedQuoteRequestMonths: 12 };
export const DAY = 86_400_000;
export const pdf = () => new Uint8Array(Buffer.from("%PDF-1.7\nretention test\n"));

export async function retentionUsers(db: Database) {
  const s = await createUser("staff", "retention.staff");
  const a = await createUser("admin", "retention.admin");
  const c = await createUser("customer", "retention.customer");
  return {
    staff: (await loadAppUser(db, s.id, s.email))!,
    admin: (await loadAppUser(db, a.id, a.email))!,
    customer: (await loadAppUser(db, c.id, c.email))!,
  };
}

/** A delivered shipment with `count` documents whose files are really stored. `now` is just past the 7-year period. */
export async function deliveredShipmentWithFiles(db: Database, users: { staff: AppUser; customer: AppUser }, count: number) {
  const { staff, customer } = users;
  const r = await submitQuoteRequest(
    db,
    {
      service: "parcels",
      originCountry: "IE",
      destinationCountry: "CM",
      items: [{ description: "Parcel", quantity: "1" }],
      contact: { name: "Retention Storage", email: customer.email!, phone: "+353 89 123 4567" },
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
  await sendQuote(db, staff, { requestId: r.requestId, amount: "5000", currency: "EUR", validUntil: new Date(Date.now() + 7 * DAY).toISOString().slice(0, 10) });
  await respondToQuote(db, customer, r.reference, true);
  const created = await createShipmentForRequest(db, staff, r.requestId);
  if (!created.ok) throw new Error(created.code);
  const [{ id }] = await sql<{ id: string }>("select id from public.shipments where reference = $1", [created.data!.reference]);
  await updateShipment(db, staff, { shipmentId: id, status: "IN_TRANSIT", etaVisible: false });
  await updateShipment(db, staff, { shipmentId: id, status: "DELIVERED", etaVisible: false });
  const [{ completed_at }] = await sql<{ completed_at: Date }>("select completed_at from public.shipments where id = $1", [id]);
  const docs: { id: string; key: string }[] = [];
  for (let i = 0; i < count; i++) {
    const key = `${customer.customerId}/shipment/${randomUUID()}.pdf`;
    await storage.upload(key, pdf(), "application/pdf");
    const [row] = await sql<{ id: string }>(
      "insert into public.documents (owner_type, owner_id, customer_id, storage_key, original_name, mime, size_bytes, uploaded_by) values ('shipment', $1, $2, $3, 'retention-test.pdf', 'application/pdf', 24, $4) returning id",
      [id, customer.customerId, key, customer.id],
    );
    docs.push({ id: row.id, key });
  }
  return { id, reference: created.data!.reference, docs, now: new Date(addUtcYears(completed_at, 7).getTime() + 1000) };
}

export const deletionState = async (id: string) => {
  const rows = await sql<{ deletion_state: string | null }>("select deletion_state::text as deletion_state from public.documents where id = $1", [id]);
  return rows.length ? rows[0].deletion_state : "gone";
};
