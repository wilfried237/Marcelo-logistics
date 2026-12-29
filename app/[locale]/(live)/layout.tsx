import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { hasLocale } from "next-intl";
import { getTranslations, setRequestLocale } from "next-intl/server";
import { routing } from "@/i18n/routing";
import { RootDocument } from "@/components/layout/root-document";

export const viewport: Viewport = { themeColor: "#1f3a68", colorScheme: "light" };

/**
 * Root layout of the pages that handle personal data or read the request:
 * quote, tracking, sign-in, portal and staff area. They render per request,
 * which the CSP nonce from proxy.ts requires. Being a separate root layout from
 * (public), moving between the two is a full page load, so the strict policy
 * always applies here. Every first segment must be listed in
 * lib/security/areas.ts and in the proxy.ts matcher (a test checks both).
 */
export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: "metadata" });
  return { title: t("title"), description: t("description") };
}

export default async function LiveRootLayout({ children, params }: { children: React.ReactNode; params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  setRequestLocale(locale);
  // Next.js applies the nonce from the request's CSP header to its scripts.
  await headers();
  return <RootDocument locale={locale}>{children}</RootDocument>;
}
