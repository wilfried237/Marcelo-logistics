import { getFormatter, getTranslations } from "next-intl/server";
import type { RecordDocument } from "@/lib/services/documents";
import type { RetentionState } from "@/lib/domain/retention";
import { RestoreDocumentForm } from "@/components/admin/admin-forms";

const TYPE_LABEL: Record<string, string> = { "application/pdf": "PDF", "image/jpeg": "JPEG", "image/png": "PNG" };

/**
 * Documents of one quote request or shipment. Files are only ever reached
 * through /api/documents/[id], which re-checks access and hands out a
 * 60-second signed URL; nothing here links to storage directly. A document whose
 * retention deletion is in progress has no download link (the route refuses it);
 * staff see its state, and admins (`restoreLocale`) can restore it.
 */
export async function DocumentList({ documents, audience, restoreLocale }: { documents: RecordDocument[]; audience: "customer" | "staff"; restoreLocale?: string }) {
  const t = await getTranslations("documents");
  const format = await getFormatter();
  const day = (d: Date) => format.dateTime(new Date(d), { dateStyle: "medium", timeZone: "Europe/Dublin" });
  const retentionText = (state: RetentionState): string => {
    switch (state.kind) {
      case "held":
        return t("retention.held");
      case "active":
        return t("retention.active");
      case "retained":
        return t("retention.retained", { date: day(state.deleteAfter) });
      case "eligible":
        return t("retention.eligible", { date: day(state.deleteAfter) });
      case "undecided":
        return t(`retention.undecided.${state.reason}`);
    }
  };
  if (!documents.length) return <p className="text-sm text-muted-foreground">{t("none")}</p>;
  return (
    <ul className="divide-y rounded-lg border bg-card">
      {documents.map((doc) => (
        <li key={doc.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
          <div className="min-w-0">
            <p className="truncate text-sm font-medium">{doc.originalName}</p>
            <p className="text-xs text-muted-foreground">
              {TYPE_LABEL[doc.mime] ?? doc.mime} · {t("size", { kb: Math.max(1, Math.ceil(doc.sizeBytes / 1024)) })} ·{" "}
              {format.dateTime(new Date(doc.createdAt), { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Dublin" })}
              {audience === "customer" && <> · {doc.addedByYou ? t("addedByYou") : t("addedByUs")}</>}
              {audience === "staff" && doc.uploader && (
                <> · {doc.uploader.kind === "customer" ? t("uploadedByCustomer") : doc.uploader.name ? t("uploadedByStaffName", { name: doc.uploader.name }) : t("uploadedByStaff")}</>
              )}
            </p>
            {audience === "staff" && doc.deletion && (
              <p className="text-xs font-semibold text-warning">
                {doc.deletion.state === "pending" ? t("deletion.pending") : t("deletion.quarantined", { date: doc.deletion.purgeAfter ? day(doc.deletion.purgeAfter) : "—" })}
              </p>
            )}
            {audience === "staff" && doc.retention && <p className={`text-xs ${doc.retention.kind === "held" || doc.retention.kind === "eligible" ? "font-semibold text-warning" : "text-muted-foreground"}`}>{retentionText(doc.retention)}</p>}
          </div>
          {doc.deletion ? (
            <span className="text-xs text-muted-foreground">{t("deletion.noDownload")}</span>
          ) : (
            <a href={`/api/documents/${doc.id}`} className="text-sm font-medium text-primary underline-offset-4 hover:underline">
              {t("download")}
              <span className="sr-only">: {doc.originalName}</span>
            </a>
          )}
          {audience === "staff" && restoreLocale && <RestoreDocumentForm key={doc.id} locale={restoreLocale} documentId={doc.id} inDeletion={!!doc.deletion} />}
        </li>
      ))}
    </ul>
  );
}
