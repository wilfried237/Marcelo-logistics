import type { Metadata } from "next";
import { NextIntlClientProvider } from "next-intl";
import { getMessages } from "next-intl/server";
import { SiteHeader } from "@/components/layout/site-header";
import { SiteFooter } from "@/components/layout/site-footer";
import { isAuthConfigured, isDatabaseConfigured } from "@/lib/config/env";
import { clientNamespaces, pickMessages } from "@/lib/i18n/client-messages";

export const metadata: Metadata = { robots: { index: false, follow: false } };

/** Authentication pages: public site chrome, never indexed. */
export default async function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <NextIntlClientProvider messages={pickMessages(await getMessages(), clientNamespaces("auth"))}>
      <SiteHeader showAccount={isAuthConfigured() && isDatabaseConfigured()} />
      <main id="main" className="flex-1 bg-secondary/40">
        <div className="mx-auto w-full max-w-md px-4 py-12 md:py-16">{children}</div>
      </main>
      <SiteFooter />
    </NextIntlClientProvider>
  );
}
