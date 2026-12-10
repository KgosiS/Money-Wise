import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";

test("paid-platform migration preserves existing account data and bootstraps the owner as admin", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(await readFile(new URL("../schema.sql", import.meta.url), "utf8"));
    db.prepare(
      "INSERT INTO users (username, password_hash, password_salt, created_at) VALUES (?, ?, ?, ?)"
    ).run("kgosi_fx", "existing-hash", "existing-salt", "2026-01-01T00:00:00.000Z");
    db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, 1, ?)")
      .run("existing-session-hash", Date.now() + 60_000);
    db.prepare(
      "INSERT INTO preferences (user_id, settings_json, updated_at) VALUES (1, ?, ?)"
    ).run('{"balanceZar":450}', "2026-01-01T00:00:00.000Z");
    db.prepare(
      "INSERT INTO reports (user_id, trading_day, report_json, created_at, updated_at) VALUES (1, ?, ?, ?, ?)"
    ).run("2026-01-01", '{"recommendation":"NO TRADE"}', "2026-01-01", "2026-01-01");
    db.prepare(
      "INSERT INTO trades (id, user_id, trading_day, side, entry, stop_loss, take_profit, units, entry_time, status, created_at, updated_at) VALUES (?, 1, ?, 'BUY', 1.2, 1.19, 1.22, 1000, ?, 'OPEN', ?, ?)"
    ).run("legacy-trade", "2026-01-01", "2026-01-01", "2026-01-01", "2026-01-01");
    db.prepare(
      "INSERT INTO news_events (id, user_id, currency, title, risk, created_at) VALUES (?, 1, 'USD', ?, 'LOW', ?)"
    ).run("legacy-event", "Legacy event", "2026-01-01");

    const migrationSql = await readFile(new URL("../migrations/0001_paid_platform.sql", import.meta.url), "utf8");
    db.exec(migrationSql);

    assert.deepEqual({ ...db.prepare("SELECT username, password_hash, password_salt, role, status FROM users WHERE id = 1").get() }, {
      username: "kgosi_fx",
      password_hash: "existing-hash",
      password_salt: "existing-salt",
      role: "admin",
      status: "active",
    });
    assert.equal(
      db.prepare("SELECT token_hash FROM sessions WHERE user_id = 1").get().token_hash,
      "existing-session-hash",
    );
    assert.equal(db.prepare("SELECT settings_json FROM preferences WHERE user_id = 1").get().settings_json, '{"balanceZar":450}');
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM reports WHERE user_id = 1").get().count, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM trades WHERE user_id = 1").get().count, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM news_events WHERE user_id = 1").get().count, 1);
    assert.deepEqual(
      db.prepare("SELECT plan_key, amount_minor, enabled, currency FROM plans ORDER BY interval_months").all()
        .map((row) => ({ ...row })),
      [
        { plan_key: "monthly", amount_minor: 14900, enabled: 1, currency: "ZAR" },
        { plan_key: "annual", amount_minor: 149000, enabled: 1, currency: "ZAR" },
      ]
    );
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM plan_price_history").get().count, 2);
    assert.ok(db.prepare("PRAGMA foreign_key_list(payment_records)").all()
      .some((key) => key.table === "subscriptions" && key.from === "subscription_id" && key.to === "id"));
    assert.equal(
      db.prepare("SELECT setting_value FROM site_settings WHERE setting_key = 'checkout_enabled'").get().setting_value,
      "false",
    );
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    assert.throws(() => db.prepare(
      `INSERT INTO subscriptions
        (id, user_id, plan_key, plan_version, accepted_plan_name, accepted_interval_months,
         accepted_amount_minor, accepted_currency, price_accepted_at, terms_version, terms_accepted_at,
         risk_disclosure_version, risk_disclosure_accepted_at, provider, status, created_at, updated_at)
       VALUES ('orphan-active', NULL, 'monthly', 1, 'Monthly', 1, 14900, 'ZAR', '2026-01-03',
         'terms-v1', '2026-01-03', 'risk-v1', '2026-01-03', NULL, 'active', '2026-01-03', '2026-01-03')`
    ).run(), /active subscription requires a matching verified payment/);
    db.prepare(
      `INSERT INTO subscriptions
        (id, user_id, plan_key, plan_version, accepted_plan_name, accepted_interval_months,
         accepted_amount_minor, accepted_currency, price_accepted_at, terms_version, terms_accepted_at,
         risk_disclosure_version, risk_disclosure_accepted_at, provider, status, current_period_start,
         current_period_end, created_at, updated_at)
       VALUES ('verified-sub', 1, 'monthly', 1, 'Monthly', 1, 14900, 'ZAR', '2026-01-03',
         'terms-v1', '2026-01-03', 'risk-v1', '2026-01-03', 'test-provider',
         'pending_payment', '2026-01-03', '2026-02-03', '2026-01-03', '2026-01-03')`
    ).run();
    db.prepare(
      `INSERT INTO payment_records
        (id, provider, provider_reference, customer_email, plan_key, amount_minor, currency, status,
         user_id, subscription_id, period_start, period_end, created_at, verified_at)
       VALUES ('verified-payment', 'test-provider', 'verified-ref', 'kgosi@example.test', 'monthly',
         14900, 'ZAR', 'successful', 1, 'verified-sub', '2026-01-03', '2026-02-03',
         '2026-01-03', '2026-01-03')`
    ).run();
    assert.throws(() => db.prepare(
      `INSERT INTO payment_records
        (id, provider, provider_reference, customer_email, plan_key, amount_minor, currency, status,
         user_id, subscription_id, period_start, period_end, created_at, verified_at, refunded_at)
       VALUES ('invalid-partial-refund', 'test-provider', 'invalid-partial-refund-ref',
         'kgosi@example.test', 'monthly', 14900, 'ZAR', 'partially_refunded', 1, 'verified-sub',
         '2026-01-03', '2026-02-03', '2026-01-03', '2026-01-03', '2026-01-04')`
    ).run(), /CHECK constraint failed/);
    db.prepare("UPDATE subscriptions SET status = 'active' WHERE id = 'verified-sub'").run();
    assert.equal(db.prepare("SELECT status FROM subscriptions WHERE id = 'verified-sub'").get().status, "active");
    db.prepare("UPDATE payment_records SET status = 'failed' WHERE id = 'verified-payment'").run();
    assert.equal(db.prepare("SELECT status FROM subscriptions WHERE id = 'verified-sub'").get().status, "suspended");
    db.prepare(
      `INSERT INTO subscriptions
        (id, user_id, plan_key, plan_version, accepted_plan_name, accepted_interval_months,
         accepted_amount_minor, accepted_currency, price_accepted_at, terms_version, terms_accepted_at,
         risk_disclosure_version, risk_disclosure_accepted_at, provider, status, current_period_start,
         current_period_end, created_at, updated_at)
       VALUES ('deleted-payment-sub', 1, 'monthly', 1, 'Monthly', 1, 14900, 'ZAR', '2026-01-03',
         'terms-v1', '2026-01-03', 'risk-v1', '2026-01-03', 'test-provider',
         'pending_payment', '2026-01-03', '2026-02-03', '2026-01-03', '2026-01-03')`
    ).run();
    db.prepare(
      `INSERT INTO payment_records
        (id, provider, provider_reference, customer_email, plan_key, amount_minor, currency, status,
         user_id, subscription_id, period_start, period_end, created_at, verified_at)
       VALUES ('deleted-payment', 'test-provider', 'deleted-ref', 'kgosi@example.test', 'monthly',
         14900, 'ZAR', 'successful', 1, 'deleted-payment-sub', '2026-01-03', '2026-02-03',
         '2026-01-03', '2026-01-03')`
    ).run();
    db.prepare("UPDATE subscriptions SET status = 'active' WHERE id = 'deleted-payment-sub'").run();
    db.prepare("DELETE FROM payment_records WHERE id = 'deleted-payment'").run();
    assert.equal(
      db.prepare("SELECT status FROM subscriptions WHERE id = 'deleted-payment-sub'").get().status,
      "suspended",
    );
    db.prepare(
      "INSERT INTO users (username, password_hash, password_salt, created_at) VALUES ('customer', 'hash', 'salt', '2026-01-02')"
    ).run();
    assert.equal(db.prepare("SELECT role FROM users WHERE username = 'customer'").get().role, "customer");
    db.prepare(
      "INSERT INTO users (username, password_hash, password_salt, role, status, created_at) VALUES ('second-admin', 'hash', 'salt', 'admin', 'active', '2026-01-02')"
    ).run();
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin'").get().count, 2);

    assert.throws(() => {
      db.exec("BEGIN TRANSACTION");
      try {
        db.exec(migrationSql);
        db.exec("COMMIT");
      } catch (cause) {
        db.exec("ROLLBACK");
        throw cause;
      }
    }, /CHECK constraint failed/);
    assert.equal(
      db.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE name = '_pipwise_paid_platform_precondition'").get().count,
      0,
    );
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM trades WHERE user_id = 1").get().count, 1);
  } finally {
    db.close();
  }
});
