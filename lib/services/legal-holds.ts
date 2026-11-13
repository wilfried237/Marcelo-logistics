import { z } from "zod";
import { withUser } from "@/lib/db/context";
import { domainErrorCode } from "@/lib/db/errors";
import type { Database } from "@/lib/db/types";
import { assertAdmin, assertStaff, type AppUser } from "@/lib/auth/types";
import type { StaffActionResult } from "./quote-requests";

/**
 * Legal holds (retention). A hold suspends the scheduled deletion of every
 * document it covers until it is released. Only admins place or release holds,
 * through the database functions admin_place_legal_hold / admin_release_legal_hold
 * (which check the role again, take the retention lock and are audited with the
 * admin, the time and the reason). Holds are append-only: a release is recorded
 * on the hold, never deleted. Staff can read holds; customers cannot.
 */

export const LEGAL_HOLD_SCOPES = ["shipment", "quote_request", "document"] as const;
export type LegalHoldScope = (typeof LEGAL_HOLD_SCOPES)[number];

const reasonSchema = z.string().trim().min(3, "invalid").max(500, "invalid");
const placeSchema = z.object({ scope: z.enum(LEGAL_HOLD_SCOPES), targetId: z.uuid(), reason: reasonSchema });
const releaseSchema = z.object({ holdId: z.uuid(), reason: reasonSchema });

export async function placeLegalHold(db: Database, user: AppUser, raw: unknown): Promise<StaffActionResult<{ id: string }>> {
  assertAdmin(user);
  const parsed = placeSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, code: "invalid" };
  const { scope, targetId, reason } = parsed.data;
  try {
    const rows = await withUser(db, user.id, (tx) =>
      tx.$queryRaw<{ id: string }[]>`select public.admin_place_legal_hold(${scope}::public.legal_hold_scope, ${targetId}::uuid, ${reason}) as id`,
    );
    return { ok: true, data: { id: rows[0].id } };
  } catch (error) {
    return { ok: false, code: domainErrorCode(error) };
  }
}

export async function releaseLegalHold(db: Database, user: AppUser, raw: unknown): Promise<StaffActionResult> {
  assertAdmin(user);
  const parsed = releaseSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, code: "invalid" };
  try {
    await withUser(db, user.id, (tx) => tx.$executeRaw`select public.admin_release_legal_hold(${parsed.data.holdId}::uuid, ${parsed.data.reason})`);
    return { ok: true };
  } catch (error) {
    return { ok: false, code: domainErrorCode(error) };
  }
}

export interface LegalHoldView {
  id: string;
  scope: LegalHoldScope;
  targetId: string;
  reason: string;
  placedAt: Date;
  placedBy: string | null;
  releasedAt: Date | null;
  releasedBy: string | null;
  releaseReason: string | null;
}

/** Holds (active and released, newest first) on any of the given records. Staff only (RLS too). */
export async function listLegalHolds(db: Database, user: AppUser, targetIds: string[]): Promise<LegalHoldView[]> {
  assertStaff(user);
  const ids = targetIds.filter((id) => z.uuid().safeParse(id).success);
  if (!ids.length) return [];
  return withUser(db, user.id, async (tx) => {
    const holds = await tx.legalHold.findMany({
      where: { targetId: { in: ids } },
      select: { id: true, scope: true, targetId: true, reason: true, placedAt: true, placedBy: true, releasedAt: true, releasedBy: true, releaseReason: true },
      orderBy: { placedAt: "desc" },
      take: 100,
    });
    const people = [...new Set(holds.flatMap((h) => [h.placedBy, h.releasedBy]).filter((x): x is string => !!x))];
    const names = people.length ? await tx.customer.findMany({ where: { userId: { in: people } }, select: { userId: true, name: true } }) : [];
    const nameOf = new Map(names.map((n) => [n.userId, n.name]));
    return holds.map((h) => ({ ...h, placedBy: nameOf.get(h.placedBy) ?? null, releasedBy: h.releasedBy ? (nameOf.get(h.releasedBy) ?? null) : null }));
  });
}

/** How a hold listed on a record's page relates to that record. */
export type LegalHoldRelation = "this_record" | "related_request" | "related_shipment" | "document";

export interface RecordLegalHold extends LegalHoldView {
  relation: LegalHoldRelation;
  /** Reference of the related shipment or quote request (relation related_*). */
  relatedReference: string | null;
}

/**
 * Every hold that affects the documents shown on a quote request or shipment page,
 * each once, labelled with what it applies to:
 * - quote request page: holds on the request, on its documents, and on the shipment
 *   created from it (that hold also covers the request's documents);
 * - shipment page: holds on the shipment, on its documents, and on the quote request
 *   it came from (that hold also covers the shipment's documents).
 * Staff only (RLS too).
 */
export async function listLegalHoldsForRecord(
  db: Database,
  user: AppUser,
  record: { scope: "quote_request" | "shipment"; id: string; documentIds: string[] },
): Promise<RecordLegalHold[]> {
  assertStaff(user);
  if (!z.uuid().safeParse(record.id).success) return [];
  const related = await withUser(db, user.id, async (tx) => {
    if (record.scope === "quote_request") {
      const s = await tx.shipment.findFirst({ where: { quote: { quoteRequestId: record.id } }, select: { id: true, reference: true } });
      return s ? { id: s.id, reference: s.reference, relation: "related_shipment" as const } : null;
    }
    const s = await tx.shipment.findUnique({ where: { id: record.id }, select: { quote: { select: { quoteRequest: { select: { id: true, reference: true } } } } } });
    const r = s?.quote.quoteRequest;
    return r ? { id: r.id, reference: r.reference, relation: "related_request" as const } : null;
  });
  const holds = await listLegalHolds(db, user, [...new Set([record.id, ...(related ? [related.id] : []), ...record.documentIds])]);
  return holds.map((h) => {
    if (h.targetId === record.id) return { ...h, relation: "this_record", relatedReference: null };
    if (related && h.targetId === related.id) return { ...h, relation: related.relation, relatedReference: related.reference };
    return { ...h, relation: "document", relatedReference: null };
  });
}
