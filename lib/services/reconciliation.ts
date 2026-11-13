import { retentionOperations as defaultOperations, type RetentionOperations } from "@/config/retention";
import { assertStaff, type AppUser } from "@/lib/auth/types";
import { withSystem, withUser } from "@/lib/db/context";
import type { Database } from "@/lib/db/types";
import { holdTargets } from "@/lib/domain/retention";
import type { RetentionStorage } from "./documents";
import { loadRetentionFacts, quarantineKeyFor } from "./retention";

const HOUR_MS = 3_600_000;
const ORPHAN_LIST_LIMIT = 200;

export interface ReconciliationItem {
  documentId: string;
  /** Shipment (ML…) or quote request (QR…) reference; never a file name. */
  reference: string | null;
  ownerType: "quote_request" | "shipment";
  state: "active" | "pending" | "quarantined";
  /** When the deletion state was set (pending, quarantined) or the purge date (overdue). */
  since: string | null;
  held: boolean;
}

export interface ReconciliationReport {
  checkedAt: string;
  documentsChecked: number;
  storageObjects: number;
  /** Records whose file is in neither its place nor quarantine. */
  missingFiles: ReconciliationItem[];
  /** The subset of missingFiles covered by an active legal hold (report to an administrator). */
  heldMissingFiles: ReconciliationItem[];
  /** Still 'pending' after RetentionOperations.stuckPendingHours (an interrupted run). */
  stuckPending: ReconciliationItem[];
  /** Quarantined past purge_after by more than a day (execution not running). */
  overdueQuarantine: ReconciliationItem[];
  /** Pending or quarantined although a legal hold now covers them (the next execution restores them; an admin can restore now). */
  heldInDeletion: ReconciliationItem[];
  /** The file is in both places, or in the wrong place for the record's state. */
  misplaced: ReconciliationItem[];
  /** Stored objects no record refers to: server-generated paths (customer id / record type / random id), never a file name. */
  orphanFiles: { key: string; area: "documents" | "quarantine" | "other" }[];
  orphanFilesTotal: number;
}

const DOCUMENT_PATH = /^[0-9a-f-]{36}\/(shipment|quote_request)\/[0-9a-f-]{36}\.(pdf|jpg|png)$/i;

/**
 * Staff only, read-only: compares the document records with the files in the private
 * bucket. Nothing is changed, moved or deleted, whatever it finds; each finding has a
 * manual procedure in docs/DOCUMENT-RETENTION.md.
 */
export async function reconcileDocuments(db: Database, storage: RetentionStorage, user: AppUser, now = new Date(), operations: RetentionOperations = defaultOperations): Promise<ReconciliationReport> {
  assertStaff(user);
  await storage.verify(); // an empty listing of a missing bucket would report every file as missing
  const keys = new Set(await storage.listKeys());
  const { docs, facts, held } = await withSystem(db, user.id, async (tx) => {
    const docs = await tx.document.findMany({ select: { id: true, storageKey: true, deletionState: true, deletionStateAt: true, purgeAfter: true }, orderBy: { createdAt: "asc" } });
    const { facts, held } = await loadRetentionFacts(tx);
    return { docs, facts, held };
  });
  const factOf = new Map(facts.map((f) => [f.documentId, f]));
  const report: ReconciliationReport = {
    checkedAt: now.toISOString(),
    documentsChecked: docs.length,
    storageObjects: keys.size,
    missingFiles: [],
    heldMissingFiles: [],
    stuckPending: [],
    overdueQuarantine: [],
    heldInDeletion: [],
    misplaced: [],
    orphanFiles: [],
    orphanFilesTotal: 0,
  };
  const referenced = new Set<string>();
  for (const d of docs) {
    const f = factOf.get(d.id);
    const quarantineKey = quarantineKeyFor(d.id);
    referenced.add(d.storageKey);
    referenced.add(quarantineKey);
    const isHeld = f ? holdTargets(f).some((id) => held.has(id)) : false;
    const state = d.deletionState ?? "active";
    const item = (since: Date | null): ReconciliationItem => ({
      documentId: d.id,
      reference: f ? (f.shipment?.reference ?? f.request?.reference ?? null) : null,
      ownerType: f?.ownerType ?? "shipment",
      state,
      since: since ? since.toISOString() : null,
      held: isHeld,
    });
    const atSource = keys.has(d.storageKey);
    const atQuarantine = keys.has(quarantineKey);
    if (!atSource && !atQuarantine) {
      report.missingFiles.push(item(d.deletionStateAt));
      if (isHeld) report.heldMissingFiles.push(item(d.deletionStateAt));
    } else if ((atSource && atQuarantine) || (state === "active" && !atSource) || (state === "quarantined" && !atQuarantine)) {
      report.misplaced.push(item(d.deletionStateAt));
    }
    if (state === "pending" && d.deletionStateAt && now.getTime() - d.deletionStateAt.getTime() > operations.stuckPendingHours * HOUR_MS) report.stuckPending.push(item(d.deletionStateAt));
    if (state === "quarantined" && d.purgeAfter && now.getTime() - d.purgeAfter.getTime() > 24 * HOUR_MS) report.overdueQuarantine.push(item(d.purgeAfter));
    if (state !== "active" && isHeld) report.heldInDeletion.push(item(d.deletionStateAt));
  }
  for (const key of [...keys].sort()) {
    if (referenced.has(key)) continue;
    report.orphanFilesTotal++;
    if (report.orphanFiles.length < ORPHAN_LIST_LIMIT) {
      report.orphanFiles.push({ key, area: key.startsWith("quarantine/") ? "quarantine" : DOCUMENT_PATH.test(key) ? "documents" : "other" });
    }
  }
  return report;
}

/** Recent run reports for the staff page (staff session; RLS lets staff read them). */
export async function listRetentionReports(db: Database, user: AppUser, take = 30) {
  assertStaff(user);
  return withUser(db, user.id, (tx) =>
    tx.retentionReport.findMany({ orderBy: { createdAt: "desc" }, take, select: { id: true, createdAt: true, mode: true, outcome: true, refusal: true, counts: true, items: true, itemsTotal: true } }),
  );
}
