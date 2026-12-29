import { SiteHeader } from "@/components/layout/site-header";
import { SiteFooter } from "@/components/layout/site-footer";
import { isAuthConfigured, isDatabaseConfigured } from "@/lib/config/env";

/** Website shell: header, main landmark, footer. */
export function SiteShell({ children }: { children: React.ReactNode }) {
  return (
    <>
      <SiteHeader showAccount={isAuthConfigured() && isDatabaseConfigured()} />
      <main id="main" className="flex-1">
        {children}
      </main>
      <SiteFooter />
    </>
  );
}
