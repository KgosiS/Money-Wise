const PIP = 0.0001;
const PERIODS = { M15: 15 * 60_000, H1: 60 * 60_000, H4: 4 * 60 * 60_000, D1: 24 * 60 * 60_000 };
const MAX_TIMEFRAME_AGE = { M15: 45 * 60_000, H1: 72 * 60 * 60_000, H4: 72 * 60 * 60_000, D1: 5 * 24 * 60 * 60_000 };
const OPPORTUNITY_MAX_POINTS = 121;
const BIAS_WEIGHTS = { D1: 40, H4: 30, H1: 20, M15: 10 };

function candleTimestamp(value) {
  const numericTimestamp = typeof value === "number" ||
    (typeof value === "string" && /^\d{10,13}$/.test(value));
  const timestamp = numericTimestamp ? Number(value) : Date.parse(value);
  if (!Number.isFinite(timestamp)) return NaN;
  return Math.abs(timestamp) < 100_000_000_000 ? timestamp * 1000 : timestamp;
}

export function normalizeCandles(rows, timeframe, now = Date.now()) {
  const duration = PERIODS[timeframe];
  if (!duration || !Array.isArray(rows)) return [];

  const candles = new Map();
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    if (row.isOpen === true) continue;
    const rawTime = row.openTime ?? row.datetime ?? row.timestamp ?? row.time;
    const time = candleTimestamp(rawTime);
    const open = Number(row.open);
    const high = Number(row.high);
    const low = Number(row.low);
    const close = Number(row.close);
    const volume = row.volume == null ? 0 : Number(row.volume);
    if (
      !Number.isFinite(time) || time % duration !== 0 || time + duration > now || time > now ||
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

function swingLevels(candles, currentPrice, atrValue, now) {
  const recent = candles.filter((candle) =>
    candle.timestamp >= now - 90 * 24 * 60 * 60_000 && candle.timestamp <= now
  ).slice(-90);
  const points = [];
  for (let i = 2; i < recent.length - 2; i += 1) {
    const candle = recent[i];
    const neighbours = recent.slice(i - 2, i).concat(recent.slice(i + 1, i + 3));
    if (neighbours.every((other) => candle.high > other.high)) points.push({ type: "resistance", price: candle.high });
    if (neighbours.every((other) => candle.low < other.low)) points.push({ type: "support", price: candle.low });
  }
  const supports = points.filter((point) => point.type === "support" && point.price < currentPrice)
    .map((point) => point.price).sort((a, b) => b - a);
  const resistances = points.filter((point) => point.type === "resistance" && point.price > currentPrice)
    .map((point) => point.price).sort((a, b) => a - b);
  const maxNearbyDistance = Math.max(Number.isFinite(atrValue) ? atrValue * 2 : 0, 0.003);
  const majorSupport = recent.map((candle) => candle.low)
    .filter((level) => level < currentPrice).sort((a, b) => a - b)[0] ?? null;
  const majorResistance = recent.map((candle) => candle.high)
    .filter((level) => level > currentPrice).sort((a, b) => b - a)[0] ?? null;
  const nearbySupport = [...new Set(supports)]
    .filter((level) => currentPrice - level <= maxNearbyDistance).slice(0, 3);
  const nearbyResistance = [...new Set(resistances)]
    .filter((level) => level - currentPrice <= maxNearbyDistance).slice(0, 3);
  return {
    supports: nearbySupport,
    resistances: nearbyResistance,
    nearbySupport: nearbySupport[0] ?? null,
    nearbyResistance: nearbyResistance[0] ?? null,
    majorSupport,
    majorResistance,
    lookbackDays: recent.length,
  };
}

function supplyDemandZones(candles, currentPrice) {
  const supply = [];
  const demand = [];
  for (let i = 2; i < candles.length - 2; i += 1) {
    const candle = candles[i];
    const neighbours = candles.slice(i - 2, i).concat(candles.slice(i + 1, i + 3));
    if (neighbours.every((other) => candle.high > other.high) && candle.high >= currentPrice) {
      supply.push({ low: Math.min(candle.open, candle.close), high: candle.high });
    }
    if (neighbours.every((other) => candle.low < other.low) && candle.low <= currentPrice) {
      demand.push({ low: candle.low, high: Math.max(candle.open, candle.close) });
    }
  }
  const nearest = (zones) => zones
    .sort((a, b) => Math.abs(currentPrice - (a.low + a.high) / 2) -
      Math.abs(currentPrice - (b.low + b.high) / 2))
    .slice(0, 3);
  return {
    supply: nearest(supply),
    demand: nearest(demand),
  };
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
  const movingAverage20 = ema(closes, 20).at(-1) ?? null;
  const movingAverage50 = ema(closes, 50).at(-1) ?? null;
  const movingAverage200 = ema(closes, 200).at(-1) ?? null;
  const rsiValue = rsi(closes).at(-1) ?? null;
  const macdValues = macd(closes);
  return {
    ema20: movingAverage20,
    ema50: movingAverage50,
    ema200: movingAverage200,
    rsi14: rsiValue,
    macd: macdValues.line.at(-1) ?? null,
    macdSignal: macdValues.signal.at(-1) ?? null,
    atr14: atr(candles).at(-1) ?? null,
    trend: trendFor(candles),
  };
}

function timeframeBias(timeframe, trend, structure, item, fresh) {
  if (!fresh) return { available: false, value: null, explanation: `${timeframe} unavailable (stale or missing candles)` };
  const components = [];
  if (trend !== "unclear") {
    const value = trend === "bullish" ? 1 : trend === "bearish" ? -1 : 0;
    components.push({ weight: 0.5, value, label: `${timeframe} EMA/price trend ${trend}` });
  }
  if (structure !== "Insufficient swing points") {
    const value = structure === "Higher highs and higher lows" ? 1
      : structure === "Lower highs and lower lows" ? -1 : 0;
    components.push({ weight: 0.3, value, label: `${timeframe} structure: ${structure.toLowerCase()}` });
  }
  if (item.rsi14 != null && item.macd != null && item.macdSignal != null) {
    const value = item.rsi14 >= 52 && item.macd > item.macdSignal ? 1
      : item.rsi14 <= 48 && item.macd < item.macdSignal ? -1 : 0;
    components.push({ weight: 0.2, value, label: `${timeframe} RSI/MACD momentum ${value > 0 ? "bullish" : value < 0 ? "bearish" : "mixed"}` });
  }
  if (!components.length) return { available: false, value: null, explanation: `${timeframe} unavailable` };
  const totalWeight = components.reduce((sum, component) => sum + component.weight, 0);
  const value = components.reduce((sum, component) => sum + component.value * component.weight, 0) / totalWeight;
  return {
    available: true,
    value,
    explanation: `${timeframe} ${value > 0.15 ? "bullish" : value < -0.15 ? "bearish" : "neutral"} (${components.map((component) => component.label).join("; ")})`,
  };
}

function directionalBias(trends, structures, indicators, freshTimeframes) {
  const evidence = Object.fromEntries(Object.keys(BIAS_WEIGHTS).map((timeframe) => [
    timeframe,
    timeframeBias(timeframe, trends[timeframe], structures[timeframe], indicators[timeframe], freshTimeframes[timeframe]),
  ]));
  const available = Object.entries(BIAS_WEIGHTS).filter(([timeframe]) => evidence[timeframe].available);
  const coverage = available.reduce((sum, [timeframe, weight]) => sum + weight, 0);
  if (!coverage) {
    return {
      bias: "Unavailable",
      score: null,
      coveragePercent: 0,
      explanation: "Directional bias unavailable: no timeframe has validated trend, structure or momentum evidence.",
      evidence,
    };
  }
  const score = available.reduce((sum, [timeframe, weight]) =>
    sum + evidence[timeframe].value * weight, 0) / 100;
  return {
    bias: score > 0.15 ? "Bullish" : score < -0.15 ? "Bearish" : "Neutral",
    score: Number(score.toFixed(3)),
    coveragePercent: coverage,
    explanation: `${score > 0.15 ? "Bullish" : score < -0.15 ? "Bearish" : "Neutral"} weighted bias (${coverage}% timeframe weight available): ${available.map(([timeframe]) => evidence[timeframe].explanation).join("; ")}${coverage < 100 ? `; unavailable timeframes excluded: ${Object.keys(BIAS_WEIGHTS).filter((timeframe) => !evidence[timeframe].available).join(", ")}` : ""}.`,
    evidence,
  };
}

function candleHistory(candles, timeframe) {
  const duration = PERIODS[timeframe];
  const gaps = [];
  for (let index = 1; index < candles.length; index += 1) {
    const previous = candles[index - 1];
    const current = candles[index];
    if (current.timestamp - previous.timestamp > duration * 1.5 &&
        !expectedWeekendGap(previous, current, timeframe)) {
      gaps.push({ from: previous.timestamp, to: current.timestamp });
    }
  }
  return { count: candles.length, gaps, latest: candles.at(-1)?.timestamp ?? null };
}

function hasLiquiditySweep(candles, direction) {
  if (candles.length < 12) return false;
  const current = candles.at(-1);
  const prior = candles.slice(-11, -1);
  if (direction === "bullish") {
    const low = Math.min(...prior.map((candle) => candle.low));
    return current.low < low && current.close > low && current.close > current.open;
  }
  const high = Math.max(...prior.map((candle) => candle.high));
  return current.high > high && current.close < high && current.close < current.open;
}

function hasFairValueGap(candles, direction) {
  if (candles.length < 3) return false;
  const first = candles.at(-3);
  const last = candles.at(-1);
  return direction === "bullish" ? last.low > first.high : last.high < first.low;
}

function sessionAnalysis(candles, now, direction, atrValue) {
  const date = southAfricaDate(new Date(now));
  const windows = [
    { name: "Asian", start: 0, end: 9, volatility: "Typically lower" },
    { name: "London", start: 9, end: 18, volatility: "Typically elevated" },
    { name: "New York", start: 15, end: 24, volatility: "Typically elevated" },
  ];
  const parts = new Intl.DateTimeFormat("en-ZA", {
    timeZone: "Africa/Johannesburg",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(now));
  const currentHour = Number(parts.find((part) => part.type === "hour")?.value);
  return windows.map((session) => {
    const bars = candles.filter((candle) => {
      const local = new Date(candle.timestamp + 2 * 60 * 60_000);
      return southAfricaDate(new Date(candle.timestamp)) === date &&
        local.getUTCHours() >= session.start && local.getUTCHours() < session.end;
    });
    const active = session.name === "Asian" ? currentHour < 9
      : session.name === "London" ? currentHour >= 9 && currentHour < 18
        : currentHour >= 15;
    const up = bars.length ? bars.at(-1).close > bars[0].open : null;
    const range = bars.length
      ? { high: Math.max(...bars.map((bar) => bar.high)), low: Math.min(...bars.map((bar) => bar.low)) }
      : null;
    return {
      name: session.name,
      status: active ? "ACTIVE" : currentHour >= session.end ? "COMPLETED" : "UPCOMING",
      direction: up == null ? "Unavailable" : up ? "Bullish" : "Bearish",
      expectedVolatility: session.volatility,
      high: range?.high ?? null,
      low: range?.low ?? null,
      potentialBreakout: range ? `Watch for a confirmed close beyond ${range.high.toFixed(5)} / ${range.low.toFixed(5)}; levels are session-to-date only.` : "Unavailable: no validated candles for this session.",
      reversalRisk: range && atrValue != null
        ? `A rejection at the session extreme may reverse; session range is ${(range.high - range.low) / PIP} pips versus M15 ATR ${(atrValue / PIP).toFixed(1)} pips.`
        : "Unavailable: insufficient session range or ATR data.",
      setupValid: direction === "bullish" || direction === "bearish" ? "Recheck the current setup against the latest close." : "No active setup confirmation.",
    };
  });
}

function makeOpportunity(direction, context) {
  const {
    candles, indicators, trends, structures, current, previous, levels,
    gapCounts, spreadPips, now, marketOpen,
  } = context;
  const isBuy = direction === "BUY";
  const trend = isBuy ? "bullish" : "bearish";
  const factors = [];
  let score = 0;
  const add = (points, label) => {
    score += points;
    factors.push({ points, label });
  };
  for (const [timeframe, points] of [["D1", 16], ["H4", 15], ["H1", 12]]) {
    if (trends[timeframe] === trend) add(points, `${timeframe} EMA structure is ${trend}.`);
    else if (trends[timeframe] !== "unclear") add(-Math.round(points * 0.6), `${timeframe} trend conflicts with ${direction}.`);
    else add(0, `${timeframe} trend is unavailable and was excluded from scoring.`);
  }
  for (const timeframe of ["D1", "H4"]) {
    const structure = structures[timeframe] ?? "";
    if (isBuy && structure === "Higher highs and higher lows" ||
        !isBuy && structure === "Lower highs and lower lows") {
      add(9, `${timeframe} has ${structure.toLowerCase()}.`);
    } else if (structure === "Mixed swing structure") {
      add(-3, `${timeframe} swing structure is mixed.`);
    } else if (structure === "Insufficient swing points") {
      add(0, `${timeframe} swing structure is unavailable and was excluded from scoring.`);
    } else if (structure === "Stale candles") {
      add(0, `${timeframe} swing structure is stale and was excluded from scoring.`);
    }
  }
  for (const timeframe of ["H4", "H1"]) {
    const item = indicators[timeframe];
    if (!context.freshTimeframes[timeframe] ||
        item.rsi14 == null || item.macd == null || item.macdSignal == null) {
      add(0, `${timeframe} RSI/MACD momentum is unavailable or stale and was excluded from scoring.`);
    } else if (
        (isBuy
          ? item.rsi14 >= 50 && item.rsi14 < 70 && item.macd > item.macdSignal
          : item.rsi14 <= 50 && item.rsi14 > 30 && item.macd < item.macdSignal)) {
      add(5, `${timeframe} RSI and MACD momentum support ${direction}.`);
    } else {
      add(-2, `${timeframe} RSI/MACD momentum is not aligned.`);
    }
  }
  const currentIndicators = indicators.M15;
  if (currentIndicators.ema20 != null &&
      (isBuy ? current.close > currentIndicators.ema20 : current.close < currentIndicators.ema20)) {
    add(5, `M15 close is on the ${direction === "BUY" ? "bullish" : "bearish"} side of EMA 20.`);
  }
  if (currentIndicators.rsi14 != null &&
      (isBuy ? currentIndicators.rsi14 >= 45 && currentIndicators.rsi14 < 70
        : currentIndicators.rsi14 <= 55 && currentIndicators.rsi14 > 30)) {
    add(3, `M15 RSI ${currentIndicators.rsi14.toFixed(1)} supports momentum without an extreme reading.`);
  }
  const candleConfirmation = isBuy
    ? hasBullishConfirmation(previous, current)
    : hasBearishConfirmation(previous, current);
  if (candleConfirmation) add(9, `M15 candle shows ${isBuy ? "bullish" : "bearish"} rejection/engulfing confirmation.`);
  const breakoutRetest = hasBreakoutRetest(candles.M15, trend, currentIndicators.atr14);
  if (breakoutRetest) add(9, "M15 breakout and retest are confirmed by closed candles.");
  if (hasLiquiditySweep(candles.M15, trend)) add(6, `M15 swept nearby ${isBuy ? "sell-side" : "buy-side"} liquidity and closed back through it.`);
  if (hasFairValueGap(candles.M15, trend)) add(3, "A three-candle M15 fair-value gap is identifiable.");
  const nearbyLevels = isBuy ? levels.supports : levels.resistances;
  if (nearbyLevels?.length) {
    const distance = Math.abs(current.close - nearbyLevels[0]);
    if (distance <= (currentIndicators.atr14 ?? 0) * 0.5) add(4, `Price is near validated ${isBuy ? "support" : "resistance"}.`);
  }
  const zones = context.zones?.[isBuy ? "demand" : "supply"] ?? [];
  if (zones.some((zone) =>
    current.close >= zone.low - (currentIndicators.atr14 ?? 0) * 0.25 &&
    current.close <= zone.high + (currentIndicators.atr14 ?? 0) * 0.25
  )) add(5, `Price is interacting with a confirmed ${isBuy ? "demand" : "supply"} zone.`);
  if (gapCounts > 0) add(-Math.min(12, gapCounts * 2), `History contains ${gapCounts} unexpected candle gap(s); confidence is reduced.`);
  if (spreadPips != null && spreadPips > 2.5) add(-15, `Current spread ${spreadPips.toFixed(1)} pips exceeds the 2.5-pip research limit.`);

  const atrValue = currentIndicators.atr14;
  const rawStopDistance = Number.isFinite(atrValue) && atrValue > 0 ? atrValue * 1.2 : null;
  const stopDistance = rawStopDistance == null ? null : Math.max(rawStopDistance, 5.5 * PIP);
  const stop = stopDistance == null ? null : isBuy
    ? Math.min(current.low, current.close - stopDistance)
    : Math.max(current.high, current.close + stopDistance);
  const entryZone = stop == null ? null : {
    low: Number((current.close - (isBuy ? 0.15 : 0.05) * atrValue).toFixed(5)),
    high: Number((current.close + (isBuy ? 0.05 : 0.15) * atrValue).toFixed(5)),
  };
  const entryPrice = entryZone ? (entryZone.low + entryZone.high) / 2 : current.close;
  const stopPips = stop == null ? null : Math.abs(entryPrice - stop) / PIP;
  const targetDistance = stop == null ? null : Math.abs(entryPrice - stop) * 2;
  const directionAligned = [trends.D1, trends.H4, trends.H1].every((item) => item === trend);
  const momentumAligned = ["H4", "H1"].every((timeframe) => {
    const item = indicators[timeframe];
    return context.freshTimeframes[timeframe] &&
      item.rsi14 != null && item.macd != null && item.macdSignal != null &&
      (isBuy ? item.rsi14 >= 50 && item.rsi14 < 70 && item.macd > item.macdSignal
        : item.rsi14 <= 50 && item.rsi14 > 30 && item.macd < item.macdSignal);
  });
  const pullback = context.freshTimeframes.H1 && hasPullback(candles.H1, trend);
  if (pullback) add(6, `H1 ${trend} pullback is confirmed against EMA 20.`);
  const confirmation = candleConfirmation && (breakoutRetest || pullback);
  const priceFresh = now - current.timestamp <= 45 * 60_000;
  const spreadAllowed = Number.isFinite(spreadPips) && spreadPips <= 2.5;
  const expiry = southAfricaDate(new Date(now));
  const expiryAt = new Date(`${expiry}T20:00:00.000Z`).toISOString();
  const notExpired = now < Date.parse(expiryAt);
  const scoreOn100 = Math.round(Math.max(0, Math.min(100, score / OPPORTUNITY_MAX_POINTS * 100)));
  const technicalReady = scoreOn100 >= 60 && directionAligned && momentumAligned && confirmation &&
    context.freshTimeframes.M15 &&
    stopPips != null && stopPips >= 5 && stopPips <= 35;
  const active = technicalReady && priceFresh && marketOpen && spreadAllowed && notExpired;
  const pendingReasons = [];
  if (!directionAligned) pendingReasons.push("D1, H4 and H1 are not fully aligned.");
  if (!momentumAligned) pendingReasons.push("Higher-timeframe RSI/MACD confirmation is incomplete.");
  if (!confirmation) pendingReasons.push("Wait for a closed M15 reversal plus H1 pullback or M15 breakout retest.");
  if (!priceFresh) pendingReasons.push("Latest M15 candle is stale.");
  if (!marketOpen) pendingReasons.push("Market is closed; setup cannot be actionable.");
  if (!spreadAllowed) pendingReasons.push(Number.isFinite(spreadPips)
    ? `Spread ${spreadPips.toFixed(1)} pips exceeds the 2.5-pip research limit.`
    : "Spread is unavailable; the opportunity cannot be ACTIVE.");
  if (!notExpired) pendingReasons.push("The setup has expired at 22:00 SAST.");
  if (stopPips == null || stopPips < 5 || stopPips > 35) pendingReasons.push("A valid 5–35 pip ATR-based stop is unavailable.");
  const status = !notExpired ? "EXPIRED" : active ? "ACTIVE" : scoreOn100 < 35 || stop == null ? "INVALIDATED" : "PENDING";
  const factorReasons = factors.map((factor) => factor.label);
  return {
    instrument: "GBP/USD",
    direction,
    status,
    score: scoreOn100,
    rankScore: ["INVALIDATED", "EXPIRED"].includes(status) ? 0 : scoreOn100,
    confidence: scoreOn100,
    scoreScale: "Fixed 121-point confluence model, normalized to 0-100; unavailable evidence is excluded.",
    technicalStatus: technicalReady ? "VALID" : scoreOn100 < 35 || stop == null ? "INVALIDATED" : "PENDING",
    factors,
    reasons: status === "ACTIVE" ? factorReasons : [...factorReasons, ...pendingReasons],
    entryZone,
    stopLoss: stop == null ? null : Number(stop.toFixed(5)),
    takeProfits: stop == null ? [] : [1, 2, 3].map((multiple) =>
      Number((entryPrice + (isBuy ? 1 : -1) * targetDistance * multiple / 2).toFixed(5))),
    riskReward: stop == null ? null : 2,
    stopPips,
    requiredConfirmation: active ? "Monitor the next closed M15 candle; no order is placed." : pendingReasons[0] ?? "Confirm spread and a closed M15 entry trigger.",
    invalidation: isBuy
      ? `Close below ${stop == null ? "the latest validated swing low" : stop.toFixed(5)} or a confirmed bearish D1/H4 structure invalidates this BUY idea.`
      : `Close above ${stop == null ? "the latest validated swing high" : stop.toFixed(5)} or a confirmed bullish D1/H4 structure invalidates this SELL idea.`,
    expiresAt: expiryAt,
  };
}

export function analyzeMarket(input, {
  now = Date.now(),
  marketOpen = true,
  spreadPips = null,
  quote = null,
  source = "Unavailable",
} = {}) {
  const timeframes = ["D1", "H4", "H1", "M15"];
  const rawCandles = Object.fromEntries(timeframes.map((timeframe) => [
    timeframe,
    Array.isArray(input?.[timeframe]) ? input[timeframe] : [],
  ]));
  const duplicateCandles = Object.fromEntries(timeframes.map((timeframe) => {
    const validTimes = rawCandles[timeframe].map((candle) =>
      candleTimestamp(candle?.timestamp ?? candle?.openTime ?? candle?.datetime ?? candle?.time)
    ).filter((timestamp) => Number.isFinite(timestamp) && timestamp % PERIODS[timeframe] === 0);
    return [timeframe, validTimes.length - new Set(validTimes).size];
  }));
  const candles = Object.fromEntries(timeframes.map((timeframe) => [
    timeframe,
    rawCandles[timeframe].map((candle) => ({
      ...candle,
      timestamp: candleTimestamp(candle?.timestamp ?? candle?.openTime ?? candle?.datetime ?? candle?.time),
    })).filter((candle) => candle && Number.isFinite(candle.timestamp) &&
      candle.timestamp % PERIODS[timeframe] === 0 &&
      candle.timestamp + PERIODS[timeframe] <= now &&
      [candle.open, candle.high, candle.low, candle.close].every(Number.isFinite) &&
      candle.low > 0 && candle.high >= Math.max(candle.open, candle.close, candle.low) &&
      candle.low <= Math.min(candle.open, candle.close, candle.high))
      .sort((a, b) => a.timestamp - b.timestamp)
      .filter((candle, index, list) => index === 0 || candle.timestamp !== list[index - 1].timestamp),
  ]));
  const minimumBars = { D1: 200, H4: 200, H1: 200, M15: 30 };
  const missing = timeframes.filter((timeframe) => candles[timeframe].length < minimumBars[timeframe]);
  const history = Object.fromEntries(timeframes.map((timeframe) => [timeframe, candleHistory(candles[timeframe], timeframe)]));
  const gaps = timeframes.filter((timeframe) => history[timeframe].gaps.length > 0);
  const freshTimeframes = Object.fromEntries(timeframes.map((timeframe) => {
    const latest = candles[timeframe].at(-1);
    return [timeframe, Boolean(latest && now - latest.timestamp >= 0 &&
      now - latest.timestamp <= MAX_TIMEFRAME_AGE[timeframe])];
  }));
  const staleTimeframes = timeframes.filter((timeframe) =>
    candles[timeframe].length > 0 && !freshTimeframes[timeframe]
  );
  const latest = candles.M15.at(-1);
  const stale = !freshTimeframes.M15;
  const indicators = Object.fromEntries(timeframes.map((timeframe) => [timeframe, snapshot(candles[timeframe])]));
  const trends = Object.fromEntries(timeframes.map((timeframe) => [
    timeframe,
    freshTimeframes[timeframe] ? trendFor(candles[timeframe]) : "unclear",
  ]));
  const structures = Object.fromEntries(timeframes.map((timeframe) => [
    timeframe,
    freshTimeframes[timeframe] ? marketStructure(candles[timeframe]) : "Stale candles",
  ]));
  for (const timeframe of timeframes) {
    if (!freshTimeframes[timeframe]) indicators[timeframe].trend = "unclear";
  }
  const bias = directionalBias(trends, structures, indicators, freshTimeframes);
  const reliabilityNotes = [];
  if (missing.length) reliabilityNotes.push(`Unavailable or insufficient indicator history: ${missing.join(", ")}.`);
  if (gaps.length) reliabilityNotes.push(`Validated candles remain usable, but gaps exist in ${gaps.join(", ")}; confidence is reduced.`);
  if (staleTimeframes.length) reliabilityNotes.push(
    `Latest candles are stale for ${staleTimeframes.join(", ")}; those timeframes are excluded from directional bias and confirmation.`
  );
  if (timeframes.some((timeframe) => duplicateCandles[timeframe] > 0)) {
    reliabilityNotes.push("Duplicate candles were removed before indicator calculation.");
  }
  if (!reliabilityNotes.length) reliabilityNotes.push("Available candles passed OHLC, timestamp, freshness and duplicate checks.");
  const validatedTrends = timeframes.map((timeframe) => [timeframe, trends[timeframe]])
    .filter(([, trend]) => trend !== "unclear" && trend !== "mixed");
  const alignedTrend = validatedTrends.length > 1 &&
    validatedTrends.every(([, trend]) => trend === validatedTrends[0][1]);
  const timeframeAlignment = Object.fromEntries(timeframes.map((timeframe) => [
    timeframe,
    trends[timeframe] === "unclear" ? "Unavailable" : trends[timeframe],
  ]));
  const price = quote?.price ?? latest?.close ?? null;
  const result = {
    generatedAt: new Date(now).toISOString(),
    recommendation: "NO TRADE",
    direction: trends.D1 === "unclear" ? "Unavailable" : trends.D1,
    bias: bias.bias,
    biasScore: bias.score,
    biasCoveragePercent: bias.coveragePercent,
    biasExplanation: bias.explanation,
    biasEvidence: bias.evidence,
    reasons: [],
    levels: { supports: [], resistances: [], previousDayHigh: null, previousDayLow: null, averageDailyRange: null },
    zones: { demand: [], supply: [] },
    entryZone: null, stopLoss: null, takeProfit: null, takeProfits: [],
    riskReward: null, indicators, trends, structure: structures,
    stale,
    marketOpen,
    source,
    dataReliability: {
      status: missing.length ? "PARTIAL" : gaps.length ? "GAPS DETECTED" :
        staleTimeframes.length ? "STALE TIMEFRAMES" : "VALIDATED",
      missingTimeframes: missing,
      staleTimeframes,
      evidenceCoveragePercent: bias.coveragePercent,
      unexpectedGaps: Object.fromEntries(gaps.map((timeframe) => [timeframe, history[timeframe].gaps.length])),
      duplicateCandles,
      history,
      note: reliabilityNotes.join(" "),
    },
    opportunities: [],
    sessions: [],
    price,
    multiTimeframe: {
      trends,
      alignment: timeframeAlignment,
      agreement: alignedTrend
        ? `${validatedTrends.map(([timeframe]) => timeframe).join(", ")} agree ${validatedTrends[0][1]}; unavailable or mixed timeframes are excluded.`
        : validatedTrends.length > 1
          ? "Validated timeframes conflict; inspect D1/H4 direction before considering M15."
          : "Insufficient validated timeframe trends to establish alignment.",
      entryTimeframe: "M15",
    },
  };
  const d1 = candles.D1;
  const current = candles.M15.at(-1);
  const previous = candles.M15.at(-2);
  const todayCandles = candles.M15.filter((candle) =>
    southAfricaDate(new Date(candle.timestamp)) === southAfricaDate(new Date(now))
  );
  if (price != null) {
    const dailyAtr = indicators.D1.atr14;
    const recentDaily = freshTimeframes.D1 ? d1.slice(-100) : [];
    result.levels = {
      ...swingLevels(recentDaily, price, dailyAtr, now),
      todayHigh: todayCandles.length ? Math.max(...todayCandles.map((candle) => candle.high)) : null,
      todayLow: todayCandles.length ? Math.min(...todayCandles.map((candle) => candle.low)) : null,
      previousDayHigh: freshTimeframes.D1 ? d1.at(-1)?.high ?? null : null,
      previousDayLow: freshTimeframes.D1 ? d1.at(-1)?.low ?? null : null,
      averageDailyRange: freshTimeframes.D1 && d1.length >= 14
        ? d1.slice(-14).reduce((sum, candle) => sum + candle.high - candle.low, 0) / 14
        : null,
    };
    result.zones = supplyDemandZones(recentDaily, price);
  }
  if (current && previous) {
    const context = {
      candles, indicators, trends, structures,
      freshTimeframes,
      current, previous, levels: result.levels,
      zones: result.zones,
      gapCounts: gaps.reduce((sum, timeframe) => sum + history[timeframe].gaps.length, 0),
      spreadPips, now, marketOpen,
    };
    result.opportunities = ["BUY", "SELL"].map((direction) => makeOpportunity(direction, context))
      .sort((a, b) => b.rankScore - a.rankScore);
    result.sessions = sessionAnalysis(candles.M15, now, trends.H1, indicators.M15.atr14);
    const active = result.opportunities.find((opportunity) => opportunity.status === "ACTIVE");
    if (active) {
      result.recommendation = active.direction;
      result.direction = trends.D1;
      result.bias = active.direction === "BUY" ? "Bullish" : "Bearish";
      result.entryZone = active.entryZone;
      result.stopLoss = active.stopLoss;
      result.takeProfit = active.takeProfits[1];
      result.takeProfits = active.takeProfits;
      result.riskReward = active.riskReward;
      result.reasons = active.reasons;
    } else {
      result.reasons = [
        ...missing.map((timeframe) => `${timeframe} indicator history unavailable or insufficient (${candles[timeframe].length}/${minimumBars[timeframe]} closed candles).`),
        ...gaps.map((timeframe) => `Unexpected missing-candle gaps detected in ${timeframe}; remaining validated candles are still analysed with reduced confidence.`),
        ...result.opportunities.slice(0, 2).map((opportunity) =>
          `${opportunity.direction} ${opportunity.status.toLowerCase()} candidate scored ${opportunity.score}/100: ${opportunity.reasons[0] ?? "confluence remains insufficient"}`),
      ];
    }
  } else {
    result.reasons.push(`M15 entry analysis unavailable: ${candles.M15.length} validated closed candles are available.`);
    result.sessions = sessionAnalysis(candles.M15, now, trends.H1, indicators.M15.atr14);
    result.opportunities = ["BUY", "SELL"].map((direction) => ({
      instrument: "GBP/USD", direction, status: "INVALIDATED", score: 0, rankScore: 0, confidence: 0,
      technicalStatus: "INVALIDATED",
      factors: [], reasons: ["No two recent validated M15 candles; no entry or price levels are available."],
      entryZone: null, stopLoss: null, takeProfits: [], riskReward: null,
      requiredConfirmation: "Wait for validated closed M15 candles.",
      invalidation: "No setup exists to invalidate.", expiresAt: null,
    }));
  }
  if (missing.length) result.reasons.unshift(`Briefing is partial; indicators unavailable for ${missing.join(", ")}. Available timeframes are still analysed.`);
  result.reasons.unshift(result.biasExplanation);
  if (stale) result.reasons.push("The latest complete M15 candle is more than 45 minutes old; no setup can be ACTIVE.");
  if (!marketOpen) result.reasons.push("The forex market is closed; price and structure are informational only.");
  if (!result.reasons.length) result.reasons.push("No multi-factor setup has sufficient confluence; continue monitoring without forcing a trade.");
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

export function formatSastTimestamp(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Johannesburg",
    day: "2-digit",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const fields = Object.fromEntries(parts.map(({ type, value: part }) => [type, part]));
  return `${fields.day} ${fields.month} ${fields.year}, ${fields.hour}:${fields.minute}:${fields.second} SAST`;
}
