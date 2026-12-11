import test from "node:test";
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import worker from "../worker.mjs";

function createD1(db) {
  const prepare = (sql) => {
    let values = [];
    const statement = {
      sql,
      get values() { return values; },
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
    };
    return statement;
  };
  return {
    prepare,
    async batch(statements) {
      const results = [];
      db.exec("BEGIN");
      try {
        for (const statement of statements) {
          results.push(db.prepare(statement.sql).run(...statement.values));
        }
        db.exec("COMMIT");
        return results.map((result) => ({ meta: { changes: Number(result.changes) } }));
      } catch (cause) {
        db.exec("ROLLBACK");
        throw cause;
      }
    },
  };
}

async function passwordHash(password, salt) {
  const key = await webcrypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await webcrypto.subtle.deriveBits({
    name: "PBKDF2",
    hash: "SHA-256",
    salt,
    iterations: 100_000,
  }, key, 256);
  return Buffer.from(bits).toString("base64");
}

function sessionCookie(token) {
  const tokenHash = createHash("sha256").update(token).digest("base64");
  return { tokenHash, cookie: `pipwise_session=${token}` };
}

test("platform authorization enforces subscriptions, roles and per-user settings", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(await readFile(new URL("../schema.sql", import.meta.url), "utf8"));
    const adminPassword = "Local-Test-Admin-Password-123";
    const adminSalt = webcrypto.getRandomValues(new Uint8Array(16));
    db.prepare(
      "INSERT INTO users (username, password_hash, password_salt, created_at) VALUES ('kgosi_fx', ?, ?, ?)"
    ).run(await passwordHash(adminPassword, adminSalt), Buffer.from(adminSalt).toString("base64"), new Date().toISOString());
    db.exec(await readFile(new URL("../migrations/0001_paid_platform.sql", import.meta.url), "utf8"));
    db.exec(await readFile(new URL("../migrations/0002_paystack_billing.sql", import.meta.url), "utf8"));
    db.exec(await readFile(new URL("../migrations/0003_subscription_lifecycle.sql", import.meta.url), "utf8"));
    db.exec(await readFile(new URL("../migrations/0004_customer_first_checkout.sql", import.meta.url), "utf8"));
    db.exec(await readFile(new URL("../migrations/0005_unverified_email_contact.sql", import.meta.url), "utf8"));

    const insertCustomer = db.prepare(
      "INSERT INTO users (username, email, password_hash, password_salt, status, created_at) VALUES (?, ?, 'hash', 'salt', ?, ?)"
    );
    const activeCustomer = Number(insertCustomer.run("active-customer", "active@example.test", "active", new Date().toISOString()).lastInsertRowid);
    const expiredCustomer = Number(insertCustomer.run("expired-customer", "expired@example.test", "active", new Date().toISOString()).lastInsertRowid);
    const suspendedCustomer = Number(insertCustomer.run("suspended-customer", "suspended@example.test", "suspended", new Date().toISOString()).lastInsertRowid);
    const now = new Date().toISOString();
    const addSubscription = db.prepare(
      `INSERT INTO subscriptions
        (id, user_id, plan_key, plan_version, accepted_plan_name, accepted_interval_months,
         accepted_amount_minor, accepted_currency, price_accepted_at, terms_version, terms_accepted_at,
         risk_disclosure_version, risk_disclosure_accepted_at, provider, status, current_period_start,
         current_period_end, created_at, updated_at)
       VALUES (?, ?, 'monthly', 1, 'Monthly', 1, 14900, 'ZAR', ?, 'terms-v1', ?, 'risk-v1', ?, 'example-provider', ?, ?, ?, ?, ?)`
    );
    const subscriptionPeriods = new Map();
    for (const [userId, end] of [
      [activeCustomer, new Date(Date.now() + 60_000).toISOString()],
      [expiredCustomer, new Date(Date.now() - 60_000).toISOString()],
      [suspendedCustomer, new Date(Date.now() + 60_000).toISOString()],
    ]) {
      subscriptionPeriods.set(userId, { start: now, end });
      addSubscription.run(`subscription-${userId}`, userId, now, now, now, "pending_payment", now, end, now, now);
    }
    db.prepare(
      `INSERT INTO payment_records
        (id, provider, provider_reference, customer_email, plan_key, amount_minor, currency, status,
         user_id, subscription_id, period_start, period_end, created_at, verified_at)
       VALUES ('successful-payment', 'test', 'success-ref', 'active@example.test', 'monthly', 14900, 'ZAR',
         'successful', ?, ?, ?, ?, ?, ?)`
    ).run(activeCustomer, `subscription-${activeCustomer}`,
      subscriptionPeriods.get(activeCustomer).start, subscriptionPeriods.get(activeCustomer).end, now, now);
    db.prepare(
      `INSERT INTO payment_records
        (id, provider, provider_reference, customer_email, plan_key, amount_minor, currency, status,
         created_at)
       VALUES ('failed-payment', 'test', 'failed-ref', 'active@example.test', 'monthly', 14900, 'ZAR',
         'failed', ?)`
    ).run(now);
    db.prepare(
      `INSERT INTO payment_records
        (id, provider, provider_reference, customer_email, plan_key, amount_minor, currency, status,
         user_id, subscription_id, period_start, period_end, refund_amount_minor, refunded_at, verified_at, created_at)
       VALUES ('refunded-payment', 'test', 'refund-ref', 'active@example.test', 'monthly', 14900, 'ZAR',
         'partially_refunded', ?, ?, ?, ?, 2500, ?, ?, ?)`
    ).run(activeCustomer, `subscription-${activeCustomer}`,
      subscriptionPeriods.get(activeCustomer).start, subscriptionPeriods.get(activeCustomer).end, now, now, now);
    db.prepare("UPDATE subscriptions SET status = ? WHERE user_id = ?")
      .run("active", activeCustomer);
    db.prepare("UPDATE subscriptions SET status = ? WHERE user_id = ?")
      .run("expired", expiredCustomer);
    db.prepare("UPDATE subscriptions SET status = ? WHERE user_id = ?")
      .run("suspended", suspendedCustomer);

    const sessions = [
      ["operator-session", 1],
      ["active-session", activeCustomer],
      ["expired-session", expiredCustomer],
      ["suspended-session", suspendedCustomer],
    ].map(([token, userId]) => ({ ...sessionCookie(token), userId }));
    const insertSession = db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)");
    for (const session of sessions) insertSession.run(session.tokenHash, session.userId, Date.now() + 60_000);
    db.prepare("INSERT INTO preferences (user_id, settings_json, updated_at) VALUES (?, ?, ?)")
      .run(activeCustomer, '{"balanceZar":1234}', now);
    db.prepare("INSERT INTO preferences (user_id, settings_json, updated_at) VALUES (?, ?, ?)")
      .run(expiredCustomer, '{"balanceZar":9876}', now);

    const env = { DB: createD1(db) };
    const fetch = (path, token) => worker.fetch(new Request(`https://pipwise.example/api${path}`, {
      headers: token ? { cookie: `pipwise_session=${token}` } : {},
    }), env);

    const loginResponse = await worker.fetch(new Request("https://pipwise.example/api/auth/login", {
      method: "POST",
      headers: {
        origin: "https://pipwise.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ username: "kgosi_fx", password: adminPassword }),
    }), env);
    assert.equal(loginResponse.status, 200);
    assert.equal((await loginResponse.json()).user.role, "admin");
    assert.match(loginResponse.headers.get("set-cookie"), /HttpOnly; Secure; SameSite=Strict/);

    const adminResponse = await fetch("/admin/summary", "operator-session");
    assert.equal(adminResponse.status, 200);
    const adminSummary = await adminResponse.json();
    assert.equal(adminSummary.customers, 3);
    assert.equal(adminSummary.revenue_month_minor, 27300);
    assert.equal(adminSummary.revenue_year_minor, 27300);
    assert.equal(adminSummary.refunds_month_minor, 2500);
    assert.equal(adminSummary.failed_payments, 1);
    assert.equal(adminSummary.upcoming_renewals, 1);
    assert.equal((await fetch("/admin/payments", "operator-session")).status, 200);

    const activeSettings = await fetch("/settings", "active-session");
    assert.equal(activeSettings.status, 200);
    assert.equal((await activeSettings.json()).balanceZar, 1234);
    assert.equal((await fetch("/admin/summary", "active-session")).status, 403);
    assert.equal((await fetch("/settings", "expired-session")).status, 401);
    assert.equal((await fetch("/settings", "suspended-session")).status, 401);
    db.prepare("UPDATE payment_records SET status = 'failed' WHERE subscription_id = ?")
      .run(`subscription-${activeCustomer}`);
    assert.equal((await fetch("/settings", "active-session")).status, 401);

    const plansResponse = await fetch("/plans");
    assert.equal(plansResponse.status, 200);
    const plans = await plansResponse.json();
    assert.equal(plans.length, 2);
    assert.equal(plans.find((plan) => plan.planKey === "monthly").amountMinor, 14900);
    assert.equal(plans.find((plan) => plan.planKey === "annual").amountMinor, 149000);
    assert.ok(plans.every((plan) => plan.enabled && !plan.checkoutEnabled));
    const registrationResponse = await worker.fetch(new Request("https://pipwise.example/api/auth/register", {
      method: "POST",
      headers: { origin: "https://pipwise.example", "content-type": "application/json" },
      body: JSON.stringify({ email: "new@example.test", password: "Unused-Local-Test-123" }),
    }), env);
    assert.equal(registrationResponse.status, 201);
    const registration = await registrationResponse.json();
    assert.equal(registration.user.email, "new@example.test");
    assert.equal(registration.user.emailVerified, false);
    assert.equal(registration.user.entitled, false);
    assert.match(registrationResponse.headers.get("set-cookie"), /HttpOnly; Secure; SameSite=Strict/);
    assert.deepEqual(await (await fetch("/auth/setup-status")).json(), { setupAvailable: false });

    const createPlanResponse = await worker.fetch(new Request("https://pipwise.example/api/admin/plans", {
      method: "POST",
      headers: {
        origin: "https://pipwise.example",
        "content-type": "application/json",
        cookie: "pipwise_session=operator-session",
      },
      body: JSON.stringify({
        planKey: "quarterly",
        name: "Quarterly",
        description: "Three months of access.",
        intervalMonths: 3,
        amountMinor: 39900,
        enabled: true,
        features: ["Research workspace"],
      }),
    }), env);
    assert.equal(createPlanResponse.status, 409);

    const createDraftPlanResponse = await worker.fetch(new Request("https://pipwise.example/api/admin/plans", {
      method: "POST",
      headers: {
        origin: "https://pipwise.example",
        "content-type": "application/json",
        cookie: "pipwise_session=operator-session",
      },
      body: JSON.stringify({
        planKey: "quarterly",
        name: "Quarterly",
        description: "Not available for checkout.",
        intervalMonths: 3,
        amountMinor: 39900,
        enabled: false,
        features: ["Research workspace"],
      }),
    }), env);
    assert.equal(createDraftPlanResponse.status, 201);

    const draftPlanResponse = await worker.fetch(new Request("https://pipwise.example/api/admin/plans", {
      method: "POST",
      headers: {
        origin: "https://pipwise.example",
        "content-type": "application/json",
        cookie: "pipwise_session=operator-session",
      },
      body: JSON.stringify({
        planKey: "draft-plan",
        name: "Draft",
        description: "Not available publicly.",
        intervalMonths: 1,
        amountMinor: null,
        enabled: false,
        features: [],
      }),
    }), env);
    assert.equal(draftPlanResponse.status, 201);

    const updatePlanResponse = await worker.fetch(new Request("https://pipwise.example/api/admin/plans/monthly", {
      method: "PUT",
      headers: {
        origin: "https://pipwise.example",
        "content-type": "application/json",
        cookie: "pipwise_session=operator-session",
      },
      body: JSON.stringify({
        name: "Monthly",
        description: "Future product description only.",
        intervalMonths: 1,
        amountMinor: 19900,
        enabled: true,
        features: ["Research workspace"],
      }),
    }), env);
    assert.equal(updatePlanResponse.status, 409);

    const updatePlanDescriptionResponse = await worker.fetch(new Request("https://pipwise.example/api/admin/plans/monthly", {
      method: "PUT",
      headers: {
        origin: "https://pipwise.example",
        "content-type": "application/json",
        cookie: "pipwise_session=operator-session",
      },
      body: JSON.stringify({
        name: "Monthly",
        description: "Updated product description only.",
        intervalMonths: 1,
        amountMinor: 14900,
        enabled: true,
        features: ["Research workspace"],
      }),
    }), env);
    assert.equal(updatePlanDescriptionResponse.status, 200);
    assert.equal((await updatePlanDescriptionResponse.json()).version, 3);
    assert.equal(db.prepare(
      "SELECT accepted_amount_minor FROM subscriptions WHERE user_id = ?"
    ).get(activeCustomer).accepted_amount_minor, 14900);
    assert.equal(db.prepare(
      "SELECT COUNT(*) AS count FROM plan_price_history WHERE plan_key = 'monthly'"
    ).get().count, 3);
    const updatedPublicPlans = await (await fetch("/plans")).json();
    assert.ok(!updatedPublicPlans.some((plan) => plan.planKey === "quarterly"));
    assert.ok(!updatedPublicPlans.some((plan) => plan.planKey === "draft-plan"));
    assert.equal(updatedPublicPlans.find((plan) => plan.planKey === "monthly").amountMinor, 14900);
  } finally {
    db.close();
  }
});

test("legacy sole-operator login works without SaaS tables and preserves sessions", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(await readFile(new URL("../schema.sql", import.meta.url), "utf8"));
    const password = "Legacy-Test-Admin-Password-123";
    const salt = webcrypto.getRandomValues(new Uint8Array(16));
    db.prepare(
      "INSERT INTO users (username, password_hash, password_salt, created_at) VALUES (?, ?, ?, ?)"
    ).run("kgosi_fx", await passwordHash(password, salt), Buffer.from(salt).toString("base64"), new Date().toISOString());
    assert.throws(() => db.prepare(
      `SELECT id, username, email, password_hash, password_salt, role, status,
         CASE WHEN role = 'admin' THEN 1 ELSE EXISTS (
           SELECT 1 FROM subscriptions
           WHERE subscriptions.user_id = users.id AND subscriptions.status = 'active'
             AND subscriptions.current_period_end > ?
         ) END AS entitled
       FROM users WHERE username = ?`
    ).get(new Date().toISOString(), "kgosi_fx"), /no such table: subscriptions/);
    const response = await worker.fetch(new Request("https://pipwise.example/api/auth/login", {
      method: "POST",
      headers: {
        origin: "https://pipwise.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ username: "kgosi_fx", password }),
    }), { DB: createD1(db) });

    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).user, {
      id: 1,
      username: "kgosi_fx",
      email: null,
      emailVerified: false,
      role: "admin",
      entitled: true,
    });
    const cookie = response.headers.get("set-cookie").split(";", 1)[0];
    const sessionResponse = await worker.fetch(new Request("https://pipwise.example/api/auth/me", {
      headers: { cookie },
    }), { DB: createD1(db) });
    assert.equal(sessionResponse.status, 200);
    assert.equal((await sessionResponse.json()).user.role, "admin");
  } finally {
    db.close();
  }
});

test("login D1 errors are logged without request credentials", async () => {
  const originalError = console.error;
  const logs = [];
  try {
    console.error = (...args) => logs.push(args);
    const password = "Never-Log-This-Password-123";
    const token = "Never-Log-This-Session-Token";
    const response = await worker.fetch(new Request("https://pipwise.example/api/auth/login", {
      method: "POST",
      headers: {
        origin: "https://pipwise.example",
        "content-type": "application/json",
        cookie: `pipwise_session=${token}`,
      },
      body: JSON.stringify({ username: "kgosi_fx", password }),
    }), {
      DB: {
        prepare: () => ({
          bind() {
            return this;
          },
          async first() {
            throw new Error("D1_ERROR: no such table: auth_limits");
          },
        }),
      },
    });

    assert.equal(response.status, 503);
    assert.equal(logs.length, 1);
    assert.equal(logs[0][1].operation, "POST /api/auth/login auth_limits lookup");
    assert.match(logs[0][1].message, /no such table: auth_limits/);
    assert.doesNotMatch(JSON.stringify(logs), /kgosi_fx|Never-Log-This-Password-123|Never-Log-This-Session-Token/);
  } finally {
    console.error = originalError;
  }
});
