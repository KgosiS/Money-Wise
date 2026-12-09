import { analyzeMarket, normalizeCandles, southAfricaDate } from "./analysis.mjs";

const SESSION_DAYS = 7;
const MARKET_CACHE_MS = 15 * 60_000;
const SESSION_COOKIE = "pipwise_session";
const QUOTE_CACHE_MS = 4 * 60_000;
const DEFAULT_SETTINGS = {
  balanceZar: 450,
  riskPercent: 0.5,
  usdZar: 18,
  minimumUnits: 1000,
  unitStep: 1000,
  spreadPips: 1.5,
  commissionPerStandardLotZar: 0,
  maxDailyLossPercent: 1,
  maxTradesPerDay: 2,
  manualNewsNote: "",
};

const TIMEFRAMES = {
  M15: { interval: "15min", duration: 15 * 60_000 },
  H1: { interval: "1h", duration: 60 * 60_000 },
  H4: { interval: "4h", duration: 4 * 60 * 60_000 },
  D1: { interval: "1day", duration: 24 * 60 * 60_000 },
};

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

function error(message, status = 400) {
  return json({ error: message }, status);
}

function secureHeaders(response) {
  const headers = new Headers(response.headers);
  headers.set("x-content-type-options", "nosniff");
  headers.set("referrer-policy", "same-origin");
  headers.set("x-frame-options", "DENY");
  headers.set("permissions-policy", "camera=(), microphone=(), geolocation=()");
  headers.set("content-security-policy", "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function sameOrigin(request) {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  try {
    return new URL(origin).origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

async function readJson(request) {
  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > 20_000) throw new RangeError("Request is too large.");
  if (!request.headers.get("content-type")?.toLowerCase().includes("application/json")) {
    throw new TypeError("Content-Type must be application/json.");
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > 20_000) throw new RangeError("Request is too large.");
  try {
    return JSON.parse(text);
  } catch {
    throw new TypeError("Request body must be valid JSON.");
  }
}

function validPassword(password) {
  return typeof password === "string" && password.length >= 12 && password.length <= 128;
}

function validUsername(username) {
  return typeof username === "string" && /^[a-zA-Z0-9._-]{3,64}$/.test(username);
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value) {
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

async function digest(value) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}


async function derivePassword(password, salt) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );

  const bits = await crypto.subtle.deriveBits({
    name: "PBKDF2",
    hash: "SHA-256",
    salt,
    iterations: 100_000,
  }, key, 256);

  return new Uint8Array(bits);
}


function equalBytes(left, right) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left[index] ^ right[index];
  return difference === 0;
}

async function verifySecret(candidate, expected) {
  if (typeof candidate !== "string" || !candidate || !expected) return false;
  return equalBytes(await digest(candidate), await digest(expected));
}

async function requestUser(request, env) {
  const cookies = request.headers.get("cookie") ?? "";
  const token = cookies.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);
  if (!token) return null;
  const tokenHash = toBase64(await digest(token));
  const row = await env.DB.prepare(
    "SELECT users.id, users.username FROM sessions JOIN users ON users.id = sessions.user_id WHERE sessions.token_hash = ? AND sessions.expires_at > ?"
  ).bind(tokenHash, Date.now()).first();
  return row ? { id: row.id, username: row.username } : null;
}

async function requireUser(request, env) {
  return await requestUser(request, env) ?? false;
}

function sessionCookie(token, maxAge) {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${maxAge}`;
}

async function createSession(userId, env) {
  const tokenBytes = crypto.getRandomValues(new Uint8Array(32));
  const token = toBase64(tokenBytes).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  const tokenHash = toBase64(await digest(token));
  const expiresAt = Date.now() + SESSION_DAYS * 24 * 60 * 60_000;
  await env.DB.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(Date.now()).run();
  await env.DB.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
    .bind(tokenHash, userId, expiresAt).run();
  return { token, maxAge: SESSION_DAYS * 24 * 60 * 60 };
}

async function register(request, env) {
  if (!sameOrigin(request)) return error("Request origin was not accepted.", 403);
  if (!env.PIPWISE_SETUP_SECRET) return error("Initial account setup is not configured.", 503);
  let body;
  try { body = await readJson(request); } catch (cause) { return error(cause.message); }
  if (!isRecord(body)) return error("Request body must be a JSON object.");
  const ip = request.headers.get("cf-connecting-ip") ?? "local";
  const bucket = toBase64(await digest(`setup:${ip}`));
  const now = Date.now();
  const existingLimit = await env.DB.prepare("SELECT window_started, attempts FROM auth_limits WHERE bucket = ?")
    .bind(bucket).first();
  if (existingLimit && now - existingLimit.window_started < 15 * 60_000 && existingLimit.attempts >= 6) {
    return error("Too many setup attempts. Try again in 15 minutes.", 429);
  }
  if (!await verifySecret(body.setupCode, env.PIPWISE_SETUP_SECRET)) {
    const windowExpired = !existingLimit || now - existingLimit.window_started >= 15 * 60_000;
    const windowStarted = windowExpired ? now : existingLimit.window_started;
    const attempts = windowExpired ? 1 : existingLimit.attempts + 1;
    await env.DB.prepare(
      "INSERT INTO auth_limits (bucket, window_started, attempts) VALUES (?, ?, ?) ON CONFLICT(bucket) DO UPDATE SET window_started = excluded.window_started, attempts = excluded.attempts"
    ).bind(bucket, windowStarted, attempts).run();
    return error("The setup code is incorrect.", 403);
  }
  await env.DB.prepare("DELETE FROM auth_limits WHERE bucket = ?").bind(bucket).run();
  if (!validUsername(body.username) || !validPassword(body.password)) {
    return error("Use a 3–64 character username and a password of at least 12 characters.");
  }
  const existing = await env.DB.prepare("SELECT id FROM users LIMIT 1").first();
  if (existing) return error("The private account has already been created.", 409);

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const passwordHash = toBase64(await derivePassword(body.password, salt));
  const createdAt = new Date().toISOString();
  try {
    const user = await env.DB.prepare(
      "INSERT INTO users (username, password_hash, password_salt, created_at) VALUES (?, ?, ?, ?) RETURNING id, username"
    ).bind(body.username.toLowerCase(), passwordHash, toBase64(salt), createdAt).first();
    const session = await createSession(user.id, env);
    return json({ user }, 201, { "set-cookie": sessionCookie(session.token, session.maxAge) });
  } catch (cause) {
    if (cause.message?.includes("UNIQUE")) return error("A private account already exists.", 409);
    throw cause;
  }
}

async function login(request, env) {
  if (!sameOrigin(request)) return error("Request origin was not accepted.", 403);
  let body;
  try { body = await readJson(request); } catch (cause) { return error(cause.message); }
  if (!isRecord(body)) return error("Request body must be a JSON object.");
  if (!validUsername(body.username) || !validPassword(body.password)) {
    return error("Username or password is incorrect.", 401);
  }
  const ip = request.headers.get("cf-connecting-ip") ?? "local";
  const bucket = toBase64(await digest(`${ip}:${body.username.toLowerCase()}`));
  const now = Date.now();
  const existingLimit = await env.DB.prepare("SELECT window_started, attempts FROM auth_limits WHERE bucket = ?")
    .bind(bucket).first();
  if (existingLimit && now - existingLimit.window_started < 15 * 60_000 && existingLimit.attempts >= 6) {
    return error("Too many sign-in attempts. Try again in 15 minutes.", 429);
  }

  const user = await env.DB.prepare("SELECT id, username, password_hash, password_salt FROM users WHERE username = ?")
    .bind(body.username.toLowerCase()).first();
  const salt = user ? fromBase64(user.password_salt) : new Uint8Array(16);
  const candidateHash = await derivePassword(body.password, salt);
  const passwordMatches = Boolean(user && equalBytes(candidateHash, fromBase64(user.password_hash)));
  if (!passwordMatches) {
    const windowExpired = !existingLimit || now - existingLimit.window_started >= 15 * 60_000;
    const windowStarted = windowExpired ? now : existingLimit.window_started;
    const attempts = windowExpired ? 1 : existingLimit.attempts + 1;
    await env.DB.prepare(
      "INSERT INTO auth_limits (bucket, window_started, attempts) VALUES (?, ?, ?) ON CONFLICT(bucket) DO UPDATE SET window_started = excluded.window_started, attempts = excluded.attempts"
    ).bind(bucket, windowStarted, attempts).run();
    return error("Username or password is incorrect.", 401);
  }
  await env.DB.prepare("DELETE FROM auth_limits WHERE bucket = ?").bind(bucket).run();
  const session = await createSession(user.id, env);
  return json({ user: { id: user.id, username: user.username } }, 200, {
    "set-cookie": sessionCookie(session.token, session.maxAge),
  });
}

async function logout(request, env) {
  if (!sameOrigin(request)) return error("Request origin was not accepted.", 403);
  const user = await requestUser(request, env);
  const cookies = request.headers.get("cookie") ?? "";
  const token = cookies.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);
  if (token) {
    const tokenHash = toBase64(await digest(token));
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(tokenHash).run();
  }
  return json({ user: user?.username ?? null }, 200, {
    "set-cookie": `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`,
  });
}

async function resetPassword(request, env) {
  if (!await verifySecret(request.headers.get("x-admin-secret"), env.PIPWISE_SETUP_SECRET)) {
    return error("Administrator reset is not authorized.", 403);
  }
  let body;
  try { body = await readJson(request); } catch (cause) { return error(cause.message); }
  if (!isRecord(body)) return error("Request body must be a JSON object.");
  if (!validUsername(body.username) || !validPassword(body.password)) {
    return error("Use the existing username and a password of at least 12 characters.");
  }
  const user = await env.DB.prepare("SELECT id FROM users WHERE username = ?")
    .bind(body.username.toLowerCase()).first();
  if (!user) return error("Account not found.", 404);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const passwordHash = toBase64(await derivePassword(body.password, salt));
  await env.DB.batch([
    env.DB.prepare("UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?")
      .bind(passwordHash, toBase64(salt), user.id),
    env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(user.id),
  ]);
  return json({ ok: true, message: "Password reset. Sign in again with the new password." });
}

function validateSettings(settings) {
  const ranges = {
    balanceZar: [1, 100_000_000],
    riskPercent: [0.1, 1],
    usdZar: [1, 100],
    minimumUnits: [1, 1_000_000],
    unitStep: [1, 1_000_000],
    spreadPips: [0, 20],
    commissionPerStandardLotZar: [0, 1_000_000],
    maxDailyLossPercent: [0.1, 5],
    maxTradesPerDay: [1, 5],
  };
  for (const [field, [minimum, maximum]] of Object.entries(ranges)) {
    const value = Number(settings[field]);
    if (!Number.isFinite(value) || value < minimum || value > maximum) return `${field} is outside the allowed range.`;
  }
  if (!Number.isInteger(Number(settings.minimumUnits)) || !Number.isInteger(Number(settings.unitStep)) ||
    !Number.isInteger(Number(settings.maxTradesPerDay))) return "Lot size, unit step, and trade limit must be whole numbers.";
  if (typeof settings.manualNewsNote !== "string" || settings.manualNewsNote.length > 2000) {
    return "The manual news note must be 2,000 characters or fewer.";
  }
  return null;
}

async function getSettings(userId, env) {
  const row = await env.DB.prepare("SELECT settings_json FROM preferences WHERE user_id = ?").bind(userId).first();
  if (!row) return { ...DEFAULT_SETTINGS };
  return { ...DEFAULT_SETTINGS, ...JSON.parse(row.settings_json) };
}

async function handleSettings(request, env, user) {
  if (request.method === "GET") return json(await getSettings(user.id, env));
  if (request.method !== "PUT") return error("Method not allowed.", 405);
  if (!sameOrigin(request)) return error("Request origin was not accepted.", 403);
  let settings;
  try { settings = await readJson(request); } catch (cause) { return error(cause.message); }
  if (!isRecord(settings)) return error("Settings must be a JSON object.");
  const invalid = validateSettings(settings);
  if (invalid) return error(invalid);
  const now = new Date().toISOString();
  await env.DB.prepare(
    "INSERT INTO preferences (user_id, settings_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET settings_json = excluded.settings_json, updated_at = excluded.updated_at"
  ).bind(user.id, JSON.stringify(settings), now).run();
  return json(settings);
}

function parseQuote(body) {
  if (!body || body.status === "error" || body.code) throw new Error(body?.message ?? "The provider returned an invalid quote.");
  const symbol = String(body.symbol ?? "").replace(/[^a-z]/gi, "").toUpperCase();
  if (symbol && symbol !== "GBPUSD") throw new Error("The provider returned a quote for a different currency pair.");
  const bid = Number(body.bid);
  const ask = Number(body.ask);
  const last = Number(body.close ?? body.price);
  if (Number.isFinite(bid) && bid > 0 && Number.isFinite(ask) && ask > 0 && ask < bid) {
    throw new Error("The provider returned a crossed GBP/USD quote.");
  }
  const timestampValue = body.timestamp ?? body.datetime;
  const numericTimestamp = Number(timestampValue);
  const hasUnixTimestamp = Number.isFinite(numericTimestamp) &&
    (typeof timestampValue === "number" || /^\d{10,13}$/.test(String(timestampValue)));
  const quoteTimestamp = hasUnixTimestamp
    ? (numericTimestamp > 1e12 ? numericTimestamp : numericTimestamp * 1000)
    : Date.parse(timestampValue);
  const price = Number.isFinite(bid) && Number.isFinite(ask) ? (bid + ask) / 2 : last;
  if (!Number.isFinite(price) || price <= 0) throw new Error("The provider quote did not contain a valid GBP/USD price.");
  return {
    bid: Number.isFinite(bid) && bid > 0 ? bid : null,
    ask: Number.isFinite(ask) && ask > 0 ? ask : null,
    price,
    spread: Number.isFinite(bid) && Number.isFinite(ask) && ask >= bid ? ask - bid : null,
    quoteTimestamp: Number.isFinite(quoteTimestamp) ? quoteTimestamp : null,
  };
}

async function providerRequest(path, params, env) {
  const url = new URL(`https://api.twelvedata.com/${path}`);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  url.searchParams.set("apikey", env.TWELVE_DATA_API_KEY);
  const response = await fetch(url, { headers: { accept: "application/json" } });
  const body = await response.json();
  if (!response.ok || body.status === "error" || body.code) {
    const message = body.message ?? `Market data provider returned HTTP ${response.status}.`;
    const failure = new Error(message);
    failure.status = response.status === 429 || body.code === 429 ? 429 : 502;
    throw failure;
  }
  return body;
}

async function cachedProviderData(cacheKey, load, env, maxAge = MARKET_CACHE_MS) {
  const cached = await env.DB.prepare("SELECT payload_json, fetched_at FROM market_cache WHERE cache_key = ?")
    .bind(cacheKey).first();
  const now = Date.now();
  if (cached && now - cached.fetched_at < maxAge) {
    return { data: JSON.parse(cached.payload_json), fetchedAt: cached.fetched_at, stale: false };
  }
  try {
    const data = await load();
    await env.DB.prepare(
      "INSERT INTO market_cache (cache_key, payload_json, fetched_at) VALUES (?, ?, ?) ON CONFLICT(cache_key) DO UPDATE SET payload_json = excluded.payload_json, fetched_at = excluded.fetched_at"
    ).bind(cacheKey, JSON.stringify(data), now).run();
    return { data, fetchedAt: now, stale: false };
  } catch (cause) {
    if (!cached) throw cause;
    return { data: JSON.parse(cached.payload_json), fetchedAt: cached.fetched_at, stale: true, error: cause.message };
  }
}

function newYorkMarketOpen(now) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(now));
  const weekday = parts.find((part) => part.type === "weekday")?.value;
  const hour = Number(parts.find((part) => part.type === "hour")?.value);
  if (weekday === "Sat") return false;
  if (weekday === "Sun" && hour < 17) return false;
  return weekday !== "Fri" || hour < 17;
}

async function handleMarket(env) {
  if (env.TWELVE_DATA_DISPLAY_AUTHORIZED !== "true") {
    return error("No free GBP/USD intraday source with confirmed display rights is configured. The Twelve Data Basic tier does not permit displaying its feed.", 503);
  }
  if (!env.TWELVE_DATA_API_KEY) return error("The server-side market-data provider key is not configured.", 503);
  try {
    const keys = ["quote", ...Object.keys(TIMEFRAMES)];
    const results = await Promise.all(keys.map((key) => cachedProviderData(key, async () => {
      if (key === "quote") return parseQuote(await providerRequest("quote", { symbol: "GBP/USD" }, env));
      const { interval } = TIMEFRAMES[key];
      const response = await providerRequest("time_series", {
        symbol: "GBP/USD",
        interval,
        outputsize: "300",
        timezone: "UTC",
      }, env);
      const responseSymbol = String(response.meta?.symbol ?? "").replace(/[^a-z]/gi, "").toUpperCase();
      if (responseSymbol && responseSymbol !== "GBPUSD") {
        throw new Error(`The provider returned the wrong currency pair for ${key}.`);
      }
      if (response.meta?.interval && response.meta.interval !== interval) {
        throw new Error(`The provider returned an unexpected ${key} interval.`);
      }
      if (!Array.isArray(response.values)) throw new Error(`The provider returned no ${key} candles.`);
      return response.values;
    }, env, key === "quote" ? QUOTE_CACHE_MS : MARKET_CACHE_MS)));

    const byKey = Object.fromEntries(keys.map((key, index) => [key, results[index]]));
    const now = Date.now();
    const candles = Object.fromEntries(Object.keys(TIMEFRAMES).map((key) => [
      key,
      normalizeCandles(byKey[key].data, key, now),
    ]));
    const quote = byKey.quote.data;
    const quoteAge = quote.quoteTimestamp == null ? Infinity : now - quote.quoteTimestamp;
    const candleAge = candles.M15.at(-1) ? now - candles.M15.at(-1).timestamp : Infinity;
    const cacheStale = results.some((result) => result.stale);
    const fresh = !cacheStale && quoteAge >= 0 && quoteAge <= 5 * 60_000 && candleAge <= 45 * 60_000;
    const analysis = analyzeMarket(candles, { now, marketOpen: newYorkMarketOpen(now) });
    if (!fresh) {
      analysis.recommendation = "NO TRADE";
      analysis.reasons = ["The live quote or latest complete candle is stale, or the provider timestamp is unavailable."];
      analysis.stale = true;
    }
    return json({
      symbol: "GBP/USD",
      source: "Twelve Data",
      quote,
      candles,
      fetchedAt: new Date(Math.min(...results.map((result) => result.fetchedAt))).toISOString(),
      quoteTimestamp: quote.quoteTimestamp == null ? null : new Date(quote.quoteTimestamp).toISOString(),
      freshness: fresh ? "LIVE" : "STALE",
      cacheStale,
      providerNote: results.find((result) => result.error)?.error ?? null,
      analysis,
    });
  } catch (cause) {
    return error(cause.message || "Market data could not be retrieved.", cause.status ?? 502);
  }
}

async function handleReports(request, env, user) {
  if (request.method === "GET") {
    const rows = await env.DB.prepare(
      "SELECT trading_day, report_json, created_at, updated_at FROM reports WHERE user_id = ? ORDER BY trading_day DESC LIMIT 365"
    ).bind(user.id).all();
    return json(rows.results.map((row) => ({
      day: row.trading_day,
      report: JSON.parse(row.report_json),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    })));
  }
  if (request.method !== "POST") return error("Method not allowed.", 405);
  if (!sameOrigin(request)) return error("Request origin was not accepted.", 403);
  let body;
  try { body = await readJson(request); } catch (cause) { return error(cause.message); }
  if (!isRecord(body)) return error("Request body must be a JSON object.");
  const today = southAfricaDate();
  if (body.day !== today || !body.report || typeof body.report !== "object") {
    return error("A report must be saved for today's South African date.");
  }
  const now = new Date().toISOString();
  await env.DB.prepare(
    "INSERT INTO reports (user_id, trading_day, report_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, trading_day) DO UPDATE SET report_json = excluded.report_json, updated_at = excluded.updated_at"
  ).bind(user.id, today, JSON.stringify(body.report), now, now).run();
  return json({ day: today, report: body.report, updatedAt: now }, 201);
}

async function handleTrades(request, env, user) {
  if (request.method === "GET") {
    const rows = await env.DB.prepare(
      "SELECT id, trading_day AS day, side, entry, stop_loss AS stopLoss, take_profit AS takeProfit, units, entry_time AS entryTime, exit_price AS exitPrice, exit_time AS exitTime, exit_day AS exitDay, pnl_zar AS pnlZar, notes, status FROM trades WHERE user_id = ? ORDER BY trading_day DESC, entry_time DESC LIMIT 500"
    ).bind(user.id).all();
    return json(rows.results);
  }
  if (!sameOrigin(request)) return error("Request origin was not accepted.", 403);
  let body;
  try { body = await readJson(request); } catch (cause) { return error(cause.message); }
  if (!isRecord(body)) return error("Request body must be a JSON object.");
  if (request.method === "POST") {
    const settings = await getSettings(user.id, env);
    const { side, entry, stopLoss, takeProfit, units, notes = "" } = body;
    if (!["BUY", "SELL"].includes(side) ||
      ![entry, stopLoss, takeProfit, units].every((value) => Number.isFinite(Number(value))) ||
      Number(entry) <= 0 || Number(stopLoss) <= 0 || Number(takeProfit) <= 0 ||
      !Number.isInteger(Number(units)) || Number(units) < settings.minimumUnits ||
      Number(units) % settings.unitStep !== 0 ||
      typeof notes !== "string" || notes.length > 2000) {
      return error("Trade details are invalid or below the broker's minimum size.");
    }
    if ((side === "BUY" && !(stopLoss < entry && takeProfit > entry)) ||
      (side === "SELL" && !(stopLoss > entry && takeProfit < entry))) {
      return error("Stop-loss and take-profit must match the trade direction.");
    }
    const day = southAfricaDate();
    const existing = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM trades WHERE user_id = ? AND trading_day = ?"
    ).bind(user.id, day).first();
    if (existing.count >= settings.maxTradesPerDay) return error("The configured daily trade limit has been reached.", 409);
    const stopPips = Math.abs(Number(entry) - Number(stopLoss)) / 0.0001;
    const commissionPips = settings.commissionPerStandardLotZar / (settings.usdZar * 10);
    const estimatedRisk = Number(units) * (stopPips + settings.spreadPips + commissionPips) *
      0.0001 * settings.usdZar;
    const riskBudget = settings.balanceZar * settings.riskPercent / 100;
    if (estimatedRisk > riskBudget) return error("NO TRADE — POSITION SIZE TOO LARGE. The position exceeds your risk budget.", 409);
    const daily = await env.DB.prepare(
      "SELECT COALESCE(SUM(pnl_zar), 0) AS realized FROM trades WHERE user_id = ? AND status = 'CLOSED' AND exit_day = ?"
    ).bind(user.id, day).first();
    const openTrades = await env.DB.prepare(
      "SELECT side, entry, stop_loss, units FROM trades WHERE user_id = ? AND status = 'OPEN'"
    ).bind(user.id).all();
    const openRisk = openTrades.results.reduce((sum, trade) => {
      const openStopPips = Math.abs(trade.entry - trade.stop_loss) / 0.0001;
      return sum + trade.units * (openStopPips + settings.spreadPips + commissionPips) * 0.0001 * settings.usdZar;
    }, 0);
    const maxDailyLoss = settings.balanceZar * settings.maxDailyLossPercent / 100;
    if (daily.realized <= -maxDailyLoss || daily.realized - openRisk - estimatedRisk <= -maxDailyLoss) {
      return error("The maximum daily loss limit would be exceeded.", 409);
    }
    const now = new Date().toISOString();
    const trade = {
      id: crypto.randomUUID(),
      day,
      side,
      entry: Number(entry),
      stopLoss: Number(stopLoss),
      takeProfit: Number(takeProfit),
      units: Number(units),
      entryTime: now,
      exitPrice: null,
      exitTime: null,
      pnlZar: null,
      notes,
      status: "OPEN",
    };
    await env.DB.prepare(
      "INSERT INTO trades (id, user_id, trading_day, side, entry, stop_loss, take_profit, units, entry_time, notes, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)"
    ).bind(trade.id, user.id, day, trade.side, trade.entry, trade.stopLoss, trade.takeProfit,
      trade.units, trade.entryTime, notes, now, now).run();
    return json(trade, 201);
  }
  if (request.method === "PATCH") {
    const { id, exitPrice } = body;
    if (typeof id !== "string" || !Number.isFinite(Number(exitPrice)) || Number(exitPrice) <= 0) {
      return error("A trade ID and valid exit price are required.");
    }
    const trade = await env.DB.prepare(
      "SELECT id, side, entry, units, trading_day FROM trades WHERE id = ? AND user_id = ? AND status = 'OPEN'"
    ).bind(id, user.id).first();
    if (!trade) return error("Open trade not found.", 404);
    const settings = await getSettings(user.id, env);
    const direction = trade.side === "BUY" ? 1 : -1;
    const gross = (Number(exitPrice) - trade.entry) * trade.units * settings.usdZar * direction;
    const costs = (settings.spreadPips * 0.0001 * trade.units * settings.usdZar) +
      settings.commissionPerStandardLotZar * trade.units / 100_000;
    const pnlZar = gross - costs;
    const exitTime = new Date().toISOString();
    const exitDay = southAfricaDate(new Date(exitTime));
    await env.DB.prepare(
      "UPDATE trades SET exit_price = ?, exit_time = ?, exit_day = ?, pnl_zar = ?, status = 'CLOSED', updated_at = ? WHERE id = ? AND user_id = ? AND status = 'OPEN'"
    ).bind(Number(exitPrice), exitTime, exitDay, pnlZar, exitTime, id, user.id).run();
    return json({ id, exitPrice: Number(exitPrice), exitTime, exitDay, pnlZar, status: "CLOSED" });
  }
  return error("Method not allowed.", 405);
}

async function handleNews(request, env, user) {
  if (request.method === "GET") {
    const rows = await env.DB.prepare(
      "SELECT id, currency, title, event_at AS eventAt, risk, source FROM news_events WHERE user_id = ? ORDER BY event_at ASC LIMIT 100"
    ).bind(user.id).all();
    return json(rows.results);
  }
  if (!sameOrigin(request)) return error("Request origin was not accepted.", 403);
  if (request.method === "DELETE") {
    const id = new URL(request.url).searchParams.get("id");
    if (!id) return error("A news event ID is required.");
    await env.DB.prepare("DELETE FROM news_events WHERE id = ? AND user_id = ?").bind(id, user.id).run();
    return json({ ok: true });
  }
  if (request.method !== "POST") return error("Method not allowed.", 405);
  let body;
  try { body = await readJson(request); } catch (cause) { return error(cause.message); }
  if (!isRecord(body)) return error("Request body must be a JSON object.");
  if (!["GBP", "USD"].includes(body.currency) ||
    typeof body.title !== "string" || !body.title.trim() || body.title.length > 200 ||
    !["LOW", "MEDIUM", "HIGH"].includes(body.risk) ||
    (body.eventAt && !Number.isFinite(Date.parse(body.eventAt)))) {
    return error("Enter GBP or USD, an event name, a valid optional time, and a risk level.");
  }
  const event = {
    id: crypto.randomUUID(),
    currency: body.currency,
    title: body.title.trim(),
    eventAt: body.eventAt ? new Date(body.eventAt).toISOString() : null,
    risk: body.risk,
    source: "Manual",
  };
  await env.DB.prepare(
    "INSERT INTO news_events (id, user_id, currency, title, event_at, risk, source, created_at) VALUES (?, ?, ?, ?, ?, ?, 'Manual', ?)"
  ).bind(event.id, user.id, event.currency, event.title, event.eventAt, event.risk, new Date().toISOString()).run();
  return json(event, 201);
}

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (!path.startsWith("/api/")) return env.ASSETS.fetch(request);

  if (path === "/api/auth/register" && request.method === "POST") return register(request, env);
  if (path === "/api/auth/login" && request.method === "POST") return login(request, env);
  if (path === "/api/auth/logout" && request.method === "POST") return logout(request, env);
  if (path === "/api/auth/reset" && request.method === "POST") return resetPassword(request, env);
  if (path === "/api/auth/me" && request.method === "GET") {
    const user = await requestUser(request, env);
    return user ? json({ user }) : error("Authentication required.", 401);
  }
  if (path === "/api/market" && request.method === "GET") {
    const user = await requireUser(request, env);
    return user ? handleMarket(env) : error("Authentication required.", 401);
  }

  const user = await requireUser(request, env);
  if (!user) return error("Authentication required.", 401);
  if (path === "/api/settings") return handleSettings(request, env, user);
  if (path === "/api/reports") return handleReports(request, env, user);
  if (path === "/api/trades") return handleTrades(request, env, user);
  if (path === "/api/news") return handleNews(request, env, user);
  return error("Not found.", 404);
}

export default {
  async fetch(request, env) {
    try {
      return secureHeaders(await route(request, env));
    } catch (cause) {
      console.error("PIPWISE request failed", cause);
      return secureHeaders(error("The request could not be completed. Check Worker logs for details.", 500));
    }
  },
};
