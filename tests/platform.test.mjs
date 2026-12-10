import test from "node:test";
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import worker from "../worker.mjs";

function createD1(db) {
  const prepare = (sql) => {
    let values = [];
    return {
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
  };
  return { prepare };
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

    const insertCustomer = db.prepare(
      "INSERT INTO users (username, email, password_hash, password_salt, status, created_at) VALUES (?, ?, 'hash', 'salt', ?, ?)"
    );
    const activeCustomer = Number(insertCustomer.run("active-customer", "active@example.test", "active", new Date().toISOString()).lastInsertRowid);
    const expiredCustomer = Number(insertCustomer.run("expired-customer", "expired@example.test", "active", new Date().toISOString()).lastInsertRowid);
    const suspendedCustomer = Number(insertCustomer.run("suspended-customer", "suspended@example.test", "suspended", new Date().toISOString()).lastInsertRowid);
    const now = new Date().toISOString();
    const addSubscription = db.prepare(
      "INSERT INTO subscriptions (id, user_id, plan_key, provider, status, current_period_start, current_period_end, created_at, updated_at) VALUES (?, ?, 'monthly', 'paystack', 'active', ?, ?, ?, ?)"
    );
    for (const [userId, end] of [
      [activeCustomer, new Date(Date.now() + 60_000).toISOString()],
      [expiredCustomer, new Date(Date.now() - 60_000).toISOString()],
      [suspendedCustomer, new Date(Date.now() + 60_000).toISOString()],
    ]) {
      addSubscription.run(`subscription-${userId}`, userId, now, end, now, now);
    }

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
    assert.equal((await adminResponse.json()).customers, 3);

    const activeSettings = await fetch("/settings", "active-session");
    assert.equal(activeSettings.status, 200);
    assert.equal((await activeSettings.json()).balanceZar, 1234);
    assert.equal((await fetch("/admin/summary", "active-session")).status, 403);
    assert.equal((await fetch("/settings", "expired-session")).status, 401);
    assert.equal((await fetch("/settings", "suspended-session")).status, 401);

    const plansResponse = await fetch("/plans");
    assert.equal(plansResponse.status, 200);
    const plans = await plansResponse.json();
    assert.equal(plans.length, 2);
    assert.ok(plans.every((plan) => plan.amountMinor === null && !plan.enabled && !plan.checkoutEnabled));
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
      role: "admin",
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
