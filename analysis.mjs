const PIP = 0.0001;
const PERIODS = { M15: 15 * 60_000, H1: 60 * 60_000, H4: 4 * 60 * 60_000, D1: 24 * 60 * 60_000 };

export function normalizeCandles(rows, timeframe, now = Date.now()) {
  const duration = PERIODS[timeframe];
  if (!duration || !Array.isArray(rows)) return [];

  const candles = new Map();
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    if (row.isOpen === true) continue;
    const time = Date.parse(row.openTime ?? row.datetime ?? row.time);
    const open = Number(row.open);
    const high = Number(row.high);
    const low = Number(row.low);
    const close = Number(row.close);
    const volume = row.volume == null ? 0 : Number(row.volume);
    if (
      !Number.isFinite(time) || time + duration > now || time > now ||
      ![open, high, low, close, volume].every(Number.isFinite) ||
      Math.min(open, high, low, close) <= 0 ||
      high < Math.max(open, close, low) || low > Math.min(open, close, high) ||
      volume < 0
    ) continue;
    candles.set(time, { time: Math.floor(time / 1000), timestamp: time, open, high, low, close, volume });
  }
  return [...candles.values()].sort((a, b) => a.timestamp - b.timestamp);
}

export function ema(values, period) {
  if (!Number.isInteger(period) || period < 1 || values.length < period) return [];
  const result = Array(values.length).fill(null);
  const seedIndex = period - 1;
  let average = values.slice(0, period).reduce((sum, value) => sum + value, 0) / period;
  result[seedIndex] = average;
  const multiplier = 2 / (period + 1);
  for (let i = period; i < values.length; i += 1) {
    average = (values[i] - average) * multiplier + average;
    result[i] = average;
  }
  return result;
}

export function rsi(values, period = 14) {
  if (values.length <= period) return [];
  const result = Array(values.length).fill(null);
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i += 1) {
    const change = values[i] - values[i - 1];
    gain += Math.max(change, 0);
    loss += Math.max(-change, 0);
  }
  gain /= period;
  loss /= period;
  result[period] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  for (let i = period + 1; i < values.length; i += 1) {
    const change = values[i] - values[i - 1];
    gain = (gain * (period - 1) + Math.max(change, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-change, 0)) / period;
    result[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return result;
}

export function atr(candles, period = 14) {
  if (candles.length <= period) return [];
  const ranges = candles.map((candle, index) => {
    if (!index) return candle.high - candle.low;
    const previousClose = candles[index - 1].close;
    return Math.max(candle.high - candle.low, Math.abs(candle.high - previousClose), Math.abs(candle.low - previousClose));
  });
  const result = Array(candles.length).fill(null);
  let average = ranges.slice(1, period + 1).reduce((sum, value) => sum + value, 0) / period;
  result[period] = average;
  for (let i = period + 1; i < candles.length; i += 1) {
    average = (average * (period - 1) + ranges[i]) / period;
    result[i] = average;
  }
  return result;
}

export function macd(values) {
  const fast = ema(values, 12);
  const slow = ema(values, 26);
  const line = values.map((_, index) =>
    fast[index] == null || slow[index] == null ? null : fast[index] - slow[index]
  );
  const firstValid = line.findIndex((value) => value != null);
  const signalInput = line.slice(firstValid);
  const signalTail = ema(signalInput, 9);
  const signal = Array(values.length).fill(null);
  signalTail.forEach((value, index) => { signal[firstValid + index] = value; });
  return { line, signal, histogram: line.map((value, index) =>
    value == null || signal[index] == null ? null : value - signal[index]
  ) };
}

function trendFor(candles) {
  const closes = candles.map((candle) => candle.close);
  const fast = ema(closes, 50).at(-1);
  const slow = ema(closes, 200).at(-1);
  const close = closes.at(-1);
  if (fast == null || slow == null) return "unclear";
  if (fast > slow && close > fast) return "bullish";
  if (fast < slow && close < fast) return "bearish";
  return "mixed";
}

function expectedWeekendGap(previous, current, timeframe) {
  const previousDay = new Date(previous.timestamp).getUTCDay();
  const currentDay = new Date(current.timestamp).getUTCDay();
  if (previousDay !== 5) return false;
  if (timeframe === "D1") return currentDay === 1 || currentDay === 2;
  return currentDay === 0 || currentDay === 1;
}

function hasUnexpectedGap(candles, timeframe) {
  const duration = PERIODS[timeframe];
  if (!duration) return true;
  const threshold = timeframe === "D1" ? 36 * 60 * 60_000 : duration * 1.5;
  for (let index = 1; index < candles.length; index += 1) {
    const previous = candles[index - 1];
    const current = candles[index];
    if (current.timestamp - previous.timestamp > threshold &&
      !expectedWeekendGap(previous, current, timeframe)) return true;
  }
  return false;
}

function swingLevels(candles, currentPrice) {
  const points = [];
  for (let i = 2; i < candles.length - 2; i += 1) {
    const candle = candles[i];
    const neighbours = candles.slice(i - 2, i).concat(candles.slice(i + 1, i + 3));
    if (neighbours.every((other) => candle.high > other.high)) points.push({ type: "resistance", price: candle.high });
    if (neighbours.every((other) => candle.low < other.low)) points.push({ type: "support", price: candle.low });
  }
  const supports = points.filter((point) => point.type === "support" && point.price < currentPrice)
    .map((point) => point.price).sort((a, b) => b - a);
  const resistances = points.filter((point) => point.type === "resistance" && point.price > currentPrice)
    .map((point) => point.price).sort((a, b) => a - b);
  return { supports: [...new Set(supports)].slice(0, 3), resistances: [...new Set(resistances)].slice(0, 3) };
}

function marketStructure(candles) {
  const highs = [];
  const lows = [];
  for (let i = 2; i < candles.length - 2; i += 1) {
    const candle = candles[i];
    const neighbours = candles.slice(i - 2, i).concat(candles.slice(i + 1, i + 3));
    if (neighbours.every((other) => candle.high > other.high)) highs.push(candle.high);
    if (neighbours.every((other) => candle.low < other.low)) lows.push(candle.low);
  }
  const latestHighs = highs.slice(-2);
  const latestLows = lows.slice(-2);
  if (latestHighs.length < 2 || latestLows.length < 2) return "Insufficient swing points";
  if (latestHighs[1] > latestHighs[0] && latestLows[1] > latestLows[0]) return "Higher highs and higher lows";
  if (latestHighs[1] < latestHighs[0] && latestLows[1] < latestLows[0]) return "Lower highs and lower lows";
  return "Mixed swing structure";
}

function hasBullishConfirmation(previous, current) {
  const previousBodyLow = Math.min(previous.open, previous.close);
  const previousBodyHigh = Math.max(previous.open, previous.close);
  const currentBodyLow = Math.min(current.open, current.close);
  const currentBodyHigh = Math.max(current.open, current.close);
  const bullishEngulfing = previous.close < previous.open && current.close > current.open &&
    currentBodyLow <= previousBodyLow && currentBodyHigh >= previousBodyHigh;
  const lowerWick = Math.min(current.open, current.close) - current.low;
  const rejection = current.close > current.open && lowerWick >= Math.abs(current.close - current.open) * 1.5;
  return bullishEngulfing || rejection;
}

function hasBearishConfirmation(previous, current) {
  const previousBodyLow = Math.min(previous.open, previous.close);
  const previousBodyHigh = Math.max(previous.open, previous.close);
  const currentBodyLow = Math.min(current.open, current.close);
  const currentBodyHigh = Math.max(current.open, current.close);
  const bearishEngulfing = previous.close > previous.open && current.close < current.open &&
    currentBodyLow <= previousBodyLow && currentBodyHigh >= previousBodyHigh;
  const upperWick = current.high - Math.max(current.open, current.close);
  const rejection = current.close < current.open && upperWick >= Math.abs(current.close - current.open) * 1.5;
  return bearishEngulfing || rejection;
}

function hasPullback(candles, direction) {
  const closes = candles.map((candle) => candle.close);
  const average = ema(closes, 20);
  const volatility = atr(candles);
  const last = candles.length - 1;
  if (average[last] == null || volatility[last] == null || volatility[last] <= 0) return false;
  const recent = candles.slice(Math.max(0, last - 5), last);
  const start = last - recent.length;
  if (direction === "bullish" && candles[last].close > average[last]) {
    return recent.some((candle, index) => {
      const candleIndex = start + index;
      return volatility[candleIndex] != null &&
        candle.low <= average[candleIndex] + volatility[candleIndex] * 0.35;
    });
  }
  if (direction === "bearish" && candles[last].close < average[last]) {
    return recent.some((candle, index) => {
      const candleIndex = start + index;
      return volatility[candleIndex] != null &&
        candle.high >= average[candleIndex] - volatility[candleIndex] * 0.35;
    });
  }
  return false;
}

function hasBreakoutRetest(candles, direction, volatility) {
  if (candles.length < 12 || !Number.isFinite(volatility) || volatility <= 0) return false;
  const previous = candles.at(-2);
  const current = candles.at(-1);
  const range = candles.slice(-12, -2);
  const tolerance = volatility * 0.15;
  if (direction === "bullish") {
    const level = Math.max(...range.map((candle) => candle.high));
    return previous.close > level && current.low <= level + tolerance &&
      current.close > level && current.close > current.open;
  }
  const level = Math.min(...range.map((candle) => candle.low));
  return previous.close < level && current.high >= level - tolerance &&
    current.close < level && current.close < current.open;
}

function snapshot(candles) {
  const closes = candles.map((candle) => candle.close);
  const movingAverage50 = ema(closes, 50).at(-1) ?? null;
  const movingAverage200 = ema(closes, 200).at(-1) ?? null;
  const rsiValue = rsi(closes).at(-1) ?? null;
  const macdValues = macd(closes);
  return {
    ema50: movingAverage50,
    ema200: movingAverage200,
    rsi14: rsiValue,
    macd: macdValues.line.at(-1) ?? null,
    macdSignal: macdValues.signal.at(-1) ?? null,
    atr14: atr(candles).at(-1) ?? null,
    trend: trendFor(candles),
  };
}

export function analyzeMarket(input, { now = Date.now(), marketOpen = true } = {}) {
  const timeframes = ["D1", "H4", "H1", "M15"];
  const candles = Object.fromEntries(timeframes.map((timeframe) => [timeframe, input[timeframe] ?? []]));
  const minimumBars = { D1: 210, H4: 210, H1: 210, M15: 50 };
  const missing = timeframes.filter((timeframe) => candles[timeframe].length < minimumBars[timeframe]);
  const gaps = timeframes.filter((timeframe) => candles[timeframe].length > 1 &&
    hasUnexpectedGap(candles[timeframe], timeframe));
  const latest = candles.M15.at(-1);
  const stale = !latest || now - latest.timestamp > 45 * 60_000;
  const result = {
    generatedAt: new Date(now).toISOString(),
    recommendation: "NO TRADE",
    direction: "Unclear",
    bias: "Neutral",
    reasons: [],
    levels: { support: [], resistance: [], previousDayHigh: null, previousDayLow: null, averageDailyRange: null },
    entryZone: null,
    stopLoss: null,
    takeProfit: null,
    riskReward: null,
    indicators: {},
    stale,
    marketOpen,
  };

  if (missing.length) {
    result.reasons.push(`Not enough complete candles for ${missing.join(", ")}; no signal was calculated.`);
    return result;
  }
  if (gaps.length) {
    result.reasons.push(`Unexpected missing-candle gaps were found in ${gaps.join(", ")}; no signal was calculated.`);
    return result;
  }
  const d1 = candles.D1;
  const h4 = candles.H4;
  const h1 = candles.H1;
  const m15 = candles.M15;
  const d1Trend = trendFor(d1);
  const h4Trend = trendFor(h4);
  const h1Trend = trendFor(h1);
  const indicators = Object.fromEntries(timeframes.map((timeframe) => [timeframe, snapshot(candles[timeframe])]));
  const current = m15.at(-1);
  const previous = m15.at(-2);
  const bullish = d1Trend === "bullish" && h4Trend === "bullish" && h1Trend === "bullish";
  const bearish = d1Trend === "bearish" && h4Trend === "bearish" && h1Trend === "bearish";
  const bullishMomentum = [indicators.H4, indicators.H1].every((item) =>
    item.macd != null && item.macdSignal != null && item.macd > item.macdSignal && item.rsi14 >= 50 && item.rsi14 < 70
  );
  const bearishMomentum = [indicators.H4, indicators.H1].every((item) =>
    item.macd != null && item.macdSignal != null && item.macd < item.macdSignal && item.rsi14 <= 50 && item.rsi14 > 30
  );
  const alignedBullish = bullish && bullishMomentum;
  const alignedBearish = bearish && bearishMomentum;
  const candleConfirmation = alignedBullish ? hasBullishConfirmation(previous, current) :
    alignedBearish ? hasBearishConfirmation(previous, current) : false;
  const atrValue = indicators.M15.atr14;
  const pullback = alignedBullish ? hasPullback(h1, "bullish") :
    alignedBearish ? hasPullback(h1, "bearish") : false;
  const breakoutRetest = alignedBullish ? hasBreakoutRetest(m15, "bullish", atrValue) :
    alignedBearish ? hasBreakoutRetest(m15, "bearish", atrValue) : false;
  const confirmation = candleConfirmation && (pullback || breakoutRetest);
  const rawStopDistance = atrValue == null ? null : atrValue * 1.2;
  const recent = m15.slice(-6, -1);
  const entry = current.close;
  const todayCandles = m15.filter((candle) =>
    southAfricaDate(new Date(candle.timestamp)) === southAfricaDate(new Date(now))
  );

  result.direction = d1Trend === h4Trend && d1Trend !== "mixed" ? d1Trend : "Mixed";
  result.indicators = indicators;
  result.structure = { D1: marketStructure(d1), H4: marketStructure(h4) };
  result.levels = {
    ...swingLevels(d1.slice(-100), entry),
    todayHigh: todayCandles.length ? Math.max(...todayCandles.map((candle) => candle.high)) : null,
    todayLow: todayCandles.length ? Math.min(...todayCandles.map((candle) => candle.low)) : null,
    previousDayHigh: d1.at(-1)?.high ?? null,
    previousDayLow: d1.at(-1)?.low ?? null,
    averageDailyRange: d1.slice(-14).reduce((sum, candle) => sum + candle.high - candle.low, 0) / 14,
  };

  if (!marketOpen) {
    result.reasons.push("The forex market is closed; wait for a fresh session before considering a setup.");
    return result;
  }
  if (stale) {
    result.reasons.push("The latest complete 15-minute candle is more than 45 minutes old; data is stale.");
    return result;
  }
  result.bias = alignedBullish ? "Bullish" : alignedBearish ? "Bearish" : "Neutral";

  if (!bullish && !bearish) result.reasons.push("Daily, four-hour and one-hour EMA trends do not all agree.");
  if (bullish && !bullishMomentum) result.reasons.push("Four-hour or one-hour RSI/MACD momentum conflicts with a bullish setup.");
  if (bearish && !bearishMomentum) result.reasons.push("Four-hour or one-hour RSI/MACD momentum conflicts with a bearish setup.");
  if ((alignedBullish || alignedBearish) && !candleConfirmation) {
    result.reasons.push("The latest 15-minute candle has no clear reversal confirmation.");
  }
  if ((alignedBullish || alignedBearish) && !pullback && !breakoutRetest) {
    result.reasons.push("No one-hour EMA pullback or 15-minute breakout-and-retest setup was confirmed.");
  }
  if (!Number.isFinite(rawStopDistance) || rawStopDistance <= 0) result.reasons.push("A reliable 15-minute ATR is unavailable.");

  if (alignedBullish || alignedBearish) {
    const stop = alignedBullish
      ? Math.min(...recent.map((candle) => candle.low), entry - rawStopDistance) - atrValue * 0.1
      : Math.max(...recent.map((candle) => candle.high), entry + rawStopDistance) + atrValue * 0.1;
    const stopPips = Math.abs(entry - stop) / PIP;
    if (stopPips < 5 || stopPips > 35) result.reasons.push("The stop distance is outside the conservative 5–35 pip range.");
    if (confirmation && stopPips >= 5 && stopPips <= 35) {
      result.recommendation = alignedBullish ? "BUY" : "SELL";
      result.entryZone = { low: Math.min(entry, current.open), high: Math.max(entry, current.open) };
      result.stopLoss = stop;
      result.takeProfit = bullish ? entry + (entry - stop) * 2 : entry - (stop - entry) * 2;
      result.riskReward = 2;
      result.reasons = [
        `${d1Trend}, four-hour and one-hour trends align.`,
        pullback
          ? `A one-hour ${alignedBullish ? "bullish" : "bearish"} pullback and 15-minute reversal candle confirm the direction.`
          : `A 15-minute ${alignedBullish ? "bullish" : "bearish"} breakout retest and reversal candle confirm the direction.`,
        "The proposed target is twice the planned stop distance before trading costs.",
      ];
    }
  }
  if (result.recommendation === "NO TRADE" && !result.reasons.length) {
    result.reasons.push("No conservative setup met every confirmation rule.");
  }
  return result;
}

export function calculatePositionRisk({
  balanceZar,
  riskPercent = 0.5,
  stopPips,
  spreadPips = 1.5,
  commissionPerStandardLotZar = 0,
  usdZar,
  minimumUnits = 1000,
  unitStep = 1000,
}) {
  const values = [balanceZar, riskPercent, stopPips, spreadPips, commissionPerStandardLotZar, usdZar, minimumUnits, unitStep];
  if (!values.every(Number.isFinite) || balanceZar <= 0 || riskPercent <= 0 ||
    stopPips <= 0 || spreadPips < 0 || commissionPerStandardLotZar < 0 ||
    usdZar <= 0 || minimumUnits <= 0 || unitStep <= 0) {
    throw new TypeError("Risk inputs must be valid positive numbers.");
  }
  const riskBudgetZar = balanceZar * riskPercent / 100;
  const commissionPips = commissionPerStandardLotZar / (usdZar * 10);
  const costAdjustedPips = stopPips + spreadPips + commissionPips;
  const riskPerUnitZar = costAdjustedPips * PIP * usdZar;
  const rawUnits = riskBudgetZar / riskPerUnitZar;
  const units = Math.floor(rawUnits / unitStep) * unitStep;
  const positionTooLarge = units < minimumUnits;
  return {
    riskBudgetZar,
    riskPerUnitZar,
    costAdjustedPips,
    rawUnits,
    units: positionTooLarge ? 0 : units,
    estimatedRiskZar: positionTooLarge ? null : units * riskPerUnitZar,
    minimumUnits,
    positionTooLarge,
  };
}

export function southAfricaDate(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Johannesburg",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}
