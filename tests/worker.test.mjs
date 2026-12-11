import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import worker, { parseBiQuote } from "../worker.mjs";

const env = {
  DB: {
    prepare() {
      throw new Error("Unauthenticated requests must not access the database.");
    },
  },
};

test("private API data routes reject requests without a session", async () => {
  for (const path of ["/api/auth/me", "/api/market", "/api/market/candles", "/api/settings", "/api/reports", "/api/trades", "/api/news"]) {
    const response = await worker.fetch(new Request(`https://pipwise.example${path}`), env);
    assert.equal(response.status, 401, path);
    assert.equal((await response.json()).error, "Authentication required.", path);
    assert.equal(response.headers.get("cache-control"), "no-store", path);
  }
});

test("API responses include security headers", async () => {
  const response = await worker.fetch(new Request("https://pipwise.example/api/auth/me"), env);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.match(response.headers.get("content-security-policy"), /connect-src 'self' https:\/\/biquote\.io wss:\/\/biquote\.io/);
});

test("public branding assets are passed through to the Cloudflare asset binding", async () => {
  const paths = [
    ["/favicon.ico", "../favicon.ico", "image/vnd.microsoft.icon"],
    ["/favicon.svg", "../favicon.svg", "image/svg+xml"],
    ["/favicon-16x16.png", "../favicon-16x16.png", "image/png"],
    ["/favicon-32x32.png", "../favicon-32x32.png", "image/png"],
    ["/apple-touch-icon.png", "../apple-touch-icon.png", "image/png"],
    ["/android-chrome-192x192.png", "../android-chrome-192x192.png", "image/png"],
    ["/android-chrome-512x512.png", "../android-chrome-512x512.png", "image/png"],
    ["/site.webmanifest", "../site.webmanifest", "application/manifest+json"],
    ["/assets/pipwise-social-preview.png", "../assets/pipwise-social-preview.png", "image/png"],
  ];
  for (const [path, file, contentType] of paths) {
    let assetRequest;
    const assetContent = await readFile(new URL(file, import.meta.url));
    const response = await worker.fetch(new Request(`https://pipwise.example${path}`), {
      ASSETS: {
        async fetch(request) {
          assetRequest = request;
          return new Response(assetContent, { headers: { "content-type": contentType } });
        },
      },
    });
    assert.equal(new URL(assetRequest.url).pathname, path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), contentType);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), assetContent);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  }
});

test("deployment assets exclude server-side code, configuration, migrations, and tests", async () => {
  const ignored = new Set((await readFile(new URL("../.assetsignore", import.meta.url), "utf8"))
    .split(/\r?\n/).map((line) => line.trim()).filter(Boolean));
  for (const path of [
    "worker.mjs",
    "billing.mjs",
    "schema.sql",
    "wrangler.toml",
    "tests/**",
    "migrations/**",
    ".dev.vars",
    ".env",
  ]) {
    assert.ok(ignored.has(path), `${path} must not be deployed as a public asset`);
  }
});

test("customer registration rejects requests without an accepted same-origin header", async () => {
  const response = await worker.fetch(new Request("https://pipwise.example/api/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  }), env);
  assert.equal(response.status, 403);
});

test("initial setup status exposes only whether an operator account is needed", async () => {
  const response = await worker.fetch(new Request("https://pipwise.example/api/auth/setup-status"), {
    DB: { prepare: () => ({ first: async () => null }) },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { setupAvailable: true });
});

test("malformed login payloads are rejected before database access", async () => {
  const response = await worker.fetch(new Request("https://pipwise.example/api/auth/login", {
    method: "POST",
    headers: {
      origin: "https://pipwise.example",
      "content-type": "application/json",
    },
    body: "null",
  }), env);
  assert.equal(response.status, 400);
});

test("BiQuote quote parsing preserves indicative status and rejects other symbols", () => {
  const quote = parseBiQuote({
    symbol: "GBPUSD",
    bid: 1.25,
    ask: 1.2501,
    mid: 1.25005,
    spread: 0.0001,
    timestamp: "2026-12-09T12:00:00Z",
    marketState: "closed",
    stale: true,
    quoteAgeSeconds: 600,
    source: "Broker 1",
  });
  assert.equal(quote.price, 1.25005);
  assert.equal(quote.marketState, "closed");
  assert.equal(quote.stale, true);
  assert.equal(quote.source, "Broker 1");
  assert.throws(() => parseBiQuote({
    symbol: "EURUSD",
    bid: 1.25,
    ask: 1.2501,
    mid: 1.25005,
    timestamp: "2026-12-09T12:00:00Z",
  }), /different currency pair/);
  assert.throws(() => parseBiQuote({
    symbol: "GBPUSD",
    bid: 1.2502,
    ask: 1.2501,
    mid: 1.25015,
    timestamp: "2026-12-09T12:00:00Z",
  }), /crossed/);
});

test("market endpoint persists provider closed bars and excludes forming bars from analysis", async (t) => {
  const cache = new Map();
  const candles = new Map();
  const now = Date.now();
  const token = "market-route-session";
  const database = {
    prepare(sql) {
      let params = [];
      return {
        async all() {
          if (sql.includes("pragma_table_info('users')")) {
            return { results: ["id", "username", "email", "role", "status"].map((name) => ({ name })) };
          }
          return { results: [] };
        },
        bind(...values) {
          params = values;
          return {
            async first() {
              if (sql.includes("FROM sessions") && sql.includes("JOIN users")) {
                return { id: 1, username: "private", role: "admin", status: "active" };
              }
              if (sql.includes("SELECT role, status")) {
                return { role: "admin", status: "active", email: null };
              }
              if (sql.startsWith("SELECT payload_json")) return cache.get(params[0]) ?? null;
              return null;
            },
            async all() {
              if (sql.includes("pragma_table_info('users')")) {
                return { results: ["id", "username", "email", "role", "status"].map((name) => ({ name })) };
              }
              if (sql.startsWith("SELECT candle_timestamp")) {
                return {
                  results: (candles.get(params[0]) ?? [])
                    .sort((a, b) => b.candle_timestamp - a.candle_timestamp)
                    .slice(0, 500),
                };
              }
              return { results: [] };
            },
            async run() {
              if (sql.startsWith("INSERT INTO market_cache")) {
                cache.set(params[0], { payload_json: params[1], fetched_at: params[2] });
              }
              return { success: true };
            },
            params: () => params,
            sql,
          };
        },
      };
    },
    async batch(statements) {
      for (const statement of statements) {
        const [timeframe, timestamp, open, high, low, close, volume] = statement.params();
        const rows = candles.get(timeframe) ?? [];
        const existing = rows.find((row) => row.candle_timestamp === timestamp);
        const row = { candle_timestamp: timestamp, open, high, low, close, volume };
        if (existing) Object.assign(existing, row);
        else rows.push(row);
        candles.set(timeframe, rows);
      }
      return [];
    },
  };
  const durationFor = { "15m": 15 * 60_000, "1h": 60 * 60_000, "4h": 4 * 60 * 60_000, "1d": 24 * 60 * 60_000 };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    if (url.pathname === "/api/GBPUSD") {
      return Response.json({
        symbol: "GBPUSD", bid: 1.25, ask: 1.2501, mid: 1.25005,
        spread: 0.0001, timestamp: new Date(now).toISOString(),
        marketState: "open", stale: false, quoteAgeSeconds: 0, source: "Test upstream",
      });
    }
    const interval = url.searchParams.get("interval");
    const duration = durationFor[interval];
    const openTime = Math.floor(now / duration) * duration;
    return Response.json({
      symbol: "GBPUSD",
      interval,
      bars: [
        { openTime: new Date(openTime).toISOString(), open: 1.25, high: 1.251, low: 1.249, close: 1.2505, volume: 0, isOpen: true },
        { openTime: new Date(openTime - duration).toISOString(), open: 1.25, high: 1.251, low: 1.249, close: 1.2505, volume: 0, isOpen: false },
      ],
    });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const response = await worker.fetch(new Request("https://pipwise.example/api/market", {
    headers: { cookie: `pipwise_session=${token}` },
  }), { DB: database });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.source, "BiQuote");
  assert.equal(payload.candles.H1.length, 1);
  assert.equal(payload.forming.H1.forming, true);
  assert.equal(payload.analysis.recommendation, "NO TRADE");
  assert.match(payload.analysis.reasons[0], /Not enough complete candles/);
  assert.equal((candles.get("H1") ?? []).length, 1);
});
