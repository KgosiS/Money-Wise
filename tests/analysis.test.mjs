import test from "node:test";
import assert from "node:assert/strict";
import {
  analyzeMarket,
  atr,
  calculatePositionRisk,
  ema,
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

test("incomplete timeframe data always returns NO TRADE", () => {
  const report = analyzeMarket({ D1: [], H4: [], H1: [], M15: [] });
  assert.equal(report.recommendation, "NO TRADE");
  assert.match(report.reasons[0], /Not enough complete candles/);
});

test("unexpected gaps in otherwise long candle series return NO TRADE", () => {
  const now = 1_800_000_000_000;
  const makeCandles = (timeframe, count, duration, addGap = false) =>
    Array.from({ length: count }, (_, index) => {
      const gap = addGap && index >= count - 5 ? duration : 0;
      const close = 1.25 + index * 0.00001;
      return {
        timestamp: now - (count - index) * duration + gap,
        time: Math.floor((now - (count - index) * duration + gap) / 1000),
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
  assert.equal(report.recommendation, "NO TRADE");
  assert.match(report.reasons[0], /missing-candle gaps/);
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
