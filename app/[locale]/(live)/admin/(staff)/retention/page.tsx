import { getFormatter, getTranslations, setRequestLocale } from "next-intl/server";
import { Link } from "@/i18n/navigation";
import { retentionOperations, retentionPolicy } from "@/config/retention";
import { isStorageConfigured } from "@/lib/config/env";
import { getDb } from "@/lib/db/client";
import { pageStaff } from "@/lib/auth/page-user";
import { listRetentionReports, reconcileDocuments, type ReconciliationItem, type ReconciliationReport } from "@/lib/services/reconciliation";
import type { RetentionReportItem } from "@/lib/services/retention";
import { supabaseDocumentStorage } from "@/lib/storage/supabase-storage";
import { Alert } from "@/components/app/alert";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/app/page-header";

type Search = { check?: string };

/**
 * Document retention for staff: the saved report of every retention run (dry
 * runs and executions; ids and references only, never file names) and an
 * on-demand, read-only reconciliation of records against stored files.
 * Nothing on this page deletes, moves or changes anything.
 */
export default async function AdminRetention({ params, searchParams }: { params: Promise<{ locale: string }>; searchParams: Promise<Search> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  const user = await pageStaff(locale, "/admin/retention");
  const { check } = await searchParams;
  const t = await getTranslations("admin.retention");
  const format = await getFormatter();
  const when = (d: Date | string | null) => (d ? format.dateTime(new Date(d), { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Dublin" }) : "–");
  const day = (d: string | null) => (d ? format.dateTime(new Date(d), { dateStyle: "medium", timeZone: "Europe/Dublin" }) : "–");
  const db = getDb();
  const reports = await listRetentionReports(db, user);

  let reconciliation: ReconciliationReport | null = null;
  let reconciliationError = false;
  if (check === "1" && isStorageConfigured()) {
    try {
      reconciliation = await reconcileDocuments(db, supabaseDocumentStorage(), user);
    } catch {
      reconciliationError = true;
    }
  }

  const recordLink = (ownerType: string, reference: string | null) =>
    reference ? (
      <Link href={ownerType === "shipment" ? `/admin/shipments/${reference}` : `/admin/quotes/${reference}`} className="font-medium text-primary underline-offset-4 hover:underline">
        {reference}
      </Link>
    ) : (
      "–"
    );
  const findings: { key: keyof ReconciliationReport & ("missingFiles" | "heldMissingFiles" | "stuckPending" | "overdueQuarantine" | "heldInDeletion" | "misplaced"); danger: boolean }[] = [
    { key: "heldMissingFiles", danger: true },
    { key: "missingFiles", danger: true },
    { key: "misplaced", danger: true },
    { key: "stuckPending", danger: false },
    { key: "heldInDeletion", danger: false },
    { key: "overdueQuarantine", danger: false },
  ];

  return (
    <div className="space-y-8">
      <PageHeader title={(await getTranslations("admin"))("nav.retention")} description={t("intro", { days: retentionOperations.quarantineDays })} />
      {!retentionPolicy.approved && <Alert variant="info">{t("notActive")}</Alert>}

      <section aria-labelledby="reports-heading" className="space-y-3">
        <h2 id="reports-heading" className="text-xl font-semibold">
          {t("reports")}
        </h2>
        <p className="text-sm text-muted-foreground">{t("reportsIntro", { days: retentionOperations.reportRetentionDays })}</p>
        {reports.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("noReports")}</p>
        ) : (
          <ul className="space-y-3">
            {reports.map((r) => {
              const counts = (r.counts ?? {}) as Record<string, number>;
              const items = (Array.isArray(r.items) ? r.items : []) as unknown as RetentionReportItem[];
              return (
                <li key={String(r.id)} className="rounded-xl border bg-card p-4 text-sm">
                  <p className="font-medium">
                    {when(r.createdAt)} · {t(`modes.${r.mode as "dry-run" | "execute"}`)} · {t(`outcomes.${r.outcome as "ok" | "partial_failure" | "refused" | "failed"}`)}
                  </p>
                  {r.refusal ? (
                    <p className="text-muted-foreground">{t(`refusals.${r.refusal as "policy_not_approved" | "execution_disabled"}`)}</p>
                  ) : (
                    <p className="text-muted-foreground">
                      {t("summary", {
                        eligible: counts.eligible_now ?? 0,
                        due: counts.due ?? 0,
                        quarantined: counts.quarantined_now ?? 0,
                        purged: counts.purged ?? 0,
                        restored: counts.restored ?? 0,
                        failed: counts.failed ?? 0,
                        held: counts.held ?? 0,
                        undecided: counts.undecided ?? 0,
                      })}
                    </p>
                  )}
                  {items.length > 0 && (
                    <details className="mt-2">
                      <summary className="cursor-pointer font-medium text-primary">{t("showDocuments", { count: r.itemsTotal })}</summary>
                      <div role="region" aria-label={t("documentsOf", { date: when(r.createdAt) })} tabIndex={0} className="mt-2 overflow-x-auto border bg-card">
                        <table className="w-full min-w-[52rem] text-left text-xs">
                          <caption className="sr-only">{t("documentsOf", { date: when(r.createdAt) })}</caption>
                          <thead className="border-b bg-secondary/50">
                            <tr>
                              {(["document", "record", "rule", "deleteAfter", "action", "outcome"] as const).map((k) => (
                                <th key={k} scope="col" className="px-3 py-2 font-medium">
                                  {t(`columns.${k}`)}
                                </th>
                              ))}
                            </tr>
                          </thead>
                          <tbody className="divide-y">
                            {items.map((i) => (
                              <tr key={`${i.documentId}-${i.action}`}>
                                <td className="px-3 py-2 font-mono">{i.documentId}</td>
                                <td className="px-3 py-2">{recordLink(i.ownerType, i.reference)}</td>
                                <td className="px-3 py-2">{i.basis ? t(`basis.${i.basis}`) : "–"}</td>
                                <td className="px-3 py-2">{day(i.deleteAfter)}</td>
                                <td className="px-3 py-2">{t(`actions.${i.action}`)}</td>
                                <td className="px-3 py-2">
                                  {t(`itemOutcomes.${i.outcome}`)}
                                  {i.stage ? ` · ${t(`stages.${i.stage}`)}` : ""}
                                  {i.note ? ` · ${i.note}` : ""}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                      {r.itemsTotal > items.length && <p className="mt-1 text-xs text-muted-foreground">{t("truncated", { shown: items.length, total: r.itemsTotal })}</p>}
                    </details>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section aria-labelledby="reconcile-heading" className="space-y-3">
        <h2 id="reconcile-heading" className="text-xl font-semibold">
          {t("reconcile.title")}
        </h2>
        <p className="text-sm text-muted-foreground">{t("reconcile.intro")}</p>
        <form method="get">
          <input type="hidden" name="check" value="1" />
          <Button type="submit" variant="outline">
            {t("reconcile.run")}
          </Button>
        </form>
        {check === "1" && !isStorageConfigured() && <Alert variant="warning">{t("reconcile.notConfigured")}</Alert>}
        {reconciliationError && <Alert variant="danger">{t("reconcile.failed")}</Alert>}
        {reconciliation && (
          <div className="space-y-4">
            <p className="text-sm">{t("reconcile.checked", { date: when(reconciliation.checkedAt), documents: reconciliation.documentsChecked, objects: reconciliation.storageObjects })}</p>
            {findings.every(({ key }) => reconciliation![key].length === 0) && reconciliation.orphanFilesTotal === 0 && <Alert variant="success">{t("reconcile.allClear")}</Alert>}
            {findings.map(({ key, danger }) => {
              const list = reconciliation![key] as ReconciliationItem[];
              if (!list.length) return null;
              return (
                <div key={key} className="space-y-1">
                  <h3 className={`text-sm font-semibold ${danger ? "text-destructive" : "text-warning"}`}>{t(`reconcile.findings.${key}`, { count: list.length })}</h3>
                  <ul className="divide-y rounded-lg border bg-card text-xs">
                    {list.map((i) => (
                      <li key={i.documentId} className="flex flex-wrap gap-x-3 gap-y-1 p-2">
                        <span className="font-mono">{i.documentId}</span>
                        <span>{recordLink(i.ownerType, i.reference)}</span>
                        <span>{t(`reconcile.states.${i.state}`)}</span>
                        {i.since && <span>{when(i.since)}</span>}
                        {i.held && <span className="font-semibold">{t("reconcile.held")}</span>}
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
            {reconciliation.orphanFilesTotal > 0 && (
              <div className="space-y-1">
                <h3 className="text-sm font-semibold text-warning">{t("reconcile.findings.orphanFiles", { count: reconciliation.orphanFilesTotal })}</h3>
                <p className="text-xs text-muted-foreground">{t("reconcile.orphanHint")}</p>
                <ul className="divide-y rounded-lg border bg-card text-xs">
                  {reconciliation.orphanFiles.map((o) => (
                    <li key={o.key} className="flex flex-wrap gap-x-3 p-2">
                      <span className="break-all font-mono">{o.key}</span>
                      <span>{t(`reconcile.areas.${o.area}`)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
