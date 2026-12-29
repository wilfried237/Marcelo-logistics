import { Inter } from "next/font/google";
import { NextIntlClientProvider } from "next-intl";
import { getMessages } from "next-intl/server";
import { clientNamespaces, pickMessages } from "@/lib/i18n/client-messages";
import { ConsentProvider } from "@/components/consent/consent-provider";
import { CookieConsent } from "@/components/consent/cookie-consent";
import "@/app/[locale]/globals.css";

const inter = Inter({ subsets: ["latin", "latin-ext"], display: "swap", variable: "--font-inter" });

/**
 * <html> and <body>, shared by the two root layouts (public pages and live
 * pages). It must not read cookies or headers: that would make every public
 * page render on the server for each visit.
 */
export async function RootDocument({ locale, children }: { locale: string; children: React.ReactNode }) {
  // Only what the public client components need (lib/i18n/client-messages.ts);
  // signed-in areas and the quote pages add theirs with a nested provider.
  const messages = pickMessages(await getMessages({ locale }), clientNamespaces("public"));
  return (
    <html lang={locale} className={inter.variable}>
      <body className="flex min-h-screen flex-col font-sans">
        <NextIntlClientProvider locale={locale} messages={messages}>
          <ConsentProvider>
            {children}
            <CookieConsent />
          </ConsentProvider>
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
