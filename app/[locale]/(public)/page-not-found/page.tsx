import { notFound } from "next/navigation";
import { setRequestLocale } from "next-intl/server";

/**
 * The localised 404, built once per language. next.config.ts rewrites every
 * unknown path under a language here, so bots probing random addresses do not
 * trigger a server render each time.
 */
export default async function PageNotFound({ params }: { params: Promise<{ locale: string }> }) {
  setRequestLocale((await params).locale);
  notFound();
}
