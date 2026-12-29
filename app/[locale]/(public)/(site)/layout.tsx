import { setRequestLocale } from "next-intl/server";
import { SiteShell } from "@/components/layout/site-shell";

export default async function PublicSiteLayout({ children, params }: { children: React.ReactNode; params: Promise<{ locale: string }> }) {
  setRequestLocale((await params).locale);
  return <SiteShell>{children}</SiteShell>;
}
