# PIPWISE

PIPWISE is a private GBP/USD research dashboard being prepared for a subscription-based, multi-user service. The dependency-free HTML, CSS and JavaScript frontend and Cloudflare Worker/D1 backend preserve per-user settings, reports, journal entries and manually entered news. PIPWISE does not place broker orders.

The interface uses a consistent light theme and includes responsive public, account and research views. Cookie choices are stored in the browser; only the necessary sign-in session cookie is used, and no analytics or marketing scripts are installed.

Local code implements customer-first registration, authenticated Paystack checkout, direct server-side payment verification, recurring billing and customer subscription controls. The checkout switches are prepared for public registration and checkout: `PIPWISE_CHECKOUT_ENABLED=true` is in Wrangler configuration, and migration `0004_customer_first_checkout.sql` enables the D1 setting. Actual checkout remains unavailable until valid Paystack credentials, production plan codes and the token-encryption key are configured. Every new account has a password-hashed credential and a secure session before checkout; payments are bound to that account's stored email and user ID. Email addresses are unverified billing contacts, not login identities; customers sign in with their unique username because no email-delivery or verification service is used. Migration `0005_unverified_email_contact.sql` removes only the unique-email index and preserves existing account rows. A frontend redirect or webhook alone never grants access.

## Market data and history limits

BiQuote's no-key REST/SignalR endpoints remain the primary GBP/USD indicative source. The Worker now fails over per quote/timeframe to Yahoo Finance's public chart endpoint, then to stored validated candles when both providers fail. The Yahoo endpoint is unofficial, indicative/delayed, has no availability guarantee, and has not been verified as a contracted feed. The implementation and failover are covered by local fixture tests; that does not establish live provider availability. No new credential or paid service is required. The browser's optional read-only live stream remains BiQuote-only.

The Worker validates OHLC relationships, closed-bar timestamps and timeframe alignment, removes duplicate timestamps, reports unexpected gaps, and retains usable history rather than rejecting an entire briefing because one interval is incomplete. Yahoo fallback uses 15-minute bars for M15, hourly bars for H1, contiguous groups of four hourly bars for H4, and daily bars for D1. No prices or missing candles are synthesized. A quote derived from the last candle close is explicitly labelled as a historical close, not a live quote. Freshness and indicative-source labels are independent of broker execution prices.

Daily briefs can include incomplete timeframes: indicator values remain unavailable where warm-up data is insufficient, while other validated intervals still contribute context and ranked BUY/SELL candidates. The explained directional bias weights D1/H4/H1/M15 at 40/30/20/10 and excludes timeframes without validated evidence. The fixed 121-point confluence model is normalized to 0–100; missing evidence is excluded, and invalidated or expired candidates have zero ranking score. ACTIVE is reserved for a fresh quote, usable spread, aligned D1/H4/H1 trend and momentum, a closed M15 confirmation, and valid risk levels. Lifecycle states distinguish ACTIVE, PENDING, INVALIDATED, EXPIRED and BLOCKED_BY_RISK; a technically valid setup blocked by capital or daily limits is not an executable trade. Daily expiry uses 22:00 SAST. NO TRADE does not conceal the rest of the briefing. News/calendar events remain manual and are never invented.

## Free hosting and storage

The current [Cloudflare Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) lists a Workers Free plan (100,000 requests per day; 10 ms CPU per request). The [D1 pricing page](https://developers.cloudflare.com/d1/platform/pricing/) lists free daily allowances of 5 million rows read and 100,000 rows written, with 5 GB of total included storage. PIPWISE uses one Worker and one D1 database and does not configure a paid plan. Deploy to the free `workers.dev` address; a custom domain is not required.

Cloudflare account signup and payment-method requirements depend on the current signup flow and region; they are not established by the published usage limits. **Before proceeding, verify that account signup and activation do not ask for a payment card. If they do, stop rather than entering one or upgrading.** No external hosting account has been created as part of this source change.

These pricing pages were checked on 2026-12-09. Free-tier terms can change; recheck the linked official pages before deployment. Do not select a paid plan, paid add-on, trial or billing upgrade.

## Project files

```text
.
├── index.html             Public product page, private login, dashboard and admin UI
├── script.js              UI, API client, chart drawing and journal
├── styles.css             Responsive light financial workspace styles
├── worker.mjs             Authentication, billing, provider failover and scheduled reports
├── billing.mjs            Paystack and provider-token cryptography
├── analysis.mjs           OHLC validation, indicators, analysis and sizing
├── schema.sql             D1 schema
├── migrations/            Forward-only D1 upgrades
├── wrangler.toml          Cloudflare Worker and D1 bindings
├── .assetsignore          Prevents server code, secrets and schema from public assets
├── _headers               Content Security Policy and static security headers
└── tests/
    ├── analysis.test.mjs  Indicator, data validation and position-size tests
    ├── migration.test.mjs Legacy data preservation and admin bootstrap tests
    ├── billing.test.mjs   Registration, checkout, ownership and payment tests
    ├── cookie-preferences.test.mjs Cookie consent persistence and validation tests
    └── worker.test.mjs    Authentication, routing and security-header tests
```

## Local analysis tests

If Node.js is already available, its built-in test runner can be used; there are no npm dependencies:

```sh
node --test tests/*.test.mjs
```

The dashboard requires the Worker API, so serving static files alone is intentionally insufficient. The migrations have only been exercised against local in-memory databases; no production migration or configuration has been changed by this work. Before deploying this Worker, prepare D1 first because the application depends on the paid-platform migrations:

1. Keep the existing Cloudflare Workers Builds project, Worker name and D1 binding from `wrangler.toml`. Do not select a paid plan or add paid infrastructure.
2. For an existing installation, confirm the D1 database ID in `wrangler.toml` is the intended production database, inspect `wrangler d1 migrations list pipwise --remote`, and verify `kgosi_fx` exists exactly once. Record pre-migration counts for the account's sessions, preferences, reports and trades. Verify `users.id` is an `INTEGER PRIMARY KEY`, the legacy user columns are intact, the paid-platform columns and object names are unused, and `idx_only_one_private_user` is the expected unique constant-expression index from `schema.sql`. After any failed D1 Console attempt, recheck all schema objects, including `_pipwise_paid_platform_precondition`; do not assume the Console rolled back the entire script. If `0001_paid_platform.sql` is already recorded as applied, do not edit or rerun it; inspect the schema and create a forward-only migration instead. Take and verify a restorable backup.
3. Only after explicit approval and a verified restorable backup, apply the pending migration(s) through `wrangler d1 migrations apply pipwise --remote`. Wrangler's D1 migration runner tracks filenames and applies each migration transactionally; never paste SQL into a console or use `wrangler d1 execute --file` for these upgrades. D1 rejects explicit transaction-control statements; let the migration runner manage transactions. `0001_paid_platform.sql` fails closed on unexpected legacy schema or conflicting objects. If `0001_paid_platform.sql` is already recorded as applied, do not edit or rerun it; later numbered migrations add forward-only changes. Migration `0006_recommendation_history.sql` adds an empty, user-scoped recommendation-history table; it preserves existing users, preferences, reports and manual trades. Inspect migration status and schema after any failure before retrying or deploying. Before applying `0005`, tell existing customers that sign-in uses their username rather than email; the username is shown in the signed-in account menu.
4. For a brand-new database only, initialize the base `schema.sql`, then apply migrations `0001_paid_platform.sql` through `0006_recommendation_history.sql` through Wrangler's D1 migration workflow. Migrations `0005` and `0006` do not delete or rewrite user data. If there are no existing users, the sign-in screen offers a one-time operator account setup protected by `PIPWISE_SETUP_SECRET`; this does not create a customer account.
5. In Worker settings, set `PIPWISE_SETUP_SECRET` as a secret. Never put it in GitHub source, frontend code or a committed file.
6. After D1 is ready and post-migration checks pass, deploy from the repository root with `npx wrangler deploy`, or use the existing Workers Builds workflow. Do not deploy code that expects the new schema before all pending migrations succeed. Review migrations `0005` and `0006` and their effects before applying them to any existing database.
7. Use the existing admin account to review plan names, intervals, prices, features and visibility, and publish the verified business/contact details and final customer terms. Plan history is retained; catalog changes do not rewrite a subscription's accepted price.

### Billing configuration

The public checkout switches are enabled in source configuration, but checkout fails closed until all of the following bindings/secrets are valid:

- Worker secrets: `PAYSTACK_SECRET_KEY`, `PAYSTACK_PLAN_MONTHLY`, `PAYSTACK_PLAN_ANNUAL`, and `PIPWISE_TOKEN_ENCRYPTION_KEY`. No email provider, domain, or mail-delivery credential is needed.
- The Paystack plan codes must refer to the correct ZAR monthly and annual plans. The server checks each provider plan's code, amount, currency and interval before checkout; the browser cannot set the charge amount.
- Monthly and annual prices are fixed server-side at ZAR 149.00 and ZAR 1,490.00. Other plan keys may be saved as disabled drafts but cannot be published or purchased. Hosted Paystack redirect checkout does not require a browser public key.
- `PIPWISE_TOKEN_ENCRYPTION_KEY` must decode from base64 to exactly 32 random bytes. Generate it on a trusted machine with `openssl rand -base64 32`; put the result directly into the Worker secret configuration, not chat, source control, or a local project file. Losing or rotating this key prevents decryption of stored provider subscription tokens.
- The Worker switch is set to `true` in `wrangler.toml`, and migration `0004` opens the D1 switch. Both checks are enforced server-side. The Paystack secret, valid plan codes, and valid encryption key remain required.
- Configure Paystack's webhook URL as `https://<deployed-workers.dev-host>/api/payments/paystack/webhook`. Hosted Paystack checkout works without a custom domain or browser public key. After checkout returns, the authenticated page asks the server to verify the transaction directly with Paystack. Signed webhooks also trigger direct Paystack verification. Only the matching authenticated account is activated.

From the repository root, after confirming the Wrangler account and D1 database ID are the intended production resources, the configuration/deploy commands are:

```sh
npx wrangler secret put PAYSTACK_SECRET_KEY
npx wrangler secret put PAYSTACK_PLAN_MONTHLY
npx wrangler secret put PAYSTACK_PLAN_ANNUAL
npx wrangler secret put PIPWISE_TOKEN_ENCRYPTION_KEY
npx wrangler d1 migrations apply pipwise --remote
npx wrangler deploy
```

Wrangler prompts for each secret value; use the live Paystack secret and production plan codes only for the production deployment. Generate the encryption key on a trusted machine with `openssl rand -base64 32` and enter it at the Wrangler prompt; do not put it in source, shell arguments, terminal history, chat or GitHub. Do not apply a migration or deploy until the backup/schema checks above are complete. The source switches are prepared, but live checkout and activation are **not verified** until the deployed registration → checkout → Paystack payment → same-account activation journey is exercised successfully.

For a new installation, set the administrator setup/recovery secret once with `npx wrangler secret put PIPWISE_SETUP_SECRET`. Do not replace an existing value unless intentionally rotating it.

No market-data credential is needed. BiQuote quote and candle requests use short D1 caches; Yahoo fallback is attempted separately and is not blocked by a BiQuote `429` cooldown. The configured single `*/15 * * * *` Worker cron continues subscription expiry and, during the forex trading week, refreshes the briefing, session context, opportunity statuses and each entitled user's daily report. An atomic D1 cache-row lease prevents overlapping market-analysis jobs; report upserts are keyed by user and SAST trading date. The signed-in browser also refreshes closed-candle analysis every 15 minutes while its BiQuote stream is connected. Scheduled writes do not alter user preferences, trades, or production schema.

## Subscription launch blockers

Paystack integration and the enabled switches in source do not establish that the business is eligible to accept payments in South Africa or that a Paystack account is ready for production. Verify merchant eligibility, recurring-payment behavior, fees, settlement timing, refund/dispute handling, and account prerequisites directly with Paystack; test the complete registration, checkout, webhook, direct payment-verification, activation, cancellation and renewal paths in its test environment before any live charge. Confirm production plan codes and amounts against the published customer terms. Migration `0004` updates untouched seeded plan descriptions with monthly/annual renewal and cancellation language while retaining prior plan history; review this and the final customer terms before launch. Signed refund events update payment records; completed full refunds revoke access, while partial refunds currently preserve access. Dispute creation/reminders suspend access, and restoration requires a provider-verified successful resolution. These behaviors still require sandbox validation and an explicit published partial-refund policy. The application does not implement an upgrade during an active paid period. Cancellation is intended to stop future renewals while preserving access to the already-paid period; validate provider behavior before relying on it. Do not collect customer payments manually through the dashboard.

Subscription expiry is enforced on every entitlement check and a Worker cron job transitions ended active or past-due subscriptions to `expired`. Stale checkouts are reconciled against Paystack before being marked failed; a provider transaction that still reports `pending` remains blocked rather than risking a second charge. Each payment's owner, email and selected plan are fixed in the pending transaction record and are not accepted from checkout form fields.

The public terms, privacy and contact copy is preliminary and explicitly incomplete. It includes a general forex risk disclosure, but it does not replace final legal documents. Identify the operator and obtain appropriate South African legal review, including applicable privacy, consumer, refund and cancellation requirements, before accepting customers. Do not treat `noindex`, robots metadata or any frontend restriction as an access-control mechanism; private data remains protected by Worker authentication and user-scoped database queries.

### Provider research (checked 2026-12-10)

- [Payfast's official recurring-payments overview](https://payfast.io/features/subscriptions/) describes card tokenization, recurring billing and custom API integrations. Its [published fee page](https://payfast.io/fees/) lists card fees of 3.2% + R2 per transaction, and R2 per refund; listed fees exclude VAT. At the listed prices, the card processing estimates are about R6.77 on R149 and R49.68 on R1,490, before VAT and any other charges. These are estimates, not a quote or a statement that PIPWISE is eligible.
- [Paystack's payment documentation](https://paystack.com/docs/payments/accept-payments/), [recurring-charge documentation](https://paystack.com/docs/payments/recurring-charges/), [transaction verification documentation](https://paystack.com/docs/payments/verify-payments/), and [webhook documentation](https://paystack.com/docs/payments/webhooks/) were used for the local integration. The code verifies charges independently through the Paystack API and validates webhook signatures; this is not a substitute for provider sandbox tests or production merchant approval.
- [Yoco's official pricing page](https://www.yoco.com/za/pricing/) lists online card rates starting at 2.95% + R2 (Core) and 2.80% + R2 (Pro), excluding VAT. The pages reviewed did not establish subscription-grade recurring API/webhook support for this use case, so Yoco is not selected.
- [The South African government's POPIA page](https://www.gov.za/documents/protection-personal-information-act) identifies the Act and its purpose. Applicability, operator duties, retention, cross-border processing and customer rights still require assessment for the actual business.

Payfast and Yoco remain research candidates only; Paystack is selected for the code integration. Merchant eligibility, current negotiated fees, settlement, sandbox event behavior, and account prerequisites remain unverified. Do not accept live payments until these questions and the legal/operator prerequisites are resolved, even though the technical checkout switches are prepared as enabled.

## Password recovery

There is deliberately no email-based recovery: signup email is not verified, and the service has no email provider. Customers must not treat a submitted email address as proof of identity. Forgotten passwords require operator-assisted reset after the operator independently verifies the requester; the reset endpoint requires the Worker-only setup secret, stores a new PBKDF2 hash and revokes existing sessions. Until a verified support process is published, a customer who forgets their password may be unable to regain the account.

```sh
curl -X POST "$PIPWISE_URL/api/auth/reset" \
  -H "content-type: application/json" \
  -H "x-admin-secret: $PIPWISE_SETUP_SECRET" \
  -d '{"username":"YOUR_USERNAME","password":"A_NEW_PASSWORD_OF_AT_LEAST_12_CHARACTERS"}'
```

The reset revokes existing sessions. Keep terminal history and process visibility in mind when supplying a password; use a trusted device.

## What the analysis does

- Uses completed, validated OHLC candles only, in M15, H1, H4 and D1. A separate display-only forming candle is never included in analysis. Partial histories and unexpected gaps are disclosed rather than used as a blanket no-analysis gate.
- Calculates EMA 20/50/200, Wilder RSI 14, MACD (12, 26, 9), ATR 14, swing support/resistance, HH/HL or LH/LL structure, and previous-day/14-day range where data permits. It identifies simple three-candle fair-value gaps, liquidity sweeps, candle confirmation, pullbacks and breakout-retests only when closed OHLC supports them.
- Evaluates BUY and SELL independently with a fixed, normalized confluence score and explanations for supporting, conflicting and unavailable evidence. A weighted 40/30/20/10 timeframe bias excludes unavailable evidence rather than treating it as neutral. A lower-timeframe signal cannot become ACTIVE against D1/H4/H1 trend/momentum. ACTIVE requires a fresh indicative quote, known spread within 2.5 pips, closed M15 confirmation, a 5–35 pip stop, and 2R to TP2. Lifecycle states distinguish PENDING, INVALIDATED, EXPIRED and technically valid but financially blocked setups.
- Includes Asian (00–09), London (09–18) and New York (15–24) approximate SAST session summaries, observed session range, volatility context, breakout/reversal conditions, and timeframe agreement. Session windows are research guides, not exchange schedules.
- Includes three take-profit levels, entry zone, stop, expiry at 22:00 SAST, required confirmation, invalidation, confidence/confluence factors, and user-specific suggested sizing/risk in ZAR when a valid stop is available.
- Keeps unavailable quote/history separate from neutral market structure. Stale/closed/unavailable source data can never produce an ACTIVE setup.
- Uses the user-entered USD/ZAR conversion and broker spread/commission assumptions. These are assumptions, not a live USD/ZAR quote or a broker execution guarantee.
- Caps configured per-trade risk at the existing 1% maximum (default 0.5%), checks the daily loss limit and trade count, and rounds position size down to the broker's unit increment. If the broker minimum exceeds the budget, the opportunity is marked unsuitable for the configured capital; the app does not suggest increasing risk.
- Stores daily reports by South African date. A report is not reused as a recommendation the following day.
- Stores each user's most recently generated opportunity and a separate chronological recommendation history, including its original market/analysis snapshot and UTC lifecycle timestamps. The Overview formats these timestamps in SAST and retains the latest record even after expiry or invalidation. Existing reports and manual journal trades are not converted into recommendations, and outcomes are not inferred without broker execution data.
- Stores manual journal records and calculates realized ZAR P/L from entered exit prices, with estimated spread and commission.

The chart uses a small native canvas renderer, so no third-party JavaScript is loaded. Authentication uses PBKDF2 password hashes, one-time account setup, HttpOnly/Secure/SameSite cookies, same-origin checks, rate-limited failed logins, and server-side authorization. Use HTTPS for any deployed instance. This is a personal research aid, not investment advice or a promise of profit.
