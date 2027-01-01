import type { Metadata } from "next";
import { useTranslations } from "next-intl";
import { setRequestLocale } from "next-intl/server";
import { use } from "react";
import { Link } from "@/i18n/navigation";
import { routing } from "@/i18n/routing";
import { Button } from "@/components/ui/button";
import { ServiceGrid } from "@/components/services/service-grid";
import { TrackSearch } from "@/components/tracking/track-search";
import { PHOTOS, Photo } from "@/components/brand/photos";
import { Illustration, type IllustrationName } from "@/components/brand/illustration";
import { DepartureSchedule } from "@/components/schedule/departure-schedule";
import { ContactChannels } from "@/components/contact/contact-channels";

/** hreflang for the home page. The other pages' language alternates are in app/sitemap.ts. */
export const metadata: Metadata = { alternates: { languages: Object.fromEntries(routing.locales.map((l) => [l, `/${l}`])) } };

/** One illustration per quote step (home.process.step1..4). */
const PROCESS_STEPS = ["requestQuote", "teamReview", "quoteReceived", "tracking"] as const satisfies readonly IllustrationName[];

/**
 * Home page, in the order a first-time visitor needs it: what the business
 * does, tracking, the full service offering, where the business is and when
 * shipments leave, how a quote works, packing, common questions, contact.
 */
export default function HomePage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = use(params);
  setRequestLocale(locale);
  const t = useTranslations("home");
  const media = useTranslations("media");
  const ill = useTranslations("illustrations");
  const faq = useTranslations("faq");
  const guide = useTranslations("guide");
  const nav = useTranslations("nav");
  const schedule = useTranslations("schedule");

  return (
    <>
      <section className="relative isolate min-h-[620px] overflow-hidden bg-ink text-ink-foreground lg:min-h-[650px]">
        <Photo
          src={PHOTOS.containerShip.src}
          alt={media(PHOTOS.containerShip.altKey)}
          sizes="100vw"
          priority
          className="absolute inset-0 h-full w-full rounded-none bg-ink"
          imageClassName="h-full min-h-[620px] w-full object-cover object-center lg:min-h-[650px]"
        />
        <div aria-hidden="true" className="absolute inset-0 bg-gradient-to-r from-ink/95 via-ink/75 to-ink/35" />
        <div aria-hidden="true" className="absolute inset-0 bg-gradient-to-t from-ink/55 via-transparent to-ink/15" />

        <div className="relative mx-auto grid min-h-[620px] max-w-7xl items-center gap-10 px-4 py-14 md:px-6 lg:min-h-[650px] lg:grid-cols-[minmax(0,1.15fr)_minmax(300px,0.75fr)] lg:gap-16 lg:py-20">
          <div className="max-w-2xl">
            <p className="mb-5 text-xs font-semibold uppercase tracking-[0.22em] text-sky-200">
              {t("hero.factPlaces")}
            </p>
            <h1 className="max-w-2xl text-4xl font-bold leading-[1.06] tracking-tight text-white sm:text-5xl md:text-6xl lg:text-[4.25rem]">
              {t("hero.title")}
            </h1>
            <p className="mt-6 max-w-xl text-lg leading-8 text-white/80 md:text-xl">
              {t("hero.subtitle")}
            </p>
            <div className="mt-9 flex flex-col items-start gap-5 sm:flex-row sm:items-center">
              <Button asChild size="lg" className="min-h-12 rounded-lg px-7 shadow-lg shadow-sky-950/20">
                <Link href="/quote" prefetch={false}>
                  {t("hero.quoteCta")}
                </Link>
              </Button>
              <a href="#track" className="font-semibold text-white underline decoration-white/70 underline-offset-4 transition-colors hover:text-sky-200">
                {t("hero.trackCta")}
              </a>
            </div>
          </div>

          <aside aria-label={t("hero.quoteCta")} className="w-full max-w-md justify-self-start rounded-2xl border border-white/50 bg-white/95 p-6 text-foreground shadow-2xl shadow-slate-950/25 backdrop-blur-sm sm:p-8 lg:justify-self-end">
            <p className="text-xs font-semibold uppercase tracking-[0.18em] text-primary">
              Marchelo Logistics
            </p>
            <h2 className="mt-3 text-2xl font-bold tracking-tight sm:text-3xl">
              {t("hero.quoteCta")}
            </h2>
            <p className="mt-3 text-sm leading-6 text-muted-foreground">
              {t("hero.subtitle")}
            </p>
            <ul className="mt-6 divide-y divide-border border-y border-border text-sm">
              <li className="flex items-start gap-3 py-4">
                <span aria-hidden="true" className="mt-1 h-2 w-2 shrink-0 rounded-full bg-primary" />
                <span>{t("hero.factPlaces")}</span>
              </li>
              <li className="flex items-start gap-3 py-4">
                <span aria-hidden="true" className="mt-1 h-2 w-2 shrink-0 rounded-full bg-primary" />
                <span>{t("hero.factDepartures")}</span>
              </li>
              <li className="flex items-start gap-3 py-4">
                <span aria-hidden="true" className="mt-1 h-2 w-2 shrink-0 rounded-full bg-primary" />
                <span>{t("hero.factPayment")}</span>
              </li>
            </ul>
            <Button asChild size="lg" className="mt-6 min-h-12 w-full rounded-lg">
              <Link href="/quote" prefetch={false}>
                {t("hero.quoteCta")}
              </Link>
            </Button>
          </aside>
        </div>
      </section>

      {/* Tracking: the most frequent task for existing customers. */}
      <section id="track" aria-labelledby="track-heading" className="scroll-mt-28 border-b bg-secondary">
        <div className="mx-auto grid max-w-7xl gap-6 px-4 py-10 md:px-6 md:py-12 lg:grid-cols-[1fr_2fr] lg:items-center">
          <div>
            <h2 id="track-heading" className="text-2xl font-bold tracking-tight">
              {t("hero.trackCta")}
            </h2>
            <p className="mt-1 text-muted-foreground">{t("trackIntro")}</p>
          </div>
          <TrackSearch locale={locale} />
        </div>
      </section>

      <section aria-labelledby="services-heading" className="mx-auto max-w-7xl px-4 py-16 md:px-6 md:py-20">
        <div className="max-w-3xl">
          <h2 id="services-heading" className="text-3xl font-bold tracking-tight">
            {t("services.heading")}
          </h2>
          <p className="mt-3 text-muted-foreground">{t("services.intro")}</p>
        </div>
        <ServiceGrid className="mt-10" />
        <Link href="/services" prefetch={false} className="mt-8 inline-block font-semibold text-primary underline-offset-4 hover:underline">
          {t("services.viewAll")}
        </Link>
      </section>

      {/* Where the business is and when shipments leave each side. */}
      <section aria-labelledby="locations-heading" className="border-y bg-secondary">
        <div className="mx-auto grid max-w-7xl gap-12 px-4 py-16 md:px-6 md:py-20 lg:grid-cols-2">
          <div>
            <h2 id="locations-heading" className="text-3xl font-bold tracking-tight">
              {t("locations.heading")}
            </h2>
            <p className="mt-3 max-w-xl text-muted-foreground">{t("locations.intro")}</p>
            <ContactChannels className="mt-8" />
          </div>
          <div>
            <h3 className="text-xl font-semibold">{schedule("heading")}</h3>
            <DepartureSchedule className="mt-4" />
            <p className="mt-3 text-sm text-muted-foreground">{schedule("askExact")}</p>
          </div>
        </div>
      </section>

      <section aria-labelledby="process-heading" className="mx-auto max-w-7xl px-4 py-16 md:px-6 md:py-20">
        <h2 id="process-heading" className="text-3xl font-bold tracking-tight">
          {t("process.heading")}
        </h2>
        <ol className="mt-10 grid gap-x-8 gap-y-12 sm:grid-cols-2 lg:grid-cols-4">
          {PROCESS_STEPS.map((illustration, i) => (
            <li key={illustration}>
              <Illustration name={illustration} alt={ill(illustration)} className="max-w-[220px] sm:max-w-[260px]" />
              <div className="mt-5 flex items-baseline gap-3 border-t-2 border-brand pt-4">
                <span className="text-2xl font-bold leading-none text-brand" aria-hidden>
                  {i + 1}
                </span>
                <h3 className="font-semibold">{t(`process.step${i + 1}Title`)}</h3>
              </div>
              <p className="mt-2 text-muted-foreground">{t(`process.step${i + 1}Body`)}</p>
            </li>
          ))}
        </ol>
        <Link href="/how-it-works" prefetch={false} className="mt-10 inline-block font-semibold text-primary underline-offset-4 hover:underline">
          {t("hero.secondaryCta")}
        </Link>
      </section>

      <section aria-labelledby="guide-heading" className="bg-ink text-ink-foreground">
        <div className="mx-auto grid max-w-7xl gap-10 px-4 py-16 md:px-6 md:py-20 lg:grid-cols-2 lg:items-center">
          <div>
            <h2 id="guide-heading" className="text-3xl font-bold tracking-tight">
              {t("guide.heading")}
            </h2>
            <p className="mt-3 text-ink-muted">{t("guide.body")}</p>
            <Button asChild size="lg" className="mt-8">
              <Link href="/shipping-guide" prefetch={false}>{t("guide.cta")}</Link>
            </Button>
          </div>
          <ul className="divide-y divide-ink-foreground/15 border-y border-ink-foreground/15">
            {([1, 2, 3] as const).map((n) => (
              <li key={n} className="py-4 text-ink-foreground">
                {guide(`packing${n}`)}
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section className="mx-auto grid max-w-7xl gap-12 px-4 py-16 md:px-6 md:py-20 lg:grid-cols-2">
        <div>
          <h2 className="text-3xl font-bold tracking-tight">{t("about.heading")}</h2>
          <p className="mt-3 text-muted-foreground">{t("about.body")}</p>
          <Link href="/about" prefetch={false} className="mt-6 inline-block font-semibold text-primary underline-offset-4 hover:underline">
            {t("about.cta")}
          </Link>
        </div>
        <div>
          <h2 className="text-3xl font-bold tracking-tight">{t("faq.heading")}</h2>
          <div className="mt-6 divide-y border-y">
            {(["price", "currency", "delivery"] as const).map((id) => (
              <details key={id} className="group py-4">
                <summary className="flex cursor-pointer list-none items-center justify-between gap-4 font-semibold [&::-webkit-details-marker]:hidden">
                  {faq(`items.${id}.q`)}
                  <span className="text-xl leading-none text-primary transition-transform group-open:rotate-45" aria-hidden>
                    +
                  </span>
                </summary>
                <p className="mt-3 text-muted-foreground">{faq(`items.${id}.a`)}</p>
              </details>
            ))}
          </div>
          <Link href="/faq" prefetch={false} className="mt-6 inline-block font-semibold text-primary underline-offset-4 hover:underline">
            {t("faq.more")}
          </Link>
        </div>
      </section>

      <section aria-labelledby="final-heading" className="border-t bg-secondary">
        <div className="mx-auto flex max-w-7xl flex-col items-start gap-6 px-4 py-14 md:flex-row md:items-center md:justify-between md:px-6">
          <div className="max-w-2xl">
            <h2 id="final-heading" className="text-3xl font-bold tracking-tight">
              {t("final.heading")}
            </h2>
            <p className="mt-2 text-muted-foreground">{t("final.body")}</p>
          </div>
          <div className="flex flex-col gap-3 sm:flex-row">
            <Button asChild size="lg">
              <Link href="/quote" prefetch={false}>{t("hero.quoteCta")}</Link>
            </Button>
            <Button asChild size="lg" variant="outline">
              <Link href="/contact" prefetch={false}>{nav("contact")}</Link>
            </Button>
          </div>
        </div>
      </section>
    </>
  );
}
