import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
    };
  };
  return { prepare };
}

function sessionCookie(token) {
  const tokenHash = createHash("sha256").update(token).digest("base64");
  return { tokenHash, cookie: `pipwise_session=${token}` };
}

test("platform authorization enforces subscriptions, roles and per-user settings", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(await readFile(new URL("../schema.sql", import.meta.url), "utf8"));
    db.prepare(
      "INSERT INTO users (username, password_hash, password_salt, created_at) VALUES ('operator', 'hash', 'salt', ?)"
    ).run(new Date().toISOString());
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
