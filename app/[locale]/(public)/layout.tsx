import type { Metadata, Viewport } from "next";
import { notFound } from "next/navigation";
import { hasLocale } from "next-intl";
import { getTranslations, setRequestLocale } from "next-intl/server";
import { routing } from "@/i18n/routing";
import { RootDocument } from "@/components/layout/root-document";

export const viewport: Viewport = { themeColor: "#1f3a68", colorScheme: "light" };

/**
 * Root layout of the public pages. They are built once and served from the CDN,
 * so a visit uses no Vercel compute. "error" fails the build if a page here
 * starts reading cookies, headers or the query string; such a page belongs in
 * app/[locale]/(live).
 */
export const dynamic = "error";
/** Refreshed at most weekly, only for the copyright year. Content changes arrive with a deployment. */
export const revalidate = 604800;
/** Unknown first path segments (mostly bots) get the static 404. */
export const dynamicParams = false;

export function generateStaticParams() {
  return routing.locales.map((locale) => ({ locale }));
}

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: "metadata" });
  return { title: t("title"), description: t("description") };
}

export default async function PublicRootLayout({ children, params }: { children: React.ReactNode; params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  setRequestLocale(locale);
  return <RootDocument locale={locale}>{children}</RootDocument>;
}
