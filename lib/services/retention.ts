import type { RetentionPolicy } from "@/config/retention";
import { withSystem } from "@/lib/db/context";
import type { Database, Tx } from "@/lib/db/types";
import { holdTargets, retentionState, type RetentionFacts, type RetentionState } from "@/lib/domain/retention";
import type { DocumentStorage } from "./documents";
import { runJob } from "./jobs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const RETENTION_LIST_LIMIT = 500;

/**
 * Reads what the retention rules need for the given documents (or all of them):
 * the governing shipment (its own, or the one created from its quote request),
 * the quote request, and the ACTIVE legal holds on any of them. Works with the
 * system connection (job) and with a staff session (staff screens; RLS lets
 * staff read all of these, and completed_at / closed_at are granted).
 */
export async function loadRetentionFacts(tx: Tx, documentIds?: string[]): Promise<{ facts: RetentionFacts[]; held: Set<string> }> {
  const documents = await tx.document.findMany({
    where: documentIds ? { id: { in: documentIds.filter((id) => UUID.test(id)) } } : {},
    select: { id: true, ownerType: true, ownerId: true },
    orderBy: { createdAt: "asc" },
  });
  const shipmentIds = documents.filter((d) => d.ownerType === "shipment").map((d) => d.ownerId);
  const requestIds = documents.filter((d) => d.ownerType === "quote_request").map((d) => d.ownerId);
  const shipmentSelect = { id: true, reference: true, status: true, completedAt: true, quote: { select: { quoteRequest: { select: { id: true, reference: true, status: true, closedAt: true } } } } } as const;
  const [ownShipments, requests, requestShipments] = await Promise.all([
    tx.shipment.findMany({ where: { id: { in: shipmentIds } }, select: shipmentSelect }),
    tx.quoteRequest.findMany({ where: { id: { in: requestIds } }, select: { id: true, reference: true, status: true, closedAt: true } }),
    tx.shipment.findMany({ where: { quote: { quoteRequestId: { in: requestIds } } }, select: shipmentSelect }),
  ]);
  const shipmentById = new Map(ownShipments.map((s) => [s.id, s]));
  const requestById = new Map(requests.map((r) => [r.id, r]));
  const shipmentByRequest = new Map(requestShipments.map((s) => [s.quote.quoteRequest.id, s]));
  const plain = (s: (typeof ownShipments)[number]) => ({ id: s.id, reference: s.reference, status: s.status, completedAt: s.completedAt });

  const facts: RetentionFacts[] = documents.map((d) => {
    if (d.ownerType === "shipment") {
      const s = shipmentById.get(d.ownerId);
      return { documentId: d.id, ownerType: d.ownerType, ownerId: d.ownerId, ownerExists: !!s, shipment: s ? plain(s) : null, request: s ? s.quote.quoteRequest : null };
    }
    const r = requestById.get(d.ownerId);
    const s = shipmentByRequest.get(d.ownerId);
    return { documentId: d.id, ownerType: d.ownerType, ownerId: d.ownerId, ownerExists: !!r, shipment: s ? plain(s) : null, request: r ?? null };
  });
  const targets = [...new Set(facts.flatMap(holdTargets))];
  const holds = targets.length ? await tx.legalHold.findMany({ where: { targetId: { in: targets }, releasedAt: null }, select: { targetId: true } }) : [];
  return { facts, held: new Set(holds.map((h) => h.targetId)) };
}

export interface RetentionListItem {
  documentId: string;
  /** The shipment (ML…) or quote request (QR…) reference. Never a file name. */
  reference: string | null;
  ownerType: "quote_request" | "shipment";
  deleteAfter: string;
}

export interface RetentionReport {
  mode: "dry-run" | "execute";
  counts: { active: number; retained: number; eligible: number; held: number; undecided: number };
  documentsEligible: number;
  documentsDeleted: number;
  documentsSkipped: number;
  documentsFailed: number;
  /** Eligible documents (dry run) or the ones processed (execute): ids and references only. */
  eligible: RetentionListItem[];
  /** Ids of documents whose deletion failed (execute), for the operator. */
  failedIds: string[];
}

export type RetentionRefusal = { refused: true; reason: "policy_not_approved" | "execution_disabled" };

const reference = (f: RetentionFacts) => f.shipment?.reference ?? f.request?.reference ?? null;

type DeleteOutcome = "deleted" | "skipped" | "failed";

/**
 * Deletes ONE document if, and only if, it is still eligible. In a single system
 * transaction: take the retention lock (shared with legal-hold placement and
 * release), lock the document row, re-check eligibility (status, date, holds),
 * remove the private file, then delete the row (the audit trigger records it,
 * without the file name). Any failure rolls the row back:
 * - file removal failed: the row and file are both kept; the next run retries;
 * - row deletion failed after the file was removed: the row is kept; the next run
 *   removes the (already absent) file without error and deletes the row.
 */
async function deleteIfStillEligible(db: Database, storage: DocumentStorage, documentId: string, now: Date, policy: RetentionPolicy): Promise<DeleteOutcome> {
  try {
    return await withSystem(db, null, async (tx) => {
      await tx.$executeRaw`select public.app_retention_lock()`;
      const rows = await tx.$queryRaw<{ storage_key: string }[]>`select storage_key from public.documents where id = ${documentId}::uuid for update`;
      if (!rows.length) return "skipped" as const; // already gone
      const { facts, held } = await loadRetentionFacts(tx, [documentId]);
      if (!facts.length || retentionState(facts[0], held, now, policy).kind !== "eligible") return "skipped" as const;
      await storage.remove(rows[0].storage_key);
      await tx.document.delete({ where: { id: documentId }, select: { id: true } });
      return "deleted" as const;
    });
  } catch (error) {
    console.error(`[retention] document ${documentId} not deleted`, error instanceof Error ? error.name : "unknown");
    return "failed";
  }
}

/**
 * Reports, and only when explicitly approved and enabled deletes, documents whose
 * retention has ended (rules in lib/domain/retention.ts). Missing dates, undecided
 * policies and legal holds never make a document eligible. Re-running after a
 * completed run deletes nothing more (idempotent).
 */
export async function runRetention(
  db: Database,
  storage: DocumentStorage,
  options: { policy: RetentionPolicy; execute: boolean; executionEnabled: boolean; now?: Date },
): Promise<RetentionReport | RetentionRefusal> {
  const now = options.now ?? new Date();
  if (options.execute && !options.policy.approved) return { refused: true, reason: "policy_not_approved" };
  if (options.execute && !options.executionEnabled) return { refused: true, reason: "execution_disabled" };

  const { facts, held } = await withSystem(db, null, (tx) => loadRetentionFacts(tx));
  const counts = { active: 0, retained: 0, eligible: 0, held: 0, undecided: 0 };
  const eligible: (RetentionListItem & { state: RetentionState })[] = [];
  for (const f of facts) {
    const state = retentionState(f, held, now, options.policy);
    counts[state.kind]++;
    if (state.kind === "eligible") eligible.push({ documentId: f.documentId, reference: reference(f), ownerType: f.ownerType, deleteAfter: state.deleteAfter.toISOString(), state });
  }
  const batch = eligible.slice(0, RETENTION_LIST_LIMIT);
  const report: RetentionReport = {
    mode: options.execute ? "execute" : "dry-run",
    counts,
    documentsEligible: eligible.length,
    documentsDeleted: 0,
    documentsSkipped: 0,
    documentsFailed: 0,
    eligible: batch.map((item) => ({ documentId: item.documentId, reference: item.reference, ownerType: item.ownerType, deleteAfter: item.deleteAfter })),
    failedIds: [],
  };
  if (!options.execute) return report;

  for (const item of batch) {
    const outcome = await deleteIfStillEligible(db, storage, item.documentId, now, options.policy);
    if (outcome === "deleted") report.documentsDeleted++;
    else if (outcome === "skipped") report.documentsSkipped++;
    else {
      report.documentsFailed++;
      report.failedIds.push(item.documentId);
    }
  }
  return report;
}

/** Retention state of each given document, for staff screens (staff session, RLS applies). */
export async function retentionStatesFor(tx: Tx, documentIds: string[], policy: RetentionPolicy, now: Date = new Date()): Promise<Map<string, RetentionState>> {
  if (!documentIds.length) return new Map();
  const { facts, held } = await loadRetentionFacts(tx, documentIds);
  return new Map(facts.map((f) => [f.documentId, retentionState(f, held, now, policy)]));
}

/** Raised inside the job when some deletions failed, so the run is recorded as failed and staff are alerted. */
export class RetentionPartialFailure extends Error {
  override name = "RetentionPartialFailure";
}

/**
 * The scheduled retention job (one job name, "retention", for both modes, so job
 * health watches it). Records the run in job_runs with counts only. A partial
 * failure marks the run failed, which queues the existing once-a-day staff alert
 * (staff_job_failure) and shows on the job-health panel; the report is still returned.
 */
export async function runRetentionJob(
  db: Database,
  storage: DocumentStorage,
  options: { policy: RetentionPolicy; execute: boolean; executionEnabled: boolean; now?: Date },
): Promise<RetentionReport | RetentionRefusal> {
  let result: RetentionReport | RetentionRefusal | undefined;
  try {
    await runJob(db, "retention", async () => {
      result = await runRetention(db, storage, options);
      if ("refused" in result) return { refused: result.reason };
      const summary = {
        mode: result.mode,
        counts: result.counts,
        eligible: result.documentsEligible,
        deleted: result.documentsDeleted,
        skipped: result.documentsSkipped,
        failed: result.documentsFailed,
        failedIds: result.failedIds.slice(0, 50),
      };
      if (result.documentsFailed > 0) {
        throw new RetentionPartialFailure(`${result.documentsFailed} document(s) not deleted, ${result.documentsDeleted} deleted; failed ids: ${result.failedIds.slice(0, 10).join(", ")}`);
      }
      return summary;
    });
  } catch (error) {
    if (error instanceof RetentionPartialFailure && result) return result;
    throw error;
  }
  return result!;
}
