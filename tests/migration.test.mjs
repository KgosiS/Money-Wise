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
    assert.equal(
      db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'idx_only_one_private_user'").get().sql,
      "CREATE UNIQUE INDEX idx_only_one_private_user ON users ((1))",
    );
    assert.equal(
      db.prepare("SELECT type, pk FROM pragma_table_info('users') WHERE name = 'id'").get().type,
      "INTEGER",
    );
    assert.equal(db.prepare("SELECT pk FROM pragma_table_info('users') WHERE name = 'id'").get().pk, 1);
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
    assert.deepEqual(
      db.prepare("SELECT username FROM users WHERE role = 'admin'").all().map(({ username }) => username),
      ["kgosi_fx"],
    );
    assert.equal(
      db.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE name = 'idx_only_one_private_user'").get().count,
      0,
    );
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
    const customerUserId = Number(db.prepare(
      "INSERT INTO users (username, password_hash, password_salt, created_at) VALUES ('customer', 'hash', 'salt', '2026-01-02')"
    ).run().lastInsertRowid);
    db.prepare(
      `INSERT INTO activation_invitations
        (id, token_hash, customer_email, payment_reference, subscription_id, expires_at, created_at)
       VALUES ('verified-invitation', 'verified-invitation-token', 'kgosi@example.test',
         'verified-ref', 'verified-sub', 2000000000, '2026-01-03')`
    ).run();
    db.prepare(
      `INSERT INTO payment_records
        (id, provider, provider_reference, customer_email, plan_key, amount_minor, currency, status,
         user_id, subscription_id, period_start, period_end, created_at, verified_at)
       VALUES ('backup-verified-payment', 'test-provider', 'backup-verified-ref', 'kgosi@example.test',
         'monthly', 14900, 'ZAR', 'successful', 1, 'verified-sub', '2026-01-03', '2026-02-03',
         '2026-01-03', '2026-01-03')`
    ).run();
    assert.throws(() => db.prepare(
      `INSERT INTO activation_invitations
        (id, token_hash, customer_email, payment_reference, subscription_id, expires_at, created_at)
       VALUES ('wrong-email-invitation', 'wrong-email-token', 'other@example.test',
         'verified-ref', 'verified-sub', 2000000000, '2026-01-03')`
    ).run(), /activation invitation requires a matching verified payment/);
    assert.throws(() => db.prepare(
      `INSERT INTO payment_records
        (id, provider, provider_reference, customer_email, plan_key, amount_minor, currency, status,
         user_id, subscription_id, period_start, period_end, created_at, verified_at, refunded_at)
       VALUES ('invalid-partial-refund', 'test-provider', 'invalid-partial-refund-ref',
         'kgosi@example.test', 'monthly', 14900, 'ZAR', 'partially_refunded', 1, 'verified-sub',
         '2026-01-03', '2026-02-03', '2026-01-03', '2026-01-03', '2026-01-04')`
    ).run(), /CHECK constraint failed/);
    assert.throws(() => db.prepare(
      `INSERT INTO payment_records
        (id, provider, provider_reference, customer_email, plan_key, amount_minor, currency, status,
         user_id, subscription_id, period_start, period_end, created_at, verified_at,
         refund_amount_minor, refunded_at)
       VALUES ('successful-but-refunded', 'test-provider', 'successful-but-refunded-ref',
         'kgosi@example.test', 'monthly', 14900, 'ZAR', 'successful', 1, 'verified-sub',
         '2026-01-03', '2026-02-03', '2026-01-03', '2026-01-03', 14900, '2026-01-04')`
    ).run(), /CHECK constraint failed/);
    db.prepare("UPDATE subscriptions SET status = 'active' WHERE id = 'verified-sub'").run();
    assert.equal(db.prepare("SELECT status FROM subscriptions WHERE id = 'verified-sub'").get().status, "active");
    db.prepare(
      `UPDATE payment_records
       SET status = 'partially_refunded', refund_amount_minor = 1000, refunded_at = '2026-01-04'
       WHERE id = 'verified-payment'`
    ).run();
    assert.equal(db.prepare("SELECT status FROM subscriptions WHERE id = 'verified-sub'").get().status, "active");
    assert.equal(
      db.prepare("SELECT COUNT(*) AS count FROM activation_invitations WHERE id = 'verified-invitation'").get().count,
      1,
    );
    db.prepare(
      `UPDATE payment_records
       SET status = 'refunded', refund_amount_minor = amount_minor, refunded_at = '2026-01-05'
       WHERE id = 'verified-payment'`
    ).run();
    assert.equal(db.prepare("SELECT status FROM subscriptions WHERE id = 'verified-sub'").get().status, "active");
    assert.equal(
      db.prepare("SELECT COUNT(*) AS count FROM activation_invitations WHERE id = 'verified-invitation'").get().count,
      0,
    );
    db.prepare("UPDATE payment_records SET status = 'failed' WHERE id = 'backup-verified-payment'").run();
    assert.equal(db.prepare("SELECT status FROM subscriptions WHERE id = 'verified-sub'").get().status, "suspended");

    db.prepare(
      `INSERT INTO subscriptions
        (id, user_id, plan_key, plan_version, accepted_plan_name, accepted_interval_months,
         accepted_amount_minor, accepted_currency, price_accepted_at, terms_version, terms_accepted_at,
         risk_disclosure_version, risk_disclosure_accepted_at, provider, status, current_period_start,
         current_period_end, created_at, updated_at)
       VALUES ('mismatched-user-sub', 1, 'monthly', 1, 'Monthly', 1, 14900, 'ZAR', '2026-01-03',
         'terms-v1', '2026-01-03', 'risk-v1', '2026-01-03', 'test-provider',
         'pending_payment', '2026-01-03', '2026-02-03', '2026-01-03', '2026-01-03')`
    ).run();
    db.prepare(
      `INSERT INTO payment_records
        (id, provider, provider_reference, customer_email, plan_key, amount_minor, currency, status,
         user_id, subscription_id, period_start, period_end, created_at, verified_at)
       VALUES ('mismatched-user-payment', 'test-provider', 'mismatched-user-ref',
         'customer@example.test', 'monthly', 14900, 'ZAR', 'successful', ?, 'mismatched-user-sub',
         '2026-01-03', '2026-02-03', '2026-01-03', '2026-01-03')`
    ).run(customerUserId);
    assert.throws(
      () => db.prepare("UPDATE subscriptions SET status = 'active' WHERE id = 'mismatched-user-sub'").run(),
      /active subscription requires a matching verified payment/,
    );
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
    db.prepare(
      `INSERT INTO activation_invitations
        (id, token_hash, customer_email, payment_reference, subscription_id, expires_at, created_at)
       VALUES ('deleted-payment-invitation', 'deleted-payment-invitation-token', 'kgosi@example.test',
         'deleted-ref', 'deleted-payment-sub', 2000000000, '2026-01-03')`
    ).run();
    db.prepare("UPDATE subscriptions SET status = 'active' WHERE id = 'deleted-payment-sub'").run();
    db.prepare("DELETE FROM payment_records WHERE id = 'deleted-payment'").run();
    assert.equal(
      db.prepare("SELECT status FROM subscriptions WHERE id = 'deleted-payment-sub'").get().status,
      "suspended",
    );
    assert.equal(
      db.prepare("SELECT COUNT(*) AS count FROM activation_invitations WHERE id = 'deleted-payment-invitation'").get().count,
      0,
    );
    assert.equal(db.prepare("SELECT role FROM users WHERE username = 'customer'").get().role, "customer");
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin'").get().count, 1);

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

test("migration preconditions fail closed for object-name conflicts and an unexpected legacy schema", async () => {
  const schemaSql = await readFile(new URL("../schema.sql", import.meta.url), "utf8");
  const migrationSql = await readFile(new URL("../migrations/0001_paid_platform.sql", import.meta.url), "utf8");
  const conflicts = [
    ["table", "CREATE TABLE plans (id INTEGER)"],
    ["view", "CREATE VIEW plans AS SELECT 1 AS id"],
    ["index", "CREATE INDEX idx_users_email_unique ON users(username)"],
    ["trigger", "CREATE TRIGGER subscriptions_active_requires_verified_payment_update AFTER UPDATE ON users BEGIN SELECT 1; END"],
    ["legacy index", "DROP INDEX idx_only_one_private_user; CREATE INDEX idx_only_one_private_user ON users(created_at)"],
  ];

  for (const [objectType, createConflict] of conflicts) {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(schemaSql);
      db.prepare(
        "INSERT INTO users (username, password_hash, password_salt, created_at) VALUES ('kgosi_fx', 'hash', 'salt', '2026-01-01')"
      ).run();
      db.exec(createConflict);

      assert.throws(() => {
        db.exec("BEGIN");
        try {
          db.exec(migrationSql);
          db.exec("COMMIT");
        } catch (cause) {
          db.exec("ROLLBACK");
          throw cause;
        }
      }, /CHECK constraint failed/, objectType);
      assert.equal(db.prepare("SELECT COUNT(*) AS count FROM pragma_table_info('users') WHERE name = 'role'").get().count, 0);
    } finally {
      db.close();
    }
  }

  const interruptedDb = new DatabaseSync(":memory:");
  try {
    interruptedDb.exec(schemaSql);
    interruptedDb.prepare(
      "INSERT INTO users (username, password_hash, password_salt, created_at) VALUES ('kgosi_fx', 'hash', 'salt', '2026-01-01')"
    ).run();
    interruptedDb.exec(
      "CREATE TABLE _pipwise_paid_platform_precondition (ok INTEGER NOT NULL CHECK (ok = 1))"
    );
    assert.throws(() => interruptedDb.exec(migrationSql), /already exists/);
    assert.equal(
      interruptedDb.prepare("SELECT COUNT(*) AS count FROM pragma_table_info('users') WHERE name = 'role'").get().count,
      0,
    );
  } finally {
    interruptedDb.close();
  }

  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        password_salt TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX idx_only_one_private_user ON users ((1));
      INSERT INTO users VALUES ('1', 'kgosi_fx', 'hash', 'salt', '2026-01-01');
    `);
    assert.throws(() => {
      db.exec("BEGIN");
      try {
        db.exec(migrationSql);
        db.exec("COMMIT");
      } catch (cause) {
        db.exec("ROLLBACK");
        throw cause;
      }
    }, /CHECK constraint failed/, "users.id must be INTEGER PRIMARY KEY");
  } finally {
    db.close();
  }

  const compositeDb = new DatabaseSync(":memory:");
  try {
    compositeDb.exec(`
      CREATE TABLE users (
        id INTEGER NOT NULL,
        username TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        password_salt TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (id, username)
      );
      CREATE UNIQUE INDEX idx_only_one_private_user ON users ((1));
      INSERT INTO users VALUES (1, 'kgosi_fx', 'hash', 'salt', '2026-01-01');
    `);
    assert.throws(() => {
      compositeDb.exec("BEGIN");
      try {
        compositeDb.exec(migrationSql);
        compositeDb.exec("COMMIT");
      } catch (cause) {
        compositeDb.exec("ROLLBACK");
        throw cause;
      }
    }, /CHECK constraint failed/, "users.id must be the sole INTEGER PRIMARY KEY");
    assert.equal(
      compositeDb.prepare(
        "SELECT COUNT(*) AS count FROM pragma_table_info('users') WHERE name = 'role'"
      ).get().count,
      0,
    );
  } finally {
    compositeDb.close();
  }
});

test("billing lifecycle migration extends paid-platform tables without weakening constraints", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(await readFile(new URL("../schema.sql", import.meta.url), "utf8"));
    db.prepare(
      "INSERT INTO users (username, password_hash, password_salt, created_at) VALUES ('kgosi_fx', 'hash', 'salt', '2026-01-01')"
    ).run();
    db.exec(await readFile(new URL("../migrations/0001_paid_platform.sql", import.meta.url), "utf8"));
    db.exec(await readFile(new URL("../migrations/0002_paystack_billing.sql", import.meta.url), "utf8"));
    db.exec(await readFile(new URL("../migrations/0003_subscription_lifecycle.sql", import.meta.url), "utf8"));

    assert.deepEqual(
      db.prepare("SELECT name FROM pragma_table_info('payment_records') WHERE name LIKE 'checkout_%' ORDER BY name")
        .all().map(({ name }) => name),
      ["checkout_expires_at", "checkout_last_checked_at", "checkout_url"],
    );
    assert.equal(
      db.prepare("SELECT COUNT(*) AS count FROM pragma_table_info('payment_records') WHERE name = 'activation_origin'").get().count,
      1,
    );
    assert.ok(db.prepare("PRAGMA foreign_key_list(payment_refunds)").all()
      .some((key) => key.table === "payment_records" &&
        key.from === "payment_reference" && key.to === "provider_reference"));
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    assert.throws(() => db.prepare(
      `INSERT INTO payment_refunds
        (provider_refund_reference, payment_reference, amount_minor, currency, status, created_at, updated_at)
       VALUES ('invalid-refund', 'missing-payment', 100, 'ZAR', 'processed', '2026-01-01', '2026-01-01')`
    ).run(), /FOREIGN KEY constraint failed/);
  } finally {
    db.close();
  }
});

test("customer-first migration adds an unverified-email marker and opens the checkout switch without changing accounts", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(await readFile(new URL("../schema.sql", import.meta.url), "utf8"));
    db.prepare(
      "INSERT INTO users (username, password_hash, password_salt, created_at) VALUES ('kgosi_fx', 'existing-hash', 'existing-salt', '2026-01-01')"
    ).run();
    db.exec(await readFile(new URL("../migrations/0001_paid_platform.sql", import.meta.url), "utf8"));
    db.exec(await readFile(new URL("../migrations/0002_paystack_billing.sql", import.meta.url), "utf8"));
    db.exec(await readFile(new URL("../migrations/0003_subscription_lifecycle.sql", import.meta.url), "utf8"));
    db.exec(await readFile(new URL("../migrations/0004_customer_first_checkout.sql", import.meta.url), "utf8"));

    assert.deepEqual(
      { ...db.prepare("SELECT username, email, password_hash, password_salt, role, email_verified_at FROM users").get() },
      {
        username: "kgosi_fx",
        email: null,
        password_hash: "existing-hash",
        password_salt: "existing-salt",
        role: "admin",
        email_verified_at: null,
      },
    );
    assert.equal(
      db.prepare("SELECT setting_value FROM site_settings WHERE setting_key = 'checkout_enabled'").get().setting_value,
      "true",
    );
    assert.deepEqual(
      db.prepare("SELECT plan_key, version, amount_minor FROM plans ORDER BY interval_months").all()
        .map((plan) => ({ ...plan })),
      [
        { plan_key: "monthly", version: 2, amount_minor: 14900 },
        { plan_key: "annual", version: 2, amount_minor: 149000 },
      ],
    );
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM plan_price_history").get().count, 4);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    db.close();
  }
});

test("unverified-email migration drops only the unique contact-email index", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(await readFile(new URL("../schema.sql", import.meta.url), "utf8"));
    db.prepare(
      "INSERT INTO users (username, password_hash, password_salt, created_at) VALUES ('kgosi_fx', 'existing-hash', 'existing-salt', '2026-01-01')"
    ).run();
    db.exec(await readFile(new URL("../migrations/0001_paid_platform.sql", import.meta.url), "utf8"));
    db.exec(await readFile(new URL("../migrations/0002_paystack_billing.sql", import.meta.url), "utf8"));
    db.exec(await readFile(new URL("../migrations/0003_subscription_lifecycle.sql", import.meta.url), "utf8"));
    db.exec(await readFile(new URL("../migrations/0004_customer_first_checkout.sql", import.meta.url), "utf8"));
    db.prepare(
      "INSERT INTO users (username, email, password_hash, password_salt, created_at) VALUES (?, ?, ?, ?, ?)"
    ).run("existing-customer", "shared@example.test", "customer-hash", "customer-salt", "2026-01-01");

    db.exec(await readFile(new URL("../migrations/0005_unverified_email_contact.sql", import.meta.url), "utf8"));
    db.prepare(
      "INSERT INTO users (username, email, password_hash, password_salt, created_at) VALUES (?, ?, ?, ?, ?)"
    ).run("another-customer", "shared@example.test", "another-hash", "another-salt", "2026-12-11");

    assert.deepEqual(
      { ...db.prepare("SELECT username, email, password_hash, password_salt FROM users WHERE username = 'existing-customer'").get() },
      {
        username: "existing-customer",
        email: "shared@example.test",
        password_hash: "customer-hash",
        password_salt: "customer-salt",
      },
    );
    assert.equal(
      db.prepare("SELECT COUNT(*) AS count FROM users WHERE lower(email) = lower(?)").get("shared@example.test").count,
      2,
    );
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    db.close();
  }
});

test("recommendation history migration preserves users, reports and manual trades", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(await readFile(new URL("../schema.sql", import.meta.url), "utf8"));
    db.prepare(
      "INSERT INTO users (username, password_hash, password_salt, created_at) VALUES ('kgosi_fx', 'existing-hash', 'existing-salt', '2026-01-01')"
    ).run();
    for (const migration of [
      "0001_paid_platform.sql",
      "0002_paystack_billing.sql",
      "0003_subscription_lifecycle.sql",
      "0004_customer_first_checkout.sql",
      "0005_unverified_email_contact.sql",
    ]) {
      db.exec(await readFile(new URL(`../migrations/${migration}`, import.meta.url), "utf8"));
    }
    db.prepare(
      "INSERT INTO reports (user_id, trading_day, report_json, created_at, updated_at) VALUES (1, '2026-12-17', '{\"recommendation\":\"NO TRADE\"}', '2026-12-17T00:00:00Z', '2026-12-17T00:00:00Z')"
    ).run();
    db.prepare(
      "INSERT INTO trades (id, user_id, trading_day, side, entry, stop_loss, take_profit, units, entry_time, status, created_at, updated_at) VALUES ('manual-trade', 1, '2026-12-17', 'BUY', 1.25, 1.24, 1.27, 1000, '2026-12-17T00:00:00Z', 'OPEN', '2026-12-17T00:00:00Z', '2026-12-17T00:00:00Z')"
    ).run();

    db.exec(await readFile(new URL("../migrations/0006_recommendation_history.sql", import.meta.url), "utf8"));

    assert.equal(db.prepare("SELECT username FROM users WHERE id = 1").get().username, "kgosi_fx");
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM reports WHERE user_id = 1").get().count, 1);
    assert.equal(db.prepare("SELECT id FROM trades WHERE user_id = 1").get().id, "manual-trade");
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM recommendations WHERE user_id = 1").get().count, 0);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    db.close();
  }
});
