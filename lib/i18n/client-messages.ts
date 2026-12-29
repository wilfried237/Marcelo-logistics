/**
 * Messages sent to the browser. Server components translate with the full
 * catalogue on the server; only client components ("use client" and the
 * modules they import) need messages in the page payload. Sending all of them
 * added ~80 KB to every HTML response, so each provider passes only what the
 * client components below it use.
 *
 * A path is a top-level namespace ("auth") or a dotted sub-object
 * ("portal.profile"). Nested providers REPLACE the parent's messages (they do
 * not merge), so every area list includes the public set.
 *
 * tests/unit/client-messages.test.ts scans the client components and fails
 * when one uses a namespace its provider does not pass.
 */

/** Root layout: site header, cookie banner, error page, contact form. */
const PUBLIC = ["nav", "nav2", "header", "consent", "errorPage", "contactForm", "validation"] as const;

const AREAS = {
  public: [],
  /** app/[locale]/(live)/(auth)/layout.tsx */
  auth: ["auth"],
  /** app/[locale]/(live)/portal/layout.tsx */
  portal: ["portal.profile", "portal.quoteDetail", "portal.documents", "common", "quoteView", "documents.deletion"],
  /** app/[locale]/(live)/admin/layout.tsx */
  admin: [
    "admin.quote",
    "admin.calc",
    "admin.case",
    "admin.enquiries",
    "admin.shipment",
    "admin.users",
    "admin.legalHolds",
    "status",
    "milestones",
    "common",
    "documents.deletion",
    "portal.documents",
    "quoteView",
  ],
  /** app/[locale]/(live)/(site)/quote/page.tsx (quote wizard) */
  quote: ["quoteForm", "services", "home.services", "common", "catalogue"],
  /** app/[locale]/(live)/(site)/quote/view/[token]/page.tsx */
  quoteView: ["quoteView", "common"],
} as const satisfies Record<string, readonly string[]>;

export type ClientMessageArea = keyof typeof AREAS;

/** Message paths a provider for this area passes (always including the public set). */
export function clientNamespaces(area: ClientMessageArea): string[] {
  return [...new Set<string>([...PUBLIC, ...AREAS[area]])];
}

type Messages = Record<string, unknown>;

/** Copies only the given paths (namespaces or dotted sub-objects) out of the catalogue. */
export function pickMessages(messages: Messages, paths: readonly string[]): Messages {
  const picked: Messages = {};
  for (const path of paths) {
    const segments = path.split(".");
    let source: unknown = messages;
    for (const segment of segments) source = source && typeof source === "object" ? (source as Messages)[segment] : undefined;
    if (source === undefined) continue;
    let target = picked;
    for (const segment of segments.slice(0, -1)) {
      // Shallow copy, so the shared catalogue objects are never mutated.
      const existing = target[segment];
      target[segment] = existing && typeof existing === "object" ? { ...(existing as Messages) } : {};
      target = target[segment] as Messages;
    }
    target[segments[segments.length - 1]] = source;
  }
  return picked;
}
