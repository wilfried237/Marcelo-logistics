# Security

_Last reviewed: 2026-11-03 · Scope: full application on branch `feat/royal-mail-inspired-redesign`._

This is an engineering review, **not** a legal compliance assessment. GDPR obligations (controller identity, retention, records of processing) need owner and legal review (decisions L-02, L-03).

## Controls in place

| Area | Control | Where | Verified by |
|---|---|---|---|
| Authentication | Supabase Auth with `@supabase/ssr`; token validated server-side with `auth.getUser()` on every request that needs a user. Sign-ups off at the Auth server (invitation-only), minimum password 12, secure password change | `lib/auth/session.ts`, `lib/supabase/*`, `supabase/config.toml` | `tests/supabase/auth-and-rls.test.ts` (**real local Supabase Auth**) |
| Authorisation (app) | `requireUser`, `requireRole`, `requireOwnership`; checked in layouts **and** pages **and** server actions; services call `assertStaff`/`assertAdmin`. IDs and roles never come from the browser | `lib/auth/*`, `lib/services/*` | Integration tests |
| Authorisation (DB) | RLS on every table; column grants hide staff identifiers and storage keys; Prisma queries for users run as `authenticated` with the user's JWT subject in a transaction-scoped context | `prisma/migrations/20261029000001_security_model`, `lib/db/context.ts` | `tests/db/rls.test.ts` (PGlite) and `tests/supabase/*` (real stack, incl. no role/claims leak on a pooled connection) |
| ORM boundary | Prisma Client generated into a git-ignored folder, imported only by `server-only` modules; static check forbids `@/lib/generated/prisma`, `@prisma/client` and `@prisma/adapter-pg` in client components | `lib/db/*`, `scripts/check-security.mjs` | `npm run check:security` |
| Role escalation | Role only via `admin_set_user_role()` (admin-only, last-admin protected, serialised with an advisory lock); trigger blocks any other role change, even from the privileged connection; registration never accepts a role | migrations | RLS tests; concurrent mutual demotion on two real sessions |
| Workflow integrity | Lifecycle, sent-quote, valid-quote, accepted-quote rules enforced by triggers; compare-and-set transitions; server-controlled timestamps | migrations, `lib/services/quote-requests.ts` | `tests/db/lifecycle.test.ts`, real-stack workflow test |
| Audit | Append-only `audit_log`, written in the same transaction; personal fields redacted; UPDATE/DELETE/TRUNCATE rejected | migrations | lifecycle tests |
| Public tracking | `public_track_shipment()` returns an explicit allowlist; only public events; ETA only if approved; same response for unknown references; rate-limited | migrations, `lib/services/tracking.ts` | RLS tests, real-stack test |
| Abuse | Honeypot; persistent Postgres rate limits (identifiers hashed with `RATE_LIMIT_SALT`, fail closed): quotes 5/h per client and 5/day per email; tracking 30/min per client; sign-in/registration 20 per 10 min per client and 10 per 10 min per email; password reset 3/h per email (limited resets still answer "check your email", so nothing is revealed) | `lib/services/rate-limit.ts`, `lib/services/auth-limits.ts` | integration tests |
| Idempotency | Client idempotency key on quote requests; email idempotency keys | schema, `lib/email/send.ts` | integration tests |
| Files | Uploads **disabled** by flag. When enabled: content-based type detection (PDF/JPEG/PNG), 4 MB limit (D1, Stage 6) through `POST /api/documents` (declared length checked before reading, capped read, 30 uploads per user per hour), sanitised names, private bucket, service role only after RLS ownership check, 60 s signed URLs, orphan cleanup | `lib/services/documents.ts` | `tests/integration/documents.test.ts`; bucket privacy on the real stack |
| Scheduled jobs | `/api/cron/*` require `Authorization: Bearer $CRON_SECRET` (≥ 32 chars, timing-safe); disabled without a secret; counts-only logs. Retention deletes nothing without an approved policy **and** an explicit flag | `lib/services/jobs.ts`, `lib/services/retention.ts` | `tests/integration/jobs.test.ts`, real-stack overlap test |
| Secrets | Server-only modules; only `SUPABASE_URL`/`SUPABASE_ANON_KEY` reach the browser; static check forbids service-role imports in client components and `NEXT_PUBLIC_` secret names; env errors never print values | `next.config.ts`, `scripts/check-security.mjs` | `npm run check:security` |
| Redirects | Post-login targets must be same-site, locale-prefixed, allow-listed paths | `lib/auth/redirects.ts` | unit tests |
| CSRF | Server Actions (Next.js origin check); the document upload route `POST /api/documents` checks that the Origin matches the host; no state-changing GET handlers except authenticated cron jobs; legacy API write methods removed (405) | — | API route tests |
| Cookies | Supabase session cookies set by `@supabase/ssr` (HttpOnly not applicable to its design; `SameSite=Lax`, `Secure` on HTTPS) | `lib/supabase/*` | review |
| Errors | Database errors mapped to stable codes; generic error page; no stack traces or SQL in responses | `lib/db/errors.ts`, `app/[locale]/error.tsx` | review |
| Headers | **Nonce-based CSP** per request on live pages (quote, tracking, sign-in, portal, staff; `lib/security/areas.ts`): `script-src 'self' 'nonce-…' 'strict-dynamic'`, no `'unsafe-inline'` for scripts (style-src keeps it for React/Radix style attributes); `frame-ancestors 'none'`, `object-src 'none'`; `X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options`, COOP, `Permissions-Policy`; HSTS on HTTPS; no `X-Powered-By` | `proxy.ts`, `lib/security/headers.ts` | unit tests; E2E checks every script carries the nonce and pages hydrate with no CSP violation |
| Feature flags | All default off; demo data and preview areas never in production builds | `lib/config/flags.ts` | unit tests |
| Content integrity | No fabricated claims (static check + E2E); the launch build (`RELEASE_BUILD=true`) fails while owner placeholders remain; pre-launch builds are not indexed | `scripts/check-*.mjs` | quality-gate tests, E2E |

## Dependency audit (2026-10-31)
- `npm audit --omit=dev` and `npm audit` (all dependencies): **0 critical, 0 high, 0 moderate, 4 low**, both run with TLS certificate validation enabled. The low findings are one advisory chain: `deepmerge` (prototype pollution in `mergeObject`) via `html-to-text` via `@react-email/render`, reached only when rendering our own templates. **Accepted**; re-check when React Email updates.
- The earlier moderate `esbuild` findings came from `drizzle-kit`, which has been removed with Drizzle.
- Next.js pinned at **16.4.4** (latest stable on 2026-11-03) with `eslint-config-next` 16.4.4; `postcss` is still overridden to ^8.5.32 inside Next.
- 2026-11-03 re-audit (TLS verification on): `npm audit --omit=dev` unchanged (4 low, the `deepmerge` chain above). `npm audit` including development tools: 16 moderate in `minimatch` (glob-pattern amplification, GHSA-g3hv-75wg-m249) pulled in by ESLint 9 and the plugins bundled with `eslint-config-next`. Lint tooling only, never deployed, and it only evaluates the repository's own glob patterns. The offered fix is a breaking downgrade, so it is **accepted**; re-check when ESLint or `eslint-config-next` update.

## Known gaps and follow-ups
| # | Gap | Status / plan |
|---|---|---|
| G-1 | CSP allowed inline scripts | **Closed on live pages**: nonce-based CSP. Static public pages allow same-origin and inline scripts (`publicPageCsp`), because prebuilt HTML cannot carry a per-request nonce; they show no visitor-supplied content or account data |
| G-2 | RLS only tested on PGlite | **Closed**: also tested on a real local Supabase stack. Hosted project still untested (R-02) |
| G-3 | Real Supabase Auth flows untested | **Mostly closed**: sign-in, wrong password, password policy, recovery tokens (single use), sign-out revocation, invitation and sign-up rejection tested on the local Auth server. Email *delivery* to a real inbox is untested (no verified domain, C-02) |
| G-4 | Login brute force relied only on Supabase limits | **Closed**: app-level persistent limits added. Review Supabase's own limits at project creation |
| G-5 | Preview deployments could be public | Open: enable Vercel Deployment Protection (DEPLOYMENT.md) |
| G-6 | `X-Forwarded-For` trusted for the rate-limit client key | Low on Vercel (set by the platform). Revisit if hosting changes |
| G-7 | Quote expiry needed a schedule | **Closed in code**: protected cron endpoint + `vercel.json`. Needs `CRON_SECRET` on the deployment |
| G-8 | No retention workflow | **Implemented, not activated** (branch `feat/document-retention`): approved periods pending legal review, daily dry run, three locks before deletion, admin-only audited legal holds, deletion serialised with holds by an advisory lock, committed pending state and 30-day private quarantine before final removal, read-only storage check. **No backup of database or files exists yet (C2).** See [DOCUMENT-RETENTION.md](./DOCUMENT-RETENTION.md) |
| G-9 | This machine sets `NODE_TLS_REJECT_UNAUTHORIZED=0` | Open, owner action. Source found: the VS Code process environment (not the Windows registry or VS Code settings). Restart VS Code from a clean environment and check for the variable in shell profiles/launchers. No TLS override is committed in the repository |

## Backend MVP controls (2026-11-04)
| Area | Control | Verified by |
|---|---|---|
| Price integrity | Totals recomputed on the server from staff-entered lines; the database re-verifies every line and the total when the quote is sent; sent quotes and their lines are immutable; customers' UPDATE/DELETE are filtered out by RLS | mvp-workflow tests (tampering, customer attempt) |
| Internal data | Internal notes are `internal = true` by constraint; RLS hides them from customers; `author_id` not granted to client roles; staff alerts never contain goods descriptions or message bodies | mvp-workflow, journeys B/C/E |
| Signed quote links | HMAC-SHA256 (192-bit, `QUOTE_LINK_SECRET`), constant-time check, only customer-visible data, actions re-check status in the database, rate-limited, `noindex` and `no-referrer` | mvp-workflow, journey C (forged link → 404) |
| Email outbox | Queued by triggers in the business transaction; idempotency keys to the provider; bounded retries; staff alert on permanent failure; staff inbox only from configuration | email tests, journey F |
| Webhooks | Svix signature (HMAC-SHA256), 5-minute replay window, body limit 64 KB, no echo of input | email tests, journey F (forged → 401) |
| Contact form | Server validation, honeypot, per-client and per-email limits, persisted before success | mvp-workflow, journey F |
| Jobs | Bearer `CRON_SECRET` (timing-safe); every run recorded; failures alert staff once a day | integration, journey F |
| Assignment | Only staff/admin can be assignees (database trigger); only staff can assign | mvp-workflow |

**Fixed 2026-11-04:** a customer opening another customer's request or shipment used to get the "not found" page with HTTP 200 (soft 404), because the portal's loading boundary started the response before the page called `notFound()`. Detail pages now sit outside the loading boundary (`portal/(overview)` route group), so they return a real **404**; the same applies to staff opening an unknown reference. Regression test: journey F.

## Customer registration (C-03)
Owner decision 2026-11-04: open public registration. Controls, each verified against the real local Supabase Auth server:

| Requirement | Control | Verified by |
|---|---|---|
| Email verification | Supabase `enable_confirmations = true`: no session at sign-up; sign-in refused until the emailed one-time link is used | `tests/supabase/auth-and-rls.test.ts` (open sign-up), journey G |
| Cross-device links | Emails link to our `/api/auth/callback` with a `token_hash` (verified server-side with `verifyOtp`), not a PKCE code that only works in the starting browser; links are single use | same tests (reuse refused) |
| Customer-only role | `app_handle_new_user` always creates role `customer`; any `role` in sign-up metadata is ignored; user-writable metadata changes nothing; clients cannot update `profiles.role` (column grant + trigger) | "cannot escalate privileges" test, journey G (admin area 404) |
| Secure authentication | Passwords ≥ 12 characters (Auth + Zod), secure password change, generic errors, refresh-token revocation on sign-out | existing Auth tests |
| No account enumeration | The register action answers "check your email" whether or not the address exists (Supabase's `user_already_exists` is mapped to the same answer); no second account; existing password unchanged | duplicate sign-up tests, journey G |
| Rate limiting | App: 20 attempts per client per 10 min, **3 sign-ups per address per hour** (each sends an email), fail closed; Supabase Auth's own limits on top | `tests/integration/jobs.test.ts` |
| Consent | Explicit checkbox, validated on the server | form validation |
| Kill switch | `ENABLE_CUSTOMER_REGISTRATION=false` hides the form and refuses the action; Supabase sign-ups off refuses at the API | — |

## Secrets in the repository (2026-11-04 check)
- The owner's **working copy** of the tracked `.env.example` contained 10 real hosted values (Supabase keys, database URLs, secrets). They were **never committed**: every commit on every branch was searched for each value (database URLs by password) with no match. The values were moved unprinted to the git-ignored `.env.hosted.local`; `.env.example` is back to placeholders and `!.env.example` is restored in `.gitignore`.
- New guard: `npm run check:security` fails if `.env.example` contains any value (unit-tested).
- Recommendation: because those values sat in a tracked file in a working copy synchronised with VS Code, rotating the Supabase service-role key and the database password is cautious but optional; there is no evidence of exposure.
