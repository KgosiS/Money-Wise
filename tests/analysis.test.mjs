import test from "node:test";
import assert from "node:assert/strict";
import {
  analyzeMarket,
  atr,
  calculatePositionRisk,
  ema,
  formatSastTimestamp,
  normalizeCandles,
  rsi,
} from "../analysis.mjs";

test("EMA, RSI and ATR calculate indicators from actual OHLC inputs", () => {
  const closes = Array.from({ length: 220 }, (_, index) => 1.25 + index * 0.0001);
  const candles = closes.map((close, index) => ({
    open: close - 0.00005,
    high: close + 0.0001,
    low: close - 0.0001,
    close,
    time: index,
  }));
  assert.equal(ema(closes, 50).length, closes.length);
  assert.ok(ema(closes, 50).at(-1) < closes.at(-1));
  assert.equal(rsi(closes).at(-1), 100);
  assert.ok(atr(candles).at(-1) > 0);
});

test("recommendation timestamps convert UTC to exact SAST display time", () => {
  assert.equal(
    formatSastTimestamp("2026-12-17T19:45:32.000Z"),
    "17 December 2026, 21:45:32 SAST",
  );
  assert.equal(formatSastTimestamp("not-a-timestamp"), "—");
});

test("normalization discards malformed and still-open candles", () => {
  const now = Date.parse("2026-12-09T12:14:59Z");
  const normalized = normalizeCandles([
    { datetime: "2026-12-09T11:45:00Z", open: "1.25", high: "1.26", low: "1.24", close: "1.255" },
    { datetime: "2026-12-09T12:00:00Z", open: "1.25", high: "1.26", low: "1.24", close: "1.255" },
    { datetime: "2026-12-09T11:30:00Z", open: "1.25", high: "1.24", low: "1.23", close: "1.255" },
  ], "M15", now);
  assert.equal(normalized.length, 1);
  assert.equal(normalized[0].timestamp, Date.parse("2026-12-09T11:45:00Z"));
});

test("normalization accepts epoch seconds and rejects misaligned timestamps", () => {
  const now = Date.parse("2026-12-09T12:14:59Z");
  const normalized = normalizeCandles([
    { timestamp: Date.parse("2026-12-09T11:45:00Z") / 1000, open: 1.25, high: 1.26, low: 1.24, close: 1.255 },
    { timestamp: "1796816401", open: 1.25, high: 1.26, low: 1.24, close: 1.255 },
  ], "M15", now);
  assert.equal(normalized.length, 1);
  assert.equal(normalized[0].timestamp, Date.parse("2026-12-09T11:45:00Z"));
});

test("BiQuote openTime candles retain only validated closed bars", () => {
  const now = Date.parse("2026-12-09T12:14:59Z");
  const normalized = normalizeCandles([
    { openTime: "2026-12-09T11:45:00Z", open: 1.25, high: 1.26, low: 1.24, close: 1.255, isOpen: false },
    { openTime: "2026-12-09T12:00:00Z", open: 1.25, high: 1.26, low: 1.24, close: 1.255, isOpen: true },
    { openTime: "2026-12-09T11:30:00Z", open: 1.25, high: 1.24, low: 1.23, close: 1.255, isOpen: false },
  ], "M15", now);
  assert.equal(normalized.length, 1);
  assert.equal(normalized[0].timestamp, Date.parse("2026-12-09T11:45:00Z"));
});

test("incomplete timeframe data still produces a transparent partial briefing", () => {
  const report = analyzeMarket({ D1: [], H4: [], H1: [], M15: [] });
  assert.equal(report.recommendation, "NO TRADE");
  assert.equal(report.dataReliability.status, "PARTIAL");
  assert.equal(report.bias, "Unavailable");
  assert.equal(report.biasCoveragePercent, 0);
  assert.deepEqual(report.dataReliability.missingTimeframes, ["D1", "H4", "H1", "M15"]);
  assert.equal(report.opportunities.length, 2);
  assert.ok(report.opportunities.every((opportunity) => opportunity.status !== "ACTIVE"));
});

test("unexpected gaps are reported without discarding otherwise usable candle history", () => {
  const now = 1_800_000_000_000;
  const makeCandles = (timeframe, count, duration, addGap = false) =>
    Array.from({ length: count }, (_, index) => {
      const gap = addGap && index >= count - 5 ? duration : 0;
      const close = 1.25 + index * 0.00001;
      const timestamp = Math.floor(now / duration) * duration - (count - index) * duration + gap;
      return {
        timestamp,
        time: Math.floor(timestamp / 1000),
        open: close - 0.00002,
        high: close + 0.0001,
        low: close - 0.0001,
        close,
        volume: 0,
      };
    });
  const report = analyzeMarket({
    D1: makeCandles("D1", 210, 24 * 60 * 60_000),
    H4: makeCandles("H4", 210, 4 * 60 * 60_000),
    H1: makeCandles("H1", 210, 60 * 60_000),
    M15: makeCandles("M15", 50, 15 * 60_000, true),
  }, { now, marketOpen: true });
  assert.equal(report.dataReliability.unexpectedGaps.M15, 1);
  assert.ok(report.indicators.D1.ema200 > 0);
  assert.ok(report.reasons.some((reason) => /missing-candle gaps/.test(reason)));
});

test("duplicate and misaligned candles are excluded and surfaced in reliability metadata", () => {
  const timestamp = Date.parse("2026-12-17T12:00:00Z");
  const candle = {
    timestamp, open: 1.25, high: 1.26, low: 1.24, close: 1.255, volume: 0,
  };
  const report = analyzeMarket({ M15: [candle, { ...candle }, { ...candle, timestamp: timestamp + 1 }] });
  assert.equal(report.dataReliability.duplicateCandles.M15, 1);
  assert.equal(report.dataReliability.history.M15.count, 1);
});

test("missing higher-timeframe evidence is excluded and unqualified candidates have no rank", () => {
  const now = Date.parse("2026-12-17T12:00:00Z");
  const m15 = Array.from({ length: 60 }, (_, index) => {
    const close = 1.25 + index * 0.00001;
    return {
      timestamp: Math.floor(now / 900_000) * 900_000 - (60 - index) * 900_000,
      open: close - 0.00002,
      high: close + 0.0001,
      low: close - 0.0001,
      close,
      volume: 0,
    };
  });
  const report = analyzeMarket({ D1: [], H4: [], H1: [], M15: m15 }, { now });
  assert.ok(report.opportunities.every((opportunity) =>
    opportunity.factors.some((factor) => /D1 trend is unavailable/.test(factor.label) && factor.points === 0)
  ));
  assert.ok(report.opportunities.every((opportunity) =>
    opportunity.status === "INVALIDATED" && opportunity.rankScore === 0
  ));
});

test("confirmed D1 swing bases and tops are reported as demand and supply zones", () => {
  const now = 1_800_000_000_000;
  const duration = 24 * 60 * 60_000;
  const d1 = Array.from({ length: 210 }, (_, index) => {
    const close = 1.29 + index * 0.00001;
    return {
      timestamp: Math.floor(now / duration) * duration - (210 - index) * duration,
      open: close - 0.00001,
      high: close + 0.0001,
      low: close - 0.0001,
      close,
      volume: 0,
    };
  });
  d1[150] = { ...d1[150], open: 1.2915, high: 1.2921, close: 1.292, low: 1.28 };
  d1[180] = { ...d1[180], open: 1.304, close: 1.305, high: 1.32 };
  const report = analyzeMarket({ D1: d1 }, { now, quote: { price: 1.30 } });
  assert.ok(report.zones.demand.some((zone) => zone.low === 1.28));
  assert.ok(report.zones.supply.some((zone) => zone.high === 1.32));
  assert.ok(report.levels.majorSupport < 1.30);
  assert.ok(report.levels.majorResistance > 1.30);
  assert.ok(report.levels.supports.every((level) => level < 1.30 && 1.30 - level <= 0.003));
  assert.ok(report.levels.resistances.every((level) => level > 1.30 && level - 1.30 <= 0.003));
});

test("both directions are ranked from the available confluence and SAST sessions", () => {
  const now = 1_800_000_000_000;
  const makeCandles = (timeframe, count, duration, direction) => {
    const closes = Array.from({ length: count }, (_, index) =>
      1.25 + direction * index * 0.00004 + Math.sin(index * 1.2) * 0.00006);
    return closes.map((close, index) => {
      const previous = closes[index - 1] ?? close;
      return {
        timestamp: Math.floor(now / duration) * duration - (count - index) * duration,
        open: previous,
        high: Math.max(previous, close) + 0.0001,
        low: Math.min(previous, close) - 0.0001,
        close,
        volume: 0,
      };
    });
  };
  const report = analyzeMarket({
    D1: makeCandles("D1", 220, 86_400_000, 1),
    H4: makeCandles("H4", 220, 14_400_000, 1),
    H1: makeCandles("H1", 220, 3_600_000, 1),
    M15: makeCandles("M15", 60, 900_000, 1),
  }, { now, marketOpen: true, spreadPips: 1 });
  assert.deepEqual(report.opportunities.map((item) => item.direction).sort(), ["BUY", "SELL"]);
  assert.ok(report.opportunities.every((item) => item.score >= 0 && item.score <= 100));
  assert.equal(report.sessions.length, 3);
  assert.equal(report.sessions[0].name, "Asian");
  assert.ok(report.opportunities.every((item) => item.status !== "ACTIVE" || report.recommendation === item.direction));
});

test("weighted bias follows bearish D1/H4 despite a lower-timeframe BUY and excludes missing H1", () => {
  const now = Date.parse("2026-12-17T12:00:00Z");
  const build = (count, duration, direction) => Array.from({ length: count }, (_, index) => {
    const close = 1.3 + direction * index * 0.00002;
    return {
      timestamp: Math.floor(now / duration) * duration - (count - index) * duration,
      open: close - direction * 0.000005,
      high: close + 0.00005,
      low: close - 0.00005,
      close,
      volume: 0,
    };
  });
  const report = analyzeMarket({
    D1: build(220, 86_400_000, -1),
    H4: build(220, 14_400_000, -1),
    H1: [],
    M15: build(220, 900_000, 1),
  }, { now });
  assert.equal(report.bias, "Bearish");
  assert.equal(report.biasCoveragePercent, 80);
  assert.ok(report.biasExplanation.includes("unavailable timeframes excluded: H1"));
  assert.equal(report.trends.D1, "bearish");
  assert.equal(report.trends.H4, "bearish");
});

test("stale higher-timeframe candles are excluded from bias and price levels", () => {
  const now = Date.parse("2026-12-17T12:00:00Z");
  const build = (count, duration, direction, endTime) => Array.from({ length: count }, (_, index) => {
    const close = 1.3 + direction * index * 0.00002;
    return {
      timestamp: Math.floor(endTime / duration) * duration - (count - index) * duration,
      open: close - direction * 0.000005,
      high: close + 0.00005,
      low: close - 0.00005,
      close,
      volume: 0,
    };
  });
  const report = analyzeMarket({
    D1: build(220, 86_400_000, -1, now - 7 * 86_400_000),
    H4: build(220, 14_400_000, -1, now - 4 * 86_400_000),
    H1: [],
    M15: build(220, 900_000, 1, now),
  }, { now });
  assert.deepEqual(report.dataReliability.staleTimeframes, ["D1", "H4"]);
  assert.equal(report.trends.D1, "unclear");
  assert.equal(report.trends.H4, "unclear");
  assert.equal(report.bias, "Neutral");
  assert.equal(report.biasCoveragePercent, 10);
  assert.equal(report.levels.majorSupport, null);
  assert.equal(report.levels.majorResistance, null);
});

test("aligned higher-timeframe confluence plus entry confirmation can activate BUY and SELL", () => {
  const now = 1_800_000_000_000;
  const build = (count, duration, direction, phase) => {
    const closes = Array.from({ length: count }, (_, index) =>
      1.275 + direction * index * 0.00002 + Math.sin(index * 1.2 + phase) * 0.00012);
    return closes.map((close, index) => {
      const previous = closes[index - 1] ?? close;
      return {
        timestamp: Math.floor(now / duration) * duration - (count - index) * duration,
        open: previous,
        high: Math.max(previous, close) + 0.0000096,
        low: Math.min(previous, close) - 0.0000096,
        close,
        volume: 0,
      };
    });
  };
  for (const [direction, sign, phase] of [
    ["BUY", 1, 4.2],
    ["SELL", -1, 4.2 + Math.PI],
  ]) {
    const higherTrend = (timeframe, duration) => build(220, duration, sign, phase);
    const h1 = higherTrend("H1", 60 * 60_000);
    for (const candle of h1.slice(-5)) {
      if (direction === "BUY") candle.low = Math.min(candle.low, candle.close - 0.00035);
      else candle.high = Math.max(candle.high, candle.close + 0.00035);
    }
    const input = {
      D1: higherTrend("D1", 24 * 60 * 60_000),
      H4: higherTrend("H4", 4 * 60 * 60_000),
      H1: h1,
      M15: build(60, 15 * 60_000, sign, phase),
    };
    const report = analyzeMarket(input, { now, marketOpen: true, spreadPips: 1 });
    const active = report.opportunities.find((opportunity) => opportunity.direction === direction);
    assert.equal(active.status, "ACTIVE", `${direction}: ${active.reasons.join("; ")}`);
    assert.equal(report.recommendation, direction);
    assert.equal(active.takeProfits.length, 3);
    assert.ok(active.stopPips >= 5 && active.stopPips <= 35);
    const missingSpread = analyzeMarket(input, { now, marketOpen: true });
    assert.ok(missingSpread.opportunities.every((opportunity) => opportunity.status !== "ACTIVE"));
    const marketClosed = analyzeMarket(input, { now, marketOpen: false, spreadPips: 1 });
    assert.ok(marketClosed.opportunities.every((opportunity) => opportunity.status !== "ACTIVE"));
  }
});

test("setups expire at 22:00 SAST and cannot remain ACTIVE afterward", () => {
  const now = Date.parse("2026-12-17T20:15:00Z");
  const candles = Array.from({ length: 60 }, (_, index) => {
    const close = 1.25 + index * 0.00001;
    return {
      timestamp: Date.parse("2026-12-17T05:00:00Z") + index * 15 * 60_000,
      open: close - 0.00002,
      high: close + 0.0001,
      low: close - 0.0001,
      close,
      volume: 0,
    };
  });
  const report = analyzeMarket({ M15: candles }, { now, marketOpen: true, spreadPips: 1 });
  assert.ok(report.opportunities.every((opportunity) =>
    opportunity.status === "EXPIRED" && opportunity.rankScore === 0 &&
      opportunity.reasons.some((reason) => /expired at 22:00 SAST/.test(reason))
  ));
});

test("Asian, London and New York session windows and levels use SAST", () => {
  const now = Date.parse("2026-12-17T09:30:00Z");
  const start = Date.parse("2026-12-16T22:00:00Z");
  const candles = Array.from({ length: 46 }, (_, index) => {
    const close = 1.25 + index * 0.00001;
    return {
      timestamp: start + index * 15 * 60_000,
      open: close - 0.00001,
      high: close + 0.0001,
      low: close - 0.0001,
      close,
      volume: 0,
    };
  });
  const sessions = analyzeMarket({ M15: candles }, { now }).sessions;
  assert.deepEqual(sessions.map(({ name, status }) => [name, status]), [
    ["Asian", "COMPLETED"],
    ["London", "ACTIVE"],
    ["New York", "UPCOMING"],
  ]);
  assert.ok(Number.isFinite(sessions[0].high));
  assert.ok(Number.isFinite(sessions[0].low));
});

test("small balances never recommend a position below broker minimum", () => {
  const result = calculatePositionRisk({
    balanceZar: 450,
    riskPercent: 0.5,
    stopPips: 15,
    spreadPips: 1.5,
    usdZar: 18,
    minimumUnits: 1000,
    unitStep: 1000,
  });
  assert.equal(result.riskBudgetZar, 2.25);
  assert.equal(result.positionTooLarge, true);
  assert.equal(result.units, 0);
});

test("position size rounds down and stays within the configured risk budget", () => {
  const result = calculatePositionRisk({
    balanceZar: 100_000,
    riskPercent: 0.5,
    stopPips: 10,
    spreadPips: 1,
    usdZar: 18,
    minimumUnits: 1000,
    unitStep: 1000,
  });
  assert.ok(result.units > 0);
  assert.ok(result.estimatedRiskZar <= result.riskBudgetZar);
});
