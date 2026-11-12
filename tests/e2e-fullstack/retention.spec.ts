import AxeBuilder from "@axe-core/playwright";
import { devices, expect, test, type Page } from "@playwright/test";
import { createClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import { createLocalShipment, localQuery, resetLocalLoginLimits } from "./local-db";

/*
 * Document retention and legal holds through a real browser, against the
 * production build and the REAL local Supabase stack. Staff see the retention
 * status and the holds read-only; an admin places and releases a hold. No
 * deletion runs here (the policy is unapproved and execution is off).
 */
for (const file of [".env.local"]) {
  try {
    process.loadEnvFile(file);
  } catch {
    // optional
  }
}
const url = process.env.SUPABASE_URL ?? "";
if (!/^http:\/\/(127\.0\.0\.1|localhost):/.test(url)) throw new Error("Retention journeys run only against the local Supabase stack.");
const service = createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY ?? "", { auth: { persistSession: false, autoRefreshToken: false } });
const STAFF = "demo.staff@example.test";
const ADMIN = "demo.admin@example.test";
const PASSWORD = process.env.SEED_USER_PASSWORD ?? "local-only-demo-password";

const customer = { email: `retention.ui.${randomUUID().slice(0, 8)}@example.test`, password: `Cust-${randomUUID()}`, id: "" };
const fixture = { shipmentRef: "", requestRef: "", fileName: `customs-${randomUUID().slice(0, 6)}.pdf` };
const REASON = `Customs inquiry ${randomUUID().slice(0, 6)}`;

async function signIn(page: Page, email: string, locale = "en") {
  await page.goto(`/${locale}/login`);
  await page.locator("input[name=email]").fill(email);
  await page.locator("input[name=password]").fill(PASSWORD);
  await page.locator("form button[type=submit]").click();
  await page.waitForURL(new RegExp(`/${locale}/admin`));
}
const holds = (page: Page) => page.locator("section[aria-labelledby=legal-holds]");

test.describe.serial("Document retention and legal holds", () => {
  test.beforeEach(async () => resetLocalLoginLimits());
  test.beforeAll(async () => {
    const { data, error } = await service.auth.admin.createUser({ email: customer.email, password: customer.password, email_confirm: true, user_metadata: { full_name: "Retention Journey", locale: "en" } });
    if (error || !data.user) throw new Error(`could not create the local test user: ${error?.message}`);
    customer.id = data.user.id;
    Object.assign(fixture, await createLocalShipment(customer.id, STAFF));
    // A document on the (still active) shipment; no file is needed for the page.
    await localQuery(
      `insert into public.documents (owner_type, owner_id, customer_id, storage_key, original_name, mime, size_bytes, uploaded_by)
       select 'shipment', s.id, c.id, $2, $3, 'application/pdf', 10, $4
         from public.shipments s, public.customers c where s.reference = $1 and c.user_id = $4`,
      [fixture.shipmentRef, `retention-ui/${randomUUID()}.pdf`, fixture.fileName, customer.id],
    );
  });
  test.afterAll(async () => {
    await resetLocalLoginLimits();
    if (customer.id) await service.auth.admin.deleteUser(customer.id).catch(() => undefined);
  });

  test("staff see the retention status and the legal holds, without any form (EN and FR)", async ({ page }) => {
    await signIn(page, STAFF);
    await page.goto(`/en/admin/shipments/${fixture.shipmentRef}`);
    const main = page.locator("main");
    await expect(main.getByText("Kept: the shipment or quote request is still open")).toBeVisible();
    await expect(main.getByText("Automatic deletion is not active yet: retention periods await legal review.")).toBeVisible();
    await expect(holds(page).getByRole("heading", { name: "Legal holds" })).toBeVisible();
    await expect(holds(page).getByText("No legal holds.")).toBeVisible();
    await expect(holds(page).getByText("Only administrators can place or release legal holds.")).toBeVisible();
    await expect(holds(page).locator("form")).toHaveCount(0);

    await page.goto(`/fr/admin/shipments/${fixture.shipmentRef}`);
    await expect(page.locator("main").getByText("Conservé : l’envoi ou la demande de devis est toujours ouvert")).toBeVisible();
    await expect(holds(page).getByRole("heading", { name: "Conservations légales" })).toBeVisible();
    await expect(holds(page).getByText("Seuls les administrateurs peuvent mettre en place ou lever une conservation légale.")).toBeVisible();
    await expect(holds(page).locator("form")).toHaveCount(0);
  });

  test("an admin places a hold with a reason; staff then see it read-only; the admin releases it; both are audited", async ({ page, browser }) => {
    await signIn(page, ADMIN);
    await page.goto(`/en/admin/shipments/${fixture.shipmentRef}`);
    await holds(page).getByLabel("Reason for the hold").fill(REASON);
    await holds(page).getByRole("button", { name: "Place legal hold" }).click();
    await expect(holds(page).getByText("Legal hold placed.")).toBeVisible();
    await page.reload();
    await expect(holds(page).getByText("1 active legal hold")).toBeVisible();
    await expect(holds(page).getByText(REASON)).toBeVisible();
    await expect(page.locator("main").getByText("On legal hold: will not be deleted while the hold lasts")).toBeVisible();

    // Staff: visible, never modifiable.
    const staffContext = await browser.newContext();
    const staffPage = await staffContext.newPage();
    await signIn(staffPage, STAFF);
    await staffPage.goto(`/en/admin/shipments/${fixture.shipmentRef}`);
    await expect(holds(staffPage).getByText(REASON)).toBeVisible();
    await expect(holds(staffPage).getByRole("button", { name: "Release hold" })).toHaveCount(0);
    await expect(holds(staffPage).locator("form")).toHaveCount(0);
    await staffContext.close();

    // Release: the confirmation stays visible after the page refreshes.
    await holds(page).getByLabel("Reason for releasing").fill("Inquiry closed by customs");
    await holds(page).getByRole("button", { name: "Release hold" }).click();
    await expect(holds(page).getByText("Legal hold released.")).toBeVisible();
    await page.reload();
    await expect(holds(page).getByText("Released · Shipment")).toBeVisible();
    await expect(holds(page).getByText(/Inquiry closed by customs/)).toBeVisible();
    await expect(holds(page).getByRole("button", { name: "Release hold" })).toHaveCount(0);
    await expect(page.locator("main").getByText("Kept: the shipment or quote request is still open")).toBeVisible();

    // Both changes are in the audit log, attributed to the admin.
    const audit = await localQuery<{ action: string; by_admin: boolean }>(
      `select a.action, a.actor = (select id from auth.users where email = $2) as by_admin
         from public.audit_log a join public.legal_holds h on a.entity = 'legal_holds' and a.entity_id = h.id::text
        where h.reason = $1 order by a.id`,
      [REASON, ADMIN],
    );
    expect(audit).toEqual([
      { action: "legal_holds.insert", by_admin: true },
      { action: "legal_holds.update", by_admin: true },
    ]);
  });

  test("phone layout and accessibility of the retention and legal hold sections (staff and admin)", async ({ browser }) => {
    for (const email of [STAFF, ADMIN]) {
      const context = await browser.newContext({ ...devices["Pixel 7"] });
      const page = await context.newPage();
      await signIn(page, email);
      for (const path of [`/en/admin/shipments/${fixture.shipmentRef}`, `/fr/admin/shipments/${fixture.shipmentRef}`, `/en/admin/quotes/${fixture.requestRef}`]) {
        await page.goto(path);
        await expect(holds(page)).toBeVisible();
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        expect(overflow, `${email} ${path}`).toBeLessThanOrEqual(0);
        const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
        expect(results.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${path} ${v.id}`)).toEqual([]);
      }
      await context.close();
    }
  });
});
