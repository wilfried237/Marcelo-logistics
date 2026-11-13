import { describe, expect, it } from "vitest";
import { addUtcMonths, addUtcYears, holdTargets, retentionState, type RetentionFacts } from "@/lib/domain/retention";
import { retentionPolicy } from "@/config/retention";

const policy = { approved: true, deliveredShipmentYears: 7, closedQuoteRequestMonths: 12 };
const completed = new Date("2026-03-15T10:00:00Z");
const base = (over: Partial<RetentionFacts> = {}): RetentionFacts => ({
  documentId: "d1",
  ownerType: "shipment",
  ownerId: "s1",
  ownerExists: true,
  shipment: { id: "s1", reference: "MLAAAAAAAAAA", status: "DELIVERED", completedAt: completed },
  request: { id: "r1", reference: "QRAAAAAA", status: "ACCEPTED", closedAt: null },
  ...over,
});
const none = new Set<string>();

describe("retention dates", () => {
  it("adds calendar years and months in UTC", () => {
    expect(addUtcYears(completed, 7).toISOString()).toBe("2033-03-15T10:00:00.000Z");
    expect(addUtcYears(new Date("2028-02-29T00:00:00Z"), 7).toISOString()).toBe("2035-03-01T00:00:00.000Z"); // documented
    expect(addUtcMonths(new Date("2026-01-31T12:00:00Z"), 12).toISOString()).toBe("2027-01-31T12:00:00.000Z");
    expect(addUtcMonths(new Date("2026-08-31T12:00:00Z"), 6).toISOString()).toBe("2027-02-28T12:00:00.000Z");
  });
});

describe("retention state of a document", () => {
  it("delivered shipment: retained until completion + 7 years, then eligible (to the second)", () => {
    const deleteAfter = new Date("2033-03-15T10:00:00Z");
    expect(retentionState(base(), none, new Date(deleteAfter.getTime() - 1), policy)).toEqual({ kind: "retained", deleteAfter, basis: "delivered_shipment" });
    expect(retentionState(base(), none, deleteAfter, policy)).toEqual({ kind: "eligible", deleteAfter, basis: "delivered_shipment" });
  });

  it("closed quote request without a shipment: 12 months after closure, for each closed status", () => {
    for (const status of ["EXPIRED", "DECLINED", "CANCELLED"]) {
      const facts = base({ ownerType: "quote_request", ownerId: "r1", shipment: null, request: { id: "r1", reference: "QRAAAAAA", status, closedAt: completed } });
      expect(retentionState(facts, none, new Date("2027-03-15T10:00:00Z"), policy), status).toEqual({ kind: "eligible", deleteAfter: new Date("2027-03-15T10:00:00Z"), basis: "closed_quote_request" });
    }
  });

  it("active shipments and open requests are never eligible", () => {
    const far = new Date("2200-01-01T00:00:00Z");
    for (const status of ["BOOKED", "IN_TRANSIT", "AT_DESTINATION", "ON_HOLD"]) {
      expect(retentionState(base({ shipment: { id: "s1", reference: "ML", status, completedAt: null } }), none, far, policy), status).toEqual({ kind: "active" });
    }
    for (const status of ["SUBMITTED", "UNDER_REVIEW", "AWAITING_CUSTOMER", "QUOTED", "ACCEPTED"]) {
      const facts = base({ ownerType: "quote_request", shipment: null, request: { id: "r1", reference: "QR", status, closedAt: null } });
      expect(retentionState(facts, none, far, policy), status).toEqual({ kind: "active" });
    }
  });

  it("open decisions and missing dates are never eligible", () => {
    const far = new Date("2200-01-01T00:00:00Z");
    expect(retentionState(base({ shipment: { id: "s1", reference: "ML", status: "CANCELLED", completedAt: null } }), none, far, policy)).toEqual({ kind: "undecided", reason: "cancelled_shipment" });
    expect(retentionState(base({ ownerExists: false, shipment: null, request: null }), none, far, policy)).toEqual({ kind: "undecided", reason: "unlinked" });
    expect(retentionState(base({ shipment: { id: "s1", reference: "ML", status: "DELIVERED", completedAt: null } }), none, far, policy)).toEqual({ kind: "undecided", reason: "missing_date" });
    expect(retentionState(base({ ownerType: "quote_request", shipment: null, request: { id: "r1", reference: "QR", status: "EXPIRED", closedAt: null } }), none, far, policy)).toEqual({ kind: "undecided", reason: "missing_date" });
    expect(retentionState(base(), none, far, { ...policy, deliveredShipmentYears: null })).toEqual({ kind: "undecided", reason: "policy_not_set" });
  });

  it("a request that became a shipment follows the shipment, not the request", () => {
    const facts = base({ ownerType: "quote_request", ownerId: "r1", request: { id: "r1", reference: "QR", status: "CANCELLED", closedAt: completed } });
    expect(retentionState(facts, none, new Date("2028-01-01T00:00:00Z"), policy)).toEqual({ kind: "retained", deleteAfter: new Date("2033-03-15T10:00:00Z"), basis: "delivered_shipment" });
  });

  it("a legal hold on the document, its owner, its shipment or its request wins over everything", () => {
    const after = new Date("2034-01-01T00:00:00Z");
    expect(holdTargets(base()).sort()).toEqual(["d1", "r1", "s1"]);
    for (const id of ["d1", "s1", "r1"]) expect(retentionState(base(), new Set([id]), after, policy), id).toEqual({ kind: "held" });
    expect(retentionState(base(), new Set(["other"]), after, policy).kind).toBe("eligible");
  });

  it("the configured policy carries the approved periods but stays unapproved until legal review", () => {
    expect(retentionPolicy).toEqual({ approved: false, deliveredShipmentYears: 7, closedQuoteRequestMonths: 12 });
  });
});
