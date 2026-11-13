/**
 * DOCUMENT RETENTION POLICY (owner decision L-03).
 *
 * Business preferences approved on 2026-11-13, still subject to professional
 * legal review before production activation:
 * - documents of a DELIVERED shipment: kept for 7 years after the shipment's
 *   completion (shipments.completed_at, set by the database);
 * - documents of a quote request that never became a shipment: kept for 12
 *   months after it was closed (EXPIRED, DECLINED or CANCELLED; closed_at, set by
 *   the database).
 * The clock never depends on when a file was uploaded, so re-uploading never resets it.
 *
 * Deliberately NOT given a period (open decisions; such documents are never deleted):
 * cancelled shipments, documents not linked to a shipment or quote request,
 * customer requests for earlier deletion, legal and customs exceptions.
 *
 * While `approved` is false the retention job only ever reports (dry run). Deletion
 * also needs RETENTION_EXECUTION_ENABLED=true in the environment and an explicit
 * `?mode=execute` call. Legal holds always win.
 */
export interface RetentionPolicy {
  /** True only after legal sign-off: allows deletion (with the other two locks). */
  approved: boolean;
  /** Years after shipments.completed_at for documents of a delivered shipment. */
  deliveredShipmentYears: number | null;
  /** Months after quote_requests.closed_at for documents of a closed request that never became a shipment. */
  closedQuoteRequestMonths: number | null;
}

export const retentionPolicy: RetentionPolicy = {
  approved: false, // {{NEEDS_OWNER}} L-03: legal review of the periods below
  deliveredShipmentYears: 7,
  closedQuoteRequestMonths: 12,
};

/**
 * Technical safety settings of the deletion process (not retention periods: they can
 * only delay a deletion, never bring it forward). Defaults chosen for safety; the owner
 * may change them (docs/DOCUMENT-RETENTION.md).
 */
export interface RetentionOperations {
  /** Days a file stays in the private quarantine path, restorable, before it is removed for good. */
  quarantineDays: number;
  /** Days staff-visible run reports (ids and references only) are kept. */
  reportRetentionDays: number;
  /** A run stops starting new documents after this time (Vercel Hobby functions stop at 300 s). */
  runBudgetMs: number;
  /** A document still "pending" after this many hours is shown as stuck by reconciliation. */
  stuckPendingHours: number;
}

export const retentionOperations: RetentionOperations = {
  quarantineDays: 30,
  reportRetentionDays: 365,
  runBudgetMs: 240_000,
  stuckPendingHours: 24,
};
