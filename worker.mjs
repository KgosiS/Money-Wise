import {
  analyzeMarket,
  calculatePositionRisk,
  normalizeCandles,
  southAfricaDate,
} from "./analysis.mjs";
import {
  decryptProviderToken,
  encryptProviderToken,
  hasValidTokenEncryptionKey,
  initializePaystackCheckout,
  togglePaystackSubscription,
  verifyPaystackPlan,
  verifyPaystackSignature,
  verifyPaystackTransaction,
} from "./billing.mjs";

const SESSION_DAYS = 7;
const MARKET_CACHE_MS = 60_000;
const SESSION_COOKIE = "pipwise_session";
const LEGACY_ADMIN_USERNAME = "kgosi_fx";
const QUOTE_CACHE_MS = 20_000;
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
  M15: { interval: "15m", duration: 15 * 60_000 },
  H1: { interval: "1h", duration: 60 * 60_000 },
  H4: { interval: "4h", duration: 4 * 60 * 60_000 },
  D1: { interval: "1d", duration: 24 * 60 * 60_000 },
};
const YAHOO_INTERVALS = { M15: "15m", H1: "1h", H4: "1h", D1: "1d" };
const HISTORY_MINIMUMS = { M15: 30, H1: 200, H4: 200, D1: 200 };
const LOGIN_RATE_WINDOW_MS = 15 * 60_000;
const LOGIN_RATE_LIMIT = 6;

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

function error(message, status = 400) {
  return json({ error: message }, status);
}

function logServerError(operation, cause) {
  const name = typeof cause?.name === "string" ? cause.name.slice(0, 80) : "Error";
  const message = typeof cause?.message === "string" ? cause.message.slice(0, 500) : "Unexpected error.";
  console.error("PIPWISE request failed", { operation, name, message });
}

function secureHeaders(response) {
  const headers = new Headers(response.headers);
  headers.set("x-content-type-options", "nosniff");
  headers.set("referrer-policy", "no-referrer");
  headers.set("x-frame-options", "DENY");
  headers.set("permissions-policy", "camera=(), microphone=(), geolocation=()");
  headers.set("content-security-policy", "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' https://biquote.io wss://biquote.io; img-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'");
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

async function readLimitedText(request, maxBytes) {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks = [];
  let byteLength = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      byteLength += value.byteLength;
      if (byteLength > maxBytes) {
        await reader.cancel();
        throw new RangeError("Request body is too large.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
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

async function resolveUserAccess(env, user) {
  const columnRows = await env.DB.prepare("SELECT name FROM pragma_table_info('users')").all();
  const columns = new Set(columnRows.results.map((column) => column.name));
  if (!columns.has("role") || !columns.has("status")) {
    const userCount = await env.DB.prepare("SELECT COUNT(*) AS count FROM users").first();
    if (user.username !== LEGACY_ADMIN_USERNAME || Number(userCount?.count) !== 1) return null;
    return { ...user, email: null, role: "admin", status: "active", entitled: true };
  }

  const emailColumn = columns.has("email") ? "email" : "NULL AS email";
  const emailVerifiedColumn = columns.has("email_verified_at")
    ? "email_verified_at"
    : "NULL AS email_verified_at";
  const account = await env.DB.prepare(
    `SELECT role, status, ${emailColumn}, ${emailVerifiedColumn} FROM users WHERE id = ?`
  ).bind(user.id).first();
  if (!account) return null;
  const resolved = { ...user, ...account, entitled: false };
  if (account.status !== "active") return resolved;
  if (account.role === "admin") return { ...resolved, entitled: true };
  if (account.role !== "customer") return resolved;

  const subscriptionsTable = await env.DB.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'subscriptions'"
  ).first();
  const paymentRecordsTable = await env.DB.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'payment_records'"
  ).first();
  if (!subscriptionsTable || !paymentRecordsTable) {
    const missingTable = !subscriptionsTable ? "subscriptions" : "payment_records";
    logServerError("customer entitlement lookup", new Error(`Required D1 table is missing: ${missingTable}.`));
    return { ...resolved, entitlementUnavailable: true };
  }
  const activeSubscription = await env.DB.prepare(
    `SELECT 1 FROM subscriptions s
     WHERE s.user_id = ? AND s.status = 'active' AND s.current_period_end > ?
       AND EXISTS (
         SELECT 1 FROM payment_records p
         WHERE p.subscription_id = s.id
           AND p.plan_key = s.plan_key
           AND p.amount_minor = s.accepted_amount_minor
           AND p.currency = s.accepted_currency
           AND p.period_start = s.current_period_start
           AND p.period_end = s.current_period_end
           AND p.status IN ('successful', 'partially_refunded')
           AND p.verified_at IS NOT NULL
       )
     LIMIT 1`
  ).bind(user.id, new Date().toISOString()).first();
  return { ...resolved, entitled: Boolean(activeSubscription) };
}

async function requestAccount(request, env) {
  const cookies = request.headers.get("cookie") ?? "";
  const token = cookies.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);
  if (!token) return null;
  const tokenHash = toBase64(await digest(token));
  const user = await env.DB.prepare(
    `SELECT users.id, users.username
     FROM sessions
     JOIN users ON users.id = sessions.user_id
     WHERE sessions.token_hash = ? AND sessions.expires_at > ?`
  ).bind(tokenHash, Date.now()).first();
  if (!user) return null;
  const access = await resolveUserAccess(env, user);
  return access?.status === "active" ? access : null;
}

async function requestUser(request, env) {
  const account = await requestAccount(request, env);
  return account?.entitled ? account : null;
}

async function requireUser(request, env) {
  return await requestUser(request, env) ?? false;
}

function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    email: user.email ?? null,
    emailVerified: Boolean(user.email_verified_at),
    role: user.role,
    entitled: user.role === "admin" || Boolean(user.entitled),
  };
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

const PAYMENT_TERMS_VERSION = "terms-v1";
const PAYMENT_RISK_VERSION = "risk-v1";
const PUBLISHED_PLANS = {
  monthly: { amountMinor: 14900, intervalMonths: 1 },
  annual: { amountMinor: 149000, intervalMonths: 12 },
};

function randomToken() {
  return toBase64(crypto.getRandomValues(new Uint8Array(32)))
    .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function emailAddress(value) {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

async function checkIpRateLimit(request, env, purpose, maxAttempts) {
  const ip = request.headers.get("cf-connecting-ip") ?? "local";
  const bucket = toBase64(await digest(`${purpose}:${ip}`));
  const now = Date.now();
  const updated = await env.DB.prepare(
    `INSERT INTO auth_limits (bucket, window_started, attempts) VALUES (?, ?, 1)
     ON CONFLICT(bucket) DO UPDATE SET
       window_started = CASE WHEN excluded.window_started - auth_limits.window_started >= 900000
         THEN excluded.window_started ELSE auth_limits.window_started END,
       attempts = CASE WHEN excluded.window_started - auth_limits.window_started >= 900000
         THEN 1 ELSE auth_limits.attempts + 1 END
     RETURNING attempts`
  ).bind(bucket, now).first();
  return Number(updated?.attempts) <= maxAttempts;
}

function addBillingMonths(value, months) {
  const start = new Date(value);
  const day = start.getUTCDate();
  start.setUTCDate(1);
  start.setUTCMonth(start.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)).getUTCDate();
  start.setUTCDate(Math.min(day, lastDay));
  return start.toISOString();
}

async function checkoutIsOpen(env) {
  if (env.PIPWISE_CHECKOUT_ENABLED !== "true") return false;
  const setting = await env.DB.prepare(
    "SELECT setting_value FROM site_settings WHERE setting_key = 'checkout_enabled'"
  ).first();
  return setting?.setting_value === "true";
}

function billingProviderConfigured(env) {
  return Boolean(env.PAYSTACK_SECRET_KEY &&
    env.PAYSTACK_PLAN_MONTHLY &&
    env.PAYSTACK_PLAN_ANNUAL &&
    hasValidTokenEncryptionKey(env.PIPWISE_TOKEN_ENCRYPTION_KEY));
}

function providerPlanCode(planKey, env) {
  if (planKey === "monthly") return env.PAYSTACK_PLAN_MONTHLY;
  if (planKey === "annual") return env.PAYSTACK_PLAN_ANNUAL;
  return null;
}

async function checkoutRoute(request, env, account) {
  if (request.method !== "POST") return error("Method not allowed.", 405);
  if (!sameOrigin(request)) return error("Request origin was not accepted.", 403);
  if (!account) return error("Authentication required.", 401);
  if (account.role !== "customer") return error("A customer account is required for checkout.", 403);
  let body;
  try { body = await readJson(request); } catch (cause) { return error(cause.message); }
  if (!isRecord(body) || !["monthly", "annual"].includes(body.planKey)) {
    return error("Choose the monthly or annual plan.");
  }
  if (!await checkoutIsOpen(env)) return error("Checkout is not currently available.", 403);
  if (!billingProviderConfigured(env)) {
    return error("Checkout is not configured. Contact support.", 503);
  }
  if (body.acceptedTerms !== true || body.acceptedRisk !== true) {
    return error("Accept the service terms and risk disclosure before continuing.");
  }

  const email = emailAddress(account.email);
  if (!email) return error("This account does not have a valid payment email address.");
  if (!await checkIpRateLimit(request, env, "checkout", 4)) {
    return error("Too many checkout attempts. Try again in 15 minutes.", 429);
  }
  const plan = await env.DB.prepare(
    "SELECT plan_key, name, description, interval_months, currency, amount_minor, features_json, enabled, version FROM plans WHERE plan_key = ?"
  ).bind(body.planKey).first();
  const expectedPlan = plan && PUBLISHED_PLANS[plan.plan_key];
  if (!plan || !plan.enabled || !expectedPlan ||
      plan.amount_minor !== expectedPlan.amountMinor ||
      plan.interval_months !== expectedPlan.intervalMonths || plan.currency !== "ZAR") {
    return error("This subscription plan is not available for checkout.", 409);
  }
  const planCode = providerPlanCode(plan.plan_key, env);
  await verifyPaystackPlan(planCode, {
    amountMinor: expectedPlan.amountMinor,
    intervalMonths: expectedPlan.intervalMonths,
  }, env);

  const userId = account.id;

  const now = new Date().toISOString();
  const existing = await env.DB.prepare(
    `SELECT s.id, s.status AS subscription_status, p.provider_reference,
       p.status AS payment_status, p.created_at, p.checkout_url, p.checkout_expires_at
     FROM subscriptions s
     JOIN payment_records p ON p.subscription_id = s.id
     WHERE p.user_id = ? AND s.user_id = ? AND s.plan_key = ?
       AND s.status IN ('pending_payment', 'pending_activation', 'expired')
       AND p.status IN ('pending', 'successful')
     ORDER BY p.created_at DESC LIMIT 1`
  ).bind(userId, userId, plan.plan_key).first();
  if (existing?.payment_status === "successful") {
    return error("Payment is already verified for this account.", 409);
  }
  if (existing) {
    if (existing.checkout_url && Date.parse(existing.checkout_expires_at ?? "") > Date.now()) {
      return json({ checkoutUrl: existing.checkout_url, reference: existing.provider_reference }, 200);
    }
    const checkoutAge = Date.now() - Date.parse(existing.created_at);
    if (checkoutAge < 30 * 60_000) {
      return error("A checkout is already being prepared. Try again shortly.", 409);
    }
    const verified = await verifyPaystackTransaction(existing.provider_reference, env);
    if (verified.reference !== existing.provider_reference) {
      throw new Error("The previous checkout reference did not match provider verification.");
    }
    if (verified.status === "success") {
      await applyVerifiedPayment(env, existing.provider_reference, verified, new URL(request.url).origin);
      return error("Payment is already verified for this account.", 409);
    }
    if (verified.status === "pending" && existing.checkout_url) {
      return json({ checkoutUrl: existing.checkout_url, reference: existing.provider_reference }, 200);
    }
    if (["failed", "abandoned"].includes(verified.status)) {
      const expiredAt = new Date().toISOString();
      await env.DB.batch([
        env.DB.prepare(
          "UPDATE payment_records SET status = 'failed', checkout_url = NULL WHERE provider_reference = ? AND status = 'pending'"
        ).bind(existing.provider_reference),
        env.DB.prepare(
          "UPDATE subscriptions SET status = 'cancelled', cancelled_at = ?, updated_at = ? WHERE id = ? AND status = 'pending_payment'"
        ).bind(expiredAt, expiredAt, existing.id),
      ]);
    } else {
      return error("The payment provider still reports this checkout as pending. Contact support before starting another payment.", 409);
    }
  }
  const active = await env.DB.prepare(
    `SELECT id FROM subscriptions
     WHERE user_id = ? AND status = 'active' AND current_period_end > ?
     LIMIT 1`
  ).bind(userId, now).first();
  if (active) return error("An active subscription already exists. Manage it from your billing page.", 409);

  const subscriptionId = crypto.randomUUID();
  const reference = `pipwise-${crypto.randomUUID()}`;
  const paymentId = crypto.randomUUID();
  const periodAcceptedAt = now;
  const subscriptionStatus = "pending_payment";
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO subscriptions
        (id, user_id, plan_key, plan_version, accepted_plan_name, accepted_interval_months,
         accepted_amount_minor, accepted_currency, price_accepted_at, terms_version, terms_accepted_at,
         risk_disclosure_version, risk_disclosure_accepted_at, provider, status, created_at, updated_at,
         provider_plan_code)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'ZAR', ?, ?, ?, ?, ?, 'paystack', ?, ?, ?, ?)`
    ).bind(subscriptionId, userId, plan.plan_key, plan.version, plan.name, plan.interval_months,
      plan.amount_minor, periodAcceptedAt, PAYMENT_TERMS_VERSION, periodAcceptedAt,
      PAYMENT_RISK_VERSION, periodAcceptedAt, subscriptionStatus, now, now, planCode),
    env.DB.prepare(
      `INSERT INTO payment_records
        (id, provider, provider_reference, customer_email, plan_key, amount_minor, currency,
         status, user_id, subscription_id, created_at, activation_origin)
       VALUES (?, 'paystack', ?, ?, ?, ?, 'ZAR', 'pending', ?, ?, ?, ?)`
    ).bind(paymentId, reference, email, plan.plan_key, plan.amount_minor, userId, subscriptionId, now,
      new URL(request.url).origin),
  ]);

  let checkout;
  try {
    checkout = await initializePaystackCheckout({
      email,
      planCode,
      reference,
      callbackUrl: new URL("/?payment=return", request.url).href,
      metadata: {
        subscriptionId,
        planKey: plan.plan_key,
        planVersion: plan.version,
      },
    }, env);
  } catch (cause) {
    const failedAt = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE payment_records SET status = 'failed' WHERE id = ? AND status = 'pending'"
      ).bind(paymentId),
      env.DB.prepare(
        "UPDATE subscriptions SET status = 'cancelled', cancelled_at = ?, updated_at = ? WHERE id = ? AND status = 'pending_payment'"
      ).bind(failedAt, failedAt, subscriptionId),
    ]);
    throw cause;
  }
  const checkoutExpiresAt = new Date(Date.now() + 30 * 60_000).toISOString();
  await env.DB.prepare(
    "UPDATE payment_records SET checkout_url = ?, checkout_expires_at = ? WHERE id = ? AND status = 'pending'"
  ).bind(checkout.checkoutUrl, checkoutExpiresAt, paymentId).run();
  return json({ checkoutUrl: checkout.checkoutUrl, reference }, 201);
}

function transactionPlanCode(data) {
  if (typeof data?.plan === "string") return data.plan;
  if (isRecord(data?.plan)) return data.plan.plan_code ?? null;
  return null;
}

async function applyVerifiedPayment(env, reference, data, origin) {
  if (data?.status !== "success" || data.reference !== reference ||
      !Number.isSafeInteger(data.amount) || data.amount <= 0 ||
      data.currency !== "ZAR" || !emailAddress(data.customer?.email)) {
    throw new Error("The verified transaction did not pass payment validation.");
  }
  let payment = await env.DB.prepare(
    `SELECT p.id, p.provider_reference, p.customer_email, p.plan_key, p.amount_minor,
       p.currency, p.status, p.user_id, p.subscription_id, s.provider_plan_code,
       s.accepted_interval_months, s.accepted_amount_minor, s.accepted_currency,
       s.current_period_end, s.status AS subscription_status
     FROM payment_records p JOIN subscriptions s ON s.id = p.subscription_id
     WHERE p.provider_reference = ? AND p.provider = 'paystack'`
  ).bind(reference).first();

  if (!payment) {
    const customerCode = data.customer?.customer_code ?? null;
    const planCode = transactionPlanCode(data);
    if (!planCode) throw new Error("The recurring payment could not be matched to a subscription.");
    const matches = await env.DB.prepare(
      `SELECT s.id AS subscription_id, s.user_id, s.plan_key, s.provider_plan_code,
         s.accepted_interval_months, s.accepted_amount_minor, s.accepted_currency,
         s.current_period_end, s.status AS subscription_status, u.email AS customer_email
       FROM subscriptions s JOIN users u ON u.id = s.user_id
       WHERE s.provider = 'paystack' AND s.status IN ('active', 'past_due')
         AND s.provider_plan_code = ?
         AND (s.provider_customer_code = ? OR lower(u.email) = lower(?))
       LIMIT 2`
    ).bind(planCode, customerCode, data.customer.email).all();
    if (matches.results.length !== 1) {
      throw new Error("The recurring payment did not match exactly one subscription.");
    }
    payment = {
      ...matches.results[0],
      provider_reference: reference,
      amount_minor: matches.results[0].accepted_amount_minor,
      currency: matches.results[0].accepted_currency,
      status: "new",
      provider_plan_code: planCode,
    };
  }

  const verifiedPlanCode = transactionPlanCode(data);
  if (data.amount !== payment.amount_minor || payment.currency !== "ZAR" ||
      emailAddress(data.customer.email) !== emailAddress(payment.customer_email) ||
      payment.accepted_amount_minor !== payment.amount_minor ||
      payment.accepted_currency !== payment.currency ||
      !verifiedPlanCode || verifiedPlanCode !== payment.provider_plan_code) {
    throw new Error("The verified transaction amount, currency, customer, or plan did not match.");
  }
  if (payment.status === "successful") {
    return payment;
  }

  const now = new Date().toISOString();
  const previousEnd = Date.parse(payment.current_period_end ?? "");
  const periodStart = Number.isFinite(previousEnd) && previousEnd > Date.now()
    ? new Date(previousEnd).toISOString()
    : now;
  const periodEnd = addBillingMonths(periodStart, payment.accepted_interval_months);
  const customerCode = data.customer?.customer_code ?? null;
  const subscriptionCode = data.subscription?.subscription_code ?? data.subscription_code ?? null;
  const token = data.subscription?.email_token ?? data.email_token ?? null;
  const encryptedToken = token ? await encryptProviderToken(token, env) : null;
  const nextStatus = payment.user_id == null ? "pending_activation" : "active";
  const statements = [];
  if (payment.status === "new") {
    statements.push(env.DB.prepare(
      `INSERT INTO payment_records
        (id, provider, provider_reference, customer_email, plan_key, amount_minor, currency, status,
         user_id, subscription_id, period_start, period_end, created_at, verified_at)
       VALUES (?, 'paystack', ?, ?, ?, ?, 'ZAR', 'successful', ?, ?, ?, ?, ?, ?)`
    ).bind(crypto.randomUUID(), reference, payment.customer_email, payment.plan_key, payment.amount_minor,
      payment.user_id, payment.subscription_id, periodStart, periodEnd, now, now));
  } else {
    statements.push(env.DB.prepare(
      `UPDATE payment_records SET status = 'successful', period_start = ?, period_end = ?, verified_at = ?
       WHERE id = ? AND status IN ('pending', 'failed')`
    ).bind(periodStart, periodEnd, now, payment.id));
  }
  statements.push(env.DB.prepare(
    `UPDATE subscriptions SET status = ?, current_period_start = ?, current_period_end = ?,
       provider_customer_code = COALESCE(?, provider_customer_code),
       provider_subscription_code = COALESCE(?, provider_subscription_code),
       provider_subscription_token = COALESCE(?, provider_subscription_token), updated_at = ?
     WHERE id = ? AND status IN ('pending_payment', 'pending_activation', 'active', 'past_due')`
  ).bind(nextStatus, periodStart, periodEnd, customerCode, subscriptionCode, encryptedToken, now,
    payment.subscription_id));
  await env.DB.batch(statements);

  const updatedPayment = await env.DB.prepare(
    `SELECT id, provider_reference, customer_email, user_id, subscription_id
     FROM payment_records WHERE provider_reference = ?`
  ).bind(reference).first();
  return updatedPayment;
}

async function recordFailedPayment(env, reference, data) {
  const email = emailAddress(data?.customer?.email);
  const planCode = transactionPlanCode(data);
  if (typeof reference !== "string" || data?.reference !== reference ||
      data?.status !== "failed" || !email || !Number.isSafeInteger(data.amount) ||
      data.amount <= 0 || data.currency !== "ZAR" || !planCode) return;

  const existing = await env.DB.prepare(
    `SELECT p.id, p.customer_email, p.amount_minor, p.currency, p.status, p.subscription_id,
       s.provider_plan_code, s.accepted_amount_minor
     FROM payment_records p JOIN subscriptions s ON s.id = p.subscription_id
     WHERE p.provider_reference = ? AND p.provider = 'paystack'`
  ).bind(reference).first();
  if (existing) {
    if (emailAddress(existing.customer_email) !== email || existing.currency !== "ZAR" ||
        existing.amount_minor !== data.amount ||
        existing.accepted_amount_minor !== existing.amount_minor ||
        existing.provider_plan_code !== planCode) {
      throw new Error("The failed transaction did not match its stored checkout.");
    }
    const failedAt = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE payment_records SET status = 'failed' WHERE id = ? AND status = 'pending'"
      ).bind(existing.id),
      env.DB.prepare(
        `UPDATE subscriptions SET status = 'cancelled', cancelled_at = ?, updated_at = ?
         WHERE id = ? AND status = 'pending_payment'`
      ).bind(failedAt, failedAt, existing.subscription_id),
    ]);
    return;
  }

  const matches = await env.DB.prepare(
    `SELECT s.id, s.user_id, s.plan_key, s.current_period_end,
       s.accepted_amount_minor, s.accepted_currency
     FROM subscriptions s JOIN users u ON u.id = s.user_id
     WHERE s.provider = 'paystack' AND s.status IN ('active', 'past_due')
       AND s.provider_plan_code = ?
       AND (s.provider_customer_code = ? OR lower(u.email) = lower(?))
     LIMIT 2`
  ).bind(planCode, data.customer?.customer_code ?? null, email).all();
  if (matches.results.length !== 1) return;
  const subscription = matches.results[0];
  if (subscription.accepted_amount_minor !== data.amount || subscription.accepted_currency !== "ZAR") {
    throw new Error("The failed recurring transaction did not match its stored subscription.");
  }
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO payment_records
      (id, provider, provider_reference, customer_email, plan_key, amount_minor, currency,
       status, user_id, subscription_id, created_at)
     VALUES (?, 'paystack', ?, ?, ?, ?, 'ZAR', 'failed', ?, ?, ?)`
  ).bind(crypto.randomUUID(), reference, email, subscription.plan_key, data.amount,
    subscription.user_id, subscription.id, now).run();
  if (subscription.current_period_end && Date.parse(subscription.current_period_end) <= Date.now()) {
    await env.DB.prepare(
      "UPDATE subscriptions SET status = 'past_due', updated_at = ? WHERE id = ? AND status = 'active'"
    ).bind(now, subscription.id).run();
  }
}

async function handlePaystackRefund(env, eventType, data) {
  const paymentReference = data?.transaction_reference;
  const refundReference = data?.refund_reference;
  const amountMinor = typeof data?.amount === "string" && /^\d+$/.test(data.amount)
    ? Number(data.amount)
    : data?.amount;
  const refundStatus = {
    "refund.pending": "pending",
    "refund.processing": "processing",
    "refund.needs-attention": "processing",
    "refund.processed": "processed",
    "refund.failed": "failed",
  }[eventType];
  if (typeof paymentReference !== "string" || typeof refundReference !== "string" ||
      !Number.isSafeInteger(amountMinor) || amountMinor <= 0 ||
      data.currency !== "ZAR" || !refundStatus) {
    throw new Error("The refund event did not pass validation.");
  }
  const payment = await env.DB.prepare(
    `SELECT id, amount_minor, currency, status FROM payment_records
     WHERE provider = 'paystack' AND provider_reference = ?`
  ).bind(paymentReference).first();
  if (!payment) return;
  if (payment.currency !== "ZAR" || amountMinor > payment.amount_minor ||
      !["successful", "partially_refunded", "refunded", "disputed"].includes(payment.status)) {
    throw new Error("The refund event did not match a successful Paystack payment.");
  }
  const priorRefund = await env.DB.prepare(
    "SELECT payment_reference, amount_minor, currency FROM payment_refunds WHERE provider_refund_reference = ?"
  ).bind(refundReference).first();
  if (priorRefund && (priorRefund.payment_reference !== paymentReference ||
      priorRefund.amount_minor !== amountMinor || priorRefund.currency !== data.currency)) {
    throw new Error("The refund reference conflicts with its previously recorded payment.");
  }
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO payment_refunds
        (provider_refund_reference, payment_reference, amount_minor, currency, status, created_at, updated_at)
       VALUES (?, ?, ?, 'ZAR', ?, ?, ?)
       ON CONFLICT(provider_refund_reference) DO UPDATE SET
         status = CASE WHEN payment_refunds.status = 'processed'
           THEN 'processed' ELSE excluded.status END,
         updated_at = excluded.updated_at`
    ).bind(refundReference, paymentReference, amountMinor, refundStatus, now, now),
    env.DB.prepare(
      `UPDATE payment_records SET
         refund_amount_minor = NULLIF((
           SELECT COALESCE(SUM(amount_minor), 0) FROM payment_refunds
           WHERE payment_reference = ? AND status = 'processed'
         ), 0),
         refunded_at = CASE WHEN EXISTS (
           SELECT 1 FROM payment_refunds
           WHERE payment_reference = ? AND status = 'processed'
         ) THEN COALESCE(refunded_at, ?) ELSE NULL END,
         status = CASE
           WHEN status = 'disputed' THEN 'disputed'
           WHEN (SELECT COALESCE(SUM(amount_minor), 0) FROM payment_refunds
                 WHERE payment_reference = ? AND status = 'processed') >= amount_minor THEN 'refunded'
           WHEN EXISTS (SELECT 1 FROM payment_refunds
                        WHERE payment_reference = ? AND status = 'processed') THEN 'partially_refunded'
           ELSE 'successful'
         END
       WHERE provider_reference = ? AND status IN
         ('successful', 'partially_refunded', 'refunded', 'disputed')`
    ).bind(paymentReference, paymentReference, now, paymentReference, paymentReference, paymentReference),
  ]);
}

async function handlePaystackDispute(env, eventType, data, origin) {
  const paymentReference = data?.transaction?.reference ?? data?.transaction_reference;
  if (typeof paymentReference !== "string") {
    throw new Error("The dispute event did not include a transaction reference.");
  }
  const payment = await env.DB.prepare(
    `SELECT id, amount_minor, currency, status, user_id, subscription_id
     FROM payment_records WHERE provider = 'paystack' AND provider_reference = ?`
  ).bind(paymentReference).first();
  if (!payment) return;
  const eventAmount = data.transaction?.amount;
  const eventCurrency = data.transaction?.currency ?? data.currency;
  if (eventCurrency !== payment.currency || !Number.isSafeInteger(eventAmount) ||
      eventAmount !== payment.amount_minor) {
    throw new Error("The dispute event did not match the stored payment.");
  }

  if (eventType !== "charge.dispute.resolve") {
    await env.DB.prepare(
      `UPDATE payment_records SET status = 'disputed'
       WHERE id = ? AND status IN ('successful', 'partially_refunded')`
    ).bind(payment.id).run();
    return;
  }

  const verified = await verifyPaystackTransaction(paymentReference, env);
  if (verified.reference !== paymentReference) {
    throw new Error("The disputed transaction did not match provider verification.");
  }
  if (verified.status !== "success" || data.transaction?.status !== "success") return;

  const now = new Date().toISOString();
  await env.DB.prepare(
    `UPDATE payment_records SET status = CASE
       WHEN COALESCE(refund_amount_minor, 0) >= amount_minor THEN 'refunded'
       WHEN COALESCE(refund_amount_minor, 0) > 0 THEN 'partially_refunded'
       ELSE 'successful' END,
       refunded_at = CASE WHEN COALESCE(refund_amount_minor, 0) > 0
         THEN COALESCE(refunded_at, ?) ELSE NULL END
     WHERE id = ? AND status = 'disputed'`
  ).bind(now, payment.id).run();
  await env.DB.prepare(
    `UPDATE subscriptions SET status = 'active', updated_at = ?
     WHERE id = ? AND status = 'suspended' AND current_period_end > ?
       AND EXISTS (
         SELECT 1 FROM payment_records p
         WHERE p.subscription_id = subscriptions.id
           AND p.plan_key = subscriptions.plan_key
           AND p.amount_minor = subscriptions.accepted_amount_minor
           AND p.currency = subscriptions.accepted_currency
           AND p.period_start = subscriptions.current_period_start
           AND p.period_end = subscriptions.current_period_end
           AND p.user_id = subscriptions.user_id
           AND p.status IN ('successful', 'partially_refunded')
           AND p.verified_at IS NOT NULL
       )`
  ).bind(now, payment.subscription_id, now).run();
}

async function activateAccount(request, env) {
  if (request.method !== "POST") return error("Method not allowed.", 405);
  if (!sameOrigin(request)) return error("Request origin was not accepted.", 403);
  let body;
  try { body = await readJson(request); } catch (cause) { return error(cause.message); }
  if (!isRecord(body) || typeof body.token !== "string" ||
      !/^[A-Za-z0-9_-]{40,50}$/.test(body.token) ||
      !validUsername(body.username) || !validPassword(body.password)) {
    return error("The activation link or account details are invalid.");
  }
  const tokenHash = toBase64(await digest(body.token));
  const invitation = await env.DB.prepare(
    `SELECT i.id, i.customer_email, i.payment_reference, i.subscription_id,
       s.user_id, s.status AS subscription_status, s.current_period_end
     FROM activation_invitations i
     JOIN payment_records p ON p.provider_reference = i.payment_reference
     JOIN subscriptions s ON s.id = i.subscription_id
     WHERE i.token_hash = ? AND i.consumed_at IS NULL AND i.expires_at > ?
       AND i.email_status = 'sent' AND p.status IN ('successful', 'partially_refunded')
       AND p.verified_at IS NOT NULL AND p.user_id IS NULL AND s.user_id IS NULL
       AND p.subscription_id = s.id AND p.plan_key = s.plan_key
       AND p.amount_minor = s.accepted_amount_minor AND p.currency = s.accepted_currency
       AND p.period_start = s.current_period_start AND p.period_end = s.current_period_end`
  ).bind(tokenHash, Date.now()).first();
  if (!invitation) return error("This activation link is invalid, expired, or already used.", 410);

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const passwordHash = toBase64(await derivePassword(body.password, salt));
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users
        (username, email, email_verified_at, password_hash, password_salt, role, status, terms_version,
         terms_accepted_at, risk_disclosure_version, risk_disclosure_accepted_at, created_at)
       VALUES (?, ?, ?, ?, ?, 'customer', 'active', ?, ?, ?, ?, ?)`
    ).bind(body.username.toLowerCase(), invitation.customer_email, now, passwordHash, toBase64(salt),
      PAYMENT_TERMS_VERSION, now, PAYMENT_RISK_VERSION, now, now),
    env.DB.prepare(
      `UPDATE payment_records SET user_id = (SELECT id FROM users WHERE lower(email) = lower(?))
       WHERE provider_reference = ? AND user_id IS NULL AND status IN ('successful', 'partially_refunded')`
    ).bind(invitation.customer_email, invitation.payment_reference),
    env.DB.prepare(
      `UPDATE subscriptions SET user_id = (SELECT id FROM users WHERE lower(email) = lower(?)),
         status = CASE WHEN current_period_end > ? THEN 'active' ELSE 'expired' END,
         updated_at = ?
       WHERE id = ? AND user_id IS NULL AND status IN ('pending_activation', 'expired')`
    ).bind(invitation.customer_email, now, now, invitation.subscription_id),
    env.DB.prepare(
      "UPDATE activation_invitations SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL"
    ).bind(Date.now(), invitation.id),
  ]);
  const user = await env.DB.prepare(
    "SELECT id, username, email, email_verified_at, role FROM users WHERE lower(email) = lower(?)"
  ).bind(invitation.customer_email).first();
  if (!user) throw new Error("The activated account could not be loaded.");
  const session = await createSession(user.id, env);
  const entitled = Date.parse(invitation.current_period_end) > Date.now();
  return json({ user: { ...publicUser(user), entitled } }, 201, {
    "set-cookie": sessionCookie(session.token, session.maxAge),
  });
}

async function handlePaystackWebhook(request, env) {
  if (!env.PAYSTACK_SECRET_KEY) return error("Payment webhook is not configured.", 503);
  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > 64_000) return error("Webhook payload is too large.", 413);
  let rawBody;
  try {
    rawBody = await readLimitedText(request, 64_000);
  } catch (cause) {
    if (cause instanceof RangeError) return error("Webhook payload is too large.", 413);
    throw cause;
  }
  if (!await verifyPaystackSignature(
    rawBody,
    request.headers.get("x-paystack-signature"),
    env.PAYSTACK_SECRET_KEY,
  )) return error("Webhook signature is invalid.", 401);

  let payload;
  try { payload = JSON.parse(rawBody); } catch { return error("Webhook payload is invalid."); }
  if (!isRecord(payload) || typeof payload.event !== "string" || !isRecord(payload.data)) {
    return error("Webhook payload is invalid.");
  }
  const eventType = payload.event;
  const data = payload.data;
  const stableId = data.reference ?? data.refund_reference ?? data.id ?? data.subscription_code;
  const eventKey = `paystack:${eventType}:${stableId ?? toBase64(await digest(rawBody))}`;
  const existing = await env.DB.prepare(
    "SELECT result FROM webhook_events WHERE event_key = ?"
  ).bind(eventKey).first();
  if (existing?.result === "processed" || existing?.result === "ignored") return json({ received: true });
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO webhook_events (event_key, event_type, provider_reference, result, created_at)
     VALUES (?, ?, ?, 'received', ?)
     ON CONFLICT(event_key) DO UPDATE SET result = 'received'`
  ).bind(eventKey, eventType, data.reference ?? null, now).run();

  try {
    if (eventType === "charge.success") {
      const verified = await verifyPaystackTransaction(data.reference, env);
      if (verified.reference !== data.reference || verified.status !== "success") {
        throw new Error("The payment provider verification did not confirm the charge.");
      }
      await applyVerifiedPayment(env, data.reference, verified, new URL(request.url).origin);
    } else if (eventType === "charge.failed") {
      const verified = await verifyPaystackTransaction(data.reference, env);
      if (verified.reference === data.reference && verified.status === "failed") {
        await recordFailedPayment(env, data.reference, verified);
      }
    } else if (["refund.pending", "refund.processing", "refund.needs-attention",
      "refund.processed", "refund.failed"].includes(eventType)) {
      await handlePaystackRefund(env, eventType, data);
    } else if (eventType === "charge.dispute.create" ||
               eventType === "charge.dispute.remind" ||
               eventType === "charge.dispute.resolve") {
      await handlePaystackDispute(env, eventType, data, new URL(request.url).origin);
    } else if (eventType === "subscription.create") {
      const subscriptionCode = data.subscription_code;
      const emailToken = data.email_token;
      const email = emailAddress(data.customer?.email);
      const planCode = typeof data.plan === "string" ? data.plan : data.plan?.plan_code ?? data.plan_code ?? null;
      const customerCode = data.customer?.customer_code ?? null;
      if (typeof subscriptionCode !== "string" || typeof emailToken !== "string" ||
          !email || typeof planCode !== "string") {
        throw new Error("The subscription event is incomplete.");
      }
      const matching = await env.DB.prepare(
        `SELECT DISTINCT s.id FROM subscriptions s
         JOIN payment_records p ON p.subscription_id = s.id
         WHERE s.provider = 'paystack' AND s.provider_plan_code = ?
           AND lower(p.customer_email) = ? AND s.status IN ('pending_payment', 'pending_activation', 'active', 'past_due')
           AND (s.provider_subscription_code IS NULL OR s.provider_subscription_code = ?)
         LIMIT 2`
      ).bind(planCode, email, subscriptionCode).all();
      if (matching.results.length !== 1) throw new Error("The provider subscription could not be matched.");
      const encryptedToken = await encryptProviderToken(emailToken, env);
      await env.DB.prepare(
        `UPDATE subscriptions SET provider_subscription_code = ?, provider_customer_code = ?,
           provider_subscription_token = ?, updated_at = ? WHERE id = ?`
      ).bind(subscriptionCode, customerCode, encryptedToken, now, matching.results[0].id).run();
    } else if (eventType === "subscription.disable" || eventType === "subscription.not_renew") {
      const code = data.subscription_code ?? data.subscription?.subscription_code;
      if (typeof code === "string") {
        await env.DB.prepare(
          `UPDATE subscriptions SET cancel_at_period_end = 1, cancelled_at = COALESCE(cancelled_at, ?),
             updated_at = ? WHERE provider_subscription_code = ? AND status = 'active'`
        ).bind(now, now, code).run();
      }
    } else {
      await env.DB.prepare(
        "UPDATE webhook_events SET result = 'ignored', processed_at = ? WHERE event_key = ?"
      ).bind(now, eventKey).run();
      return json({ received: true });
    }
    await env.DB.prepare(
      "UPDATE webhook_events SET result = 'processed', processed_at = ? WHERE event_key = ?"
    ).bind(now, eventKey).run();
    return json({ received: true });
  } catch (cause) {
    await env.DB.prepare(
      "UPDATE webhook_events SET result = 'failed', processed_at = ? WHERE event_key = ?"
    ).bind(new Date().toISOString(), eventKey).run();
    throw cause;
  }
}

async function billingRoute(request, env, account) {
  const path = new URL(request.url).pathname;
  if (path === "/api/billing" && request.method === "GET") {
    const subscription = account.role === "customer"
      ? await env.DB.prepare(
        `SELECT s.id, s.plan_key AS planKey, s.accepted_plan_name AS planName,
           s.accepted_interval_months AS intervalMonths, s.accepted_amount_minor AS amountMinor,
           s.accepted_currency AS currency, s.status, s.current_period_start AS periodStart,
           s.current_period_end AS periodEnd, s.cancel_at_period_end AS cancelAtPeriodEnd,
           s.cancelled_at AS cancelledAt, s.created_at AS createdAt
         FROM subscriptions s WHERE s.user_id = ? ORDER BY s.created_at DESC LIMIT 1`
      ).bind(account.id).first()
      : null;
    const payments = account.role === "customer"
      ? await env.DB.prepare(
        `SELECT provider_reference AS reference, plan_key AS planKey, amount_minor AS amountMinor,
           currency, status, created_at AS createdAt, verified_at AS verifiedAt
         FROM payment_records WHERE user_id = ? ORDER BY created_at DESC LIMIT 50`
      ).bind(account.id).all()
      : { results: [] };
    const periodExpired = subscription?.current_period_end &&
      Date.parse(subscription.current_period_end) <= Date.now();
    return json({
      subscription: subscription ? {
        ...subscription,
        cancelAtPeriodEnd: Boolean(subscription.cancelAtPeriodEnd),
        status: periodExpired ? "expired" : subscription.status,
      } : null,
      payments: payments.results,
      checkoutEnabled: Boolean(await checkoutIsOpen(env) && billingProviderConfigured(env)),
    });
  }

  if (path === "/api/billing/checkout") return await checkoutRoute(request, env, account);
  if (path !== "/api/billing/subscription" || request.method !== "POST") {
    return error("Not found.", 404);
  }
  if (!sameOrigin(request)) return error("Request origin was not accepted.", 403);
  if (account.role !== "customer") return error("A customer subscription is required.", 404);
  let body;
  try { body = await readJson(request); } catch (cause) { return error(cause.message); }
  if (!isRecord(body) || !["cancel", "reactivate"].includes(body.action)) {
    return error("Choose cancel or reactivate.");
  }
  const now = new Date().toISOString();
  const subscription = await env.DB.prepare(
    `SELECT id, status, current_period_end, cancel_at_period_end,
       provider_subscription_code, provider_subscription_token
     FROM subscriptions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1`
  ).bind(account.id).first();
  if (!subscription) return error("No subscription was found.", 404);
  if (!subscription.provider_subscription_code || !subscription.provider_subscription_token) {
    return error("The payment provider has not linked subscription management for this plan.", 409);
  }
  const token = await decryptProviderToken(subscription.provider_subscription_token, env);
  if (body.action === "cancel") {
    if (subscription.status !== "active" || subscription.cancel_at_period_end) {
      return error("This subscription cannot be cancelled in its current state.", 409);
    }
    if (Date.parse(subscription.current_period_end) <= Date.now()) {
      return error("This subscription period has already ended.", 409);
    }
    await togglePaystackSubscription(false, subscription.provider_subscription_code, token, env);
    await env.DB.prepare(
      `UPDATE subscriptions SET cancel_at_period_end = 1, cancelled_at = ?, updated_at = ?
       WHERE id = ? AND user_id = ? AND status = 'active' AND cancel_at_period_end = 0`
    ).bind(now, now, subscription.id, account.id).run();
    return json({ status: "cancelled_at_period_end" });
  }
  if (!subscription.cancel_at_period_end || !subscription.current_period_end ||
      Date.parse(subscription.current_period_end) <= Date.now()) {
    return error("This subscription cannot be reactivated after its paid period ends.", 409);
  }
  await togglePaystackSubscription(true, subscription.provider_subscription_code, token, env);
  await env.DB.prepare(
    `UPDATE subscriptions SET cancel_at_period_end = 0, cancelled_at = NULL, updated_at = ?
     WHERE id = ? AND user_id = ? AND status = 'active' AND cancel_at_period_end = 1`
  ).bind(now, subscription.id, account.id).run();
  return json({ status: "active" });
}

async function expireSubscriptions(env) {
  const now = new Date().toISOString();
  const reconciliationCutoff = new Date(Date.now() - 30 * 60_000).toISOString();
  await env.DB.prepare(
    `UPDATE subscriptions SET status = 'expired', updated_at = ?
     WHERE status IN ('active', 'past_due', 'pending_activation')
       AND current_period_end IS NOT NULL AND current_period_end <= ?`
  ).bind(now, now).run();
  if (!env.PAYSTACK_SECRET_KEY) return;
  const stalePayments = await env.DB.prepare(
    `SELECT provider_reference, subscription_id, activation_origin FROM payment_records
     WHERE provider = 'paystack' AND status = 'pending' AND created_at <= ?
       AND (checkout_last_checked_at IS NULL OR checkout_last_checked_at <= ?)
     ORDER BY COALESCE(checkout_last_checked_at, created_at) LIMIT 25`
  ).bind(reconciliationCutoff, reconciliationCutoff).all();
  for (const payment of stalePayments.results) {
    try {
      await env.DB.prepare(
        `UPDATE payment_records SET checkout_last_checked_at = ?
         WHERE provider_reference = ? AND status = 'pending'`
      ).bind(new Date().toISOString(), payment.provider_reference).run();
      const verified = await verifyPaystackTransaction(payment.provider_reference, env);
      if (verified.reference !== payment.provider_reference) continue;
      if (verified.status === "success") {
        const origin = payment.activation_origin ?? env.PIPWISE_PUBLIC_ORIGIN;
        if (!origin) throw new Error("The public origin is not configured for subscription activation.");
        await applyVerifiedPayment(env, payment.provider_reference, verified, origin);
        continue;
      }
      if (!["failed", "abandoned"].includes(verified.status)) continue;
      const expiredAt = new Date().toISOString();
      await env.DB.batch([
        env.DB.prepare(
          "UPDATE payment_records SET status = 'failed', checkout_url = NULL WHERE provider_reference = ? AND status = 'pending'"
        ).bind(payment.provider_reference),
        env.DB.prepare(
          `UPDATE subscriptions SET status = 'cancelled', cancelled_at = ?, updated_at = ?
           WHERE id = ? AND status = 'pending_payment'`
        ).bind(expiredAt, expiredAt, payment.subscription_id),
      ]);
    } catch (cause) {
      logServerError("scheduled pending checkout reconciliation", cause);
    }
  }
}

async function checkoutStatus(request, env, account) {
  if (request.method !== "POST") return error("Method not allowed.", 405);
  if (!sameOrigin(request)) return error("Request origin was not accepted.", 403);
  let body;
  try { body = await readJson(request); } catch (cause) { return error(cause.message); }
  if (!isRecord(body) || typeof body.reference !== "string" ||
      !/^pipwise-[a-f0-9-]{36}$/.test(body.reference)) return error("Payment reference is invalid.");

  const payment = await env.DB.prepare(
    `SELECT p.status, p.verified_at, p.user_id
     FROM payment_records p
     WHERE p.provider = 'paystack' AND p.provider_reference = ? AND p.user_id = ?`
  ).bind(body.reference, account.id).first();
  if (!payment) return error("Payment reference was not found.", 404);

  if (["successful", "partially_refunded"].includes(payment.status) && payment.verified_at) {
    return json({ status: "verified" });
  }
  return json({ status: payment.status });
}

async function confirmCheckout(request, env, account) {
  if (request.method !== "POST") return error("Method not allowed.", 405);
  if (!sameOrigin(request)) return error("Request origin was not accepted.", 403);
  let body;
  try { body = await readJson(request); } catch (cause) { return error(cause.message); }
  if (!isRecord(body) || typeof body.reference !== "string" ||
      !/^pipwise-[a-f0-9-]{36}$/.test(body.reference)) return error("Payment reference is invalid.");
  if (!env.PAYSTACK_SECRET_KEY || !hasValidTokenEncryptionKey(env.PIPWISE_TOKEN_ENCRYPTION_KEY)) {
    return error("Payment confirmation is not configured.", 503);
  }
  const storedPayment = await env.DB.prepare(
    `SELECT provider_reference FROM payment_records
     WHERE provider = 'paystack' AND provider_reference = ? AND user_id = ?`
  ).bind(body.reference, account.id).first();
  if (!storedPayment) return error("Payment reference was not found.", 404);
  const verified = await verifyPaystackTransaction(body.reference, env);
  if (verified.reference !== body.reference || verified.status !== "success") {
    return json({ status: "pending" }, 202);
  }
  await applyVerifiedPayment(env, body.reference, verified, new URL(request.url).origin);
  return json({ status: "verified" });
}

async function register(request, env) {
  if (request.method !== "POST") return error("Method not allowed.", 405);
  if (!sameOrigin(request)) return error("Request origin was not accepted.", 403);
  let body;
  try { body = await readJson(request); } catch (cause) { return error(cause.message); }
  const email = isRecord(body) ? emailAddress(body.email) : null;
  if (!email || !validPassword(body.password)) {
    return error("Enter a valid email address and a password of at least 12 characters.");
  }
  if (!await checkIpRateLimit(request, env, "registration", 5)) {
    return error("Too many registration attempts. Try again in 15 minutes.", 429);
  }

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const passwordHash = toBase64(await derivePassword(body.password, salt));
  const username = `customer-${randomToken().slice(0, 16)}`;
  const now = new Date().toISOString();
  let user;
  try {
    user = await env.DB.prepare(
      `INSERT INTO users
        (username, email, password_hash, password_salt, role, status, terms_version,
         terms_accepted_at, risk_disclosure_version, risk_disclosure_accepted_at, created_at)
       VALUES (?, ?, ?, ?, 'customer', 'active', NULL, NULL, NULL, NULL, ?)
       RETURNING id, username, email, role, email_verified_at`
    ).bind(username, email, passwordHash, toBase64(salt), now).first();
  } catch (cause) {
    if (cause.message?.includes("UNIQUE")) {
      return error("The account could not be created. Please try again.", 409);
    }
    throw cause;
  }
  if (!user) throw new Error("The new account could not be loaded.");
  const session = await createSession(user.id, env);
  return json({ user: publicUser(user) }, 201, {
    "set-cookie": sessionCookie(session.token, session.maxAge),
  });
}

async function setupStatus(env) {
  const existing = await env.DB.prepare("SELECT id FROM users LIMIT 1").first();
  return json({ setupAvailable: !existing });
}

async function setupAdmin(request, env) {
  if (!sameOrigin(request)) return error("Request origin was not accepted.", 403);
  if (!env.PIPWISE_SETUP_SECRET) return error("Initial administrator setup is not configured.", 503);
  let body;
  try { body = await readJson(request); } catch (cause) { return error(cause.message); }
  if (!isRecord(body)) return error("Request body must be a JSON object.");

  const ip = request.headers.get("cf-connecting-ip") ?? "local";
  const bucket = toBase64(await digest(`setup:${ip}`));
  const now = Date.now();
  let existingLimit;
  try {
    existingLimit = await env.DB.prepare("SELECT window_started, attempts FROM auth_limits WHERE bucket = ?")
      .bind(bucket).first();
  } catch (cause) {
    logServerError("POST /api/auth/setup auth_limits lookup", cause);
    return error("Administrator setup is temporarily unavailable. Please try again later.", 503);
  }
  if (existingLimit && now - existingLimit.window_started < 15 * 60_000 && existingLimit.attempts >= 6) {
    return error("Too many setup attempts. Try again in 15 minutes.", 429);
  }
  if (!await verifySecret(body.setupCode, env.PIPWISE_SETUP_SECRET)) {
    const windowExpired = !existingLimit || now - existingLimit.window_started >= 15 * 60_000;
    await env.DB.prepare(
      "INSERT INTO auth_limits (bucket, window_started, attempts) VALUES (?, ?, ?) ON CONFLICT(bucket) DO UPDATE SET window_started = excluded.window_started, attempts = excluded.attempts"
    ).bind(bucket, windowExpired ? now : existingLimit.window_started, windowExpired ? 1 : existingLimit.attempts + 1).run();
    return error("The setup code is incorrect.", 403);
  }
  if (!validUsername(body.username) || !validPassword(body.password)) {
    return error("Use a 3–64 character username and a password of at least 12 characters.");
  }
  const existing = await env.DB.prepare("SELECT id FROM users LIMIT 1").first();
  if (existing) return error("Administrator setup is only available before the first account is created.", 409);

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const passwordHash = toBase64(await derivePassword(body.password, salt));
  try {
    const user = await env.DB.prepare(
      "INSERT INTO users (username, password_hash, password_salt, role, status, created_at) VALUES (?, ?, ?, 'admin', 'active', ?) RETURNING id, username, email, role"
    ).bind(body.username.toLowerCase(), passwordHash, toBase64(salt), new Date().toISOString()).first();
    await env.DB.prepare("DELETE FROM auth_limits WHERE bucket = ?").bind(bucket).run();
    const session = await createSession(user.id, env);
    return json({ user: publicUser(user) }, 201, {
      "set-cookie": sessionCookie(session.token, session.maxAge),
    });
  } catch (cause) {
    if (cause.message?.includes("UNIQUE")) return error("Administrator setup is only available before the first account is created.", 409);
    throw cause;
  }
}

async function login(request, env) {
  if (!sameOrigin(request)) return error("Request origin was not accepted.", 403);
  let body;
  try { body = await readJson(request); } catch (cause) { return error(cause.message); }
  if (!isRecord(body)) return error("Request body must be a JSON object.");
  const identifier = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
  if (!validUsername(identifier) || !validPassword(body.password)) {
    return error("Username or password is incorrect.", 401);
  }
  const ip = request.headers.get("cf-connecting-ip") ?? "local";
  const now = Date.now();
  const ipBucket = toBase64(await digest(`login:ip:${ip}`));
  let ipLimit;
  try {
    ipLimit = await env.DB.prepare("SELECT window_started, attempts FROM auth_limits WHERE bucket = ?")
      .bind(ipBucket).first();
  } catch (cause) {
    logServerError("POST /api/auth/login auth_limits lookup", cause);
    return error("Sign-in is temporarily unavailable. Please try again later.", 503);
  }
  if (ipLimit && now - ipLimit.window_started < LOGIN_RATE_WINDOW_MS &&
      ipLimit.attempts >= LOGIN_RATE_LIMIT) {
    return error("Too many sign-in attempts. Try again in 15 minutes.", 429);
  }

  let user;
  try {
    user = await env.DB.prepare(
      "SELECT id, username, password_hash, password_salt FROM users WHERE lower(username) = ? LIMIT 1"
    ).bind(identifier).first();
  } catch (cause) {
    logServerError("POST /api/auth/login credential lookup", cause);
    return error("Sign-in is temporarily unavailable. Please try again later.", 503);
  }
  const accountBucket = toBase64(await digest(`login:account:${user?.id ?? identifier}`));
  const pairBucket = toBase64(await digest(`login:pair:${ip}:${identifier}`));
  let existingLimits;
  try {
    existingLimits = await Promise.all([accountBucket, pairBucket].map((bucket) =>
      env.DB.prepare("SELECT window_started, attempts FROM auth_limits WHERE bucket = ?")
        .bind(bucket).first()
    ));
  } catch (cause) {
    logServerError("POST /api/auth/login auth_limits lookup", cause);
    return error("Sign-in is temporarily unavailable. Please try again later.", 503);
  }
  const accountOrPairLimited = existingLimits.some((limit) =>
    limit && now - limit.window_started < LOGIN_RATE_WINDOW_MS &&
    limit.attempts >= LOGIN_RATE_LIMIT
  );
  const salt = user ? fromBase64(user.password_salt) : new Uint8Array(16);
  const candidateHash = await derivePassword(body.password, salt);
  const passwordMatches = Boolean(user && equalBytes(candidateHash, fromBase64(user.password_hash)));
  if (!passwordMatches) {
    if (accountOrPairLimited) {
      return error("Too many sign-in attempts. Try again in 15 minutes.", 429);
    }
    const bucketValues = [ipBucket, accountBucket, pairBucket];
    await env.DB.batch(bucketValues.map((bucket) => env.DB.prepare(
      `INSERT INTO auth_limits (bucket, window_started, attempts) VALUES (?, ?, 1)
       ON CONFLICT(bucket) DO UPDATE SET
         window_started = CASE
           WHEN excluded.window_started - auth_limits.window_started >= ? THEN excluded.window_started
           ELSE auth_limits.window_started
         END,
         attempts = CASE
           WHEN excluded.window_started - auth_limits.window_started >= ? THEN 1
           ELSE auth_limits.attempts + 1
         END`
    ).bind(bucket, now, LOGIN_RATE_WINDOW_MS, LOGIN_RATE_WINDOW_MS)));
    return error("Username or password is incorrect.", 401);
  }
  let access;
  try {
    access = await resolveUserAccess(env, user);
  } catch (cause) {
    logServerError("POST /api/auth/login access resolution", cause);
    return error("Sign-in is temporarily unavailable. Please try again later.", 503);
  }
  if (!access) return error("Username or password is incorrect.", 401);
  if (access.status !== "active") return error("This account is suspended.", 403);
  if (access.entitlementUnavailable) return error("Subscription status is temporarily unavailable.", 503);
  await env.DB.prepare("DELETE FROM auth_limits WHERE bucket IN (?, ?, ?)")
    .bind(ipBucket, accountBucket, pairBucket).run();
  const session = await createSession(user.id, env);
  return json({ user: publicUser(access) }, 200, {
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
  const user = await env.DB.prepare("SELECT id FROM users WHERE lower(username) = ?")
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

export function parseBiQuote(body) {
  if (!body || body.status === "error" || body.code) {
    throw new Error(body?.message ?? "BiQuote returned an invalid GBP/USD quote.");
  }
  const symbol = String(body.symbol ?? "").replace(/[^a-z]/gi, "").toUpperCase();
  if (symbol !== "GBPUSD") throw new Error("BiQuote returned a quote for a different currency pair.");
  const bid = Number(body.bid);
  const ask = Number(body.ask);
  const mid = Number(body.mid);
  const providerSpread = body.spread == null ? NaN : Number(body.spread);
  const quoteAgeSeconds = body.quoteAgeSeconds == null ? NaN : Number(body.quoteAgeSeconds);
  const high = body.high == null ? NaN : Number(body.high);
  const low = body.low == null ? NaN : Number(body.low);
  if (Number.isFinite(bid) && bid > 0 && Number.isFinite(ask) && ask > 0 && ask < bid) {
    throw new Error("BiQuote returned a crossed GBP/USD quote.");
  }
  const quoteTimestamp = Date.parse(body.timestamp);
  const price = Number.isFinite(mid) && mid > 0
    ? mid
    : Number.isFinite(bid) && bid > 0 && Number.isFinite(ask) && ask > 0
      ? (bid + ask) / 2
      : NaN;
  if (!Number.isFinite(price)) throw new Error("BiQuote did not return a valid GBP/USD mid price.");
  const marketState = body.marketState === "open" ? "open" : body.marketState === "closed" ? "closed" : "unknown";
  return {
    bid: Number.isFinite(bid) && bid > 0 ? bid : null,
    ask: Number.isFinite(ask) && ask > 0 ? ask : null,
    price,
    spread: Number.isFinite(bid) && Number.isFinite(ask) && ask >= bid
      ? ask - bid
      : Number.isFinite(providerSpread) && providerSpread >= 0 ? providerSpread : null,
    quoteTimestamp: Number.isFinite(quoteTimestamp) ? quoteTimestamp : null,
    source: typeof body.source === "string" ? body.source : null,
    marketState,
    stale: body.stale === true || quoteAgeSeconds > 300,
    quoteAgeSeconds: Number.isFinite(quoteAgeSeconds) ? quoteAgeSeconds : null,
    lastQuoteAt: typeof body.lastQuoteAt === "string" ? body.lastQuoteAt : null,
    high: Number.isFinite(high) && high > 0 ? high : null,
    low: Number.isFinite(low) && low > 0 ? low : null,
  };
}

function providerCandleResponse(body, timeframe) {
  const interval = TIMEFRAMES[timeframe].interval;
  const symbol = String(body?.symbol ?? "").replace(/[^a-z]/gi, "").toUpperCase();
  if (symbol !== "GBPUSD" || body.interval !== interval || !Array.isArray(body.bars)) {
    throw new Error(`BiQuote returned an invalid ${timeframe} candle response.`);
  }
  return {
    candles: normalizeCandles(body.bars, timeframe),
    forming: body.bars.find((bar) => bar && bar.isOpen === true) ?? null,
    duplicateCount: duplicateCandleCount(body.bars),
  };
}

function duplicateCandleCount(rows) {
  const seen = new Set();
  let duplicates = 0;
  for (const row of rows) {
    const rawTime = row?.openTime ?? row?.datetime ?? row?.timestamp ?? row?.time;
    const numericTimestamp = typeof rawTime === "number" ||
      (typeof rawTime === "string" && /^\d{10,13}$/.test(rawTime));
    const parsed = numericTimestamp ? Number(rawTime) : Date.parse(rawTime);
    const time = Number.isFinite(parsed) && Math.abs(parsed) < 100_000_000_000 ? parsed * 1000 : parsed;
    if (!Number.isFinite(time)) continue;
    if (seen.has(time)) duplicates += 1;
    else seen.add(time);
  }
  return duplicates;
}

async function fetchMarketJson(url, provider) {
  const controller = new AbortController();
  const timeoutMs = 10_000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    let body;
    try {
      body = await response.json();
    } catch {
      throw new Error(`${provider} returned an unreadable JSON response (HTTP ${response.status}).`);
    }
    return { response, body };
  } catch (cause) {
    if (controller.signal.aborted) {
      throw new Error(`${provider} request timed out after ${timeoutMs / 1000} seconds.`);
    }
    throw cause;
  } finally {
    clearTimeout(timer);
  }
}

function needsCandleRecovery(candles, timeframe) {
  if (candles.length < HISTORY_MINIMUMS[timeframe]) return true;
  const duration = TIMEFRAMES[timeframe].duration;
  for (let index = 1; index < candles.length; index += 1) {
    const previous = candles[index - 1];
    const current = candles[index];
    const previousDay = new Date(previous.timestamp).getUTCDay();
    const currentDay = new Date(current.timestamp).getUTCDay();
    const expectedWeekend = previousDay === 5 &&
      (timeframe === "D1" ? currentDay === 1 || currentDay === 2 : currentDay === 0 || currentDay === 1);
    if (current.timestamp - previous.timestamp > duration * 1.5 && !expectedWeekend) return true;
  }
  return false;
}

export function mergeCandleHistory(primary, fallback, timeframe) {
  const candles = new Map(primary.map((candle) => [candle.timestamp, candle]));
  for (const candle of fallback) {
    if (!candles.has(candle.timestamp)) candles.set(candle.timestamp, candle);
  }
  return normalizeCandles([...candles.values()], timeframe);
}

export function parseYahooChart(body, timeframe, now = Date.now()) {
  const result = body?.chart?.result?.[0];
  if (!result || result.meta?.symbol !== "GBPUSD=X" || !Array.isArray(result.timestamp)) {
    throw new Error("Yahoo Finance returned no GBP/USD chart history.");
  }
  const quote = result.indicators?.quote?.[0];
  if (!quote || !["open", "high", "low", "close"].every((key) => Array.isArray(quote[key]))) {
    throw new Error("Yahoo Finance returned incomplete GBP/USD OHLC arrays.");
  }
  const hourlyBars = result.timestamp.map((seconds, index) => ({
    datetime: new Date(Number(seconds) * 1000).toISOString(),
    open: quote.open[index],
    high: quote.high[index],
    low: quote.low[index],
    close: quote.close[index],
    volume: quote.volume?.[index] ?? 0,
  }));
  if (timeframe !== "H4") return normalizeCandles(hourlyBars, timeframe, now);
  const hourly = normalizeCandles(hourlyBars, "H1", now);
  const buckets = new Map();
  for (const candle of hourly) {
    const bucket = Math.floor(candle.timestamp / TIMEFRAMES.H4.duration) * TIMEFRAMES.H4.duration;
    const bars = buckets.get(bucket) ?? [];
    bars.push(candle);
    buckets.set(bucket, bars);
  }
  const fourHourBars = [];
  for (const [timestamp, bars] of buckets) {
    bars.sort((a, b) => a.timestamp - b.timestamp);
    if (bars.length !== 4 || bars.some((bar, index) =>
      bar.timestamp !== timestamp + index * TIMEFRAMES.H1.duration)) continue;
    fourHourBars.push({
      datetime: new Date(timestamp).toISOString(),
      open: bars[0].open,
      high: Math.max(...bars.map((bar) => bar.high)),
      low: Math.min(...bars.map((bar) => bar.low)),
      close: bars[3].close,
      volume: bars.reduce((sum, bar) => sum + bar.volume, 0),
    });
  }
  return normalizeCandles(fourHourBars, "H4", now);
}

async function yahooRequest(timeframe) {
  const interval = YAHOO_INTERVALS[timeframe] ?? "1d";
  const range = timeframe === "M15" ? "60d" : timeframe === "D1" ? "5y" : "2y";
  const url = new URL("https://query1.finance.yahoo.com/v8/finance/chart/GBPUSD=X");
  url.searchParams.set("interval", interval);
  url.searchParams.set("range", range);
  const { response, body } = await fetchMarketJson(url, "Yahoo Finance");
  if (!response.ok) throw new Error(`Yahoo Finance returned HTTP ${response.status}.`);
  return body;
}

async function yahooQuote() {
  const chart = await yahooRequest("H1");
  const metadata = chart?.chart?.result?.[0]?.meta;
  const timestamp = Number(metadata?.regularMarketTime) * 1000;
  const price = Number(metadata?.regularMarketPrice);
  if (!Number.isFinite(timestamp) || !Number.isFinite(price) || price <= 0) {
    throw new Error("Yahoo Finance did not provide a timestamped GBP/USD price.");
  }
  return {
    bid: null,
    ask: null,
    price,
    spread: null,
    quoteTimestamp: timestamp,
    source: "Yahoo Finance chart (indicative; delayed)",
    marketState: "unknown",
    stale: Date.now() - timestamp > 5 * 60_000,
    quoteAgeSeconds: Math.max(0, Math.floor((Date.now() - timestamp) / 1000)),
    lastQuoteAt: null,
    high: null,
    low: null,
  };
}

function normalizeFormingCandle(row, timeframe, now = Date.now()) {
  const duration = TIMEFRAMES[timeframe]?.duration;
  const timestamp = Date.parse(row?.openTime);
  const open = Number(row?.open);
  const high = Number(row?.high);
  const low = Number(row?.low);
  const close = Number(row?.close);
  const volume = Number(row?.volume ?? 0);
  if (row?.isOpen !== true || !duration || !Number.isFinite(timestamp) ||
      timestamp > now || timestamp + duration <= now ||
      ![open, high, low, close, volume].every(Number.isFinite) ||
      Math.min(open, high, low, close) <= 0 ||
      high < Math.max(open, close, low) || low > Math.min(open, close, high) || volume < 0) {
    return null;
  }
  return { time: Math.floor(timestamp / 1000), timestamp, open, high, low, close, volume, forming: true };
}

async function providerRequest(path, params = {}) {
  const url = new URL(path, "https://biquote.io");
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  const { response, body } = await fetchMarketJson(url, "BiQuote");
  if (!response.ok || body?.error || body?.message && !Array.isArray(body.bars)) {
    const failure = new Error(body?.message ?? `BiQuote returned HTTP ${response.status}.`);
    failure.status = response.status === 429 || response.status === 503 ? response.status : 502;
    const retryAfter = Number(response.headers.get("retry-after"));
    if (Number.isFinite(retryAfter) && retryAfter > 0) failure.retryAfter = retryAfter;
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
  const cooldown = cacheKey.startsWith("biquote:")
    ? await env.DB.prepare("SELECT payload_json, fetched_at FROM market_cache WHERE cache_key = ?")
      .bind("biquote:cooldown").first()
    : null;
  if (cooldown && cooldown.fetched_at > now) {
    const retryAfter = Math.max(1, Math.ceil((cooldown.fetched_at - now) / 1000));
    if (cached) {
      return {
        data: JSON.parse(cached.payload_json),
        fetchedAt: cached.fetched_at,
        stale: true,
        error: "BiQuote requested a retry delay; using the last cached response.",
        retryAfter,
      };
    }
    const failure = new Error("BiQuote requested a retry delay; retry after the supplied interval.");
    failure.status = JSON.parse(cooldown.payload_json).status ?? 429;
    failure.retryAfter = retryAfter;
    throw failure;
  }
  try {
    const data = await load();
    await env.DB.prepare(
      "INSERT INTO market_cache (cache_key, payload_json, fetched_at) VALUES (?, ?, ?) ON CONFLICT(cache_key) DO UPDATE SET payload_json = excluded.payload_json, fetched_at = excluded.fetched_at"
    ).bind(cacheKey, JSON.stringify(data), now).run();
    return { data, fetchedAt: now, stale: false };
  } catch (cause) {
    if (cause.status === 429 || cause.status === 503) {
      const retryAfter = Math.max(1, cause.retryAfter ?? 60);
      const until = Date.now() + retryAfter * 1000;
      await env.DB.prepare(
        "INSERT INTO market_cache (cache_key, payload_json, fetched_at) VALUES (?, ?, ?) ON CONFLICT(cache_key) DO UPDATE SET payload_json = excluded.payload_json, fetched_at = excluded.fetched_at"
      ).bind("biquote:cooldown", JSON.stringify({ retryAfter, status: cause.status }), until).run();
    }
    if (!cached) throw cause;
    return {
      data: JSON.parse(cached.payload_json),
      fetchedAt: cached.fetched_at,
      stale: true,
      error: cause.message,
      retryAfter: cause.retryAfter ?? null,
    };
  }
}

async function storeCandles(env, timeframe, candles) {
  if (!candles.length) return;
  const statements = candles.map((candle) => env.DB.prepare(
    "INSERT INTO market_candles (timeframe, candle_timestamp, open, high, low, close, volume, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(timeframe, candle_timestamp) DO UPDATE SET open = excluded.open, high = excluded.high, low = excluded.low, close = excluded.close, volume = excluded.volume, updated_at = excluded.updated_at WHERE open != excluded.open OR high != excluded.high OR low != excluded.low OR close != excluded.close OR volume != excluded.volume"
  ).bind(timeframe, candle.timestamp, candle.open, candle.high, candle.low, candle.close, candle.volume, new Date().toISOString()));
  for (let index = 0; index < statements.length; index += 100) {
    await env.DB.batch(statements.slice(index, index + 100));
  }
}

async function storedCandles(env, timeframe) {
  const result = await env.DB.prepare(
    "SELECT candle_timestamp, open, high, low, close, volume FROM market_candles WHERE timeframe = ? ORDER BY candle_timestamp DESC LIMIT 500"
  ).bind(timeframe).all();
  return normalizeCandles(result.results.map((row) => ({
    datetime: new Date(Number(row.candle_timestamp)).toISOString(),
    ...row,
  })).reverse(), timeframe);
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

export async function sizeOpportunitiesForUser(analysis, env, userId, settings, quote, now = Date.now()) {
  const day = southAfricaDate(new Date(now));
  const [daily, openTrades, todayTrades] = await Promise.all([
    env.DB.prepare(
      "SELECT COALESCE(SUM(pnl_zar), 0) AS realized FROM trades WHERE user_id = ? AND status = 'CLOSED' AND exit_day = ?"
    ).bind(userId, day).first(),
    env.DB.prepare(
      "SELECT side, entry, stop_loss, units FROM trades WHERE user_id = ? AND status = 'OPEN'"
    ).bind(userId).all(),
    env.DB.prepare(
      "SELECT COUNT(*) AS count FROM trades WHERE user_id = ? AND trading_day = ?"
    ).bind(userId, day).first(),
  ]);
  const spreadPips = Number.isFinite(quote?.spread)
    ? quote.spread / 0.0001
    : Number(settings.spreadPips);
  const commissionPips = Number(settings.commissionPerStandardLotZar) / (Number(settings.usdZar) * 10);
  const openRisk = openTrades.results.reduce((sum, trade) => {
    const stopPips = Math.abs(Number(trade.entry) - Number(trade.stop_loss)) / 0.0001;
    return sum + Number(trade.units) * (stopPips + Number(settings.spreadPips) + commissionPips) *
      0.0001 * Number(settings.usdZar);
  }, 0);
  const maxDailyLossZar = Number(settings.balanceZar) * Number(settings.maxDailyLossPercent) / 100;
  for (const opportunity of analysis.opportunities ?? []) {
    if (opportunity.expiresAt && Date.parse(opportunity.expiresAt) <= now) {
      if (opportunity.status !== "EXPIRED") {
        opportunity.reasons = [...(opportunity.reasons ?? []), "Setup expired at 22:00 SAST."];
      }
      opportunity.status = "EXPIRED";
      opportunity.rankScore = 0;
      continue;
    }
    if (!Number.isFinite(opportunity.stopPips) || opportunity.stopPips <= 0) continue;
    const sizing = calculatePositionRisk({
      balanceZar: Number(settings.balanceZar),
      riskPercent: Number(settings.riskPercent),
      stopPips: opportunity.stopPips,
      spreadPips,
      commissionPerStandardLotZar: Number(settings.commissionPerStandardLotZar),
      usdZar: Number(settings.usdZar),
      minimumUnits: Number(settings.minimumUnits),
      unitStep: Number(settings.unitStep),
    });
    opportunity.entryPrice = opportunity.entryZone
      ? Number(((opportunity.entryZone.low + opportunity.entryZone.high) / 2).toFixed(5))
      : null;
    opportunity.risk = sizing;
    opportunity.risk.status = sizing.positionTooLarge ? "UNSUITABLE CAPITAL" : "WITHIN TRADE LIMIT";
    const riskEligible = opportunity.status === "ACTIVE" ||
      opportunity.status === "PENDING" && opportunity.technicalStatus === "VALID";
    if (!riskEligible) continue;
    if (sizing.positionTooLarge) {
      opportunity.status = "BLOCKED_BY_RISK";
      opportunity.technicalStatus = "VALID";
      opportunity.risk.status = "UNSUITABLE CAPITAL";
      opportunity.reasons.push("The broker minimum exceeds the configured ZAR risk budget.");
    } else if (Number(todayTrades.count) >= Number(settings.maxTradesPerDay)) {
      opportunity.status = "BLOCKED_BY_RISK";
      opportunity.technicalStatus = "VALID";
      opportunity.risk.status = "DAILY TRADE LIMIT";
      opportunity.reasons.push("Configured maximum daily trade count has been reached.");
    } else if (Number(daily.realized) <= -maxDailyLossZar ||
        Number(daily.realized) - openRisk - sizing.estimatedRiskZar <= -maxDailyLossZar) {
      opportunity.status = "BLOCKED_BY_RISK";
      opportunity.technicalStatus = "VALID";
      opportunity.risk.status = "DAILY LOSS LIMIT";
      opportunity.reasons.push("The configured maximum daily loss would be exceeded.");
    }
  }
  const active = analysis.opportunities?.find((opportunity) => opportunity.status === "ACTIVE");
  if (!active) {
    analysis.recommendation = "NO TRADE";
    analysis.entryZone = null;
    analysis.stopLoss = null;
    analysis.takeProfit = null;
    analysis.takeProfits = [];
    analysis.riskReward = null;
  }
}

async function handleMarket(env, user = null) {
  try {
    const keys = ["quote", ...Object.keys(TIMEFRAMES)];
    const results = await Promise.all(keys.map(async (key) => {
      let primaryResult = null;
      let primaryError = "BiQuote returned stale data.";
      try {
        primaryResult = await cachedProviderData(`biquote:${key}`, async () => {
          if (key === "quote") return parseBiQuote(await providerRequest("/api/GBPUSD"));
          const { interval } = TIMEFRAMES[key];
          return providerCandleResponse(await providerRequest(`/api/GBPUSD/ohlc`, { interval, limit: "1000" }), key);
        }, env, key === "quote" ? QUOTE_CACHE_MS : MARKET_CACHE_MS);
        if (!primaryResult.stale) {
          if (key === "quote" || !needsCandleRecovery(primaryResult.data.candles, key)) {
            return { ...primaryResult, source: "BiQuote" };
          }
          try {
            const fallback = await cachedProviderData(`yahoo:${key}`, async () => {
              const chart = await yahooRequest(key);
              return {
                candles: parseYahooChart(chart, key),
                forming: null,
                duplicateCount: duplicateCandleCount(
                  (chart?.chart?.result?.[0]?.timestamp ?? []).map((time) => ({ time: Number(time) * 1000 })),
                ),
              };
            }, env, MARKET_CACHE_MS);
            const mergedCandles = mergeCandleHistory(
              primaryResult.data.candles,
              fallback.data.candles,
              key,
            );
            const recovered = mergedCandles.length - primaryResult.data.candles.length;
            return recovered > 0
              ? {
                ...primaryResult,
                data: { ...primaryResult.data, candles: mergedCandles },
                source: "BiQuote + Yahoo Finance",
                recoveredCandles: recovered,
              }
              : {
                ...primaryResult,
                source: "BiQuote",
                error: `History is incomplete and Yahoo Finance had no additional aligned ${key} candles.`,
              };
          } catch (recoveryError) {
            return {
              ...primaryResult,
              source: "BiQuote",
              error: `History is incomplete; Yahoo Finance recovery failed: ${recoveryError.message}`,
            };
          }
        }
      } catch (biquoteError) {
        primaryError = biquoteError.message;
        primaryResult = null;
      }
      try {
        const result = await cachedProviderData(`yahoo:${key}`, async () => {
          if (key === "quote") return yahooQuote();
          const chart = await yahooRequest(key);
          return {
            candles: parseYahooChart(chart, key),
            forming: null,
            duplicateCount: duplicateCandleCount(
              (chart?.chart?.result?.[0]?.timestamp ?? []).map((time) => ({ time: Number(time) * 1000 })),
            ),
          };
        }, env, key === "quote" ? QUOTE_CACHE_MS : MARKET_CACHE_MS);
        return { ...result, source: "Yahoo Finance", error: "BiQuote unavailable or stale; using Yahoo Finance fallback." };
      } catch (yahooError) {
        if (primaryResult) {
          return {
            ...primaryResult,
            source: "BiQuote (cached)",
            error: `BiQuote data is stale; Yahoo Finance fallback unavailable: ${yahooError.message}`,
          };
        }
        if (key === "quote") {
          return {
            data: null, fetchedAt: 0, stale: true, source: "Unavailable",
            error: `BiQuote unavailable: ${primaryError}; Yahoo Finance unavailable: ${yahooError.message}`,
          };
        }
        const stored = await storedCandles(env, key);
        if (stored.length) {
          return {
            data: { candles: stored, forming: null },
            fetchedAt: 0,
            stale: true,
            source: "Stored validated history",
            error: `Live providers unavailable: ${yahooError.message}`,
          };
        }
        return {
          data: { candles: [], forming: null },
          fetchedAt: 0,
          stale: true,
          source: "Unavailable",
          error: `BiQuote unavailable: ${primaryError}; Yahoo Finance unavailable: ${yahooError.message}`,
        };
      }
    }));

    const byKey = Object.fromEntries(keys.map((key, index) => [key, results[index]]));
    const now = Date.now();
    const candles = {};
    const forming = {};
    for (const timeframe of Object.keys(TIMEFRAMES)) {
      const rows = byKey[timeframe].data.candles ?? [];
      await storeCandles(env, timeframe, rows);
      candles[timeframe] = await storedCandles(env, timeframe);
      forming[timeframe] = normalizeFormingCandle(byKey[timeframe].data.forming, timeframe, now);
    }
    const providerQuote = byKey.quote.data;
    const lastCandle = candles.M15.at(-1);
    const quote = providerQuote ?? (lastCandle ? {
      bid: null,
      ask: null,
      price: lastCandle.close,
      spread: null,
      quoteTimestamp: lastCandle.timestamp,
      source: "Last validated M15 close (not a live quote)",
      marketState: "unknown",
      stale: true,
      quoteAgeSeconds: Math.max(0, Math.floor((now - lastCandle.timestamp) / 1000)),
      lastQuoteAt: null,
      high: null,
      low: null,
    } : null);
    const quoteAge = quote?.quoteTimestamp == null ? Infinity : now - quote.quoteTimestamp;
    const candleAge = candles.M15.at(-1) ? now - candles.M15.at(-1).timestamp : Infinity;
    const cacheStale = results.some((result) => result.stale);
    const marketOpen = quote?.marketState === "open" && newYorkMarketOpen(now);
    const fresh = !cacheStale && !quote?.stale && marketOpen &&
      quoteAge >= 0 && quoteAge <= 5 * 60_000 && candleAge >= 0 && candleAge <= 45 * 60_000;
    const sources = [...new Set(results.map((result) => result.source).filter(Boolean))];
    const source = sources.length === 1 ? sources[0] : sources.join(" + ");
    const analysis = analyzeMarket(candles, {
      now,
      marketOpen,
      spreadPips: Number.isFinite(quote?.spread) ? quote.spread / 0.0001 : null,
      quote,
      source,
    });
    const duplicates = Object.fromEntries(Object.keys(TIMEFRAMES).map((timeframe) => [
      timeframe,
      Number(byKey[timeframe].data.duplicateCount ?? 0),
    ]));
    analysis.dataReliability.duplicateCandles = duplicates;
    if (Object.values(duplicates).some((count) => count > 0)) {
      analysis.dataReliability.note += ` Duplicate raw bars removed: ${Object.entries(duplicates)
        .filter(([, count]) => count > 0).map(([timeframe, count]) => `${timeframe} ${count}`).join(", ")}.`;
      for (const opportunity of analysis.opportunities) {
        opportunity.score = Math.max(0, opportunity.score - 5);
        opportunity.confidence = opportunity.score;
        opportunity.factors.push({ points: -5, label: "Duplicate provider candles were removed; confidence reduced." });
        if (opportunity.status === "ACTIVE") opportunity.status = "PENDING";
        opportunity.rankScore = ["EXPIRED", "INVALIDATED"].includes(opportunity.status) ? 0 : opportunity.score;
      }
      analysis.recommendation = "NO TRADE";
      analysis.entryZone = null;
      analysis.stopLoss = null;
      analysis.takeProfit = null;
      analysis.takeProfits = [];
      analysis.riskReward = null;
    }
    analysis.stale = !fresh;
    if (!fresh) {
      for (const opportunity of analysis.opportunities) {
        if (opportunity.status === "ACTIVE") {
          opportunity.status = "PENDING";
          opportunity.reasons.push("The quote/candle feed is not sufficiently fresh for ACTIVE status.");
          opportunity.requiredConfirmation = "Wait for a fresh provider quote and validated closed candle.";
        }
      }
      analysis.recommendation = "NO TRADE";
      analysis.entryZone = null;
      analysis.stopLoss = null;
      analysis.takeProfit = null;
      analysis.takeProfits = [];
      analysis.riskReward = null;
      analysis.reasons.push(quote?.marketState === "closed"
        ? "The market is closed; the displayed price is indicative only."
        : "A quote or validated candle is stale/unavailable; opportunities remain non-actionable.");
    }
    if (user) {
      await sizeOpportunitiesForUser(analysis, env, user.id, await getSettings(user.id, env), quote, now);
      await persistRecommendation(env, user.id, analysis, quote, source, now);
    }
    const retryAfter = results.find((result) => result.retryAfter)?.retryAfter;
    return json({
      symbol: "GBP/USD",
      source,
      quote,
      candles,
      forming,
      fetchedAt: new Date(Math.max(0, ...results.map((result) => result.fetchedAt))).toISOString(),
      quoteTimestamp: quote?.quoteTimestamp == null ? null : new Date(quote.quoteTimestamp).toISOString(),
      freshness: quote?.marketState === "closed" ? "CLOSED" : fresh ? "LIVE" : "STALE",
      cacheStale,
      providerNote: results.map((result) => result.error).filter(Boolean).join(" "),
      retryAfter: retryAfter ?? null,
      history: {
        counts: Object.fromEntries(Object.entries(candles).map(([timeframe, rows]) => [timeframe, rows.length])),
        required: HISTORY_MINIMUMS,
      },
      providerSources: Object.fromEntries(keys.map((key) => [key, byKey[key].source])),
      recoveredCandles: Object.fromEntries(Object.keys(TIMEFRAMES).map((timeframe) => [
        timeframe,
        Number(byKey[timeframe].recoveredCandles ?? 0),
      ])),
      disclaimer: "BiQuote and Yahoo Finance data are indicative and may be delayed, incomplete or incorrect; compare with your broker. Yahoo Finance fallback is unofficial and has no availability guarantee.",
      analysis,
    }, 200, retryAfter ? { "retry-after": String(retryAfter) } : {});
  } catch (cause) {
    return json(
      { error: cause.message || "Market data could not be retrieved." },
      cause.status ?? 502,
      cause.retryAfter ? { "retry-after": String(cause.retryAfter) } : {}
    );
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

function recommendationSetupKey(opportunity) {
  const validUntil = Date.parse(opportunity?.expiresAt);
  const entryLow = Number(opportunity?.entryZone?.low);
  const entryHigh = Number(opportunity?.entryZone?.high);
  const stopLoss = Number(opportunity?.stopLoss);
  if (!["BUY", "SELL"].includes(opportunity?.direction) ||
      !Number.isFinite(validUntil) || ![entryLow, entryHigh, stopLoss].every(Number.isFinite)) return null;
  return [opportunity.direction, new Date(validUntil).toISOString(),
    entryLow.toFixed(5), entryHigh.toFixed(5), stopLoss.toFixed(5)].join("|");
}

function recommendationMigrationRequired() {
  return "Recommendation history is unavailable. Apply D1 migration 0006_recommendation_history.sql before using this feature.";
}

function isMissingRecommendationsTable(cause) {
  return typeof cause?.message === "string" &&
    /no such table:\s*recommendations\b/i.test(cause.message);
}

export function selectLatestRecommendation(rows) {
  if (!Array.isArray(rows) || !rows.length) return null;
  return [...rows].sort((a, b) =>
    Date.parse(b.created_at) - Date.parse(a.created_at) || Number(b.id) - Number(a.id)
  )[0] ?? null;
}

function publicRecommendation(row) {
  if (!row) return null;
  return {
    id: row.id,
    instrument: row.instrument,
    direction: row.direction,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    validUntil: row.valid_until,
    invalidatedAt: row.invalidated_at,
    expiredAt: row.expired_at,
    confidence: row.confidence,
    entryPrice: row.entry_price,
    entryZone: row.entry_low == null || row.entry_high == null
      ? null
      : { low: row.entry_low, high: row.entry_high },
    stopLoss: row.stop_loss,
    takeProfits: [row.take_profit_1, row.take_profit_2, row.take_profit_3],
    riskReward: row.risk_reward,
    marketPriceAtGeneration: row.market_price_at_generation,
    latestMarketPrice: row.latest_market_price,
    snapshot: JSON.parse(row.snapshot_json),
    actualOutcome: null,
  };
}

export async function persistRecommendation(env, userId, analysis, quote, source, now = Date.now()) {
  const timestamp = new Date(now).toISOString();
  const marketPrice = Number.isFinite(quote?.price) && quote.price > 0 ? quote.price : null;
  const candidates = Array.isArray(analysis?.opportunities) ? analysis.opportunities : [];
  const byDirection = new Map(candidates.map((candidate) => [candidate.direction, candidate]));
  let existing;
  try {
    existing = await env.DB.prepare(
      `SELECT id, direction, status, setup_key, stop_loss, valid_until
       FROM recommendations WHERE user_id = ? AND status IN ('ACTIVE', 'PENDING', 'BLOCKED_BY_RISK')
       ORDER BY created_at DESC, id DESC LIMIT 100`
    ).bind(userId).all();
  } catch (cause) {
    if (!isMissingRecommendationsTable(cause)) throw cause;
    logServerError("recommendation persistence", new Error(recommendationMigrationRequired()));
    return false;
  }
  const quoteTimestamp = typeof quote?.quoteTimestamp === "number"
    ? quote.quoteTimestamp
    : Date.parse(quote?.quoteTimestamp);
  const quoteIsFresh = Number.isFinite(marketPrice) && quote?.marketState === "open" &&
    quote?.stale !== true && Number.isFinite(quoteTimestamp) &&
    now >= quoteTimestamp && now - quoteTimestamp <= 5 * 60_000;
  for (const prior of existing.results) {
    const candidate = byDirection.get(prior.direction);
    const candidateKey = candidate ? recommendationSetupKey(candidate) : null;
    let status = prior.status;
    if (Date.parse(prior.valid_until) <= now) status = "EXPIRED";
    else if (quoteIsFresh && Number.isFinite(prior.stop_loss) &&
        (prior.direction === "BUY" ? marketPrice <= prior.stop_loss : marketPrice >= prior.stop_loss)) {
      status = "INVALIDATED";
    } else if (candidate?.status === "INVALIDATED") status = "INVALIDATED";
    else if (candidateKey === prior.setup_key &&
        ["ACTIVE", "PENDING", "BLOCKED_BY_RISK"].includes(candidate?.status)) status = candidate.status;
    else if (candidate?.status === "PENDING" && prior.status === "ACTIVE") status = "PENDING";
    if (status !== prior.status || quoteIsFresh || marketPrice != null) {
      await env.DB.prepare(
        `UPDATE recommendations SET status = ?, updated_at = ?,
           latest_market_price = COALESCE(?, latest_market_price),
           invalidated_at = CASE WHEN ? = 'INVALIDATED' THEN COALESCE(invalidated_at, ?) ELSE invalidated_at END,
           expired_at = CASE WHEN ? = 'EXPIRED' THEN COALESCE(expired_at, ?) ELSE expired_at END
         WHERE id = ? AND user_id = ?`
      ).bind(status, timestamp, marketPrice, status, timestamp, status, timestamp, prior.id, userId).run();
    }
  }

  const candidate = candidates
    .filter((item) => ["ACTIVE", "PENDING", "BLOCKED_BY_RISK"].includes(item.status))
    .sort((a, b) => (b.rankScore ?? b.score ?? 0) - (a.rankScore ?? a.score ?? 0))[0];
  if (!candidate) return;
  const generatedAt = Date.parse(analysis.generatedAt);
  const validUntil = Date.parse(candidate.expiresAt);
  const setupKey = recommendationSetupKey(candidate);
  if (!Number.isFinite(generatedAt) || generatedAt > now ||
      !Number.isFinite(validUntil) || validUntil <= generatedAt || !setupKey) return;

  const previous = await env.DB.prepare(
    `SELECT id FROM recommendations
     WHERE user_id = ? AND setup_key = ? AND status IN ('ACTIVE', 'PENDING', 'BLOCKED_BY_RISK')
     ORDER BY created_at DESC, id DESC LIMIT 1`
  ).bind(userId, setupKey).first();
  const snapshot = {
    generatedAt: new Date(generatedAt).toISOString(),
    source,
    quote: quote ?? null,
    bias: analysis.bias ?? "Unavailable",
    biasScore: analysis.biasScore ?? null,
    biasCoveragePercent: analysis.biasCoveragePercent ?? 0,
    biasExplanation: analysis.biasExplanation ?? "Unavailable",
    trends: analysis.trends ?? {},
    structure: analysis.structure ?? {},
    multiTimeframe: analysis.multiTimeframe ?? {},
    indicators: analysis.indicators ?? {},
    levels: analysis.levels ?? {},
    dataReliability: analysis.dataReliability ?? {},
    analysisReasons: analysis.reasons ?? [],
    selectedOpportunity: {
      direction: candidate.direction,
      status: candidate.status,
      score: candidate.score ?? 0,
      rankScore: candidate.rankScore ?? candidate.score ?? 0,
      confidence: candidate.confidence ?? null,
      factors: candidate.factors ?? [],
      reasons: candidate.reasons ?? [],
      requiredConfirmation: candidate.requiredConfirmation ?? "Unavailable",
      invalidation: candidate.invalidation ?? "Unavailable",
      expiresAt: candidate.expiresAt,
      entryZone: candidate.entryZone,
      stopLoss: candidate.stopLoss,
      takeProfits: candidate.takeProfits ?? [],
      riskReward: candidate.riskReward ?? null,
    },
    otherCandidates: candidates.filter((item) => item.direction !== candidate.direction).map((item) => ({
      direction: item.direction,
      status: item.status,
      score: item.score ?? 0,
      rankScore: item.rankScore ?? item.score ?? 0,
      reasons: item.reasons ?? [],
    })),
  };
  const entryPrice = (candidate.entryZone.low + candidate.entryZone.high) / 2;
  const generationPrice = marketPrice ?? (Number.isFinite(analysis.price) ? analysis.price : null);
  const confidence = Number.isFinite(candidate.confidence)
    ? Math.max(0, Math.min(100, Math.round(candidate.confidence)))
    : Math.max(0, Math.min(100, Math.round(candidate.score ?? 0)));
  if (previous) {
    await env.DB.prepare(
      `UPDATE recommendations SET status = ?, updated_at = ?,
         latest_market_price = COALESCE(?, latest_market_price)
       WHERE id = ? AND user_id = ?`
    ).bind(candidate.status, timestamp, marketPrice, previous.id, userId).run();
    return;
  }
  await env.DB.prepare(
    `INSERT INTO recommendations (
       user_id, instrument, direction, status, setup_key, created_at, updated_at, valid_until,
       confidence, entry_price, entry_low, entry_high, stop_loss,
       take_profit_1, take_profit_2, take_profit_3, risk_reward,
       market_price_at_generation, latest_market_price, snapshot_json
     ) VALUES (?, 'GBP/USD', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    userId, candidate.direction, candidate.status, setupKey,
    new Date(generatedAt).toISOString(), timestamp, new Date(validUntil).toISOString(),
    confidence, entryPrice, candidate.entryZone.low, candidate.entryZone.high,
    candidate.stopLoss, candidate.takeProfits?.[0] ?? null, candidate.takeProfits?.[1] ?? null,
    candidate.takeProfits?.[2] ?? null, candidate.riskReward ?? null,
    generationPrice, marketPrice, JSON.stringify(snapshot),
  ).run();
}

async function handleRecommendations(request, env, user) {
  if (request.method !== "GET") return error("Method not allowed.", 405);
  const table = await env.DB.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).bind("recommendations").first();
  if (!table) return error(recommendationMigrationRequired(), 503);
  const now = new Date().toISOString();
  await env.DB.prepare(
    `UPDATE recommendations SET status = 'EXPIRED', updated_at = ?, expired_at = COALESCE(expired_at, ?)
     WHERE user_id = ? AND status IN ('ACTIVE', 'PENDING', 'BLOCKED_BY_RISK') AND valid_until <= ?`
  ).bind(now, now, user.id, now).run();
  const rows = await env.DB.prepare(
    `SELECT id, instrument, direction, status, created_at, updated_at, valid_until,
       invalidated_at, expired_at, confidence, entry_price, entry_low, entry_high,
       stop_loss, take_profit_1, take_profit_2, take_profit_3, risk_reward,
       market_price_at_generation, latest_market_price, snapshot_json
     FROM recommendations WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 100`
  ).bind(user.id).all();
  const latestRow = selectLatestRecommendation(rows.results);
  const history = rows.results.map(publicRecommendation);
  const latestValid = history.find((item) =>
    ["ACTIVE", "PENDING", "BLOCKED_BY_RISK"].includes(item.status) &&
    Date.parse(item.validUntil) > Date.parse(now)
  ) ?? null;
  return json({
    latest: latestRow ? publicRecommendation(latestRow) : null,
    latestValid: latestValid?.id === latestRow?.id ? null : latestValid,
    history,
  });
}

export function reconcileScheduledSetups(analysis, previous, quote, now) {
  const priorOpportunities = new Map(
    (previous?.opportunities ?? []).filter((item) => ["ACTIVE", "PENDING"].includes(item.status))
      .map((item) => [item.direction, item]),
  );
  analysis.opportunities = (analysis.opportunities ?? []).map((opportunity) => {
    const expiresAt = Date.parse(opportunity.expiresAt);
    if (Number.isFinite(expiresAt) && expiresAt <= now) {
      return opportunity.status === "EXPIRED"
        ? { ...opportunity, rankScore: 0 }
        : {
          ...opportunity,
          status: "EXPIRED",
          rankScore: 0,
          reasons: [...(opportunity.reasons ?? []), "Setup expired at 22:00 SAST."],
        };
    }
    const prior = priorOpportunities.get(opportunity.direction);
    if (!prior) return opportunity;
    const expired = prior.expiresAt && Date.parse(prior.expiresAt) <= now;
    const price = quote?.price;
    const stopped = Number.isFinite(price) && Number.isFinite(prior.stopLoss) &&
      (prior.direction === "BUY" ? price <= prior.stopLoss : price >= prior.stopLoss);
    if (!expired && !stopped && opportunity.status !== "INVALIDATED") return opportunity;
    const status = expired ? "EXPIRED" : "INVALIDATED";
    return {
      ...prior,
      status,
      technicalStatus: expired ? prior.technicalStatus : "INVALIDATED",
      rankScore: 0,
      ...(expired ? { expiredAt: new Date(now).toISOString() } : { invalidatedAt: new Date(now).toISOString() }),
      reasons: [
        ...(prior.reasons ?? []),
        expired ? "Setup expired at 22:00 SAST." :
          stopped ? "Price crossed the setup stop-loss invalidation level." :
            "Current market evidence no longer supports this setup.",
      ],
    };
  });
  const active = analysis.opportunities.find((opportunity) => opportunity.status === "ACTIVE");
  analysis.recommendation = active?.direction ?? "NO TRADE";
  analysis.entryZone = active?.entryZone ?? null;
  analysis.stopLoss = active?.stopLoss ?? null;
  analysis.takeProfits = active?.takeProfits ?? [];
  analysis.takeProfit = active?.takeProfits?.[1] ?? null;
  analysis.riskReward = active?.riskReward ?? null;
  return analysis;
}

export async function scheduledMarketAnalysis(env, now = Date.now()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Africa/Johannesburg",
    weekday: "short",
  }).formatToParts(new Date(now));
  const weekday = parts.find((part) => part.type === "weekday")?.value;
  if (!["Mon", "Tue", "Wed", "Thu", "Fri"].includes(weekday) || !newYorkMarketOpen(now)) return;
  const lockToken = crypto.randomUUID();
  const lock = await env.DB.prepare(
    `INSERT INTO market_cache (cache_key, payload_json, fetched_at) VALUES ('scheduled:market-analysis', ?, ?)
     ON CONFLICT(cache_key) DO UPDATE SET payload_json = excluded.payload_json, fetched_at = excluded.fetched_at
     WHERE market_cache.fetched_at <= ?`
  ).bind(lockToken, now + 20 * 60_000, now).run();
  const lockChanges = Number(lock.meta?.changes ?? lock.changes);
  if (lockChanges === 0) return;
  try {
    const response = await handleMarket(env);
    if (!response.ok) throw new Error(`Scheduled market refresh returned HTTP ${response.status}.`);
    const market = await response.json();
    const accounts = await env.DB.prepare("SELECT id, username FROM users").all();
    const day = southAfricaDate(new Date(now));
    for (const candidate of accounts.results) {
      try {
        const account = await resolveUserAccess(env, candidate);
        if (!account?.entitled) continue;
        const previousRow = await env.DB.prepare(
          "SELECT report_json FROM reports WHERE user_id = ? AND trading_day = ?"
        ).bind(account.id, day).first();
        const previous = previousRow ? JSON.parse(previousRow.report_json) : null;
        const report = reconcileScheduledSetups(
          structuredClone(market.analysis),
          previous,
          market.quote,
          now,
        );
        const settings = await getSettings(account.id, env);
        await sizeOpportunitiesForUser(report, env, account.id, settings, market.quote, now);
        await persistRecommendation(env, account.id, report, market.quote, market.source, now);
        const savedAt = new Date(now).toISOString();
        await env.DB.prepare(
          "INSERT INTO reports (user_id, trading_day, report_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, trading_day) DO UPDATE SET report_json = excluded.report_json, updated_at = excluded.updated_at"
        ).bind(account.id, day, JSON.stringify({
          ...report,
          quote: market.quote,
          source: market.source,
          fetchedAt: market.fetchedAt,
          providerFreshness: market.freshness,
          providerSources: market.providerSources,
          scheduled: true,
          riskSettings: {
            balanceZar: Number(settings.balanceZar),
            riskPercent: Number(settings.riskPercent),
            maxDailyLossPercent: Number(settings.maxDailyLossPercent),
            maxTradesPerDay: Number(settings.maxTradesPerDay),
          },
        }), savedAt, savedAt).run();
      } catch (cause) {
        logServerError(`scheduled analysis report user ${candidate.id}`, cause);
      }
    }
  } finally {
    await env.DB.prepare(
      "UPDATE market_cache SET fetched_at = 0 WHERE cache_key = 'scheduled:market-analysis' AND payload_json = ?"
    ).bind(lockToken).run();
  }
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

function adminAuditStatement(env, user, action, subjectId = null, details = {}) {
  return env.DB.prepare(
    "INSERT INTO admin_audit_log (actor_user_id, action, subject_user_id, details_json, created_at) VALUES (?, ?, ?, ?, ?)"
  ).bind(user.id, action, subjectId, JSON.stringify(details), new Date().toISOString());
}

function serializePlan(plan) {
  return {
    planKey: plan.plan_key,
    name: plan.name,
    description: plan.description,
    intervalMonths: plan.interval_months,
    currency: plan.currency,
    amountMinor: plan.amount_minor,
    features: JSON.parse(plan.features_json),
    enabled: Boolean(plan.enabled),
    version: plan.version,
    checkoutEnabled: Boolean(plan.checkoutEnabled),
  };
}

async function publicPlans(env) {
  const rows = await env.DB.prepare(
    "SELECT plan_key, name, description, interval_months, currency, amount_minor, features_json, enabled, version FROM plans WHERE enabled = 1 ORDER BY interval_months, plan_key"
  ).all();
  const checkoutEnabled = billingProviderConfigured(env) && await checkoutIsOpen(env);
  return rows.results.filter((plan) => {
    const expected = PUBLISHED_PLANS[plan.plan_key];
    return expected && plan.amount_minor === expected.amountMinor &&
      plan.interval_months === expected.intervalMonths && plan.currency === "ZAR";
  }).map((plan) => serializePlan({
    ...plan,
    checkoutEnabled: checkoutEnabled && Boolean(providerPlanCode(plan.plan_key, env)),
  }));
}

async function adminPlans(env) {
  const rows = await env.DB.prepare(
    "SELECT plan_key, name, description, interval_months, currency, amount_minor, features_json, enabled, version FROM plans ORDER BY interval_months, plan_key"
  ).all();
  return rows.results.map((plan) => serializePlan({ ...plan, checkoutEnabled: false }));
}

function validPlanKey(value) {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_-]{1,39}$/.test(value);
}

function validPlanDetails(body) {
  return isRecord(body) &&
    typeof body.name === "string" && body.name.trim().length > 0 && body.name.trim().length <= 80 &&
    typeof body.description === "string" && body.description.trim().length <= 240 &&
    Number.isInteger(body.intervalMonths) && body.intervalMonths >= 1 && body.intervalMonths <= 36 &&
    (body.amountMinor === null || Number.isSafeInteger(body.amountMinor) && body.amountMinor > 0) &&
    typeof body.enabled === "boolean" &&
    Array.isArray(body.features) && body.features.length <= 20 &&
    body.features.every((feature) => typeof feature === "string" && feature.trim().length > 0 && feature.length <= 120) &&
    (!body.enabled || body.amountMinor !== null);
}

async function publicSiteSettings(env) {
  const rows = await env.DB.prepare(
    "SELECT setting_key, setting_value FROM site_settings WHERE setting_key IN ('business_name', 'support_contact')"
  ).all();
  return Object.fromEntries(rows.results.map((row) => [row.setting_key, row.setting_value]));
}

/*
 * Plan versions are immutable once copied to plan_price_history. Subscriptions
 * also retain their accepted price so a later catalog edit cannot reprice them.
 */
async function recordPlanVersion(env, user, planKey, nextVersion, plan, planStatement) {
  const statements = [];
  if (planStatement) statements.push(planStatement);
  statements.push(
    env.DB.prepare(
      `INSERT INTO plan_price_history
        (plan_key, version, name, description, interval_months, currency, amount_minor, features_json, enabled, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, 'ZAR', ?, ?, ?, ?, ?)`
    ).bind(planKey, nextVersion, plan.name, plan.description, plan.intervalMonths, plan.amountMinor,
      JSON.stringify(plan.features), Number(plan.enabled), user.id, new Date().toISOString()),
    adminAuditStatement(env, user, nextVersion === 1 ? "plan.created" : "plan.updated", null, {
      planKey,
      version: nextVersion,
      amountMinor: plan.amountMinor,
      intervalMonths: plan.intervalMonths,
      enabled: plan.enabled,
    }),
  );
  return env.DB.batch(statements);
}

async function adminRoute(request, env, user) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (user.role !== "admin") return error("Administrator access is required.", 403);

  if (path === "/api/admin/summary" && request.method === "GET") {
    const now = new Date().toISOString();
    const monthStart = new Date();
    monthStart.setUTCDate(1);
    monthStart.setUTCHours(0, 0, 0, 0);
    const yearStart = new Date(Date.UTC(new Date().getUTCFullYear(), 0, 1));
    const renewalsCutoff = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    const summary = await env.DB.prepare(
      `SELECT
         (SELECT COUNT(*) FROM users WHERE role = 'customer') AS customers,
         (SELECT COUNT(*) FROM users WHERE role = 'customer' AND status = 'suspended') AS suspended_customers,
         (SELECT COUNT(*) FROM subscriptions s WHERE s.status = 'active' AND s.current_period_end > ?
           AND EXISTS (
             SELECT 1 FROM payment_records p
             WHERE p.subscription_id = s.id AND p.plan_key = s.plan_key
               AND p.amount_minor = s.accepted_amount_minor AND p.currency = s.accepted_currency
               AND p.period_start = s.current_period_start AND p.period_end = s.current_period_end
               AND p.status IN ('successful', 'partially_refunded') AND p.verified_at IS NOT NULL
           )) AS active_subscriptions,
         (SELECT COUNT(*) FROM subscriptions WHERE status = 'pending_payment') AS pending_subscriptions,
         (SELECT COUNT(*) FROM subscriptions WHERE status = 'expired' OR (status = 'active' AND current_period_end <= ?)) AS expired_subscriptions,
         (SELECT COUNT(*) FROM subscriptions WHERE status = 'cancelled') AS cancelled_subscriptions,
         (SELECT COUNT(*) FROM payment_records WHERE status = 'pending') AS pending_payments,
         (SELECT COUNT(*) FROM webhook_events WHERE result = 'failed') AS failed_webhooks,
         (SELECT COALESCE(SUM(CASE WHEN status = 'partially_refunded' THEN amount_minor - COALESCE(refund_amount_minor, 0) ELSE amount_minor END), 0) FROM payment_records WHERE status IN ('successful', 'partially_refunded') AND verified_at >= ? AND verified_at <= ?) AS revenue_month_minor,
         (SELECT COALESCE(SUM(CASE WHEN status = 'partially_refunded' THEN amount_minor - COALESCE(refund_amount_minor, 0) ELSE amount_minor END), 0) FROM payment_records WHERE status IN ('successful', 'partially_refunded') AND verified_at >= ? AND verified_at <= ?) AS revenue_year_minor,
         (SELECT COALESCE(SUM(COALESCE(refund_amount_minor, amount_minor)), 0) FROM payment_records WHERE status IN ('refunded', 'partially_refunded') AND refunded_at >= ? AND refunded_at <= ?) AS refunds_month_minor,
         (SELECT COUNT(*) FROM payment_records WHERE status = 'failed') AS failed_payments,
         (SELECT COUNT(*) FROM subscriptions s WHERE s.status = 'active' AND s.cancel_at_period_end = 0
           AND s.current_period_end > ? AND s.current_period_end <= ?
           AND EXISTS (
             SELECT 1 FROM payment_records p
             WHERE p.subscription_id = s.id AND p.plan_key = s.plan_key
               AND p.amount_minor = s.accepted_amount_minor AND p.currency = s.accepted_currency
               AND p.period_start = s.current_period_start AND p.period_end = s.current_period_end
               AND p.status IN ('successful', 'partially_refunded') AND p.verified_at IS NOT NULL
           )) AS upcoming_renewals`
    ).bind(now, now, monthStart.toISOString(), now, yearStart.toISOString(), now,
      monthStart.toISOString(), now, now, renewalsCutoff).first();
    return json(summary);
  }

  if (path === "/api/admin/customers" && request.method === "GET") {
    const search = (url.searchParams.get("q") ?? "").trim().slice(0, 100);
    const status = url.searchParams.get("status");
    const rows = await env.DB.prepare(
      `SELECT u.id, u.username, u.email, u.status, u.created_at AS createdAt,
         (SELECT s.plan_key FROM subscriptions s WHERE s.user_id = u.id ORDER BY s.created_at DESC LIMIT 1) AS planKey,
         (SELECT s.status FROM subscriptions s WHERE s.user_id = u.id ORDER BY s.created_at DESC LIMIT 1) AS subscriptionStatus,
         (SELECT s.current_period_end FROM subscriptions s WHERE s.user_id = u.id ORDER BY s.created_at DESC LIMIT 1) AS periodEnd
       FROM users u
       WHERE u.role = 'customer'
         AND (? = '' OR u.username LIKE '%' || ? || '%' OR u.email LIKE '%' || ? || '%')
         AND (? IS NULL OR u.status = ?)
       ORDER BY u.id DESC LIMIT 200`
    ).bind(search, search, search, status, status).all();
    return json(rows.results);
  }

  if (path === "/api/admin/subscriptions" && request.method === "GET") {
    const rows = await env.DB.prepare(
      `SELECT s.id, s.user_id AS userId, u.username, u.email, s.plan_key AS planKey,
         s.status, s.current_period_start AS periodStart, s.current_period_end AS periodEnd,
         s.cancel_at_period_end AS cancelAtPeriodEnd, s.cancelled_at AS cancelledAt, s.created_at AS createdAt
       FROM subscriptions s LEFT JOIN users u ON u.id = s.user_id
       ORDER BY s.created_at DESC LIMIT 250`
    ).all();
    return json(rows.results);
  }

  if (path === "/api/admin/payments" && request.method === "GET") {
    const rows = await env.DB.prepare(
      `SELECT id, customer_email AS email, provider_reference AS reference, plan_key AS planKey,
         amount_minor AS amountMinor, currency, status, refund_amount_minor AS refundAmountMinor,
         receipt_url AS receiptUrl, created_at AS createdAt, verified_at AS verifiedAt
       FROM payment_records ORDER BY created_at DESC LIMIT 250`
    ).all();
    return json(rows.results);
  }

  if (path === "/api/admin/webhooks" && request.method === "GET") {
    const rows = await env.DB.prepare(
      "SELECT event_key AS eventKey, event_type AS eventType, provider_reference AS reference, result, created_at AS createdAt FROM webhook_events ORDER BY created_at DESC LIMIT 100"
    ).all();
    return json(rows.results);
  }

  if (path === "/api/admin/audit" && request.method === "GET") {
    const rows = await env.DB.prepare(
      "SELECT a.id, u.username AS actor, a.action, a.subject_user_id AS subjectId, a.details_json AS details, a.created_at AS createdAt FROM admin_audit_log a LEFT JOIN users u ON u.id = a.actor_user_id ORDER BY a.created_at DESC LIMIT 100"
    ).all();
    return json(rows.results.map((row) => ({ ...row, details: JSON.parse(row.details) })));
  }

  if (path === "/api/admin/plans" && request.method === "GET") {
    return json(await adminPlans(env));
  }

  if (path === "/api/admin/plans" && request.method === "POST") {
    if (!sameOrigin(request)) return error("Request origin was not accepted.", 403);
    let body;
    try { body = await readJson(request); } catch (cause) { return error(cause.message); }
    if (!isRecord(body) || !validPlanKey(body.planKey) || !validPlanDetails(body)) {
      return error("Enter a valid plan key, name, description, 1–36 month interval, positive ZAR price (or leave unset for a disabled plan), enabled flag, and up to 20 short features.");
    }
    if (body.enabled && !PUBLISHED_PLANS[body.planKey]) {
      return error("Only the configured monthly and annual plans can be published for checkout.", 409);
    }
    const expectedPlan = PUBLISHED_PLANS[body.planKey];
    if (expectedPlan && (body.intervalMonths !== expectedPlan.intervalMonths ||
        body.amountMinor !== expectedPlan.amountMinor)) {
      return error("The monthly and annual prices and billing intervals are fixed at R149.00 monthly and R1,490.00 annually.", 409);
    }
    const now = new Date().toISOString();
    const plan = {
      name: body.name.trim(),
      description: body.description.trim(),
      intervalMonths: body.intervalMonths,
      amountMinor: body.amountMinor,
      enabled: body.enabled,
      features: body.features.map((feature) => feature.trim()),
    };
    try {
      await recordPlanVersion(env, user, body.planKey, 1, plan, env.DB.prepare(
        "INSERT INTO plans (plan_key, name, description, interval_months, currency, amount_minor, features_json, enabled, version, created_at, updated_at) VALUES (?, ?, ?, ?, 'ZAR', ?, ?, ?, 1, ?, ?)"
      ).bind(body.planKey, plan.name, plan.description, plan.intervalMonths, plan.amountMinor,
        JSON.stringify(plan.features), Number(plan.enabled), now, now));
    } catch (cause) {
      if (cause?.message?.includes("UNIQUE constraint failed: plans.plan_key")) {
        return error("A plan with that key already exists.", 409);
      }
      throw cause;
    }
    return json((await adminPlans(env)).find((item) => item.planKey === body.planKey), 201);
  }

  const planMatch = path.match(/^\/api\/admin\/plans\/([a-z0-9][a-z0-9_-]{1,39})$/);
  if (planMatch && request.method === "PUT") {
    if (!sameOrigin(request)) return error("Request origin was not accepted.", 403);
    let body;
    try { body = await readJson(request); } catch (cause) { return error(cause.message); }
    if (!validPlanDetails(body)) {
      return error("Enter a name, description, 1–36 month interval, positive ZAR price (or leave unset for a disabled plan), enabled flag, and up to 20 short features.");
    }
    const planKey = planMatch[1];
    const expectedPlan = PUBLISHED_PLANS[planKey];
    if (body.enabled && !expectedPlan) {
      return error("Only the configured monthly and annual plans can be published for checkout.", 409);
    }
    if (expectedPlan && (body.intervalMonths !== expectedPlan.intervalMonths ||
        body.amountMinor !== expectedPlan.amountMinor)) {
      return error("The monthly and annual prices and billing intervals are fixed at R149.00 monthly and R1,490.00 annually.", 409);
    }
    const current = await env.DB.prepare(
      "SELECT version FROM plans WHERE plan_key = ?"
    ).bind(planKey).first();
    if (!current) return error("Subscription plan was not found.", 404);
    const nextVersion = current.version + 1;
    const now = new Date().toISOString();
    const plan = {
      name: body.name.trim(),
      description: body.description.trim(),
      intervalMonths: body.intervalMonths,
      amountMinor: body.amountMinor,
      enabled: body.enabled,
      features: body.features.map((feature) => feature.trim()),
    };
    const result = await env.DB.batch([
      env.DB.prepare(
        "UPDATE plans SET name = ?, description = ?, interval_months = ?, amount_minor = ?, enabled = ?, features_json = ?, version = ?, updated_at = ? WHERE plan_key = ? AND version = ?"
      ).bind(plan.name, plan.description, plan.intervalMonths, plan.amountMinor, Number(plan.enabled),
        JSON.stringify(plan.features), nextVersion, now, planKey, current.version),
      env.DB.prepare(
        `INSERT INTO plan_price_history
          (plan_key, version, name, description, interval_months, currency, amount_minor, features_json, enabled, created_by, created_at)
         SELECT ?, ?, ?, ?, ?, 'ZAR', ?, ?, ?, ?, ?
         WHERE EXISTS (SELECT 1 FROM plans WHERE plan_key = ? AND version = ?)`
      ).bind(planKey, nextVersion, plan.name, plan.description, plan.intervalMonths, plan.amountMinor,
        JSON.stringify(plan.features), Number(plan.enabled), user.id, now, planKey, nextVersion),
      env.DB.prepare(
        `INSERT INTO admin_audit_log (actor_user_id, action, subject_user_id, details_json, created_at)
         SELECT ?, 'plan.updated', NULL, ?, ?
         WHERE EXISTS (SELECT 1 FROM plans WHERE plan_key = ? AND version = ?)`
      ).bind(user.id, JSON.stringify({
        planKey,
        version: nextVersion,
        amountMinor: plan.amountMinor,
        intervalMonths: plan.intervalMonths,
        enabled: plan.enabled,
      }), now, planKey, nextVersion),
    ]);
    if (result[0]?.meta?.changes === 0) return error("Subscription plan changed during this update. Refresh and try again.", 409);
    return json((await adminPlans(env)).find((item) => item.planKey === planKey));
  }

  if (path === "/api/admin/site-settings" && request.method === "GET") {
    return json(await publicSiteSettings(env));
  }

  if (path === "/api/admin/site-settings" && request.method === "PUT") {
    if (!sameOrigin(request)) return error("Request origin was not accepted.", 403);
    let body;
    try { body = await readJson(request); } catch (cause) { return error(cause.message); }
    const businessName = typeof body?.businessName === "string" ? body.businessName.trim() : null;
    const supportContact = typeof body?.supportContact === "string" ? body.supportContact.trim() : null;
    const validEmail = supportContact && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(supportContact);
    let validUrl = false;
    if (supportContact?.startsWith("https://")) {
      try { validUrl = new URL(supportContact).protocol === "https:"; } catch {}
    }
    if (!isRecord(body) || businessName === null || businessName.length > 120 ||
        supportContact === null || supportContact.length > 200 ||
        supportContact && !validEmail && !validUrl) {
      return error("Enter a business name up to 120 characters and a public support email or HTTPS URL.");
    }
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO site_settings (setting_key, setting_value, updated_at) VALUES ('business_name', ?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at"
      ).bind(businessName, now),
      env.DB.prepare(
        "INSERT INTO site_settings (setting_key, setting_value, updated_at) VALUES ('support_contact', ?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at"
      ).bind(supportContact, now),
      adminAuditStatement(env, user, "site-settings.updated", null, { businessName, supportContactConfigured: Boolean(supportContact) }),
    ]);
    return json({ business_name: businessName, support_contact: supportContact });
  }

  const customerMatch = path.match(/^\/api\/admin\/customers\/(\d+)$/);
  if (customerMatch && request.method === "PATCH") {
    if (!sameOrigin(request)) return error("Request origin was not accepted.", 403);
    let body;
    try { body = await readJson(request); } catch (cause) { return error(cause.message); }
    const id = Number(customerMatch[1]);
    if (!isRecord(body) || !["active", "suspended"].includes(body.status)) {
      return error("Customer status must be active or suspended.");
    }
    const existing = await env.DB.prepare(
      "SELECT id FROM users WHERE id = ? AND role = 'customer'"
    ).bind(id).first();
    if (!existing) return error("Customer not found.", 404);
    const statements = [
      env.DB.prepare("UPDATE users SET status = ? WHERE id = ? AND role = 'customer'").bind(body.status, id),
    ];
    if (body.status === "suspended") {
      statements.push(env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(id));
    }
    statements.push(adminAuditStatement(env, user, `customer.${body.status}`, id));
    await env.DB.batch(statements);
    return json({ id, status: body.status });
  }

  return error("Not found.", 404);
}

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (!path.startsWith("/api/")) return env.ASSETS.fetch(request);

  if (path === "/api/payments/paystack/webhook" && request.method === "POST") {
    return await handlePaystackWebhook(request, env);
  }
  if (path === "/api/billing/confirm" && request.method === "POST") {
    const account = await requestAccount(request, env);
    if (!account) return error("Authentication required.", 401);
    if (account.role !== "customer") return error("A customer account is required.", 403);
    return await confirmCheckout(request, env, account);
  }
  if (path === "/api/billing/status" && request.method === "POST") {
    const account = await requestAccount(request, env);
    if (!account) return error("Authentication required.", 401);
    if (account.role !== "customer") return error("A customer account is required.", 403);
    return await checkoutStatus(request, env, account);
  }
  if (path === "/api/auth/activate" && request.method === "POST") {
    return await activateAccount(request, env);
  }
  if (path === "/api/auth/register" && request.method === "POST") return register(request, env);
  if (path === "/api/auth/setup-status" && request.method === "GET") return setupStatus(env);
  if (path === "/api/auth/setup" && request.method === "POST") return setupAdmin(request, env);
  if (path === "/api/auth/login" && request.method === "POST") return login(request, env);
  if (path === "/api/auth/logout" && request.method === "POST") return logout(request, env);
  if (path === "/api/auth/reset" && request.method === "POST") return resetPassword(request, env);
  if (path === "/api/auth/me" && request.method === "GET") {
    const user = await requestAccount(request, env);
    return user ? json({ user: publicUser(user) }) : error("Authentication required.", 401);
  }
  if (path === "/api/plans" && request.method === "GET") {
    return json(await publicPlans(env));
  }
  if (path === "/api/site-config" && request.method === "GET") {
    return json(await publicSiteSettings(env));
  }
  if (path === "/api/billing" || path === "/api/billing/checkout" ||
      path === "/api/billing/subscription") {
    const account = await requestAccount(request, env);
    if (!account) return error("Authentication required.", 401);
    return await billingRoute(request, env, account);
  }
  if (path === "/api/market" && request.method === "GET") {
    const user = await requireUser(request, env);
    return user ? handleMarket(env, user) : error("Authentication required.", 401);
  }

  const user = await requireUser(request, env);
  if (!user) return error("Authentication required.", 401);
  if (path.startsWith("/api/admin/")) return adminRoute(request, env, user);
  if (path === "/api/settings") return handleSettings(request, env, user);
  if (path === "/api/reports") return handleReports(request, env, user);
  if (path === "/api/recommendations") return handleRecommendations(request, env, user);
  if (path === "/api/trades") return handleTrades(request, env, user);
  if (path === "/api/news") return handleNews(request, env, user);
  return error("Not found.", 404);
}

export default {
  async fetch(request, env) {
    try {
      return secureHeaders(await route(request, env));
    } catch (cause) {
      logServerError(`${request.method} ${new URL(request.url).pathname}`, cause);
      return secureHeaders(error("The request could not be completed. Check Worker logs for details.", 500));
    }
  },
  scheduled(controller, env, context) {
    context.waitUntil(expireSubscriptions(env).catch((cause) => {
      logServerError("scheduled subscription expiry", cause);
    }));
    if (controller.cron === "*/15 * * * *") {
      context.waitUntil(scheduledMarketAnalysis(env).catch((cause) => {
        logServerError("scheduled market analysis", cause);
      }));
    }
  },
};
