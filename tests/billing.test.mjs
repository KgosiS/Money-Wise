import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import worker from "../worker.mjs";
import {
  encryptProviderToken,
  verifyPaystackPlan,
  verifyPaystackSignature,
} from "../billing.mjs";

globalThis.crypto ??= webcrypto;

const secret = "sk_test_local-only";
const envSecrets = {
  PAYSTACK_SECRET_KEY: "sk_test_local-only",
  PAYSTACK_PLAN_MONTHLY: "PLN_monthly",
  PAYSTACK_PLAN_ANNUAL: "PLN_annual",
  PIPWISE_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
};

function createD1(db) {
  const prepare = (sql) => {
    let values = [];
    return {
      sql,
      bind(...params) {
        values = params;
        return this;
      },
      async first() {
        return db.prepare(sql).get(...values) ?? null;
      },
      async all() {
        return { results: db.prepare(sql).all(...values) };
      },
      async run() {
        return db.prepare(sql).run(...values);
      },
      params() {
        return values;
      },
    };
  };
  return {
    prepare,
    async batch(statements) {
      db.exec("BEGIN");
      try {
        const results = statements.map((statement) =>
          db.prepare(statement.sql).run(...statement.params()));
        db.exec("COMMIT");
        return results.map((result) => ({ meta: { changes: Number(result.changes) } }));
      } catch (cause) {
        db.exec("ROLLBACK");
        throw cause;
      }
    },
  };
}

async function migratedDatabase() {
  const db = new DatabaseSync(":memory:");
  db.exec(await readFile(new URL("../schema.sql", import.meta.url), "utf8"));
  db.prepare(
    "INSERT INTO users (username, password_hash, password_salt, created_at) VALUES ('kgosi_fx', 'hash', 'salt', ?)"
  ).run(new Date().toISOString());
  db.exec(await readFile(new URL("../migrations/0001_paid_platform.sql", import.meta.url), "utf8"));
  db.exec(await readFile(new URL("../migrations/0002_paystack_billing.sql", import.meta.url), "utf8"));
  db.exec(await readFile(new URL("../migrations/0003_subscription_lifecycle.sql", import.meta.url), "utf8"));
  db.exec(await readFile(new URL("../migrations/0004_customer_first_checkout.sql", import.meta.url), "utf8"));
  db.exec(await readFile(new URL("../migrations/0005_unverified_email_contact.sql", import.meta.url), "utf8"));
  return db;
}

function addCustomer(db, email) {
  const suffix = randomBytes(6).toString("hex");
  const username = `test-${suffix}`;
  const user = db.prepare(
    `INSERT INTO users (username, email, password_hash, password_salt, created_at)
     VALUES (?, ?, 'test-hash', 'test-salt', ?) RETURNING id`
  ).get(username, email, new Date().toISOString());
  const token = randomBytes(32).toString("base64url");
  const tokenHash = createHash("sha256").update(token).digest("base64");
  db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
    .run(tokenHash, user.id, Date.now() + 60_000);
  return { id: user.id, username, email, token, cookie: `pipwise_session=${token}` };
}

async function addActiveCustomerSubscription(db, encryptedToken = null) {
  const now = new Date();
  const nowIso = now.toISOString();
  const periodStart = new Date(now.getTime() - 30 * 24 * 60 * 60_000).toISOString();
  const periodEnd = new Date(now.getTime() + 30 * 24 * 60 * 60_000).toISOString();
  const userId = Number(db.prepare(
    `INSERT INTO users (username, password_hash, password_salt, created_at, email)
     VALUES ('billing-customer', 'hash', 'salt', ?, 'customer@example.test')`
  ).run(nowIso).lastInsertRowid);
  const subscriptionId = "active-subscription";
  db.prepare(
    `INSERT INTO subscriptions
      (id, user_id, plan_key, plan_version, accepted_plan_name, accepted_interval_months,
       accepted_amount_minor, accepted_currency, price_accepted_at, terms_version, terms_accepted_at,
       risk_disclosure_version, risk_disclosure_accepted_at, provider, status, created_at, updated_at,
       provider_plan_code, provider_customer_code, provider_subscription_code, provider_subscription_token)
     VALUES (?, ?, 'monthly', 1, 'Monthly', 1, 14900, 'ZAR', ?, 'terms-v1', ?,
       'risk-v1', ?, 'paystack', 'pending_payment', ?, ?, 'PLN_monthly', 'CUS_test',
       'SUB_test', ?)`
  ).run(subscriptionId, userId, nowIso, nowIso, nowIso, nowIso, nowIso, encryptedToken);
  db.prepare(
    `INSERT INTO payment_records
      (id, provider, provider_reference, customer_email, plan_key, amount_minor, currency,
       status, user_id, subscription_id, period_start, period_end, created_at, verified_at)
     VALUES ('verified-initial-payment', 'paystack', 'initial-reference', 'customer@example.test',
       'monthly', 14900, 'ZAR', 'successful', ?, ?, ?, ?, ?, ?)`
  ).run(userId, subscriptionId, periodStart, periodEnd, nowIso, nowIso);
  db.prepare(
    `UPDATE subscriptions SET status = 'active', current_period_start = ?, current_period_end = ?
     WHERE id = ?`
  ).run(periodStart, periodEnd, subscriptionId);
  return { userId, subscriptionId, periodStart, periodEnd };
}

function sign(raw) {
  return createHmac("sha512", secret).update(raw).digest("hex");
}

test("Paystack webhook signatures use the exact raw body and reject altered payloads", async () => {
  const raw = '{"event":"charge.success","data":{"reference":"test"}}';
  assert.equal(await verifyPaystackSignature(raw, sign(raw), secret), true);
  assert.equal(await verifyPaystackSignature(`${raw} `, sign(raw), secret), false);
  assert.equal(await verifyPaystackSignature(raw, "invalid", secret), false);
});

test("Paystack plans must match the server price, currency, and interval", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (url) => {
    assert.match(String(url), /\/plan\/PLN_monthly$/);
    return Response.json({
      status: true,
      data: { plan_code: "PLN_monthly", amount: 14900, currency: "ZAR", interval: "monthly" },
    });
  };
  await verifyPaystackPlan("PLN_monthly", { amountMinor: 14900, intervalMonths: 1 }, envSecrets);
  await assert.rejects(
    verifyPaystackPlan("PLN_monthly", { amountMinor: 15000, intervalMonths: 1 }, envSecrets),
    /does not match/,
  );
});

test("Paystack failures include safe endpoint diagnostics without exposing credentials", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => Response.json({
    status: false,
    message: "Invalid key",
  }, { status: 401 });
  await assert.rejects(
    verifyPaystackPlan("PLN_monthly", { amountMinor: 14900, intervalMonths: 1 }, envSecrets),
    (cause) => {
      assert.match(cause.message, /Paystack plan lookup failed \(HTTP 401\): Invalid key/);
      assert.doesNotMatch(cause.message, new RegExp(envSecrets.PAYSTACK_SECRET_KEY));
      return true;
    },
  );
});

test("customer registration hashes the password, creates a session, and keeps email explicitly unverified", async (t) => {
  const db = await migratedDatabase();
  t.after(() => db.close());
  const env = { DB: createD1(db) };
  const registerRequest = () => worker.fetch(new Request("https://pipwise.example/api/auth/register", {
    method: "POST",
    headers: { origin: "https://pipwise.example", "content-type": "application/json" },
    body: JSON.stringify({
      email: "  Customer@Example.test ",
      password: "A-Long-Local-Test-Password-123",
    }),
  }), env);

  const response = await registerRequest();
  assert.equal(response.status, 201);
  const { user } = await response.json();
  assert.equal(user.email, "customer@example.test");
  assert.equal(user.role, "customer");
  assert.equal(user.entitled, false);
  assert.equal(user.emailVerified, false);
  const cookie = response.headers.get("set-cookie");
  assert.match(cookie, /HttpOnly; Secure; SameSite=Strict/);
  const token = cookie.match(/pipwise_session=([^;]+)/)[1];
  assert.ok(token);
  assert.equal(JSON.stringify(user).includes(token), false);

  const stored = db.prepare(
    "SELECT email, password_hash, password_salt, email_verified_at FROM users WHERE id = ?"
  ).get(user.id);
  assert.equal(stored.email, "customer@example.test");
  assert.notEqual(stored.password_hash, "A-Long-Local-Test-Password-123");
  assert.equal(Buffer.from(stored.password_hash, "base64").length, 32);
  assert.equal(stored.email_verified_at, null);
  assert.equal(db.prepare("SELECT token_hash FROM sessions WHERE user_id = ?").get(user.id).token_hash,
    createHash("sha256").update(decodeURIComponent(token)).digest("base64"));

  const me = await worker.fetch(new Request("https://pipwise.example/api/auth/me", {
    headers: { cookie: `pipwise_session=${token}` },
  }), env);
  assert.equal(me.status, 200);
  assert.equal((await me.json()).user.emailVerified, false);
  const secondRegistration = await registerRequest();
  assert.equal(secondRegistration.status, 201);
  assert.notEqual((await secondRegistration.json()).user.username, user.username);

  const emailLogin = await worker.fetch(new Request("https://pipwise.example/api/auth/login", {
    method: "POST",
    headers: { origin: "https://pipwise.example", "content-type": "application/json" },
    body: JSON.stringify({ username: "customer@example.test", password: "A-Long-Local-Test-Password-123" }),
  }), env);
  assert.equal(emailLogin.status, 401);

  const login = await worker.fetch(new Request("https://pipwise.example/api/auth/login", {
    method: "POST",
    headers: { origin: "https://pipwise.example", "content-type": "application/json" },
    body: JSON.stringify({ username: user.username.toUpperCase(), password: "A-Long-Local-Test-Password-123" }),
  }), env);
  assert.equal(login.status, 200);
  assert.equal((await login.json()).user.emailVerified, false);
  assert.match(login.headers.get("set-cookie"), /HttpOnly; Secure; SameSite=Strict/);
});

test("login rate limits follow the account across IPs while valid credentials remain usable", async (t) => {
  const db = await migratedDatabase();
  t.after(() => db.close());
  const env = { DB: createD1(db) };
  const registration = await worker.fetch(new Request("https://pipwise.example/api/auth/register", {
    method: "POST",
    headers: { origin: "https://pipwise.example", "content-type": "application/json" },
    body: JSON.stringify({
      email: "login-limit@example.test",
      password: "A-Long-Local-Test-Password-123",
    }),
  }), env);
  const { user } = await registration.json();
  const login = (identifier, password, ip) => worker.fetch(new Request("https://pipwise.example/api/auth/login", {
    method: "POST",
    headers: {
      origin: "https://pipwise.example",
      "content-type": "application/json",
      "cf-connecting-ip": ip,
    },
    body: JSON.stringify({ username: identifier, password }),
  }), env);

  for (let attempt = 1; attempt <= 6; attempt += 1) {
    assert.equal((await login(user.username, "Wrong-Local-Password-123", `198.51.100.${attempt}`)).status, 401);
  }
  assert.equal((await login(user.username, "Wrong-Local-Password-123", "198.51.100.20")).status, 429);
  assert.equal((await login(user.username, "A-Long-Local-Test-Password-123", "198.51.100.21")).status, 200);
});

test("login rate limits apply across varying identifiers from one IP", async (t) => {
  const db = await migratedDatabase();
  t.after(() => db.close());
  const env = { DB: createD1(db) };
  const login = (identifier) => worker.fetch(new Request("https://pipwise.example/api/auth/login", {
    method: "POST",
    headers: {
      origin: "https://pipwise.example",
      "content-type": "application/json",
      "cf-connecting-ip": "203.0.113.50",
    },
    body: JSON.stringify({ username: identifier, password: "Wrong-Local-Password-123" }),
  }), env);

  for (let attempt = 1; attempt <= 6; attempt += 1) {
    assert.equal((await login(`guess-${attempt}`)).status, 401);
  }
  assert.equal((await login("another-guess")).status, 429);
});

test("authenticated customers cannot write shared market candle history", async (t) => {
  const db = await migratedDatabase();
  t.after(() => db.close());
  const { userId } = await addActiveCustomerSubscription(db);
  const token = randomBytes(32).toString("base64url");
  db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
    .run(createHash("sha256").update(token).digest("base64"), userId, Date.now() + 60_000);
  const response = await worker.fetch(new Request("https://pipwise.example/api/market/candles", {
    method: "POST",
    headers: {
      origin: "https://pipwise.example",
      cookie: `pipwise_session=${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      symbol: "GBPUSD",
      interval: "15m",
      candle: {
        datetime: "2026-12-11T12:00:00Z",
        open: 1.25,
        high: 1.26,
        low: 1.24,
        close: 1.255,
      },
    }),
  }), { DB: createD1(db) });

  assert.equal(response.status, 404);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM market_candles").get().count, 0);
});

test("multiple accounts may use an unverified billing email without changing existing records", async () => {
  const db = await migratedDatabase();
  try {
    const original = db.prepare(
      "INSERT INTO users (username, email, password_hash, password_salt, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id"
    ).get("existing-email-owner", "shared@example.test", "existing-hash", "existing-salt", "2026-01-01");
    const migrationData = { ...db.prepare("SELECT * FROM users WHERE id = ?").get(original.id) };

    db.prepare(
      "INSERT INTO users (username, email, password_hash, password_salt, created_at) VALUES (?, ?, ?, ?, ?)"
    ).run("second-email-contact", "shared@example.test", "another-hash", "another-salt", "2026-12-11");

    assert.deepEqual({ ...db.prepare("SELECT * FROM users WHERE id = ?").get(original.id) }, migrationData);
    assert.equal(
      db.prepare("SELECT COUNT(*) AS count FROM users WHERE lower(email) = lower(?)").get("shared@example.test").count,
      2,
    );
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE name = 'idx_users_email_unique'").get().count, 0);
  } finally {
    db.close();
  }
});

test("operator-assisted password recovery stores a new hash and revokes existing sessions", async (t) => {
  const db = await migratedDatabase();
  t.after(() => db.close());
  const env = { DB: createD1(db), PIPWISE_SETUP_SECRET: "operator-reset-secret" };
  const registration = await worker.fetch(new Request("https://pipwise.example/api/auth/register", {
    method: "POST",
    headers: { origin: "https://pipwise.example", "content-type": "application/json" },
    body: JSON.stringify({
      email: "recovery@example.test",
      password: "A-Long-Local-Test-Password-123",
    }),
  }), env);
  const registered = (await registration.json()).user;
  const sessionCookieValue = registration.headers.get("set-cookie").split(";")[0];
  const originalHash = db.prepare("SELECT password_hash FROM users WHERE id = ?").get(registered.id).password_hash;
  const reset = await worker.fetch(new Request("https://pipwise.example/api/auth/reset", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-admin-secret": "operator-reset-secret",
    },
    body: JSON.stringify({
      username: registered.username,
      password: "A-Different-Local-Test-Password-456",
    }),
  }), env);
  assert.equal(reset.status, 200);
  assert.notEqual(db.prepare("SELECT password_hash FROM users WHERE id = ?").get(registered.id).password_hash, originalHash);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sessions WHERE user_id = ?").get(registered.id).count, 0);

  const oldSession = await worker.fetch(new Request("https://pipwise.example/api/auth/me", {
    headers: { cookie: sessionCookieValue },
  }), env);
  assert.equal(oldSession.status, 401);
  const login = await worker.fetch(new Request("https://pipwise.example/api/auth/login", {
    method: "POST",
    headers: { origin: "https://pipwise.example", "content-type": "application/json" },
    body: JSON.stringify({
      username: registered.username,
      password: "A-Different-Local-Test-Password-456",
    }),
  }), env);
  assert.equal(login.status, 200);
  assert.equal((await login.json()).user.emailVerified, false);
});

test("public Paystack plans show checkout enabled without any email provider configuration", async (t) => {
  const db = await migratedDatabase();
  t.after(() => db.close());
  const response = await worker.fetch(new Request("https://pipwise.example/api/plans"), {
    DB: createD1(db),
    ...envSecrets,
    PIPWISE_CHECKOUT_ENABLED: "true",
  });
  assert.equal(response.status, 200);
  const plans = await response.json();
  assert.deepEqual(plans.map(({ planKey, amountMinor, checkoutEnabled }) => ({
    planKey, amountMinor, checkoutEnabled,
  })), [
    { planKey: "monthly", amountMinor: 14900, checkoutEnabled: true },
    { planKey: "annual", amountMinor: 149000, checkoutEnabled: true },
  ]);
});

test("checkout requires an authenticated customer and ignores attempts to change the account email", async (t) => {
  const db = await migratedDatabase();
  const account = addCustomer(db, "owner@example.test");
  const originalFetch = globalThis.fetch;
  const initialized = [];
  t.after(() => {
    globalThis.fetch = originalFetch;
    db.close();
  });
  globalThis.fetch = async (url, options = {}) => {
    const parsedUrl = new URL(url);
    if (parsedUrl.pathname === "/plan/PLN_monthly") {
      return Response.json({
        status: true,
        data: { plan_code: "PLN_monthly", amount: 14900, currency: "ZAR", interval: "monthly" },
      });
    }
    initialized.push(JSON.parse(options.body));
    return Response.json({
      status: true,
      data: { authorization_url: "https://checkout.paystack.com/account-bound" },
    });
  };
  const request = (cookie, body) => worker.fetch(new Request("https://pipwise.example/api/billing/checkout", {
    method: "POST",
    headers: {
      origin: "https://pipwise.example",
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  }), { DB: createD1(db), ...envSecrets, PIPWISE_CHECKOUT_ENABLED: "true" });

  const unauthenticated = await request(null, {
    planKey: "monthly", acceptedTerms: true, acceptedRisk: true,
  });
  assert.equal(unauthenticated.status, 401);
  assert.equal(initialized.length, 0);

  const response = await request(account.cookie, {
    planKey: "monthly",
    email: "attacker@example.test",
    acceptedTerms: true,
    acceptedRisk: true,
  });
  assert.equal(response.status, 201);
  assert.equal(initialized[0].email, account.email);
  assert.equal(db.prepare("SELECT user_id FROM payment_records").get().user_id, account.id);
  assert.equal(db.prepare("SELECT customer_email FROM payment_records").get().customer_email, account.email);
});

test("checkout remains server-disabled unless both the Worker flag and D1 setting are enabled", async (t) => {
  const db = await migratedDatabase();
  db.prepare(
    "UPDATE site_settings SET setting_value = 'false' WHERE setting_key = 'checkout_enabled'"
  ).run();
  const account = addCustomer(db, "customer@example.test");
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  t.after(() => {
    globalThis.fetch = originalFetch;
    db.close();
  });
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error("Checkout must not contact a provider while disabled.");
  };
  const response = await worker.fetch(new Request("https://pipwise.example/api/billing/checkout", {
    method: "POST",
    headers: {
      origin: "https://pipwise.example",
      "content-type": "application/json",
      cookie: account.cookie,
    },
    body: JSON.stringify({
      planKey: "monthly",
      acceptedTerms: true,
      acceptedRisk: true,
    }),
  }), {
    DB: createD1(db),
    ...envSecrets,
    PIPWISE_CHECKOUT_ENABLED: "true",
  });
  assert.equal(response.status, 403);
  assert.equal(fetchCalls, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM subscriptions").get().count, 0);
});

test("checkout rejects a malformed provider-token encryption key before contacting Paystack", async (t) => {
  const db = await migratedDatabase();
  const account = addCustomer(db, "customer@example.test");
  db.prepare(
    "UPDATE site_settings SET setting_value = 'true' WHERE setting_key = 'checkout_enabled'"
  ).run();
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  t.after(() => {
    globalThis.fetch = originalFetch;
    db.close();
  });
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error("Checkout must not contact Paystack with invalid activation-token configuration.");
  };
  const response = await worker.fetch(new Request("https://pipwise.example/api/billing/checkout", {
    method: "POST",
    headers: {
      origin: "https://pipwise.example",
      "content-type": "application/json",
      cookie: account.cookie,
    },
    body: JSON.stringify({
      planKey: "monthly",
      acceptedTerms: true,
      acceptedRisk: true,
    }),
  }), {
    DB: createD1(db),
    ...envSecrets,
    PIPWISE_TOKEN_ENCRYPTION_KEY: "not-a-valid-key",
    PIPWISE_CHECKOUT_ENABLED: "true",
  });
  assert.equal(response.status, 503);
  assert.equal(fetchCalls, 0);
});

test("checkout ignores client-supplied prices and initializes the server-verified Paystack plan", async (t) => {
  const db = await migratedDatabase();
  const account = addCustomer(db, "customer@example.test");
  const now = new Date().toISOString();
  db.prepare(
    "UPDATE site_settings SET setting_value = 'true', updated_at = ? WHERE setting_key = 'checkout_enabled'"
  ).run(now);
  const originalFetch = globalThis.fetch;
  const requestedBodies = [];
  t.after(() => {
    globalThis.fetch = originalFetch;
    db.close();
  });
  globalThis.fetch = async (url, options = {}) => {
    const parsedUrl = new URL(url);
    if (parsedUrl.pathname === "/plan/PLN_monthly") {
      return Response.json({
        status: true,
        data: { plan_code: "PLN_monthly", amount: 14900, currency: "ZAR", interval: "monthly" },
      });
    }
    assert.equal(parsedUrl.pathname, "/transaction/initialize");
    const body = JSON.parse(options.body);
    requestedBodies.push(body);
    return Response.json({
      status: true,
      data: { authorization_url: "https://checkout.paystack.com/test-session" },
    });
  };
  const response = await worker.fetch(new Request("https://pipwise.example/api/billing/checkout", {
    method: "POST",
    headers: {
      origin: "https://pipwise.example",
      "content-type": "application/json",
      cookie: account.cookie,
    },
    body: JSON.stringify({
      planKey: "monthly",
      amountMinor: 1,
      acceptedTerms: true,
      acceptedRisk: true,
    }),
  }), {
    DB: createD1(db),
    ...envSecrets,
    PIPWISE_CHECKOUT_ENABLED: "true",
  });
  assert.equal(response.status, 201);
  assert.equal((await response.json()).checkoutUrl, "https://checkout.paystack.com/test-session");
  assert.equal(requestedBodies.length, 1);
  assert.equal(requestedBodies[0].plan, "PLN_monthly");
  assert.equal(requestedBodies[0].currency, "ZAR");
  assert.equal(requestedBodies[0].amount, undefined);
  assert.equal(db.prepare("SELECT amount_minor FROM payment_records").get().amount_minor, 14900);
  assert.equal(db.prepare("SELECT accepted_amount_minor FROM subscriptions").get().accepted_amount_minor, 14900);
  assert.equal(db.prepare("SELECT user_id FROM payment_records").get().user_id, account.id);
  assert.equal(db.prepare("SELECT user_id FROM subscriptions").get().user_id, account.id);
  assert.equal(requestedBodies[0].email, account.email);
});

test("annual checkout enforces the published price and provider interval", async (t) => {
  const db = await migratedDatabase();
  const account = addCustomer(db, "annual@example.test");
  db.prepare(
    "UPDATE site_settings SET setting_value = 'true' WHERE setting_key = 'checkout_enabled'"
  ).run();
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    db.close();
  });
  globalThis.fetch = async (url, options = {}) => {
    const parsedUrl = new URL(url);
    if (parsedUrl.pathname === "/plan/PLN_annual") {
      return Response.json({
        status: true,
        data: { plan_code: "PLN_annual", amount: 149000, currency: "ZAR", interval: "annually" },
      });
    }
    assert.equal(parsedUrl.pathname, "/transaction/initialize");
    const body = JSON.parse(options.body);
    assert.equal(body.plan, "PLN_annual");
    assert.equal(body.currency, "ZAR");
    return Response.json({
      status: true,
      data: { authorization_url: "https://checkout.paystack.com/annual-session" },
    });
  };
  const response = await worker.fetch(new Request("https://pipwise.example/api/billing/checkout", {
    method: "POST",
    headers: {
      origin: "https://pipwise.example",
      "content-type": "application/json",
      cookie: account.cookie,
    },
    body: JSON.stringify({
      planKey: "annual",
      amountMinor: 1,
      acceptedTerms: true,
      acceptedRisk: true,
    }),
  }), { DB: createD1(db), ...envSecrets, PIPWISE_CHECKOUT_ENABLED: "true" });
  assert.equal(response.status, 201);
  assert.equal(db.prepare("SELECT amount_minor FROM payment_records").get().amount_minor, 149000);
  assert.equal(db.prepare("SELECT accepted_interval_months FROM subscriptions").get().accepted_interval_months, 12);
});

test("checkout rate limiting is per client IP even when email addresses vary", async (t) => {
  const db = await migratedDatabase();
  db.prepare(
    "UPDATE site_settings SET setting_value = 'true' WHERE setting_key = 'checkout_enabled'"
  ).run();
  const originalFetch = globalThis.fetch;
  let providerCalls = 0;
  t.after(() => {
    globalThis.fetch = originalFetch;
    db.close();
  });
  globalThis.fetch = async (url) => {
    providerCalls += 1;
    const parsedUrl = new URL(url);
    if (parsedUrl.pathname === "/plan/PLN_monthly") {
      return Response.json({
        status: true,
        data: { plan_code: "PLN_monthly", amount: 14900, currency: "ZAR", interval: "monthly" },
      });
    }
    return Response.json({
      status: true,
      data: { authorization_url: "https://checkout.paystack.com/rate-limited" },
    });
  };
  const checkout = (index) => worker.fetch(new Request("https://pipwise.example/api/billing/checkout", {
    method: "POST",
    headers: {
      origin: "https://pipwise.example",
      "content-type": "application/json",
      "cf-connecting-ip": "203.0.113.55",
      cookie: accounts[index].cookie,
    },
    body: JSON.stringify({
      planKey: "monthly",
      acceptedTerms: true,
      acceptedRisk: true,
    }),
  }), { DB: createD1(db), ...envSecrets, PIPWISE_CHECKOUT_ENABLED: "true" });
  const accounts = Array.from({ length: 5 }, (_, index) =>
    addCustomer(db, `customer-${index}@example.test`));
  for (let index = 0; index < 4; index += 1) {
    assert.equal((await checkout(index)).status, 201);
  }
  assert.equal((await checkout(4)).status, 429);
  assert.equal(providerCalls, 8);
});

test("stale abandoned checkouts expire and no longer block a new payment attempt", async (t) => {
  const db = await migratedDatabase();
  const account = addCustomer(db, "retry@example.test");
  db.prepare(
    "UPDATE site_settings SET setting_value = 'true' WHERE setting_key = 'checkout_enabled'"
  ).run();
  const old = new Date(Date.now() - 60 * 60_000).toISOString();
  db.prepare(
    `INSERT INTO subscriptions
      (id, user_id, plan_key, plan_version, accepted_plan_name, accepted_interval_months,
       accepted_amount_minor, accepted_currency, price_accepted_at, terms_version, terms_accepted_at,
       risk_disclosure_version, risk_disclosure_accepted_at, provider, status, created_at, updated_at)
     VALUES ('stale-sub', ?, 'monthly', 1, 'Monthly', 1, 14900, 'ZAR', ?, 'terms-v1', ?,
       'risk-v1', ?, 'paystack', 'pending_payment', ?, ?)`
  ).run(account.id, old, old, old, old, old);
  db.prepare(
    `INSERT INTO payment_records
      (id, provider, provider_reference, customer_email, plan_key, amount_minor, currency,
       status, user_id, subscription_id, created_at, checkout_url, checkout_expires_at)
     VALUES ('stale-payment', 'paystack', 'stale-reference', 'retry@example.test', 'monthly',
       14900, 'ZAR', 'pending', ?, 'stale-sub', ?, 'https://checkout.paystack.com/old',
       ?)`
  ).run(account.id, old, old);
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    db.close();
  });
  globalThis.fetch = async (url) => {
    const parsedUrl = new URL(url);
    if (parsedUrl.pathname === "/transaction/verify/stale-reference") {
      return Response.json({ status: true, data: { reference: "stale-reference", status: "abandoned" } });
    }
    if (parsedUrl.pathname === "/plan/PLN_monthly") {
      return Response.json({
        status: true,
        data: { plan_code: "PLN_monthly", amount: 14900, currency: "ZAR", interval: "monthly" },
      });
    }
    assert.equal(parsedUrl.pathname, "/transaction/initialize");
    return Response.json({
      status: true,
      data: { authorization_url: "https://checkout.paystack.com/new-session" },
    });
  };
  const response = await worker.fetch(new Request("https://pipwise.example/api/billing/checkout", {
    method: "POST",
    headers: {
      origin: "https://pipwise.example",
      "content-type": "application/json",
      cookie: account.cookie,
    },
    body: JSON.stringify({
      planKey: "monthly",
      acceptedTerms: true,
      acceptedRisk: true,
    }),
  }), { DB: createD1(db), ...envSecrets, PIPWISE_CHECKOUT_ENABLED: "true" });
  assert.equal(response.status, 201);
  assert.equal(db.prepare("SELECT status FROM payment_records WHERE id = 'stale-payment'").get().status, "failed");
  assert.equal(db.prepare("SELECT status FROM subscriptions WHERE id = 'stale-sub'").get().status, "cancelled");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM payment_records WHERE status = 'pending'").get().count, 1);
});

test("a still-pending checkout resumes its original Paystack URL instead of creating another charge", async (t) => {
  const db = await migratedDatabase();
  const account = addCustomer(db, "resume@example.test");
  db.prepare(
    "UPDATE site_settings SET setting_value = 'true' WHERE setting_key = 'checkout_enabled'"
  ).run();
  const old = new Date(Date.now() - 60 * 60_000).toISOString();
  db.prepare(
    `INSERT INTO subscriptions
      (id, user_id, plan_key, plan_version, accepted_plan_name, accepted_interval_months,
       accepted_amount_minor, accepted_currency, price_accepted_at, terms_version, terms_accepted_at,
       risk_disclosure_version, risk_disclosure_accepted_at, provider, status, created_at, updated_at)
     VALUES ('resume-sub', ?, 'monthly', 1, 'Monthly', 1, 14900, 'ZAR', ?, 'terms-v1', ?,
       'risk-v1', ?, 'paystack', 'pending_payment', ?, ?)`
  ).run(account.id, old, old, old, old, old);
  db.prepare(
    `INSERT INTO payment_records
      (id, provider, provider_reference, customer_email, plan_key, amount_minor, currency,
       status, user_id, subscription_id, created_at, checkout_url, checkout_expires_at)
     VALUES ('resume-payment', 'paystack', 'resume-reference', 'resume@example.test', 'monthly',
       14900, 'ZAR', 'pending', ?, 'resume-sub', ?, 'https://checkout.paystack.com/resume',
       ?)`
  ).run(account.id, old, old);
  const originalFetch = globalThis.fetch;
  let initializeCalls = 0;
  t.after(() => {
    globalThis.fetch = originalFetch;
    db.close();
  });
  globalThis.fetch = async (url) => {
    const parsedUrl = new URL(url);
    if (parsedUrl.pathname === "/plan/PLN_monthly") {
      return Response.json({
        status: true,
        data: { plan_code: "PLN_monthly", amount: 14900, currency: "ZAR", interval: "monthly" },
      });
    }
    if (parsedUrl.pathname === "/transaction/verify/resume-reference") {
      return Response.json({
        status: true,
        data: { reference: "resume-reference", status: "pending" },
      });
    }
    initializeCalls += 1;
    throw new Error("An unresolved Paystack transaction must not create another checkout.");
  };
  const response = await worker.fetch(new Request("https://pipwise.example/api/billing/checkout", {
    method: "POST",
    headers: {
      origin: "https://pipwise.example",
      "content-type": "application/json",
      cookie: account.cookie,
    },
    body: JSON.stringify({
      planKey: "monthly",
      acceptedTerms: true,
      acceptedRisk: true,
    }),
  }), { DB: createD1(db), ...envSecrets, PIPWISE_CHECKOUT_ENABLED: "true" });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).checkoutUrl, "https://checkout.paystack.com/resume");
  assert.equal(initializeCalls, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM subscriptions").get().count, 1);
});

test("verified Paystack payment activates the same account and duplicate webhooks are idempotent", async (t) => {
  const db = await migratedDatabase();
  const originalFetch = globalThis.fetch;
  let reference;
  let subscriptionId;
  let verifyCalls = 0;
  t.after(() => {
    globalThis.fetch = originalFetch;
    db.close();
  });
  globalThis.fetch = async (url, options = {}) => {
    const parsedUrl = new URL(url);
    assert.equal(parsedUrl.hostname, "api.paystack.co");
    if (parsedUrl.pathname === "/plan/PLN_monthly") {
      return Response.json({
        status: true,
        data: { plan_code: "PLN_monthly", amount: 14900, currency: "ZAR", interval: "monthly" },
      });
    }
    if (parsedUrl.pathname === "/transaction/initialize") {
      return Response.json({
        status: true,
        data: { authorization_url: "https://checkout.paystack.com/customer-journey" },
      });
    }
    assert.equal(parsedUrl.pathname, `/transaction/verify/${reference}`);
    verifyCalls += 1;
    return Response.json({
      status: true,
      data: {
        reference,
        status: "success",
        amount: 14900,
        currency: "ZAR",
        plan: "PLN_monthly",
        customer: { email: "customer@example.test", customer_code: "CUS_test" },
        subscription: { subscription_code: "SUB_test", email_token: "provider-token" },
      },
    });
  };

  const registration = await worker.fetch(new Request("https://pipwise.example/api/auth/register", {
    method: "POST",
    headers: { origin: "https://pipwise.example", "content-type": "application/json" },
    body: JSON.stringify({
      email: "customer@example.test",
      password: "A-Long-Local-Test-Password-123",
    }),
  }), { DB: createD1(db) });
  assert.equal(registration.status, 201);
  const registeredUser = (await registration.json()).user;
  assert.equal(registeredUser.emailVerified, false);
  const account = {
    id: registeredUser.id,
    email: registeredUser.email,
    cookie: registration.headers.get("set-cookie").split(";")[0],
  };
  const checkoutResponse = await worker.fetch(new Request("https://pipwise.example/api/billing/checkout", {
    method: "POST",
    headers: {
      origin: "https://pipwise.example",
      "content-type": "application/json",
      cookie: account.cookie,
    },
    body: JSON.stringify({
      planKey: "monthly",
      acceptedTerms: true,
      acceptedRisk: true,
    }),
  }), { DB: createD1(db), ...envSecrets, PIPWISE_CHECKOUT_ENABLED: "true" });
  assert.equal(checkoutResponse.status, 201);
  const checkout = await checkoutResponse.json();
  reference = checkout.reference;
  subscriptionId = db.prepare(
    "SELECT subscription_id FROM payment_records WHERE provider_reference = ?"
  ).get(reference).subscription_id;

  const payload = JSON.stringify({ event: "charge.success", data: { reference, id: 123 } });
  const webhook = () => worker.fetch(new Request("https://pipwise.example/api/payments/paystack/webhook", {
    method: "POST",
    headers: { "x-paystack-signature": sign(payload) },
    body: payload,
  }), { DB: createD1(db), ...envSecrets });

  const response = await webhook();
  assert.equal(response.status, 200);
  assert.equal(db.prepare("SELECT status FROM subscriptions WHERE id = ?").get(subscriptionId).status, "active");
  assert.equal(db.prepare("SELECT status FROM payment_records WHERE provider_reference = ?").get(reference).status, "successful");
  assert.equal(db.prepare("SELECT user_id FROM subscriptions WHERE id = ?").get(subscriptionId).user_id, account.id);
  assert.equal(db.prepare("SELECT user_id FROM payment_records WHERE provider_reference = ?").get(reference).user_id, account.id);
  assert.equal(db.prepare("SELECT email_verified_at FROM users WHERE id = ?").get(account.id).email_verified_at, null);
  const originalPeriodEnd = db.prepare("SELECT current_period_end FROM subscriptions WHERE id = ?")
    .get(subscriptionId).current_period_end;

  const duplicate = await webhook();
  assert.equal(duplicate.status, 200);
  assert.equal(verifyCalls, 1);
  assert.equal(db.prepare("SELECT current_period_end FROM subscriptions WHERE id = ?")
    .get(subscriptionId).current_period_end, originalPeriodEnd);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM activation_invitations WHERE payment_reference = ?")
    .get(reference).count, 0);

  const statusResponse = await worker.fetch(new Request("https://pipwise.example/api/billing/status", {
    method: "POST",
    headers: {
      origin: "https://pipwise.example",
      "content-type": "application/json",
      cookie: account.cookie,
    },
    body: JSON.stringify({ reference }),
  }), { DB: createD1(db), ...envSecrets });
  assert.equal(statusResponse.status, 200);
  assert.deepEqual(await statusResponse.json(), { status: "verified" });

  const anonymousStatus = await worker.fetch(new Request("https://pipwise.example/api/billing/status", {
    method: "POST",
    headers: { origin: "https://pipwise.example", "content-type": "application/json" },
    body: JSON.stringify({ reference }),
  }), { DB: createD1(db), ...envSecrets });
  assert.equal(anonymousStatus.status, 401);
  const otherAccount = addCustomer(db, "other@example.test");
  const otherStatus = await worker.fetch(new Request("https://pipwise.example/api/billing/status", {
    method: "POST",
    headers: {
      origin: "https://pipwise.example",
      "content-type": "application/json",
      cookie: otherAccount.cookie,
    },
    body: JSON.stringify({ reference }),
  }), { DB: createD1(db), ...envSecrets });
  assert.equal(otherStatus.status, 404);

  const otherConfirmation = await worker.fetch(new Request("https://pipwise.example/api/billing/confirm", {
    method: "POST",
    headers: {
      origin: "https://pipwise.example",
      "content-type": "application/json",
      cookie: otherAccount.cookie,
    },
    body: JSON.stringify({ reference }),
  }), { DB: createD1(db), ...envSecrets });
  assert.equal(otherConfirmation.status, 404);
  assert.equal(verifyCalls, 1);

  const confirmation = await worker.fetch(new Request("https://pipwise.example/api/billing/confirm", {
    method: "POST",
    headers: {
      origin: "https://pipwise.example",
      "content-type": "application/json",
      cookie: account.cookie,
    },
    body: JSON.stringify({ reference }),
  }), { DB: createD1(db), ...envSecrets });
  assert.equal(confirmation.status, 200);
  assert.deepEqual(await confirmation.json(), { status: "verified" });
  assert.equal(verifyCalls, 2);
  assert.equal(db.prepare("SELECT current_period_end FROM subscriptions WHERE id = ?")
    .get(subscriptionId).current_period_end, originalPeriodEnd);
});

test("a signed but unverified success webhook never activates a subscription", async (t) => {
  const db = await migratedDatabase();
  const account = addCustomer(db, "pending@example.test");
  const now = new Date().toISOString();
  const reference = "pipwise-123e4567-e89b-12d3-a456-426614174001";
  db.prepare(
    `INSERT INTO subscriptions
      (id, user_id, plan_key, plan_version, accepted_plan_name, accepted_interval_months,
       accepted_amount_minor, accepted_currency, price_accepted_at, terms_version, terms_accepted_at,
       risk_disclosure_version, risk_disclosure_accepted_at, provider, status, created_at, updated_at,
       provider_plan_code)
     VALUES ('unverified-sub', ?, 'monthly', 1, 'Monthly', 1, 14900, 'ZAR', ?, 'terms-v1', ?,
       'risk-v1', ?, 'paystack', 'pending_payment', ?, ?, 'PLN_monthly')`
  ).run(account.id, now, now, now, now, now);
  db.prepare(
    `INSERT INTO payment_records
      (id, provider, provider_reference, customer_email, plan_key, amount_minor, currency,
       status, user_id, subscription_id, created_at)
     VALUES ('unverified-payment', 'paystack', ?, ?, 'monthly', 14900, 'ZAR', 'pending', ?, 'unverified-sub', ?)`
  ).run(reference, account.email, account.id, now);
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    db.close();
  });
  globalThis.fetch = async () => Response.json({
    status: true,
    data: {
      reference,
      status: "pending",
      amount: 14900,
      currency: "ZAR",
      plan: "PLN_monthly",
      customer: { email: account.email },
    },
  });
  const payload = JSON.stringify({ event: "charge.success", data: { reference } });
  const response = await worker.fetch(new Request("https://pipwise.example/api/payments/paystack/webhook", {
    method: "POST",
    headers: { "x-paystack-signature": sign(payload) },
    body: payload,
  }), { DB: createD1(db), ...envSecrets });
  assert.equal(response.status, 500);
  assert.equal(db.prepare("SELECT status FROM subscriptions WHERE id = 'unverified-sub'").get().status, "pending_payment");
  assert.equal(db.prepare("SELECT status FROM payment_records WHERE id = 'unverified-payment'").get().status, "pending");
});

test("recurring Paystack charges are independently verified and extend the paid period", async (t) => {
  const db = await migratedDatabase();
  const { subscriptionId, periodEnd } = await addActiveCustomerSubscription(db);
  const originalFetch = globalThis.fetch;
  const reference = "recurring-renewal-reference";
  t.after(() => {
    globalThis.fetch = originalFetch;
    db.close();
  });
  globalThis.fetch = async (url) => {
    assert.match(String(url), /\/transaction\/verify\/recurring-renewal-reference$/);
    return Response.json({
      status: true,
      data: {
        reference,
        status: "success",
        amount: 14900,
        currency: "ZAR",
        plan: "PLN_monthly",
        customer: { email: "customer@example.test", customer_code: "CUS_test" },
      },
    });
  };
  const payload = JSON.stringify({ event: "charge.success", data: { reference } });
  const response = await worker.fetch(new Request("https://pipwise.example/api/payments/paystack/webhook", {
    method: "POST",
    headers: { "x-paystack-signature": sign(payload) },
    body: payload,
  }), { DB: createD1(db), ...envSecrets });
  assert.equal(response.status, 200);
  const payment = db.prepare(
    "SELECT status, period_start, period_end, verified_at FROM payment_records WHERE provider_reference = ?"
  ).get(reference);
  assert.equal(payment.status, "successful");
  assert.ok(payment.verified_at);
  assert.equal(payment.period_start, periodEnd);
  assert.ok(Date.parse(payment.period_end) > Date.parse(periodEnd));
  assert.equal(db.prepare("SELECT status FROM subscriptions WHERE id = ?").get(subscriptionId).status, "active");
});

test("failed recurring charges are recorded without extending the paid period", async (t) => {
  const db = await migratedDatabase();
  const { subscriptionId } = await addActiveCustomerSubscription(db);
  const originalFetch = globalThis.fetch;
  const reference = "recurring-failed-reference";
  t.after(() => {
    globalThis.fetch = originalFetch;
    db.close();
  });
  globalThis.fetch = async (url) => {
    assert.match(String(url), /\/transaction\/verify\/recurring-failed-reference$/);
    return Response.json({
      status: true,
      data: {
        reference,
        status: "failed",
        amount: 14900,
        currency: "ZAR",
        plan: "PLN_monthly",
        customer: { email: "customer@example.test", customer_code: "CUS_test" },
      },
    });
  };
  const payload = JSON.stringify({ event: "charge.failed", data: { reference } });
  const response = await worker.fetch(new Request("https://pipwise.example/api/payments/paystack/webhook", {
    method: "POST",
    headers: { "x-paystack-signature": sign(payload) },
    body: payload,
  }), { DB: createD1(db), ...envSecrets });
  assert.equal(response.status, 200);
  assert.equal(db.prepare("SELECT status FROM payment_records WHERE provider_reference = ?").get(reference).status, "failed");
  assert.equal(db.prepare("SELECT status FROM subscriptions WHERE id = ?").get(subscriptionId).status, "active");
});

test("a failed initial charge closes its pending subscription", async (t) => {
  const db = await migratedDatabase();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO subscriptions
      (id, user_id, plan_key, plan_version, accepted_plan_name, accepted_interval_months,
       accepted_amount_minor, accepted_currency, price_accepted_at, terms_version, terms_accepted_at,
       risk_disclosure_version, risk_disclosure_accepted_at, provider, status, created_at, updated_at,
       provider_plan_code)
     VALUES ('failed-initial-sub', NULL, 'monthly', 1, 'Monthly', 1, 14900, 'ZAR', ?, 'terms-v1', ?,
       'risk-v1', ?, 'paystack', 'pending_payment', ?, ?, 'PLN_monthly')`
  ).run(now, now, now, now, now);
  db.prepare(
    `INSERT INTO payment_records
      (id, provider, provider_reference, customer_email, plan_key, amount_minor, currency,
       status, user_id, subscription_id, created_at)
     VALUES ('failed-initial-payment', 'paystack', 'failed-initial-reference',
       'failed@example.test', 'monthly', 14900, 'ZAR', 'pending', NULL, 'failed-initial-sub', ?)`
  ).run(now);
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    db.close();
  });
  globalThis.fetch = async () => Response.json({
    status: true,
    data: {
      reference: "failed-initial-reference",
      status: "failed",
      amount: 14900,
      currency: "ZAR",
      plan: "PLN_monthly",
      customer: { email: "failed@example.test" },
    },
  });
  const payload = JSON.stringify({
    event: "charge.failed",
    data: { reference: "failed-initial-reference" },
  });
  const response = await worker.fetch(new Request("https://pipwise.example/api/payments/paystack/webhook", {
    method: "POST",
    headers: { "x-paystack-signature": sign(payload) },
    body: payload,
  }), { DB: createD1(db), ...envSecrets });
  assert.equal(response.status, 200);
  assert.equal(db.prepare(
    "SELECT status FROM payment_records WHERE id = 'failed-initial-payment'"
  ).get().status, "failed");
  assert.equal(db.prepare(
    "SELECT status FROM subscriptions WHERE id = 'failed-initial-sub'"
  ).get().status, "cancelled");
});

test("cancellation and reactivation use encrypted Paystack tokens and preserve paid access", async (t) => {
  const db = await migratedDatabase();
  const encryptedToken = await encryptProviderToken("subscription-email-token", envSecrets);
  const { userId } = await addActiveCustomerSubscription(db, encryptedToken);
  const sessionToken = "local-billing-session-token";
  db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
    .run(createHash("sha256").update(sessionToken).digest("base64"), userId, Date.now() + 60_000);
  const originalFetch = globalThis.fetch;
  const providerCalls = [];
  t.after(() => {
    globalThis.fetch = originalFetch;
    db.close();
  });
  globalThis.fetch = async (url, options) => {
    providerCalls.push({ path: new URL(url).pathname, body: JSON.parse(options.body) });
    return Response.json({ status: true, data: {} });
  };
  const updateSubscription = (action) => worker.fetch(
    new Request("https://pipwise.example/api/billing/subscription", {
      method: "POST",
      headers: {
        origin: "https://pipwise.example",
        cookie: `pipwise_session=${sessionToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ action }),
    }),
    { DB: createD1(db), ...envSecrets },
  );
  assert.equal((await updateSubscription("cancel")).status, 200);
  assert.equal((await updateSubscription("reactivate")).status, 200);
  assert.deepEqual(providerCalls, [
    { path: "/subscription/disable", body: { code: "SUB_test", token: "subscription-email-token" } },
    { path: "/subscription/enable", body: { code: "SUB_test", token: "subscription-email-token" } },
  ]);
  const state = db.prepare(
    "SELECT cancel_at_period_end, status FROM subscriptions WHERE user_id = ?"
  ).get(userId);
  assert.equal(state.cancel_at_period_end, 0);
  assert.equal(state.status, "active");
});

test("processed refunds aggregate idempotently and revoke access only after a full refund", async (t) => {
  const db = await migratedDatabase();
  const { subscriptionId } = await addActiveCustomerSubscription(db);
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    db.close();
  });
  globalThis.fetch = async () => {
    throw new Error("Refund webhooks must not call unrelated provider endpoints.");
  };
  const sendRefund = (refundReference, amount) => {
    const payload = JSON.stringify({
      event: "refund.processed",
      data: {
        status: "processed",
        transaction_reference: "initial-reference",
        refund_reference: refundReference,
        amount: String(amount),
        currency: "ZAR",
      },
    });
    return worker.fetch(new Request("https://pipwise.example/api/payments/paystack/webhook", {
      method: "POST",
      headers: { "x-paystack-signature": sign(payload) },
      body: payload,
    }), { DB: createD1(db), ...envSecrets });
  };
  assert.equal((await sendRefund("refund-part-1", 5000)).status, 200);
  assert.equal(db.prepare(
    "SELECT status, refund_amount_minor FROM payment_records WHERE provider_reference = 'initial-reference'"
  ).get().status, "partially_refunded");
  assert.equal(db.prepare(
    "SELECT status FROM subscriptions WHERE id = ?"
  ).get(subscriptionId).status, "active");
  assert.equal((await sendRefund("refund-part-2", 9900)).status, 200);
  assert.equal((await sendRefund("refund-part-2", 9900)).status, 200);
  const payment = db.prepare(
    "SELECT status, refund_amount_minor FROM payment_records WHERE provider_reference = 'initial-reference'"
  ).get();
  assert.equal(payment.status, "refunded");
  assert.equal(payment.refund_amount_minor, 14900);
  assert.equal(db.prepare(
    "SELECT COUNT(*) AS count FROM payment_refunds WHERE payment_reference = 'initial-reference'"
  ).get().count, 2);
  assert.equal(db.prepare(
    "SELECT status FROM subscriptions WHERE id = ?"
  ).get(subscriptionId).status, "suspended");
});

test("dispute events suspend paid access and restore it only after provider-confirmed resolution", async (t) => {
  const db = await migratedDatabase();
  const { subscriptionId } = await addActiveCustomerSubscription(db);
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    db.close();
  });
  const sendDispute = (event, transactionStatus) => {
    const payload = JSON.stringify({
      event,
      data: {
        id: event === "charge.dispute.create" ? 12 : 13,
        currency: "ZAR",
        transaction: {
          reference: "initial-reference",
          amount: 14900,
          currency: "ZAR",
          status: transactionStatus,
        },
      },
    });
    return worker.fetch(new Request("https://pipwise.example/api/payments/paystack/webhook", {
      method: "POST",
      headers: { "x-paystack-signature": sign(payload) },
      body: payload,
    }), { DB: createD1(db), ...envSecrets });
  };
  globalThis.fetch = async (url) => {
    assert.match(String(url), /\/transaction\/verify\/initial-reference$/);
    return Response.json({
      status: true,
      data: { reference: "initial-reference", status: "success" },
    });
  };
  assert.equal((await sendDispute("charge.dispute.create", "success")).status, 200);
  assert.equal(db.prepare(
    "SELECT status FROM payment_records WHERE provider_reference = 'initial-reference'"
  ).get().status, "disputed");
  assert.equal(db.prepare("SELECT status FROM subscriptions WHERE id = ?").get(subscriptionId).status, "suspended");
  assert.equal((await sendDispute("charge.dispute.resolve", "success")).status, 200);
  assert.equal(db.prepare(
    "SELECT status FROM payment_records WHERE provider_reference = 'initial-reference'"
  ).get().status, "successful");
  assert.equal(db.prepare("SELECT status FROM subscriptions WHERE id = ?").get(subscriptionId).status, "active");
});

test("a lost dispute resolution remains disputed and does not restore access", async (t) => {
  const db = await migratedDatabase();
  const { subscriptionId } = await addActiveCustomerSubscription(db);
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    db.close();
  });
  globalThis.fetch = async (url) => {
    assert.match(String(url), /\/transaction\/verify\/initial-reference$/);
    return Response.json({
      status: true,
      data: { reference: "initial-reference", status: "reversed" },
    });
  };
  const send = async (event, id, transactionStatus) => {
    const payload = JSON.stringify({
      event,
      data: {
        id,
        currency: "ZAR",
        transaction: {
          reference: "initial-reference",
          amount: 14900,
          currency: "ZAR",
          status: transactionStatus,
        },
      },
    });
    return await worker.fetch(new Request("https://pipwise.example/api/payments/paystack/webhook", {
      method: "POST",
      headers: { "x-paystack-signature": sign(payload) },
      body: payload,
    }), { DB: createD1(db), ...envSecrets });
  };
  assert.equal((await send("charge.dispute.create", 22, "success")).status, 200);
  assert.equal((await send("charge.dispute.resolve", 23, "reversed")).status, 200);
  assert.equal(db.prepare(
    "SELECT status FROM payment_records WHERE provider_reference = 'initial-reference'"
  ).get().status, "disputed");
  assert.equal(db.prepare("SELECT status FROM subscriptions WHERE id = ?").get(subscriptionId).status, "suspended");
});

test("previously issued legacy activation invitations remain single-use without adding email delivery", async (t) => {
  const db = await migratedDatabase();
  const now = new Date().toISOString();
  const periodStart = new Date(Date.now() - 60_000).toISOString();
  const periodEnd = new Date(Date.now() + 30 * 24 * 60 * 60_000).toISOString();
  const activationToken = randomBytes(32).toString("base64url");
  const tokenHash = createHash("sha256").update(activationToken).digest("base64");
  db.prepare(
    `INSERT INTO subscriptions
      (id, user_id, plan_key, plan_version, accepted_plan_name, accepted_interval_months,
       accepted_amount_minor, accepted_currency, price_accepted_at, terms_version, terms_accepted_at,
       risk_disclosure_version, risk_disclosure_accepted_at, provider, status, current_period_start,
       current_period_end, created_at, updated_at, provider_plan_code)
     VALUES ('resend-sub', NULL, 'monthly', 1, 'Monthly', 1, 14900, 'ZAR', ?, 'terms-v1', ?,
       'risk-v1', ?, 'paystack', 'pending_activation', ?, ?, ?, ?, 'PLN_monthly')`
  ).run(now, now, now, periodStart, periodEnd, now, now);
  db.prepare(
    `INSERT INTO payment_records
      (id, provider, provider_reference, customer_email, plan_key, amount_minor, currency, status,
       user_id, subscription_id, period_start, period_end, created_at, verified_at)
     VALUES ('resend-payment', 'paystack', 'resend-reference', 'resend@example.test',
       'monthly', 14900, 'ZAR', 'successful', NULL, 'resend-sub', ?, ?, ?, ?)`
  ).run(periodStart, periodEnd, now, now);
  db.prepare(
    `INSERT INTO activation_invitations
      (id, token_hash, customer_email, payment_reference, subscription_id, expires_at, created_at,
       email_status, email_sent_at)
     VALUES ('legacy-invite', ?, 'resend@example.test', 'resend-reference',
       'resend-sub', ?, ?, 'sent', ?)`
  ).run(tokenHash, Date.now() + 60 * 60_000, now, now);
  const activation = await worker.fetch(new Request("https://pipwise.example/api/auth/activate", {
    method: "POST",
    headers: { origin: "https://pipwise.example", "content-type": "application/json" },
    body: JSON.stringify({
      token: activationToken,
      username: "expired-customer",
      password: "A-Long-Local-Test-Password-123",
    }),
  }), { DB: createD1(db), ...envSecrets });
  assert.equal(activation.status, 201);
  const activatedUser = (await activation.json()).user;
  assert.equal(activatedUser.email, "resend@example.test");
  assert.equal(activatedUser.emailVerified, true);
  assert.equal(db.prepare("SELECT status FROM subscriptions WHERE id = 'resend-sub'").get().status, "active");
  assert.equal(db.prepare("SELECT user_id FROM payment_records WHERE provider_reference = 'resend-reference'").get().user_id, activatedUser.id);
  assert.match(activation.headers.get("set-cookie"), /HttpOnly; Secure; SameSite=Strict/);
  const replay = await worker.fetch(new Request("https://pipwise.example/api/auth/activate", {
    method: "POST",
    headers: { origin: "https://pipwise.example", "content-type": "application/json" },
    body: JSON.stringify({
      token: activationToken,
      username: "another-customer",
      password: "A-Long-Local-Test-Password-123",
    }),
  }), { DB: createD1(db), ...envSecrets });
  assert.equal(replay.status, 410);
  db.close();
});

test("webhook body limits reject oversized streamed bodies before buffering", async () => {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(64_001));
      controller.close();
    },
  });
  const request = new Request("https://pipwise.example/api/payments/paystack/webhook", {
    method: "POST",
    headers: { "x-paystack-signature": "invalid" },
    body,
    duplex: "half",
  });
  assert.equal(request.headers.get("content-length"), null);
  const response = await worker.fetch(request, { PAYSTACK_SECRET_KEY: secret });
  assert.equal(response.status, 413);
});

test("scheduled expiry closes paid periods and abandons verified stale checkouts", async (t) => {
  const db = await migratedDatabase();
  const { subscriptionId } = await addActiveCustomerSubscription(db);
  const pastEnd = new Date(Date.now() - 60_000).toISOString();
  const periodStart = new Date(Date.now() - 31 * 24 * 60 * 60_000).toISOString();
  db.prepare(
    "UPDATE payment_records SET period_start = ?, period_end = ? WHERE subscription_id = ?"
  ).run(periodStart, pastEnd, subscriptionId);
  db.prepare(
    "UPDATE subscriptions SET status = 'active', current_period_start = ?, current_period_end = ? WHERE id = ?"
  ).run(periodStart, pastEnd, subscriptionId);
  const old = new Date(Date.now() - 60 * 60_000).toISOString();
  db.prepare(
    `INSERT INTO subscriptions
      (id, user_id, plan_key, plan_version, accepted_plan_name, accepted_interval_months,
       accepted_amount_minor, accepted_currency, price_accepted_at, terms_version, terms_accepted_at,
       risk_disclosure_version, risk_disclosure_accepted_at, provider, status, created_at, updated_at)
     VALUES ('cron-pending-sub', NULL, 'monthly', 1, 'Monthly', 1, 14900, 'ZAR', ?, 'terms-v1', ?,
       'risk-v1', ?, 'paystack', 'pending_payment', ?, ?)`
  ).run(old, old, old, old, old);
  db.prepare(
    `INSERT INTO payment_records
      (id, provider, provider_reference, customer_email, plan_key, amount_minor, currency,
       status, user_id, subscription_id, created_at)
     VALUES ('cron-pending-payment', 'paystack', 'cron-stale-reference', 'cron@example.test',
       'monthly', 14900, 'ZAR', 'pending', NULL, 'cron-pending-sub', ?)`
  ).run(old);
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    db.close();
  });
  globalThis.fetch = async (url) => {
    assert.match(String(url), /\/transaction\/verify\/cron-stale-reference$/);
    return Response.json({
      status: true,
      data: { reference: "cron-stale-reference", status: "abandoned" },
    });
  };
  let scheduledTask;
  worker.scheduled({}, { DB: createD1(db), PAYSTACK_SECRET_KEY: secret }, {
    waitUntil(task) { scheduledTask = task; },
  });
  await scheduledTask;
  assert.equal(db.prepare("SELECT status FROM subscriptions WHERE id = ?").get(subscriptionId).status, "expired");
  assert.equal(db.prepare("SELECT status FROM subscriptions WHERE id = 'cron-pending-sub'").get().status, "cancelled");
  assert.equal(db.prepare("SELECT status FROM payment_records WHERE id = 'cron-pending-payment'").get().status, "failed");
});

test("pending checkout reconciliation advances past unresolved batches without starving later rows", async (t) => {
  const db = await migratedDatabase();
  const old = new Date(Date.now() - 60 * 60_000).toISOString();
  db.prepare(
    `INSERT INTO subscriptions
      (id, user_id, plan_key, plan_version, accepted_plan_name, accepted_interval_months,
       accepted_amount_minor, accepted_currency, price_accepted_at, terms_version, terms_accepted_at,
       risk_disclosure_version, risk_disclosure_accepted_at, provider, status, created_at, updated_at)
     VALUES ('batch-sub', NULL, 'monthly', 1, 'Monthly', 1, 14900, 'ZAR', ?, 'terms-v1', ?,
       'risk-v1', ?, 'paystack', 'pending_payment', ?, ?)`
  ).run(old, old, old, old, old);
  const insertPayment = db.prepare(
    `INSERT INTO payment_records
      (id, provider, provider_reference, customer_email, plan_key, amount_minor, currency,
       status, user_id, subscription_id, created_at)
     VALUES (?, 'paystack', ?, ?, 'monthly', 14900, 'ZAR', 'pending', NULL, 'batch-sub', ?)`
  );
  for (let index = 0; index < 26; index += 1) {
    const suffix = String(index).padStart(2, "0");
    insertPayment.run(`batch-payment-${suffix}`, `batch-reference-${suffix}`,
      `batch-${suffix}@example.test`, old);
  }
  const originalFetch = globalThis.fetch;
  const verifiedReferences = [];
  t.after(() => {
    globalThis.fetch = originalFetch;
    db.close();
  });
  globalThis.fetch = async (url) => {
    const reference = new URL(url).pathname.split("/").at(-1);
    verifiedReferences.push(reference);
    return Response.json({
      status: true,
      data: {
        reference,
        status: reference === "batch-reference-25" ? "abandoned" : "pending",
      },
    });
  };
  const runScheduled = async () => {
    let scheduledTask;
    worker.scheduled({}, { DB: createD1(db), PAYSTACK_SECRET_KEY: secret }, {
      waitUntil(task) { scheduledTask = task; },
    });
    await scheduledTask;
  };

  await runScheduled();
  assert.equal(verifiedReferences.length, 25);
  assert.equal(db.prepare(
    "SELECT COUNT(*) AS count FROM payment_records WHERE checkout_last_checked_at IS NOT NULL"
  ).get().count, 25);
  assert.equal(db.prepare(
    "SELECT status FROM payment_records WHERE provider_reference = 'batch-reference-25'"
  ).get().status, "pending");

  await runScheduled();
  assert.equal(verifiedReferences.length, 26);
  assert.equal(verifiedReferences.at(-1), "batch-reference-25");
  assert.equal(db.prepare(
    "SELECT status FROM payment_records WHERE provider_reference = 'batch-reference-25'"
  ).get().status, "failed");
});

test("activation-token client flow strips the fragment before submitting the token", async () => {
  const source = await readFile(new URL("../script.js", import.meta.url), "utf8");
  const tokenRead = source.indexOf("new URLSearchParams(location.hash.slice(1)).get(\"activate\")");
  const urlCleanup = source.indexOf('history.replaceState(null, "", location.pathname);', tokenRead);
  const tokenSubmit = source.indexOf('$("#activation-form").elements.token.value = activationToken;', tokenRead);
  assert.ok(tokenRead >= 0);
  assert.ok(urlCleanup > tokenRead && urlCleanup < tokenSubmit);
  assert.equal(source.includes('query.get("activate")'), false);
});
