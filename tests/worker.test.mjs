import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import worker, {
  parseBiQuote,
  parseYahooChart,
  mergeCandleHistory,
  persistRecommendation,
  reconcileScheduledSetups,
  scheduledMarketAnalysis,
  selectLatestRecommendation,
  sizeOpportunitiesForUser,
} from "../worker.mjs";

const env = {
  DB: {
    prepare() {
      throw new Error("Unauthenticated requests must not access the database.");
    },
  },
};

test("private API data routes reject requests without a session", async () => {
  for (const path of ["/api/auth/me", "/api/market", "/api/market/candles", "/api/settings", "/api/reports", "/api/trades", "/api/news", "/api/recommendations"]) {
    const response = await worker.fetch(new Request(`https://pipwise.example${path}`), env);
    assert.equal(response.status, 401, path);
    assert.equal((await response.json()).error, "Authentication required.", path);
    assert.equal(response.headers.get("cache-control"), "no-store", path);
  }
});

test("latest recommendation selection uses actual creation time and a stable ID tie-breaker", () => {
  const rows = [
    { id: 8, created_at: "2026-12-17T10:00:00.000Z" },
    { id: 3, created_at: "2026-12-17T15:00:00.000Z" },
    { id: 4, created_at: "2026-12-17T15:00:00.000Z" },
  ];
  assert.equal(selectLatestRecommendation(rows).id, 4);
  assert.equal(selectLatestRecommendation([]), null);
});

test("market analysis can continue when recommendation migration is missing", async () => {
  const result = await persistRecommendation({
    DB: {
      prepare() {
        return {
          bind() {
            return {
              async all() {
                throw new Error("D1_ERROR: no such table: recommendations: SQLITE_ERROR");
              },
            };
          },
        };
      },
    },
  }, 1, { opportunities: [] }, null, "test");
  assert.equal(result, false);
});

test("recommendation API expires elapsed setups before returning the latest record", async () => {
  const token = "recommendation-route-session";
  let hasRecommendationTable = true;
  const records = [{
    id: 9,
    instrument: "GBP/USD",
    direction: "SELL",
    status: "ACTIVE",
    created_at: "2026-12-17T18:00:00.000Z",
    updated_at: "2026-12-17T18:00:00.000Z",
    valid_until: "2000-01-01T00:00:00.000Z",
    invalidated_at: null,
    expired_at: null,
    confidence: 72,
    entry_price: 1.25,
    entry_low: 1.249,
    entry_high: 1.251,
    stop_loss: 1.26,
    take_profit_1: 1.24,
    take_profit_2: 1.23,
    take_profit_3: 1.22,
    risk_reward: 2,
    market_price_at_generation: 1.25,
    latest_market_price: 1.24,
    snapshot_json: JSON.stringify({ selectedOpportunity: { direction: "SELL" } }),
  }];
  const database = {
    prepare(sql) {
      return {
        async all() {
          if (sql.includes("pragma_table_info('users')")) {
            return { results: ["id", "username", "email", "role", "status"].map((name) => ({ name })) };
          }
          return { results: [] };
        },
        bind(...params) {
          return {
            async first() {
              if (sql.includes("FROM sessions")) return { id: 1, username: "private" };
              if (sql.includes("FROM users WHERE id")) return { role: "admin", status: "active", email: null };
              if (sql.includes("sqlite_master")) return hasRecommendationTable ? { 1: 1 } : null;
              return null;
            },
            async all() {
              if (sql.includes("pragma_table_info('users')")) {
                return { results: ["id", "username", "email", "role", "status"].map((name) => ({ name })) };
              }
              if (sql.includes("FROM recommendations")) return { results: [...records] };
              return { results: [] };
            },
            async run() {
              if (sql.includes("UPDATE recommendations")) {
                for (const record of records) {
                  if (record.status === "ACTIVE" && Date.parse(record.valid_until) <= Date.parse(params[3])) {
                    record.status = "EXPIRED";
                    record.updated_at = params[0];
                    record.expired_at = record.expired_at ?? params[1];
                  }
                }
              }
              return { success: true };
            },
          };
        },
      };
    },
  };
  const response = await worker.fetch(new Request("https://pipwise.example/api/recommendations", {
    headers: { cookie: `pipwise_session=${token}` },
  }), { DB: database });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.latest.status, "EXPIRED");
  assert.equal(payload.latest.expiredAt, payload.latest.updatedAt);
  assert.equal(payload.latestValid, null);
  assert.equal(payload.history.length, 1);

  hasRecommendationTable = false;
  const unavailable = await worker.fetch(new Request("https://pipwise.example/api/recommendations", {
    headers: { cookie: `pipwise_session=${token}` },
  }), { DB: database });
  assert.equal(unavailable.status, 503);
  assert.match((await unavailable.json()).error, /migration 0006_recommendation_history\.sql/);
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

test("Yahoo Finance chart fallback validates and normalizes GBP/USD candles", () => {
  const now = Date.parse("2026-12-09T12:15:00Z");
  const body = {
    chart: {
      result: [{
        meta: { symbol: "GBPUSD=X" },
        timestamp: [Date.parse("2026-12-09T11:45:00Z") / 1000],
        indicators: { quote: [{ open: [1.25], high: [1.26], low: [1.24], close: [1.255], volume: [0] }] },
      }],
    },
  };
  const candles = parseYahooChart(body, "M15", now);
  assert.equal(candles.length, 1);
  assert.equal(candles[0].close, 1.255);
  assert.throws(() => parseYahooChart({ chart: { result: [] } }, "M15", now), /no GBP\/USD chart history/);
});

test("alternate candle history fills missing timestamps without replacing primary candles", () => {
  const start = Date.parse("2026-12-09T12:00:00Z");
  const makeCandle = (index, close) => ({
    timestamp: start + index * 15 * 60_000,
    open: close - 0.0001,
    high: close + 0.0001,
    low: close - 0.0002,
    close,
    volume: 0,
  });
  const merged = mergeCandleHistory([
    makeCandle(0, 1.25),
    makeCandle(2, 1.252),
  ], [
    makeCandle(1, 1.251),
    makeCandle(2, 1.253),
  ], "M15");
  assert.deepEqual(merged.map((candle) => candle.timestamp), [
    start, start + 15 * 60_000, start + 30 * 60_000,
  ]);
  assert.equal(merged[2].close, 1.252);
});

test("a crossed setup stop invalidates the previous opportunity", () => {
  const now = Date.parse("2026-12-17T12:00:00Z");
  const report = reconcileScheduledSetups({
    recommendation: "BUY",
    opportunities: [
      { direction: "BUY", status: "PENDING", score: 40, reasons: ["No fresh confirmation."] },
      { direction: "SELL", status: "INVALIDATED", score: 10, reasons: [] },
    ],
  }, {
    opportunities: [{
      direction: "BUY",
      status: "ACTIVE",
      stopLoss: 1.24,
      expiresAt: new Date(now + 60 * 60_000).toISOString(),
      entryZone: { low: 1.25, high: 1.251 },
    }],
  }, { price: 1.239 }, now);
  assert.equal(report.opportunities[0].status, "INVALIDATED");
  assert.equal(report.opportunities[0].stopLoss, 1.24);
  assert.equal(report.recommendation, "NO TRADE");
  assert.equal(report.opportunities[0].rankScore, 0);
});

test("expired opportunity is marked EXPIRED even when no previous report exists", () => {
  const now = Date.parse("2026-12-17T20:30:00Z");
  const report = reconcileScheduledSetups({
    recommendation: "BUY",
    opportunities: [{
      direction: "BUY",
      status: "ACTIVE",
      score: 82,
      rankScore: 82,
      expiresAt: "2026-12-17T20:00:00.000Z",
      reasons: ["Technically aligned."],
    }],
  }, null, { price: 1.25 }, now);
  assert.equal(report.opportunities[0].status, "EXPIRED");
  assert.equal(report.opportunities[0].rankScore, 0);
  assert.equal(report.recommendation, "NO TRADE");
});

test("user risk limits keep undersized opportunities from becoming ACTIVE", async () => {
  const analysis = {
    recommendation: "BUY",
    opportunities: [{
      direction: "BUY",
      status: "ACTIVE",
      stopPips: 10,
      entryZone: { low: 1.25, high: 1.251 },
      stopLoss: 1.24,
      takeProfits: [1.26, 1.27, 1.28],
      riskReward: 2,
      reasons: [],
    }],
  };
  const env = {
    DB: {
      prepare(sql) {
        return {
          bind() { return this; },
          async first() {
            if (sql.includes("SELECT COALESCE(SUM(pnl_zar)")) return { realized: 0 };
            if (sql.includes("SELECT COUNT(*) AS count FROM trades")) return { count: 0 };
            return null;
          },
          async all() { return { results: [] }; },
        };
      },
    },
  };
  await sizeOpportunitiesForUser(analysis, env, 1, {
    balanceZar: 450, riskPercent: 0.5, usdZar: 18,
    minimumUnits: 1000, unitStep: 1000,
    spreadPips: 1.5, commissionPerStandardLotZar: 0,
    maxDailyLossPercent: 1, maxTradesPerDay: 2,
  }, { spread: 0.00015 });
  assert.equal(analysis.opportunities[0].status, "BLOCKED_BY_RISK");
  assert.equal(analysis.opportunities[0].technicalStatus, "VALID");
  assert.equal(analysis.opportunities[0].risk.positionTooLarge, true);
  assert.equal(analysis.opportunities[0].risk.units, 0);
  assert.equal(analysis.recommendation, "NO TRADE");
});

test("maximum daily trade and loss limits block otherwise valid technical setups", async () => {
  const settings = {
    balanceZar: 500_000, riskPercent: 0.5, usdZar: 18,
    minimumUnits: 1000, unitStep: 1000,
    spreadPips: 1.5, commissionPerStandardLotZar: 0,
    maxDailyLossPercent: 1, maxTradesPerDay: 2,
  };
  for (const [realized, count, reason] of [
    [0, 2, "DAILY TRADE LIMIT"],
    [-5000, 0, "DAILY LOSS LIMIT"],
  ]) {
    const analysis = {
      recommendation: "BUY",
      opportunities: [{
        direction: "BUY", status: "ACTIVE", technicalStatus: "VALID", stopPips: 10,
        entryZone: { low: 1.25, high: 1.251 }, stopLoss: 1.24,
        takeProfits: [1.26, 1.27, 1.28], riskReward: 2, reasons: [],
      }],
    };
    const env = {
      DB: {
        prepare(sql) {
          return {
            bind() { return this; },
            async first() {
              if (sql.includes("SELECT COALESCE(SUM(pnl_zar)")) return { realized };
              if (sql.includes("SELECT COUNT(*) AS count FROM trades")) return { count };
              return null;
            },
            async all() { return { results: [] }; },
          };
        },
      },
    };
    await sizeOpportunitiesForUser(analysis, env, 1, settings, { spread: 0.00015 });
    assert.equal(analysis.opportunities[0].status, "BLOCKED_BY_RISK");
    assert.equal(analysis.opportunities[0].technicalStatus, "VALID");
    assert.equal(analysis.opportunities[0].risk.status, reason);
    assert.equal(analysis.recommendation, "NO TRADE");
  }
});

test("market endpoint fails over one BiQuote outage and keeps other usable data", async (t) => {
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
    if (url.pathname === "/api/GBPUSD/ohlc" && url.searchParams.get("interval") === "15m") {
      return Response.json({ message: "provider unavailable" }, { status: 503 });
    }
    if (url.hostname === "query1.finance.yahoo.com") {
      const interval = url.searchParams.get("interval");
      assert.equal(interval, "15m");
      const end = Math.floor(now / (15 * 60_000)) * 900;
      return Response.json({
        chart: {
          result: [{
            meta: { symbol: "GBPUSD=X" },
            timestamp: [end - 2700, end - 1800, end - 900],
            indicators: {
              quote: [{
                open: [1.25, 1.2501, 1.2502],
                high: [1.251, 1.2511, 1.2512],
                low: [1.249, 1.2491, 1.2492],
                close: [1.2501, 1.2502, 1.2503],
                volume: [0, 0, 0],
              }],
            },
          }],
        },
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
  assert.match(payload.source, /BiQuote/);
  assert.match(payload.source, /Yahoo Finance/, payload.providerNote);
  assert.equal(payload.providerSources.M15, "Yahoo Finance");
  assert.equal(payload.candles.M15.length, 3);
  assert.equal(payload.candles.H1.length, 1);
  assert.equal(payload.forming.H1.forming, true);
  assert.equal(payload.analysis.recommendation, "NO TRADE");
  assert.ok(payload.analysis.reasons.some((reason) => /partial|candidate/i.test(reason)));
  assert.equal((candles.get("H1") ?? []).length, 1);
});

test("scheduled trading-day analysis refreshes and persists an idempotent user briefing", async (t) => {
  const cache = new Map();
  const candles = new Map();
  let savedReport;
  const database = {
    prepare(sql) {
      let params = [];
      return {
        bind(...values) { params = values; return this; },
        params: () => params,
        async first() {
          if (sql.includes("SELECT payload_json")) return cache.get(params[0]) ?? null;
          if (sql.startsWith("SELECT role, status")) return { role: "admin", status: "active", email: null };
          if (sql.includes("SELECT settings_json")) return null;
          if (sql.includes("SELECT COALESCE(SUM(pnl_zar)")) return { realized: 0 };
          if (sql.includes("SELECT COUNT(*) AS count FROM trades")) return { count: 0 };
          if (sql.includes("SELECT report_json FROM reports")) return null;
          return null;
        },
        async all() {
          if (sql.includes("pragma_table_info('users')")) {
            return { results: ["id", "username", "role", "status", "email"].map((name) => ({ name })) };
          }
          if (sql.startsWith("SELECT id, username FROM users")) {
            return { results: [{ id: 1, username: "operator" }] };
          }
          if (sql.startsWith("SELECT candle_timestamp")) {
            return { results: (candles.get(params[0]) ?? []).slice().sort((a, b) => b.candle_timestamp - a.candle_timestamp) };
          }
          return { results: [] };
        },
        async run() {
          if (sql.startsWith("INSERT INTO market_cache")) {
            cache.set(params[0], { payload_json: params[1], fetched_at: params[2] });
            return { meta: { changes: 1 } };
          }
          if (sql.startsWith("UPDATE market_cache")) {
            const lock = cache.get("scheduled:market-analysis");
            if (lock?.payload_json === params[0]) lock.fetched_at = 0;
          }
          if (sql.startsWith("INSERT INTO reports")) savedReport = JSON.parse(params[2]);
          return { meta: { changes: 1 } };
        },
      };
    },
    async batch(statements) {
      for (const statement of statements) {
        const [timeframe, timestamp, open, high, low, close, volume] = statement.params();
        const rows = candles.get(timeframe) ?? [];
        rows.push({ candle_timestamp: timestamp, open, high, low, close, volume });
        candles.set(timeframe, rows);
      }
      return [];
    },
  };
  const now = Date.now();
  const durationFor = { "15m": 15 * 60_000, "1h": 60 * 60_000, "4h": 4 * 60 * 60_000, "1d": 24 * 60 * 60_000 };
  const originalFetch = globalThis.fetch;
  let providerCalls = 0;
  globalThis.fetch = async (input) => {
    providerCalls += 1;
    const url = new URL(input);
    if (url.pathname === "/api/GBPUSD") {
      return Response.json({
        symbol: "GBPUSD", bid: 1.25, ask: 1.2501, mid: 1.25005,
        timestamp: new Date(now).toISOString(), marketState: "open", stale: false,
      });
    }
    const interval = url.searchParams.get("interval");
    const duration = durationFor[interval];
    const openTime = Math.floor(now / duration) * duration - duration;
    return Response.json({
      symbol: "GBPUSD", interval,
      bars: [{ openTime: new Date(openTime).toISOString(), open: 1.25, high: 1.251, low: 1.249, close: 1.2505, volume: 0 }],
    });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  await scheduledMarketAnalysis({ DB: database }, now);
  assert.ok(providerCalls >= 5);
  assert.equal(savedReport.scheduled, true);
  assert.equal(savedReport.recommendation, "NO TRADE");
  assert.ok(savedReport.opportunities.every((opportunity) => opportunity.status !== "ACTIVE"));
  assert.ok(savedReport.dataReliability.missingTimeframes.includes("D1"));
});

test("overlapping scheduled analysis is skipped when the D1 lease is held", async () => {
  const now = Date.parse("2026-12-17T19:00:00Z");
  let providerCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    providerCalls += 1;
    return new Response("unexpected provider call", { status: 500 });
  };
  try {
    await scheduledMarketAnalysis({
      DB: {
        prepare() {
          return {
            bind() { return this; },
            async run() { return { meta: { changes: 0 } }; },
          };
        },
      },
    }, now);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(providerCalls, 0);
});
