# PIPWISE

Private GBP/USD research dashboard for one user. The interface is dependency-free HTML, CSS and JavaScript. The backend is a Cloudflare Worker with D1 storage; it never places broker orders.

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
├── index.html             Private login and responsive dashboard
├── script.js              UI, API client, chart drawing and journal
├── styles.css             Responsive dark financial dashboard styles
├── worker.mjs             Authentication, BiQuote proxy, candle storage and validation
├── analysis.mjs           OHLC validation, indicators, analysis and sizing
├── schema.sql             D1 schema
├── wrangler.toml          Cloudflare Worker and D1 bindings
├── .assetsignore          Prevents server code, secrets and schema from public assets
├── _headers               Content Security Policy and static security headers
└── tests/
    ├── analysis.test.mjs  Indicator, data validation and position-size tests
    └── worker.test.mjs    Authentication boundary and security-header tests
```

## Local analysis tests

If Node.js is already available, its built-in test runner can be used; there are no npm dependencies:

```sh
node --test tests/*.test.mjs
```

The dashboard requires the Worker API, so serving static files alone is intentionally insufficient. Deployment does not require installing Node.js on your computer:

1. Use the existing Cloudflare Workers Builds project for this GitHub repository; keep its Worker name and D1 binding as configured in `wrangler.toml`.
2. In Cloudflare's D1 dashboard, open the `pipwise` database and run the contents of `schema.sql`. Its `CREATE TABLE IF NOT EXISTS` statements preserve existing account, settings, report and journal data while adding the candle store.
3. In the Worker settings, set `PIPWISE_SETUP_SECRET` as a secret. Do not put it in GitHub source, frontend code or a committed file.
4. Trigger a deployment through the configured Workers Builds workflow. Keep the project on Cloudflare's Free plan; verify account setup does not require a card and stop if it does.
5. Visit the Worker URL over HTTPS, choose **First-time setup**, and enter the setup secret to create the single account. Further registrations are rejected.

No BiQuote credential is needed. The Worker refreshes the quote no more often than every 20 seconds and OHLC snapshots no more than once per minute when requested; a healthy browser SignalR connection avoids recurring market polling. Stream disconnects use bounded exponential reconnect and a REST refresh. Provider `429` responses surface their `Retry-After` header. Stale data, closed markets, invalid bars, candle gaps and incomplete history force NO TRADE.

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
