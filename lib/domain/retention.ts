import type { RetentionPolicy } from "@/config/retention";

/**
 * Document retention rules (pure, so every case is unit-tested). The facts come
 * from the database (lib/services/retention.ts); dates are set by triggers there.
 */

export const CLOSED_QUOTE_STATUSES = ["EXPIRED", "DECLINED", "CANCELLED"] as const;

export interface RetentionFacts {
  documentId: string;
  ownerType: "quote_request" | "shipment";
  ownerId: string;
  /** False when the record the document is attached to no longer exists. */
  ownerExists: boolean;
  /** The shipment that governs the document: its own, or the one created from its quote request. */
  shipment: { id: string; reference: string; status: string; completedAt: Date | null } | null;
  /** The quote request: the document's own, or the one the governing shipment came from. */
  request: { id: string; reference: string; status: string; closedAt: Date | null } | null;
}

export type UndecidedReason = "cancelled_shipment" | "unlinked" | "missing_date" | "policy_not_set";

/** Which approved rule dates the document: completion of a delivered shipment, or closure of a quote request. */
export type RetentionBasis = "delivered_shipment" | "closed_quote_request";

export type RetentionState =
  | { kind: "held" }
  | { kind: "active" }
  | { kind: "retained"; deleteAfter: Date; basis: RetentionBasis }
  | { kind: "eligible"; deleteAfter: Date; basis: RetentionBasis }
  | { kind: "undecided"; reason: UndecidedReason };

/** Calendar arithmetic in UTC. 29 February plus whole years falls on 1 March. */
export function addUtcYears(date: Date, years: number): Date {
  const d = new Date(date.getTime());
  d.setUTCFullYear(d.getUTCFullYear() + years);
  return d;
}

export function addUtcMonths(date: Date, months: number): Date {
  const d = new Date(date.getTime());
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d;
}

/** Record ids whose legal hold would cover this document. */
export function holdTargets(facts: RetentionFacts): string[] {
  return [...new Set([facts.documentId, facts.ownerId, facts.shipment?.id, facts.request?.id].filter((x): x is string => !!x))];
}

/**
 * The retention state of one document. Order matters: a legal hold wins over
 * everything; a missing date or an undecided policy never makes a document eligible.
 */
export function retentionState(facts: RetentionFacts, heldTargets: ReadonlySet<string>, now: Date, policy: RetentionPolicy): RetentionState {
  if (holdTargets(facts).some((id) => heldTargets.has(id))) return { kind: "held" };
  if (!facts.ownerExists) return { kind: "undecided", reason: "unlinked" };

  const dated = (deleteAfter: Date, basis: RetentionBasis): RetentionState =>
    now.getTime() >= deleteAfter.getTime() ? { kind: "eligible", deleteAfter, basis } : { kind: "retained", deleteAfter, basis };

  if (facts.shipment) {
    const { status, completedAt } = facts.shipment;
    if (status === "CANCELLED") return { kind: "undecided", reason: "cancelled_shipment" };
    if (status !== "DELIVERED") return { kind: "active" };
    if (!completedAt) return { kind: "undecided", reason: "missing_date" };
    if (policy.deliveredShipmentYears === null) return { kind: "undecided", reason: "policy_not_set" };
    return dated(addUtcYears(completedAt, policy.deliveredShipmentYears), "delivered_shipment");
  }
  if (facts.request) {
    const { status, closedAt } = facts.request;
    if (!(CLOSED_QUOTE_STATUSES as readonly string[]).includes(status)) return { kind: "active" };
    if (!closedAt) return { kind: "undecided", reason: "missing_date" };
    if (policy.closedQuoteRequestMonths === null) return { kind: "undecided", reason: "policy_not_set" };
    return dated(addUtcMonths(closedAt, policy.closedQuoteRequestMonths), "closed_quote_request");
  }
  return { kind: "undecided", reason: "unlinked" };
}
