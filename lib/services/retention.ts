import { retentionOperations as defaultOperations, type RetentionOperations, type RetentionPolicy } from "@/config/retention";
import { assertAdmin, type AppUser } from "@/lib/auth/types";
import { withSystem } from "@/lib/db/context";
import type { Database, Tx } from "@/lib/db/types";
import { holdTargets, retentionState, type RetentionBasis, type RetentionFacts, type RetentionState } from "@/lib/domain/retention";
import type { RetentionStorage } from "./documents";
import { runJob } from "./jobs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_MS = 86_400_000;
export const RETENTION_LIST_LIMIT = 500;

/** The private path a document's file is moved to while its deletion is in progress. */
export const quarantineKeyFor = (documentId: string) => `quarantine/${documentId}`;

export type DeletionState = "pending" | "quarantined";
export interface DocumentDeletion {
  state: DeletionState | null;
  purgeAfter: Date | null;
}

/**
 * Reads what the retention rules need for the given documents (or all of them):
 * the governing shipment (its own, or the one created from its quote request),
 * the quote request, the ACTIVE legal holds on any of them, and each document's
 * deletion state. Works with the system connection (job) and with a staff session
 * (staff screens; RLS lets staff read all of these, and the columns are granted).
 */
export async function loadRetentionFacts(tx: Tx, documentIds?: string[]): Promise<{ facts: RetentionFacts[]; held: Set<string>; deletion: Map<string, DocumentDeletion> }> {
  const documents = await tx.document.findMany({
    where: documentIds ? { id: { in: documentIds.filter((id) => UUID.test(id)) } } : {},
    select: { id: true, ownerType: true, ownerId: true, deletionState: true, purgeAfter: true },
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
  const deletion = new Map(documents.map((d) => [d.id, { state: d.deletionState, purgeAfter: d.purgeAfter }]));
  return { facts, held: new Set(holds.map((h) => h.targetId)), deletion };
}

export type RetentionAction = "quarantine" | "purge" | "restore";
export type RetentionItemOutcome = "planned" | "quarantined" | "purged" | "restored" | "skipped" | "failed" | "deferred";
export type RetentionFailureStage = "mark" | "check" | "move" | "record" | "remove" | "restore";

/** One document in a run report: ids, references and codes only, never a file name. */
export interface RetentionReportItem {
  documentId: string;
  /** The shipment (ML…) or quote request (QR…) reference. */
  reference: string | null;
  ownerType: "quote_request" | "shipment";
  /** The approved rule that dates the document (null when it is no longer eligible). */
  basis: RetentionBasis | null;
  deleteAfter: string | null;
  action: RetentionAction;
  outcome: RetentionItemOutcome;
  stage?: RetentionFailureStage;
  /** A short code: file_missing, both_present, not_due, no_longer_eligible, file_already_absent, original_present, state_changed, time_budget. */
  note?: string;
}

export interface RetentionCounts {
  active: number;
  retained: number;
  eligible: number;
  held: number;
  undecided: number;
  pending: number;
  quarantined: number;
}

export interface RetentionReport {
  mode: "dry-run" | "execute";
  counts: RetentionCounts;
  /** Ordinary documents whose retention has ended (to be quarantined). */
  documentsEligible: number;
  /** Quarantined documents whose grace period has ended (to be removed for good). */
  documentsDue: number;
  documentsQuarantined: number;
  documentsPurged: number;
  documentsRestored: number;
  documentsSkipped: number;
  documentsFailed: number;
  documentsDeferred: number;
  /** Up to RETENTION_LIST_LIMIT documents: planned actions (dry run) or outcomes (execution). */
  items: RetentionReportItem[];
  itemsTotal: number;
  /** Ids of documents whose processing failed (execution), for the operator. */
  failedIds: string[];
}

export type RetentionRefusal = { refused: true; reason: "policy_not_approved" | "execution_disabled" };

export interface RetentionRunOptions {
  policy: RetentionPolicy;
  execute: boolean;
  executionEnabled: boolean;
  now?: Date;
  operations?: RetentionOperations;
  /** Limits the run to these documents (tests and targeted operator runs). The schedule never sets it. */
  documentIds?: string[];
}

const referenceOf = (f: RetentionFacts) => f.shipment?.reference ?? f.request?.reference ?? null;

class StepFailure extends Error {
  constructor(
    readonly stage: RetentionFailureStage,
    readonly note?: string,
  ) {
    super(`${stage}${note ? `:${note}` : ""}`);
    this.name = "StepFailure";
  }
}

interface StepResult {
  outcome: Exclude<RetentionItemOutcome, "planned" | "deferred">;
  stage?: RetentionFailureStage;
  note?: string;
}

const lock = (tx: Tx) => tx.$executeRaw`select public.app_retention_lock()`;

async function lockedRow(tx: Tx, documentId: string) {
  const rows = await tx.$queryRaw<{ storage_key: string; deletion_state: DeletionState | null; purge_after: Date | null }[]>`
    select storage_key, deletion_state::text as deletion_state, purge_after from public.documents where id = ${documentId}::uuid for update`;
  return rows[0] ?? null;
}

async function currentState(tx: Tx, documentId: string, now: Date, policy: RetentionPolicy): Promise<RetentionState | null> {
  const { facts, held } = await loadRetentionFacts(tx, [documentId]);
  return facts.length ? retentionState(facts[0], held, now, policy) : null;
}

/** Where the document's file is now (both answers come from storage; any storage error throws). */
async function locate(storage: RetentionStorage, sourceKey: string, quarantineKey: string) {
  try {
    const [atSource, atQuarantine] = await Promise.all([storage.exists(sourceKey), storage.exists(quarantineKey)]);
    return { atSource, atQuarantine };
  } catch {
    throw new StepFailure("check");
  }
}

/**
 * Brings a pending or quarantined document back to an ordinary document. Runs inside a
 * transaction that holds the retention lock and the document row. The file is moved
 * back if it is in quarantine; if it is in neither place, or in both, nothing changes
 * and the failure is reported (reconciliation lists it).
 */
async function restoreWithin(tx: Tx, storage: RetentionStorage, documentId: string, sourceKey: string): Promise<StepResult> {
  const quarantineKey = quarantineKeyFor(documentId);
  const { atSource, atQuarantine } = await locate(storage, sourceKey, quarantineKey);
  if (atSource && atQuarantine) throw new StepFailure("restore", "both_present");
  if (!atSource && !atQuarantine) throw new StepFailure("restore", "file_missing");
  if (atQuarantine) {
    try {
      await storage.move(quarantineKey, sourceKey);
    } catch {
      throw new StepFailure("restore");
    }
  }
  await tx.$executeRaw`update public.documents set deletion_state = null, deletion_state_at = null, quarantine_key = null, purge_after = null where id = ${documentId}::uuid`;
  return { outcome: "restored", note: atQuarantine ? undefined : "original_present" };
}

function failed(documentId: string, error: unknown, fallback: RetentionFailureStage): StepResult {
  const stage = error instanceof StepFailure ? error.stage : fallback;
  const note = error instanceof StepFailure ? error.note : undefined;
  // Ids and codes only: never a file name or storage path.
  console.error(`[retention] document ${documentId} failed at ${stage}${note ? ` (${note})` : ""}`, error instanceof StepFailure ? "" : error instanceof Error ? error.name : "unknown");
  return { outcome: "failed", stage, note };
}

/**
 * Restores a pending or quarantined document (job: when it is no longer eligible, for
 * example because a legal hold was placed; admins: on request). Audited as an update
 * of the document by `actor` (null for the job).
 */
export async function restoreDocument(db: Database, storage: RetentionStorage, documentId: string, actor: string | null): Promise<StepResult> {
  try {
    return await withSystem(db, actor, async (tx) => {
      await lock(tx);
      const row = await lockedRow(tx, documentId);
      if (!row || !row.deletion_state) return { outcome: "skipped", note: "state_changed" } as StepResult;
      return restoreWithin(tx, storage, documentId, row.storage_key);
    });
  } catch (error) {
    return failed(documentId, error, "restore");
  }
}

/**
 * Step 1 and 2 for an eligible document:
 * 1. Mark it 'pending' in its own committed transaction, after re-checking eligibility and
 *    holds under the retention lock. From then on it is hidden from customers and cannot be
 *    downloaded, and nothing in storage has changed yet.
 * 2. Under the lock again, re-check, move the file to quarantine, record 'quarantined' with
 *    purge_after = now + grace period. If this transaction fails after the move, the document
 *    stays 'pending' with its file in quarantine: the next run (or a restore) finds the file
 *    there and carries on. A move never destroys data.
 */
async function quarantineDocument(db: Database, storage: RetentionStorage, documentId: string, now: Date, policy: RetentionPolicy, operations: RetentionOperations): Promise<StepResult> {
  let stage: RetentionFailureStage = "mark";
  try {
    const marked = await withSystem(db, null, async (tx) => {
      await lock(tx);
      const row = await lockedRow(tx, documentId);
      if (!row) return "gone" as const;
      if (row.deletion_state === "quarantined") return "already" as const;
      if ((await currentState(tx, documentId, now, policy))?.kind !== "eligible") return row.deletion_state === "pending" ? ("restore" as const) : ("not_eligible" as const);
      if (!row.deletion_state) {
        await tx.$executeRaw`update public.documents set deletion_state = 'pending', deletion_state_at = now(), quarantine_key = ${quarantineKeyFor(documentId)} where id = ${documentId}::uuid`;
      }
      return "pending" as const;
    });
    if (marked === "gone" || marked === "already") return { outcome: "skipped", note: "state_changed" };
    if (marked === "not_eligible") return { outcome: "skipped", note: "no_longer_eligible" };
    if (marked === "restore") return restoreDocument(db, storage, documentId, null);

    stage = "move";
    return await withSystem(db, null, async (tx) => {
      await lock(tx);
      const row = await lockedRow(tx, documentId);
      if (!row || row.deletion_state !== "pending") return { outcome: "skipped", note: "state_changed" } as StepResult;
      if ((await currentState(tx, documentId, now, policy))?.kind !== "eligible") return restoreWithin(tx, storage, documentId, row.storage_key);
      const quarantineKey = quarantineKeyFor(documentId);
      const { atSource, atQuarantine } = await locate(storage, row.storage_key, quarantineKey);
      if (atSource && atQuarantine) throw new StepFailure("move", "both_present");
      if (!atSource && !atQuarantine) throw new StepFailure("move", "file_missing");
      if (atSource) {
        try {
          await storage.move(row.storage_key, quarantineKey);
        } catch {
          throw new StepFailure("move");
        }
      }
      stage = "record";
      const purgeAfter = new Date(now.getTime() + operations.quarantineDays * DAY_MS);
      await tx.$executeRaw`update public.documents set deletion_state = 'quarantined', deletion_state_at = now(), purge_after = ${purgeAfter} where id = ${documentId}::uuid`;
      return { outcome: "quarantined" } as StepResult;
    });
  } catch (error) {
    return failed(documentId, error, stage);
  }
}

/**
 * Step 3, after the grace period: under the retention lock and with the row locked,
 * re-check eligibility and holds (a document that is no longer eligible is restored
 * instead), remove the quarantined file, confirm it is gone, then delete the record (the
 * audit trigger records it, file name redacted). If the transaction fails after the file
 * was removed, the record stays 'quarantined' (never an ordinary document) and the next
 * run, finding no file, deletes it.
 */
async function purgeDocument(db: Database, storage: RetentionStorage, documentId: string, now: Date, policy: RetentionPolicy): Promise<StepResult> {
  let stage: RetentionFailureStage = "check";
  try {
    return await withSystem(db, null, async (tx) => {
      await lock(tx);
      const row = await lockedRow(tx, documentId);
      if (!row || row.deletion_state !== "quarantined") return { outcome: "skipped", note: "state_changed" } as StepResult;
      if ((await currentState(tx, documentId, now, policy))?.kind !== "eligible") return restoreWithin(tx, storage, documentId, row.storage_key);
      if (!row.purge_after || row.purge_after.getTime() > now.getTime()) return { outcome: "skipped", note: "not_due" } as StepResult;
      const quarantineKey = quarantineKeyFor(documentId);
      const { atSource, atQuarantine } = await locate(storage, row.storage_key, quarantineKey);
      // The original is back (an earlier restore moved it but did not record it): finish the restore.
      if (atSource) return restoreWithin(tx, storage, documentId, row.storage_key);
      stage = "remove";
      if (atQuarantine) {
        await storage.remove(quarantineKey);
        if (await storage.exists(quarantineKey)) throw new StepFailure("remove", "still_present");
      }
      stage = "record";
      await tx.document.delete({ where: { id: documentId }, select: { id: true } });
      return { outcome: "purged", note: atQuarantine ? undefined : "file_already_absent" } as StepResult;
    });
  } catch (error) {
    return failed(documentId, error, stage);
  }
}

/**
 * Reports, and only when explicitly approved and enabled carries out, the retention
 * actions due: restore (no longer eligible), purge (quarantined and past its grace
 * period), quarantine (eligible). Missing dates, undecided policies and legal holds never
 * make a document eligible. Every step re-checks under the retention lock, so a run can be
 * repeated or interrupted at any point. A run stops starting new documents when its time
 * budget is spent (the rest are reported as deferred and picked up next time).
 */
export async function runRetention(db: Database, storage: RetentionStorage, options: RetentionRunOptions): Promise<RetentionReport | RetentionRefusal> {
  const now = options.now ?? new Date();
  const operations = options.operations ?? defaultOperations;
  const startedAt = Date.now();
  if (options.execute && !options.policy.approved) return { refused: true, reason: "policy_not_approved" };
  if (options.execute && !options.executionEnabled) return { refused: true, reason: "execution_disabled" };

  // Before relying on "file absent" anywhere: the bucket must exist, be private and answer.
  if (options.execute) await storage.verify();
  const { facts, held, deletion } = await withSystem(db, null, (tx) => loadRetentionFacts(tx, options.documentIds));
  const counts: RetentionCounts = { active: 0, retained: 0, eligible: 0, held: 0, undecided: 0, pending: 0, quarantined: 0 };
  const restores: RetentionReportItem[] = [];
  const purges: RetentionReportItem[] = [];
  const quarantines: RetentionReportItem[] = [];
  for (const f of facts) {
    const state = retentionState(f, held, now, options.policy);
    const del = deletion.get(f.documentId) ?? { state: null, purgeAfter: null };
    const base = {
      documentId: f.documentId,
      reference: referenceOf(f),
      ownerType: f.ownerType,
      basis: state.kind === "eligible" || state.kind === "retained" ? state.basis : null,
      deleteAfter: state.kind === "eligible" || state.kind === "retained" ? state.deleteAfter.toISOString() : null,
      outcome: "planned" as const,
    };
    if (del.state) {
      counts[del.state]++;
      if (state.kind !== "eligible") restores.push({ ...base, action: "restore", note: "no_longer_eligible" });
      else if (del.state === "pending") quarantines.push({ ...base, action: "quarantine" });
      else if (del.purgeAfter && del.purgeAfter.getTime() <= now.getTime()) purges.push({ ...base, action: "purge" });
      continue;
    }
    counts[state.kind]++;
    if (state.kind === "eligible") quarantines.push({ ...base, action: "quarantine" });
  }
  const all = [...restores, ...purges, ...quarantines];
  const batch = all.slice(0, RETENTION_LIST_LIMIT);
  const report: RetentionReport = {
    mode: options.execute ? "execute" : "dry-run",
    counts,
    documentsEligible: quarantines.length,
    documentsDue: purges.length,
    documentsQuarantined: 0,
    documentsPurged: 0,
    documentsRestored: 0,
    documentsSkipped: 0,
    documentsFailed: 0,
    documentsDeferred: 0,
    items: batch,
    itemsTotal: all.length,
    failedIds: [],
  };
  if (!options.execute) return report;

  for (const item of batch) {
    if (Date.now() - startedAt > operations.runBudgetMs) {
      Object.assign(item, { outcome: "deferred", note: "time_budget" });
      report.documentsDeferred++;
      continue;
    }
    const result =
      item.action === "restore"
        ? await restoreDocument(db, storage, item.documentId, null)
        : item.action === "purge"
          ? await purgeDocument(db, storage, item.documentId, now, options.policy)
          : await quarantineDocument(db, storage, item.documentId, now, options.policy, operations);
    Object.assign(item, { outcome: result.outcome, stage: result.stage, note: result.note ?? item.note });
    if (result.outcome === "quarantined") report.documentsQuarantined++;
    else if (result.outcome === "purged") report.documentsPurged++;
    else if (result.outcome === "restored") report.documentsRestored++;
    else if (result.outcome === "skipped") report.documentsSkipped++;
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

/** Admins only: brings a pending or quarantined document back (file moved back), audited as the admin. */
export async function restoreDocumentForAdmin(db: Database, storage: RetentionStorage, user: AppUser, documentId: string): Promise<{ ok: true } | { ok: false; code: "not_found" | "failed" }> {
  assertAdmin(user);
  if (!UUID.test(documentId)) return { ok: false, code: "not_found" };
  const result = await restoreDocument(db, storage, documentId, user.id);
  if (result.outcome === "restored") return { ok: true };
  return { ok: false, code: result.outcome === "skipped" ? "not_found" : "failed" };
}

/** Raised inside the job when some documents failed, so the run is recorded as failed and staff are alerted. */
export class RetentionPartialFailure extends Error {
  override name = "RetentionPartialFailure";
}

/** Saves a run report for staff (ids and references only) and prunes reports past their retention. */
async function saveReport(db: Database, result: RetentionReport | RetentionRefusal | null, outcome: "ok" | "partial_failure" | "refused" | "failed", mode: "dry-run" | "execute", operations: RetentionOperations) {
  const report = result && !("refused" in result) ? result : null;
  const counts = report
    ? {
        ...report.counts,
        eligible_now: report.documentsEligible,
        due: report.documentsDue,
        quarantined_now: report.documentsQuarantined,
        purged: report.documentsPurged,
        restored: report.documentsRestored,
        skipped: report.documentsSkipped,
        failed: report.documentsFailed,
        deferred: report.documentsDeferred,
      }
    : {};
  try {
    await withSystem(db, null, async (tx) => {
      await tx.retentionReport.create({
        data: {
          mode,
          outcome,
          refusal: result && "refused" in result ? result.reason : null,
          counts: JSON.parse(JSON.stringify(counts)),
          items: JSON.parse(JSON.stringify(report?.items ?? [])),
          itemsTotal: report?.itemsTotal ?? 0,
        },
        select: { id: true },
      });
      await tx.retentionReport.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - operations.reportRetentionDays * DAY_MS) } } });
    });
  } catch (error) {
    console.error("[retention] run report not saved", error instanceof Error ? error.name : "unknown");
  }
}

/**
 * The scheduled retention job (one job name, "retention", for both modes, so job
 * health watches it). Records the run in job_runs with counts only and saves a
 * staff-visible report (retention_reports). A partial failure marks the run failed,
 * which queues the existing once-a-day staff alert (staff_job_failure) and shows on
 * the job-health panel; the report is still returned.
 */
export async function runRetentionJob(db: Database, storage: RetentionStorage, options: RetentionRunOptions): Promise<RetentionReport | RetentionRefusal> {
  const operations = options.operations ?? defaultOperations;
  const mode = options.execute ? "execute" : "dry-run";
  let result: RetentionReport | RetentionRefusal | undefined;
  try {
    await runJob(db, "retention", async () => {
      result = await runRetention(db, storage, options);
      if ("refused" in result) {
        await saveReport(db, result, "refused", mode, operations);
        return { refused: result.reason };
      }
      const summary = {
        mode: result.mode,
        counts: result.counts,
        eligible: result.documentsEligible,
        due: result.documentsDue,
        quarantined: result.documentsQuarantined,
        purged: result.documentsPurged,
        restored: result.documentsRestored,
        skipped: result.documentsSkipped,
        failed: result.documentsFailed,
        deferred: result.documentsDeferred,
        failedIds: result.failedIds.slice(0, 50),
      };
      await saveReport(db, result, result.documentsFailed > 0 ? "partial_failure" : "ok", mode, operations);
      if (result.documentsFailed > 0) {
        const failures = result.items.filter((i) => i.outcome === "failed").slice(0, 10);
        throw new RetentionPartialFailure(
          `${result.documentsFailed} document(s) failed, ${result.documentsPurged} purged, ${result.documentsQuarantined} quarantined; ${failures.map((i) => `${i.documentId} at ${i.stage}${i.note ? ` (${i.note})` : ""}`).join(", ")}`,
        );
      }
      return summary;
    });
  } catch (error) {
    if (error instanceof RetentionPartialFailure && result) return result;
    if (!result) await saveReport(db, null, "failed", mode, operations);
    throw error;
  }
  return result!;
}
