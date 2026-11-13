import { randomUUID } from "node:crypto";
import { withSystem, withUser } from "@/lib/db/context";
import { domainErrorCode } from "@/lib/db/errors";
import type { Database } from "@/lib/db/types";
import { assertStaff, isStaff, type AppUser } from "@/lib/auth/types";
import { retentionPolicy } from "@/config/retention";
import type { RetentionState } from "@/lib/domain/retention";
import { retentionStatesFor } from "./retention";
import { MAX_DOCUMENT_BYTES, type DocumentMimeType, type DocumentOwnerType } from "@/lib/domain/enums";

/** Storage adapter (Supabase Storage in production, in-memory in tests). */
export interface DocumentStorage {
  upload(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  remove(key: string): Promise<void>;
  signedUrl(key: string, expiresInSeconds: number): Promise<string>;
}

/** The storage operations retention and reconciliation need. Every method throws when storage cannot answer. */
export interface RetentionStorage {
  /** No error when the file is already missing. */
  remove(key: string): Promise<void>;
  /** True or false; throws on any storage error (never guesses). */
  exists(key: string): Promise<boolean>;
  /** Fails if the source is missing or the destination exists. */
  move(from: string, to: string): Promise<void>;
  /** Every object key in the bucket (read-only). */
  listKeys(): Promise<string[]>;
  /**
   * Throws unless the bucket exists and answers. Needed because a listing of a missing
   * bucket is simply empty, which would make every file look absent.
   */
  verify(): Promise<void>;
}

/**
 * Identifies the real file type from its first bytes. The browser-declared MIME
 * type and file extension are ignored.
 */
export function sniffMime(bytes: Uint8Array): DocumentMimeType | null {
  const starts = (sig: number[]) => sig.every((b, i) => bytes[i] === b);
  if (starts([0x25, 0x50, 0x44, 0x46, 0x2d])) return "application/pdf"; // %PDF-
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  return null;
}

const EXTENSION: Record<DocumentMimeType, string> = { "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type UploadResult = { ok: true; id: string } | { ok: false; code: "too_large" | "type" | "not_found" | "generic" };

/** Safe display name: no path components or control characters, bounded length. */
export function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "document";
  const cleaned = base.replace(/[\u0000-\u001f<>:"|?*]/g, "").trim().slice(0, 120);
  return cleaned || "document";
}

export async function uploadDocument(
  db: Database,
  storage: DocumentStorage,
  user: AppUser,
  input: { ownerType: DocumentOwnerType; ownerId: string; fileName: string; bytes: Uint8Array },
): Promise<UploadResult> {
  if (input.bytes.byteLength === 0 || input.bytes.byteLength > MAX_DOCUMENT_BYTES) return { ok: false, code: "too_large" };
  const mime = sniffMime(input.bytes);
  if (!mime) return { ok: false, code: "type" };
  if (!UUID.test(input.ownerId)) return { ok: false, code: "not_found" };

  // Ownership check through RLS: the owner record must be visible to this user.
  const owner = await withUser(db, user.id, (tx) =>
    input.ownerType === "quote_request"
      ? tx.quoteRequest.findUnique({ where: { id: input.ownerId }, select: { customerId: true } })
      : tx.shipment.findUnique({ where: { id: input.ownerId }, select: { customerId: true } }),
  );
  if (!owner) return { ok: false, code: "not_found" };

  // Server-generated key: no user input reaches the storage path.
  const key = `${owner.customerId}/${input.ownerType}/${randomUUID()}.${EXTENSION[mime]}`;
  try {
    await storage.upload(key, input.bytes, mime);
  } catch {
    return { ok: false, code: "generic" };
  }
  try {
    const row = await withUser(db, user.id, (tx) =>
      tx.document.create({
        data: {
          ownerType: input.ownerType,
          ownerId: input.ownerId,
          // customer_id is overwritten by the trigger from the owner record.
          customerId: owner.customerId,
          storageKey: key,
          originalName: safeFileName(input.fileName),
          mime,
          sizeBytes: input.bytes.byteLength,
          uploadedBy: user.id,
        },
        select: { id: true },
      }),
    );
    if (!isStaff(user)) await queueStaffUploadAlert(db, user.id, row.id);
    return { ok: true, id: row.id };
  } catch (error) {
    // Never leave an orphaned private file behind.
    await storage.remove(key).catch(() => undefined);
    console.error("document metadata insert failed", domainErrorCode(error));
    return { ok: false, code: "generic" };
  }
}

/**
 * Stage 6: one staff alert per customer upload (outbox key per document, so a
 * repeat can never queue a second one). Uploads only happen while
 * ENABLE_DOCUMENT_UPLOADS is on, so the alert is behind the same switch. The
 * alert carries no file name or content (rendered from the document record:
 * reference, type and size only). It is queued right after the upload commits;
 * if queueing fails the document is kept and the failure is logged.
 */
async function queueStaffUploadAlert(db: Database, actor: string, documentId: string) {
  try {
    await withSystem(db, actor, (tx) =>
      tx.$executeRaw`select public.app_enqueue_email('staff_document_uploaded', 'staff', 'documents', ${documentId}, ${`staff_document_uploaded:${documentId}`}, null, 'en'::public.app_locale, '{}'::jsonb)`,
    );
  } catch (error) {
    // The document stays stored. The id lets staff find it (runbook: docs/runbooks/find-customer-uploads.md);
    // no file name, content or customer details are logged.
    console.error(`[documents] staff upload alert not queued for document ${documentId}`, domainErrorCode(error));
  }
}

export async function listDocuments(db: Database, user: AppUser) {
  return withUser(db, user.id, (tx) =>
    tx.document.findMany({
      // Documents being deleted under the retention policy are no longer offered.
      where: { deletionState: null },
      select: { id: true, ownerType: true, ownerId: true, originalName: true, mime: true, sizeBytes: true, createdAt: true },
      orderBy: { createdAt: "desc" },
      take: 200,
    }),
  );
}

export interface RecordDocument {
  id: string;
  originalName: string;
  mime: string;
  sizeBytes: number;
  createdAt: Date;
  /** Customer views: whether this customer uploaded it (otherwise the business did). */
  addedByYou?: boolean;
  /** Staff views: who uploaded it. */
  uploader?: { kind: "customer" | "staff"; name: string | null };
  /** Staff views: where the document stands in the retention policy (config/retention.ts). */
  retention?: RetentionState;
  /** Staff views: a retention deletion in progress (the file cannot be downloaded meanwhile). */
  deletion?: { state: "pending" | "quarantined"; purgeAfter: Date | null } | null;
}

const recordDocumentSelect = { id: true, originalName: true, mime: true, sizeBytes: true, createdAt: true } as const;

/** Uploader ids for documents the caller has ALREADY been shown through RLS (uploaded_by is not granted to API roles). */
async function uploadersOf(db: Database, actor: string, ids: string[]) {
  if (!ids.length) return new Map<string, string>();
  const rows = await withSystem(db, actor, (tx) => tx.document.findMany({ where: { id: { in: ids } }, select: { id: true, uploadedBy: true } }));
  return new Map(rows.map((r) => [r.id, r.uploadedBy]));
}

/**
 * Documents attached to one quote request or shipment, as the signed-in user may
 * see them: RLS returns a customer's own documents only (staff see all). A
 * foreign or malformed owner id simply returns an empty list.
 */
export async function listRecordDocuments(db: Database, user: AppUser, ownerType: DocumentOwnerType, ownerId: string): Promise<RecordDocument[]> {
  if (!UUID.test(ownerId)) return [];
  const docs = await withUser(db, user.id, (tx) =>
    tx.document.findMany({ where: { ownerType, ownerId, deletionState: null }, select: recordDocumentSelect, orderBy: { createdAt: "desc" }, take: 100 }),
  );
  const uploaders = await uploadersOf(db, user.id, docs.map((d) => d.id));
  return docs.map((d) => ({ ...d, addedByYou: uploaders.get(d.id) === user.id }));
}

/** Staff view of a record's documents, with who uploaded each one (customer, or the staff member's name). */
export async function listRecordDocumentsForStaff(db: Database, user: AppUser, ownerType: DocumentOwnerType, ownerId: string): Promise<RecordDocument[]> {
  assertStaff(user);
  if (!UUID.test(ownerId)) return [];
  const docs = await withUser(db, user.id, (tx) =>
    tx.document.findMany({
      where: { ownerType, ownerId },
      select: { ...recordDocumentSelect, deletionState: true, purgeAfter: true },
      orderBy: { createdAt: "desc" },
      take: 100,
    }),
  );
  const uploaders = await uploadersOf(db, user.id, docs.map((d) => d.id));
  const userIds = [...new Set(uploaders.values())];
  const [profiles, names] = userIds.length
    ? await withUser(db, user.id, (tx) =>
        Promise.all([
          tx.profile.findMany({ where: { id: { in: userIds } }, select: { id: true, role: true } }),
          tx.customer.findMany({ where: { userId: { in: userIds } }, select: { userId: true, name: true } }),
        ]),
      )
    : [[], []];
  const roleOf = new Map(profiles.map((p) => [p.id, p.role]));
  const nameOf = new Map(names.map((n) => [n.userId, n.name]));
  const retention = await withUser(db, user.id, (tx) => retentionStatesFor(tx, docs.map((d) => d.id), retentionPolicy));
  return docs.map(({ deletionState, purgeAfter, ...d }) => {
    const by = uploaders.get(d.id);
    const staffUpload = by ? roleOf.get(by) === "staff" || roleOf.get(by) === "admin" : false;
    return { ...d, deletion: deletionState ? { state: deletionState, purgeAfter } : null, uploader: { kind: staffUpload ? "staff" : "customer", name: staffUpload && by ? (nameOf.get(by) ?? null) : null }, retention: retention.get(d.id) };
  });
}

/**
 * Returns a short-lived signed URL only if RLS lets this user see the document.
 * The storage key is read with the privileged connection after that check,
 * because API roles are not granted the storage_key column.
 */
export async function documentDownloadUrl(db: Database, storage: DocumentStorage, user: AppUser, documentId: string): Promise<string | null> {
  if (!UUID.test(documentId)) return null;
  const visible = await withUser(db, user.id, (tx) => tx.document.findUnique({ where: { id: documentId }, select: { id: true, deletionState: true } }));
  // A document being deleted under the retention policy is not downloadable by anyone (its file may already be in quarantine).
  if (!visible || visible.deletionState) return null;
  const row = await withSystem(db, user.id, (tx) => tx.document.findUnique({ where: { id: documentId }, select: { storageKey: true } }));
  if (!row) return null;
  return storage.signedUrl(row.storageKey, 60);
}
