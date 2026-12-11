-- Apply only through Wrangler's D1 migration workflow; do not paste into the dashboard SQL Console.
CREATE TABLE _pipwise_paid_platform_precondition (
  ok INTEGER NOT NULL CHECK (ok = 1)
);

INSERT INTO _pipwise_paid_platform_precondition (ok)
SELECT CASE WHEN
  (SELECT COUNT(*) FROM pragma_table_info('users')
    WHERE name IN ('id', 'username', 'password_hash', 'password_salt', 'created_at')) = 5
  AND
  (SELECT COUNT(*) FROM pragma_table_info('users')
    WHERE name IN ('email', 'role', 'status', 'terms_version', 'terms_accepted_at',
      'risk_disclosure_version', 'risk_disclosure_accepted_at')) = 0
  AND (SELECT COUNT(*) FROM pragma_table_info('users') WHERE pk > 0) = 1
  AND (SELECT COUNT(*) FROM pragma_table_info('users')
    WHERE name = 'id' AND upper(type) = 'INTEGER' AND pk = 1) = 1
  AND (SELECT COUNT(*) FROM users) = 1
  AND (SELECT COUNT(*) FROM users WHERE username = 'kgosi_fx') = 1
  AND (SELECT COUNT(*) FROM sqlite_schema
    WHERE type = 'index'
      AND name = 'idx_only_one_private_user'
      AND tbl_name = 'users'
      AND sql = 'CREATE UNIQUE INDEX idx_only_one_private_user ON users ((1))') = 1
  AND (SELECT COUNT(*) FROM pragma_index_list('users')
    WHERE name = 'idx_only_one_private_user' AND "unique" = 1 AND partial = 0) = 1
  AND NOT EXISTS (SELECT 1 FROM sqlite_schema
    WHERE name IN (
      'plans', 'plan_price_history', 'subscriptions', 'payment_records',
      'activation_invitations', 'webhook_events', 'admin_audit_log',
      'site_settings', 'customer_notifications'
    )
      AND type IN ('table', 'view', 'index', 'trigger'))
  AND NOT EXISTS (SELECT 1 FROM sqlite_schema
    WHERE name IN (
      'idx_users_email_unique',
      'idx_subscriptions_user_status',
      'idx_subscriptions_status_end',
      'idx_payment_records_subscription_period',
      'idx_webhook_events_result_created',
      'idx_admin_audit_log_created',
      'idx_customer_notifications_user_created',
      'payment_records_revoke_subscription_after_update',
      'payment_records_revoke_subscription_after_delete',
      'subscriptions_active_requires_verified_payment_insert',
      'subscriptions_active_requires_verified_payment_update',
      'activation_invitation_requires_verified_payment',
      'activation_invitations_revoke_after_payment_update'
    )
      AND type IN ('table', 'view', 'index', 'trigger'))
THEN 1 ELSE 0 END;

DROP TABLE _pipwise_paid_platform_precondition;

-- Replace schema.sql's unique constant-expression index, which limits users to one row.
-- The precondition verifies its exact definition before this SaaS schema removes that limit.
DROP INDEX IF EXISTS idx_only_one_private_user;

ALTER TABLE users ADD COLUMN email TEXT;
ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'customer'
  CHECK (role IN ('admin', 'customer'));
ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active'
  CHECK (status IN ('active', 'suspended'));
ALTER TABLE users ADD COLUMN terms_version TEXT;
ALTER TABLE users ADD COLUMN terms_accepted_at TEXT;
ALTER TABLE users ADD COLUMN risk_disclosure_version TEXT;
ALTER TABLE users ADD COLUMN risk_disclosure_accepted_at TEXT;

UPDATE users
SET role = 'admin'
WHERE username = 'kgosi_fx';

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_unique
  ON users (lower(email))
  WHERE email IS NOT NULL AND email != '';

CREATE TABLE plans (
  plan_key TEXT PRIMARY KEY CHECK (length(plan_key) BETWEEN 2 AND 40),
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  interval_months INTEGER NOT NULL CHECK (interval_months BETWEEN 1 AND 36),
  currency TEXT NOT NULL DEFAULT 'ZAR' CHECK (currency = 'ZAR'),
  amount_minor INTEGER CHECK (amount_minor IS NULL OR amount_minor > 0),
  features_json TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE plan_price_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_key TEXT NOT NULL REFERENCES plans(plan_key) ON DELETE RESTRICT,
  version INTEGER NOT NULL CHECK (version > 0),
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  interval_months INTEGER NOT NULL CHECK (interval_months BETWEEN 1 AND 36),
  currency TEXT NOT NULL CHECK (currency = 'ZAR'),
  amount_minor INTEGER CHECK (amount_minor IS NULL OR amount_minor > 0),
  features_json TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE (plan_key, version)
);

INSERT INTO plans (plan_key, name, description, interval_months, currency, amount_minor, features_json, enabled, version, created_at, updated_at)
VALUES
  ('monthly', 'Monthly', 'R149.00 per month. Checkout and recurring billing are not yet enabled.', 1, 'ZAR', 14900, '["GBP/USD research workspace","Live indicative prices and candlestick charts","Technical analysis and market sessions","Risk calculator, journal and reports"]', 1, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('annual', 'Annual', 'R1,490.00 per year. Checkout and recurring billing are not yet enabled.', 12, 'ZAR', 149000, '["GBP/USD research workspace","Live indicative prices and candlestick charts","Technical analysis and market sessions","Risk calculator, journal and reports"]', 1, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);

INSERT INTO plan_price_history
  (plan_key, version, name, description, interval_months, currency, amount_minor, features_json, enabled, created_at)
SELECT plan_key, version, name, description, interval_months, currency, amount_minor, features_json, enabled, CURRENT_TIMESTAMP
FROM plans;

CREATE TABLE subscriptions (
  id TEXT PRIMARY KEY,
  user_id INTEGER REFERENCES users(id),
  plan_key TEXT NOT NULL REFERENCES plans(plan_key) ON DELETE RESTRICT,
  plan_version INTEGER NOT NULL CHECK (plan_version > 0),
  accepted_plan_name TEXT NOT NULL,
  accepted_interval_months INTEGER NOT NULL CHECK (accepted_interval_months BETWEEN 1 AND 36),
  accepted_amount_minor INTEGER NOT NULL CHECK (accepted_amount_minor > 0),
  accepted_currency TEXT NOT NULL CHECK (accepted_currency = 'ZAR'),
  price_accepted_at TEXT NOT NULL,
  terms_version TEXT NOT NULL,
  terms_accepted_at TEXT NOT NULL,
  risk_disclosure_version TEXT NOT NULL,
  risk_disclosure_accepted_at TEXT NOT NULL,
  provider TEXT,
  provider_subscription_code TEXT UNIQUE,
  status TEXT NOT NULL CHECK (
    status IN ('pending_payment', 'pending_activation', 'active', 'past_due', 'expired', 'cancelled', 'refunded', 'suspended')
  ),
  current_period_start TEXT,
  current_period_end TEXT,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0 CHECK (cancel_at_period_end IN (0, 1)),
  cancelled_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (status != 'active' OR (
    user_id IS NOT NULL AND current_period_start IS NOT NULL AND current_period_end IS NOT NULL
    AND current_period_end > current_period_start
  ))
);

CREATE INDEX idx_subscriptions_user_status
  ON subscriptions(user_id, status, current_period_end);
CREATE INDEX idx_subscriptions_status_end
  ON subscriptions(status, current_period_end);

CREATE TABLE payment_records (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  provider_reference TEXT NOT NULL UNIQUE,
  customer_email TEXT NOT NULL,
  plan_key TEXT NOT NULL REFERENCES plans(plan_key),
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL CHECK (currency = 'ZAR'),
  status TEXT NOT NULL CHECK (status IN ('pending', 'successful', 'failed', 'refunded', 'partially_refunded', 'disputed')),
  user_id INTEGER REFERENCES users(id),
  subscription_id TEXT REFERENCES subscriptions(id) ON DELETE RESTRICT,
  period_start TEXT,
  period_end TEXT,
  created_at TEXT NOT NULL,
  verified_at TEXT,
  receipt_url TEXT,
  refund_amount_minor INTEGER CHECK (refund_amount_minor IS NULL OR refund_amount_minor >= 0),
  refunded_at TEXT,
  CHECK ((period_start IS NULL AND period_end IS NULL) OR (
    period_start IS NOT NULL AND period_end IS NOT NULL AND period_end > period_start
  )),
  CHECK (status NOT IN ('successful', 'partially_refunded') OR (
    subscription_id IS NOT NULL AND period_start IS NOT NULL AND period_end IS NOT NULL
    AND verified_at IS NOT NULL
  )),
  CHECK (refund_amount_minor IS NULL OR refund_amount_minor <= amount_minor),
  CHECK (status != 'successful' OR (
    refund_amount_minor IS NULL AND refunded_at IS NULL
  )),
  CHECK (status != 'partially_refunded' OR (
    refund_amount_minor IS NOT NULL AND refund_amount_minor > 0
    AND refund_amount_minor < amount_minor AND refunded_at IS NOT NULL
  )),
  CHECK (status != 'refunded' OR (
    refunded_at IS NOT NULL AND (refund_amount_minor IS NULL OR refund_amount_minor = amount_minor)
  ))
);

CREATE INDEX idx_payment_records_subscription_period
  ON payment_records(subscription_id, period_start, period_end, status, verified_at);

CREATE TRIGGER payment_records_revoke_subscription_after_update
AFTER UPDATE ON payment_records
WHEN OLD.subscription_id IS NOT NULL
BEGIN
  UPDATE subscriptions
  SET status = 'suspended', updated_at = CURRENT_TIMESTAMP
  WHERE id = OLD.subscription_id AND status = 'active'
    AND NOT EXISTS (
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
    );
END;

CREATE TRIGGER payment_records_revoke_subscription_after_delete
AFTER DELETE ON payment_records
WHEN OLD.subscription_id IS NOT NULL
BEGIN
  UPDATE subscriptions
  SET status = 'suspended', updated_at = CURRENT_TIMESTAMP
  WHERE id = OLD.subscription_id AND status = 'active'
    AND NOT EXISTS (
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
    );
END;

CREATE TRIGGER subscriptions_active_requires_verified_payment_insert
BEFORE INSERT ON subscriptions
WHEN NEW.status = 'active'
BEGIN
  SELECT RAISE(ABORT, 'active subscription requires a matching verified payment')
  WHERE NOT EXISTS (
    SELECT 1 FROM payment_records p
    WHERE p.subscription_id = NEW.id
      AND p.plan_key = NEW.plan_key
      AND p.amount_minor = NEW.accepted_amount_minor
      AND p.currency = NEW.accepted_currency
      AND p.period_start = NEW.current_period_start
      AND p.period_end = NEW.current_period_end
      AND p.user_id = NEW.user_id
      AND p.status IN ('successful', 'partially_refunded')
      AND p.verified_at IS NOT NULL
  );
END;

CREATE TRIGGER subscriptions_active_requires_verified_payment_update
BEFORE UPDATE ON subscriptions
WHEN NEW.status = 'active'
BEGIN
  SELECT RAISE(ABORT, 'active subscription requires a matching verified payment')
  WHERE NOT EXISTS (
    SELECT 1 FROM payment_records p
    WHERE p.subscription_id = NEW.id
      AND p.plan_key = NEW.plan_key
      AND p.amount_minor = NEW.accepted_amount_minor
      AND p.currency = NEW.accepted_currency
      AND p.period_start = NEW.current_period_start
      AND p.period_end = NEW.current_period_end
      AND p.user_id = NEW.user_id
      AND p.status IN ('successful', 'partially_refunded')
      AND p.verified_at IS NOT NULL
  );
END;

CREATE TABLE activation_invitations (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  customer_email TEXT NOT NULL,
  payment_reference TEXT NOT NULL UNIQUE REFERENCES payment_records(provider_reference) ON DELETE CASCADE,
  subscription_id TEXT NOT NULL REFERENCES subscriptions(id),
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  created_at TEXT NOT NULL
);

CREATE TRIGGER activation_invitation_requires_verified_payment
BEFORE INSERT ON activation_invitations
BEGIN
  SELECT RAISE(ABORT, 'activation invitation requires a matching verified payment')
  WHERE NOT EXISTS (
    SELECT 1 FROM payment_records p
    JOIN subscriptions s ON s.id = NEW.subscription_id
    WHERE p.provider_reference = NEW.payment_reference
      AND p.subscription_id = s.id
      AND p.plan_key = s.plan_key
      AND p.amount_minor = s.accepted_amount_minor
      AND p.currency = s.accepted_currency
      AND p.period_start = s.current_period_start
      AND p.period_end = s.current_period_end
      AND p.user_id IS s.user_id
      AND lower(p.customer_email) = lower(NEW.customer_email)
      AND p.status IN ('successful', 'partially_refunded')
      AND p.verified_at IS NOT NULL
  );
END;

CREATE TRIGGER activation_invitations_revoke_after_payment_update
AFTER UPDATE ON payment_records
BEGIN
  DELETE FROM activation_invitations
  WHERE payment_reference = OLD.provider_reference
    AND consumed_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM payment_records p
      JOIN subscriptions s ON s.id = activation_invitations.subscription_id
      WHERE p.provider_reference = activation_invitations.payment_reference
        AND p.subscription_id = s.id
        AND p.plan_key = s.plan_key
        AND p.amount_minor = s.accepted_amount_minor
        AND p.currency = s.accepted_currency
        AND p.period_start = s.current_period_start
        AND p.period_end = s.current_period_end
        AND p.user_id IS s.user_id
        AND lower(p.customer_email) = lower(activation_invitations.customer_email)
        AND p.status IN ('successful', 'partially_refunded')
        AND p.verified_at IS NOT NULL
    );
END;

CREATE TABLE webhook_events (
  event_key TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  provider_reference TEXT,
  processed_at TEXT,
  result TEXT NOT NULL CHECK (result IN ('received', 'processed', 'ignored', 'failed')),
  created_at TEXT NOT NULL
);

CREATE INDEX idx_webhook_events_result_created
  ON webhook_events(result, created_at);

CREATE TABLE admin_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_user_id INTEGER NOT NULL REFERENCES users(id),
  action TEXT NOT NULL,
  subject_user_id INTEGER REFERENCES users(id),
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX idx_admin_audit_log_created
  ON admin_audit_log(created_at DESC);

CREATE TABLE site_settings (
  setting_key TEXT PRIMARY KEY,
  setting_value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE customer_notifications (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  notification_type TEXT NOT NULL,
  template_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'sent', 'failed')),
  provider_reference TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT,
  failure_code TEXT
);

CREATE INDEX idx_customer_notifications_user_created
  ON customer_notifications(user_id, created_at DESC);

INSERT INTO site_settings (setting_key, setting_value, updated_at)
VALUES
  ('business_name', '', CURRENT_TIMESTAMP),
  ('support_contact', '', CURRENT_TIMESTAMP),
  ('checkout_enabled', 'false', CURRENT_TIMESTAMP);
