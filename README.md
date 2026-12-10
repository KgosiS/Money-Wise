# PIPWISE

PIPWISE is a private GBP/USD research dashboard being prepared for a subscription-based, multi-user service. The dependency-free HTML, CSS and JavaScript frontend and Cloudflare Worker/D1 backend preserve per-user settings, reports, journal entries and manually entered news. PIPWISE does not place broker orders.

Subscription checkout, payment verification, customer activation and customer self-registration are **not implemented or enabled**. The proposed migration seeds informational prices of R149 per month and R1,490 per year; the public plans cannot start a payment. Plan edits are versioned, and future subscriptions are designed to retain their accepted price and terms. Customer access requires an active, verified subscription, which cannot currently be created through the application.

## Market data and history limits

PIPWISE uses BiQuote's no-key REST and SignalR endpoints for GBP/USD indicative quotes and OHLC candles. Its published terms permit display, caching and analysis at no cost, prohibit raw-feed resale, and warn that upstream data may be delayed, incomplete or incorrect. The dashboard identifies BiQuote and labels its prices indicative; the feed is not a broker quote or execution guarantee. Review [BiQuote's terms](https://biquote.io/terms) and [API documentation](https://biquote.io/docs) before use. The Worker proxies REST requests, while the authenticated browser opens a read-only SignalR connection directly to BiQuote. No API key or subscription is required.

BiQuote documents rolling limits of 192 M15, 168 H1, 180 H4 and 500 D1 candles. PIPWISE deliberately retains its existing warm-up minimums of 50 M15 and 210 for D1, H1 and H4. H1/H4 therefore begin short of the required history. Only validated, provider-supplied **closed** candles are retained in D1 as the live stream runs; until the required complete history has accumulated with no unexpected gaps, the analysis remains **NO TRADE**. Reconnecting fetches the provider's current rolling window to recover missed candles; candles are never synthesized.

BiQuote's 200 response may contain a stale last quote when the market is closed. PIPWISE checks `marketState`, `stale`, the provider timestamp and candle freshness, distinguishes closed/stale data, and blocks recommendations unless the feed passes its checks. “Fresh” describes provider metadata only; it does not prove that the quote is timely or available at a broker. Economic news remains manual; enter only events and times independently verified from a reliable calendar.

## Free hosting and storage

The current [Cloudflare Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) lists a Workers Free plan (100,000 requests per day; 10 ms CPU per request). The [D1 pricing page](https://developers.cloudflare.com/d1/platform/pricing/) lists free daily allowances of 5 million rows read and 100,000 rows written, with 5 GB of total included storage. PIPWISE uses one Worker and one D1 database and does not configure a paid plan. Deploy to the free `workers.dev` address; a custom domain is not required.

Cloudflare account signup and payment-method requirements depend on the current signup flow and region; they are not established by the published usage limits. **Before proceeding, verify that account signup and activation do not ask for a payment card. If they do, stop rather than entering one or upgrading.** No external hosting account has been created as part of this source change.

These pricing pages were checked on 2026-12-09. Free-tier terms can change; recheck the linked official pages before deployment. Do not select a paid plan, paid add-on, trial or billing upgrade.

## Project files

```text
.
├── index.html             Public product page, private login, dashboard and admin UI
├── script.js              UI, API client, chart drawing and journal
├── styles.css             Responsive dark financial dashboard styles
├── worker.mjs             Authentication, BiQuote proxy, candle storage and validation
├── analysis.mjs           OHLC validation, indicators, analysis and sizing
├── schema.sql             D1 schema
├── migrations/            One-time D1 upgrades
├── wrangler.toml          Cloudflare Worker and D1 bindings
├── .assetsignore          Prevents server code, secrets and schema from public assets
├── _headers               Content Security Policy and static security headers
└── tests/
    ├── analysis.test.mjs  Indicator, data validation and position-size tests
    ├── migration.test.mjs Legacy data preservation and admin bootstrap tests
    └── worker.test.mjs    Authentication, routing and security-header tests
```

## Local analysis tests

If Node.js is already available, its built-in test runner can be used; there are no npm dependencies:

```sh
node --test tests/*.test.mjs
```

The dashboard requires the Worker API, so serving static files alone is intentionally insufficient. Before deploying the new Worker, prepare D1 first because the Worker depends on the paid-platform migration:

1. Keep the existing Cloudflare Workers Builds project, Worker name and D1 binding from `wrangler.toml`. Do not select a paid plan or add paid infrastructure.
2. For an existing installation, confirm the D1 database ID in `wrangler.toml` is the intended production database, inspect `wrangler d1 migrations list pipwise --remote`, and verify `kgosi_fx` exists exactly once. Record pre-migration counts for the account's sessions, preferences, reports and trades. Verify `users.id` is an `INTEGER PRIMARY KEY`, the legacy user columns are intact, the paid-platform columns and object names are unused, and `idx_only_one_private_user` is the expected unique constant-expression index from `schema.sql`. If `0001_paid_platform.sql` is already recorded as applied, do not edit or rerun it; inspect the schema and create a forward-only migration instead. Take and verify a restorable backup.
3. Only after explicit approval, apply a pending migration through `wrangler d1 migrations apply pipwise --remote`. Wrangler's D1 migration runner tracks the filename and rolls back a failed migration; never paste the SQL into a console or use `wrangler d1 execute --file` for this upgrade. The migration preflight fails closed on unexpected legacy schema or conflicting tables, views, indexes or triggers. Its enabled plans are informational only: customer registration remains disabled, the Worker reports checkout unavailable, and `checkout_enabled` is seeded as `false`.
4. For a brand-new database only, initialize `schema.sql`, then apply `migrations/0001_paid_platform.sql` through Wrangler's D1 migration workflow. If there are no existing users, the sign-in screen offers a one-time operator account setup protected by `PIPWISE_SETUP_SECRET`; this does not create a customer account.
5. In Worker settings, set `PIPWISE_SETUP_SECRET` as a secret. Never put it in GitHub source, frontend code or a committed file.
6. After D1 is ready and post-migration checks pass, trigger deployment through the configured Workers Builds workflow. Do not push/deploy a Worker that expects the new schema before the migration has succeeded.
7. Use the existing admin account to manage plan names, intervals, prices, features and visibility, and to configure verified business/contact details. Plan history is retained; catalog changes do not rewrite a subscription's accepted price. Checkout remains hard-disabled and customer registration requests return `410 Gone`; do not advertise enrollment as open.

No BiQuote credential is needed. The Worker refreshes the quote no more often than every 20 seconds and OHLC snapshots no more than once per minute when requested; a healthy browser SignalR connection avoids recurring market polling. Stream disconnects use bounded exponential reconnect and a REST refresh. Provider `429` responses surface their `Retry-After` header. Stale data, closed markets, invalid bars, candle gaps and incomplete history force NO TRADE.

## Subscription launch blockers

Do not enable payments or customer activation until a provider's current South African merchant eligibility, recurring-payment support, fees, settlement, refund flow and account prerequisites have been verified from current official documentation or directly with the provider. Public pricing and feature information narrows the research, but a provider is not selected. No checkout, payment-start route, signed webhook handler, invitation redemption, cancellation/refund automation or billing dependency is available yet. Do not collect customer payments manually through the dashboard.

The public terms, privacy and contact copy is preliminary and explicitly incomplete. It includes a general forex risk disclosure, but it does not replace final legal documents. Identify the operator and obtain appropriate South African legal review, including applicable privacy, consumer, refund and cancellation requirements, before accepting customers. Do not treat `noindex`, robots metadata or any frontend restriction as an access-control mechanism; private data remains protected by Worker authentication and user-scoped database queries.

### Provider research (checked 2026-12-10)

- [Payfast's official recurring-payments overview](https://payfast.io/features/subscriptions/) describes card tokenization, recurring billing and custom API integrations. Its [published fee page](https://payfast.io/fees/) lists card fees of 3.2% + R2 per transaction, and R2 per refund; listed fees exclude VAT. At the listed prices, the card processing estimates are about R6.77 on R149 and R49.68 on R1,490, before VAT and any other charges. These are estimates, not a quote or a statement that PIPWISE is eligible.
- [Yoco's official pricing page](https://www.yoco.com/za/pricing/) lists online card rates starting at 2.95% + R2 (Core) and 2.80% + R2 (Pro), excluding VAT. The pages reviewed did not establish subscription-grade recurring API/webhook support for this use case, so Yoco is not selected.
- [The South African government's POPIA page](https://www.gov.za/documents/protection-personal-information-act) identifies the Act and its purpose. Applicability, operator duties, retention, cross-border processing and customer rights still require assessment for the actual business.

Payfast is a research candidate only, not a selected provider. Merchant eligibility, exact recurring API behavior, test-mode coverage, webhook signature verification, retries, cancellation, refunds, settlement timing, current negotiated fees and account prerequisites remain unverified. Paystack's official documentation requests were inaccessible during this review. Do not integrate or collect payments until these questions and the legal/operator prerequisites are resolved.

## Password recovery

There is no email service configured, so password reset is an administrator action, not an emailed reset link. From your own trusted machine, use the Worker-only setup secret and choose a new password. Do not store that secret in the browser or source code.

```sh
curl -X POST "$PIPWISE_URL/api/auth/reset" \
  -H "content-type: application/json" \
  -H "x-admin-secret: $PIPWISE_SETUP_SECRET" \
  -d '{"username":"YOUR_USERNAME","password":"A_NEW_PASSWORD_OF_AT_LEAST_12_CHARACTERS"}'
```

The reset revokes existing sessions. Keep terminal history and process visibility in mind when supplying a password; use a trusted device.

## What the analysis does

- Uses completed, validated OHLC candles only, in M15, H1, H4 and D1. A separate display-only forming candle is never included in analysis.
- Calculates EMA 50/200, Wilder RSI 14, MACD (12, 26, 9), ATR 14, swing support/resistance, previous completed daily high/low and 14-day average range.
- Requires aligned D1/H4/H1 EMA direction, confirming H4/H1 RSI and MACD, a 15-minute reversal candle, a 5–35 pip stop and a 2:1 planned reward/risk before considering a setup.
- Forces NO TRADE for stale/missing data, closed markets, conflicting conditions, oversized stops or insufficient broker-minimum sizing.
- Uses the user-entered USD/ZAR conversion and broker spread/commission assumptions. These are assumptions, not a live USD/ZAR quote or a broker execution guarantee.
- Caps configured per-trade risk at 1% (default 0.5%), checks the daily loss limit and trade count, and rounds position size down to the broker's unit increment.
- Stores daily reports by South African date. A report is not reused as a recommendation the following day.
- Stores manual journal records and calculates realized ZAR P/L from entered exit prices, with estimated spread and commission.

The chart uses a small native canvas renderer, so no third-party JavaScript is loaded. Authentication uses PBKDF2 password hashes, one-time account setup, HttpOnly/Secure/SameSite cookies, same-origin checks, rate-limited failed logins, and server-side authorization. Use HTTPS for any deployed instance. This is a personal research aid, not investment advice or a promise of profit.
