import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, webcrypto } from "node:crypto";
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
  RESEND_API_KEY: "re_local-only",
  PIPWISE_FROM_EMAIL: "PIPWISE <billing@example.test>",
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
  return db;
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

test("checkout remains server-disabled unless both the Worker flag and D1 setting are enabled", async (t) => {
  const db = await migratedDatabase();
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
    headers: { origin: "https://pipwise.example", "content-type": "application/json" },
    body: JSON.stringify({
      planKey: "monthly",
      email: "customer@example.test",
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
    headers: { origin: "https://pipwise.example", "content-type": "application/json" },
    body: JSON.stringify({
      planKey: "monthly",
      email: "customer@example.test",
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
    headers: { origin: "https://pipwise.example", "content-type": "application/json" },
    body: JSON.stringify({
      planKey: "monthly",
      email: "customer@example.test",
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
});

test("annual checkout enforces the published price and provider interval", async (t) => {
  const db = await migratedDatabase();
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
    },
    body: JSON.stringify({
      planKey: "annual",
      email: "annual@example.test",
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
    },
    body: JSON.stringify({
      planKey: "monthly",
      email: `customer-${index}@example.test`,
      acceptedTerms: true,
      acceptedRisk: true,
    }),
  }), { DB: createD1(db), ...envSecrets, PIPWISE_CHECKOUT_ENABLED: "true" });
  for (let index = 0; index < 4; index += 1) {
    assert.equal((await checkout(index)).status, 201);
  }
  assert.equal((await checkout(4)).status, 429);
  assert.equal(providerCalls, 8);
});

test("stale abandoned checkouts expire and no longer block a new payment attempt", async (t) => {
  const db = await migratedDatabase();
  db.prepare(
    "UPDATE site_settings SET setting_value = 'true' WHERE setting_key = 'checkout_enabled'"
  ).run();
  const old = new Date(Date.now() - 60 * 60_000).toISOString();
  db.prepare(
    `INSERT INTO subscriptions
      (id, user_id, plan_key, plan_version, accepted_plan_name, accepted_interval_months,
       accepted_amount_minor, accepted_currency, price_accepted_at, terms_version, terms_accepted_at,
       risk_disclosure_version, risk_disclosure_accepted_at, provider, status, created_at, updated_at)
     VALUES ('stale-sub', NULL, 'monthly', 1, 'Monthly', 1, 14900, 'ZAR', ?, 'terms-v1', ?,
       'risk-v1', ?, 'paystack', 'pending_payment', ?, ?)`
  ).run(old, old, old, old, old);
  db.prepare(
    `INSERT INTO payment_records
      (id, provider, provider_reference, customer_email, plan_key, amount_minor, currency,
       status, user_id, subscription_id, created_at, checkout_url, checkout_expires_at)
     VALUES ('stale-payment', 'paystack', 'stale-reference', 'retry@example.test', 'monthly',
       14900, 'ZAR', 'pending', NULL, 'stale-sub', ?, 'https://checkout.paystack.com/old',
       ?)`
  ).run(old, old);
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
    headers: { origin: "https://pipwise.example", "content-type": "application/json" },
    body: JSON.stringify({
      planKey: "monthly",
      email: "retry@example.test",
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
  db.prepare(
    "UPDATE site_settings SET setting_value = 'true' WHERE setting_key = 'checkout_enabled'"
  ).run();
  const old = new Date(Date.now() - 60 * 60_000).toISOString();
  db.prepare(
    `INSERT INTO subscriptions
      (id, user_id, plan_key, plan_version, accepted_plan_name, accepted_interval_months,
       accepted_amount_minor, accepted_currency, price_accepted_at, terms_version, terms_accepted_at,
       risk_disclosure_version, risk_disclosure_accepted_at, provider, status, created_at, updated_at)
     VALUES ('resume-sub', NULL, 'monthly', 1, 'Monthly', 1, 14900, 'ZAR', ?, 'terms-v1', ?,
       'risk-v1', ?, 'paystack', 'pending_payment', ?, ?)`
  ).run(old, old, old, old, old);
  db.prepare(
    `INSERT INTO payment_records
      (id, provider, provider_reference, customer_email, plan_key, amount_minor, currency,
       status, user_id, subscription_id, created_at, checkout_url, checkout_expires_at)
     VALUES ('resume-payment', 'paystack', 'resume-reference', 'resume@example.test', 'monthly',
       14900, 'ZAR', 'pending', NULL, 'resume-sub', ?, 'https://checkout.paystack.com/resume',
       ?)`
  ).run(old, old);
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
    headers: { origin: "https://pipwise.example", "content-type": "application/json" },
    body: JSON.stringify({
      planKey: "monthly",
      email: "resume@example.test",
      acceptedTerms: true,
      acceptedRisk: true,
    }),
  }), { DB: createD1(db), ...envSecrets, PIPWISE_CHECKOUT_ENABLED: "true" });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).checkoutUrl, "https://checkout.paystack.com/resume");
  assert.equal(initializeCalls, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM subscriptions").get().count, 1);
});

test("verified Paystack payment sends one activation link and atomically activates the account", async (t) => {
  const db = await migratedDatabase();
  const now = new Date().toISOString();
  const subscriptionId = "pending-subscription";
  const reference = "pipwise-123e4567-e89b-12d3-a456-426614174000";
  db.prepare(
    `INSERT INTO subscriptions
      (id, user_id, plan_key, plan_version, accepted_plan_name, accepted_interval_months,
       accepted_amount_minor, accepted_currency, price_accepted_at, terms_version, terms_accepted_at,
       risk_disclosure_version, risk_disclosure_accepted_at, provider, status, created_at, updated_at,
       provider_plan_code)
     VALUES (?, NULL, 'monthly', 1, 'Monthly', 1, 14900, 'ZAR', ?, 'terms-v1', ?,
       'risk-v1', ?, 'paystack', 'pending_payment', ?, ?, 'PLN_monthly')`
  ).run(subscriptionId, now, now, now, now, now);
  db.prepare(
    `INSERT INTO payment_records
      (id, provider, provider_reference, customer_email, plan_key, amount_minor, currency,
       status, user_id, subscription_id, created_at)
     VALUES ('pending-payment', 'paystack', ?, 'customer@example.test', 'monthly', 14900,
       'ZAR', 'pending', NULL, ?, ?)`
  ).run(reference, subscriptionId, now);

  const originalFetch = globalThis.fetch;
  let emailBody;
  let emailCalls = 0;
  t.after(() => {
    globalThis.fetch = originalFetch;
    db.close();
  });
  globalThis.fetch = async (url, options) => {
    if (new URL(url).hostname === "api.paystack.co") {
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
    }
    assert.equal(new URL(url).hostname, "api.resend.com");
    emailCalls += 1;
    emailBody = JSON.parse(options.body);
    return Response.json({ id: "email_test_1" });
  };

  const payload = JSON.stringify({
    event: "charge.success",
    data: { reference, id: 123 },
  });
  const request = () => worker.fetch(new Request("https://pipwise.example/api/payments/paystack/webhook", {
    method: "POST",
    headers: { "x-paystack-signature": sign(payload) },
    body: payload,
  }), { DB: createD1(db), ...envSecrets });

  const pendingStatus = await worker.fetch(new Request("https://pipwise.example/api/billing/status", {
    method: "POST",
    headers: { origin: "https://pipwise.example", "content-type": "application/json" },
    body: JSON.stringify({ reference }),
  }), { DB: createD1(db), ...envSecrets });
  assert.equal(pendingStatus.status, 200);
  assert.deepEqual(await pendingStatus.json(), { status: "pending" });

  const response = await request();
  assert.equal(response.status, 200);
  assert.equal(db.prepare("SELECT status FROM subscriptions WHERE id = ?").get(subscriptionId).status, "pending_activation");
  assert.equal(db.prepare("SELECT status FROM payment_records WHERE provider_reference = ?").get(reference).status, "successful");
  assert.equal(db.prepare("SELECT email_status FROM activation_invitations WHERE payment_reference = ?").get(reference).email_status, "sent");
  assert.equal(emailCalls, 1);

  const statusResponse = await worker.fetch(new Request("https://pipwise.example/api/billing/status", {
    method: "POST",
    headers: { origin: "https://pipwise.example", "content-type": "application/json" },
    body: JSON.stringify({ reference }),
  }), { DB: createD1(db), ...envSecrets });
  assert.equal(statusResponse.status, 200);
  assert.deepEqual(await statusResponse.json(), { status: "activation_email_sent" });

  const duplicate = await request();
  assert.equal(duplicate.status, 200);
  assert.equal(emailCalls, 1);

  const activationUrl = new URL(emailBody.text.match(/https:\/\/\S+/)[0]);
  assert.equal(activationUrl.search, "");
  const activationToken = new URLSearchParams(activationUrl.hash.slice(1)).get("activate");
  const activationResponse = await worker.fetch(new Request("https://pipwise.example/api/auth/activate", {
    method: "POST",
    headers: { origin: "https://pipwise.example", "content-type": "application/json" },
    body: JSON.stringify({
      token: activationToken,
      username: "new-customer",
      password: "A-Long-Local-Test-Password-123",
    }),
  }), { DB: createD1(db), ...envSecrets });
  assert.equal(activationResponse.status, 201);
  assert.equal(db.prepare("SELECT status FROM subscriptions WHERE id = ?").get(subscriptionId).status, "active");
  assert.equal(db.prepare("SELECT user_id FROM payment_records WHERE provider_reference = ?").get(reference).user_id, 2);
  assert.equal(db.prepare("SELECT role FROM users WHERE username = 'new-customer'").get().role, "customer");
  assert.match(activationResponse.headers.get("set-cookie"), /HttpOnly; Secure; SameSite=Strict/);
  const replayResponse = await worker.fetch(new Request("https://pipwise.example/api/auth/activate", {
    method: "POST",
    headers: { origin: "https://pipwise.example", "content-type": "application/json" },
    body: JSON.stringify({
      token: activationToken,
      username: "another-customer",
      password: "A-Long-Local-Test-Password-123",
    }),
  }), { DB: createD1(db), ...envSecrets });
  assert.equal(replayResponse.status, 410);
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

test("activation resend re-verifies payment and issues a fresh fragment-based link", async (t) => {
  const db = await migratedDatabase();
  const now = new Date().toISOString();
  const periodStart = new Date(Date.now() - 60_000).toISOString();
  const periodEnd = new Date(Date.now() + 30 * 24 * 60 * 60_000).toISOString();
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
     VALUES ('expired-invite', 'old-token-hash', 'resend@example.test', 'resend-reference',
       'resend-sub', ?, ?, 'sent', ?)`
  ).run(Date.now() - 1000, now, now);
  const originalFetch = globalThis.fetch;
  let activationEmail;
  let emailCalls = 0;
  t.after(() => {
    globalThis.fetch = originalFetch;
    db.close();
  });
  globalThis.fetch = async (url, options) => {
    if (new URL(url).hostname === "api.paystack.co") {
      return Response.json({
        status: true,
        data: {
          reference: "resend-reference",
          status: "success",
          amount: 14900,
          currency: "ZAR",
          plan: "PLN_monthly",
          customer: { email: "resend@example.test" },
        },
      });
    }
    emailCalls += 1;
    activationEmail = JSON.parse(options.body);
    return Response.json({ id: "email_resend_1" });
  };
  const request = () => worker.fetch(new Request("https://pipwise.example/api/auth/activation/resend", {
    method: "POST",
    headers: { origin: "https://pipwise.example", "content-type": "application/json" },
    body: JSON.stringify({ email: "resend@example.test" }),
  }), { DB: createD1(db), ...envSecrets });
  assert.equal((await request()).status, 202);
  const invitation = db.prepare(
    "SELECT token_hash, email_status, expires_at FROM activation_invitations WHERE payment_reference = 'resend-reference'"
  ).get();
  assert.equal(invitation.email_status, "sent");
  assert.ok(invitation.expires_at > Date.now());
  const activationUrl = new URL(activationEmail.text.match(/https:\/\/\S+/)[0]);
  assert.equal(activationUrl.search, "");
  assert.ok(new URLSearchParams(activationUrl.hash.slice(1)).get("activate"));
  assert.notEqual(invitation.token_hash, "old-token-hash");
  assert.equal((await request()).status, 202);
  assert.equal(emailCalls, 1);
  const periodExpired = new Date(Date.now() - 60_000).toISOString();
  db.prepare(
    "UPDATE subscriptions SET current_period_end = ? WHERE id = 'resend-sub'"
  ).run(periodExpired);
  db.prepare(
    "UPDATE payment_records SET period_end = ? WHERE provider_reference = 'resend-reference'"
  ).run(periodExpired);
  let scheduledTask;
  worker.scheduled({}, { DB: createD1(db) }, { waitUntil(task) { scheduledTask = task; } });
  await scheduledTask;
  assert.equal(db.prepare("SELECT status FROM subscriptions WHERE id = 'resend-sub'").get().status, "expired");
  const activationToken = new URLSearchParams(activationUrl.hash.slice(1)).get("activate");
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
  assert.equal((await activation.json()).user.entitled, false);
  assert.equal(db.prepare("SELECT status FROM subscriptions WHERE id = 'resend-sub'").get().status, "expired");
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
