import { getFormatter, getTranslations } from "next-intl/server";
import type { RecordLegalHold } from "@/lib/services/legal-holds";
import { PlaceLegalHoldForm, ReleaseLegalHoldForm } from "@/components/admin/admin-forms";

/**
 * Legal holds on a shipment or quote request page: every hold that affects the
 * record's documents, each once, with what it applies to (this record, one of its
 * documents, or the related shipment or quote request). Staff see every hold
 * (active and released) with its reason; only admins see the place and release
 * forms (the actions and the database functions refuse anyone else).
 */
export async function LegalHoldsSection({
  locale,
  holds,
  scope,
  targetId,
  isAdmin,
}: {
  locale: string;
  holds: RecordLegalHold[];
  scope: "shipment" | "quote_request";
  targetId: string;
  isAdmin: boolean;
}) {
  const t = await getTranslations("admin.legalHolds");
  const format = await getFormatter();
  const when = (d: Date) => format.dateTime(new Date(d), { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Dublin" });
  const who = (name: string | null) => name ?? t("anAdmin");
  const active = holds.filter((h) => !h.releasedAt);
  const appliesTo = (h: RecordLegalHold) =>
    h.relation === "this_record"
      ? t(scope === "shipment" ? "appliesTo.thisShipment" : "appliesTo.thisRequest")
      : h.relation === "related_shipment"
        ? t("appliesTo.relatedShipment", { reference: h.relatedReference ?? "" })
        : h.relation === "related_request"
          ? t("appliesTo.relatedRequest", { reference: h.relatedReference ?? "" })
          : t("appliesTo.document");
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">{t("intro")}</p>
      {active.length > 0 && <p className="text-sm font-semibold text-warning">{t("activeCount", { count: active.length })}</p>}
      {holds.length ? (
        <ul className="divide-y rounded-lg border bg-card text-sm">
          {holds.map((h) => (
            <li key={h.id} className="space-y-1 p-3">
              <p className="font-medium">
                {h.releasedAt ? t("statusReleased") : t("statusActive")} · {t(`scopes.${h.scope}`)}
              </p>
              <p className="text-xs text-muted-foreground">{appliesTo(h)}</p>
              <p className="whitespace-pre-line">{h.reason}</p>
              <p className="text-xs text-muted-foreground">{t("placedBy", { name: who(h.placedBy), date: when(h.placedAt) })}</p>
              {h.releasedAt && (
                <p className="text-xs text-muted-foreground">
                  {t("releasedBy", { name: who(h.releasedBy), date: when(h.releasedAt) })}: {h.releaseReason}
                </p>
              )}
              {isAdmin && <ReleaseLegalHoldForm key={h.id} locale={locale} holdId={h.id} released={!!h.releasedAt} />}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">{t("none")}</p>
      )}
      {isAdmin ? <PlaceLegalHoldForm locale={locale} scope={scope} targetId={targetId} /> : <p className="text-xs text-muted-foreground">{t("adminOnly")}</p>}
    </div>
  );
}
