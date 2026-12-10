PRAGMA foreign_keys = ON;

BEGIN TRANSACTION;

DROP INDEX IF EXISTS idx_only_one_private_user;

ALTER TABLE users ADD COLUMN email TEXT;
ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'customer'
  CHECK (role IN ('admin', 'customer'));
ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active'
  CHECK (status IN ('active', 'suspended'));

UPDATE users
SET role = 'admin'
WHERE username = 'kgosi_fx';

CREATE UNIQUE INDEX idx_single_admin_user
  ON users (role)
  WHERE role = 'admin';

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_unique
  ON users (lower(email))
  WHERE email IS NOT NULL AND email != '';

CREATE TABLE plans (
  plan_key TEXT PRIMARY KEY CHECK (plan_key IN ('monthly', 'annual')),
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  interval_months INTEGER NOT NULL CHECK (interval_months IN (1, 12)),
  currency TEXT NOT NULL DEFAULT 'ZAR' CHECK (currency = 'ZAR'),
  amount_minor INTEGER CHECK (amount_minor IS NULL OR amount_minor > 0),
  features_json TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  updated_at TEXT NOT NULL
);

INSERT INTO plans (plan_key, name, description, interval_months, currency, amount_minor, features_json, enabled, updated_at)
VALUES
  ('monthly', 'Monthly', 'Billed monthly; access follows each verified paid period.', 1, 'ZAR', NULL, '[]', 0, CURRENT_TIMESTAMP),
  ('annual', 'Annual', 'Billed annually; access follows each verified paid period.', 12, 'ZAR', NULL, '[]', 0, CURRENT_TIMESTAMP);

CREATE TABLE subscriptions (
  id TEXT PRIMARY KEY,
  user_id INTEGER REFERENCES users(id),
  plan_key TEXT NOT NULL REFERENCES plans(plan_key),
  provider TEXT NOT NULL CHECK (provider = 'paystack'),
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
  CHECK (status != 'active' OR user_id IS NOT NULL)
);

CREATE INDEX idx_subscriptions_user_status
  ON subscriptions(user_id, status, current_period_end);
CREATE INDEX idx_subscriptions_status_end
  ON subscriptions(status, current_period_end);

CREATE TABLE payment_records (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider = 'paystack'),
  provider_reference TEXT NOT NULL UNIQUE,
  customer_email TEXT NOT NULL,
  plan_key TEXT NOT NULL REFERENCES plans(plan_key),
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL CHECK (currency = 'ZAR'),
  status TEXT NOT NULL CHECK (status IN ('pending', 'successful', 'failed', 'refunded')),
  user_id INTEGER REFERENCES users(id),
  subscription_id TEXT REFERENCES subscriptions(id),
  created_at TEXT NOT NULL,
  verified_at TEXT
);

CREATE TABLE activation_invitations (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  customer_email TEXT NOT NULL,
  payment_reference TEXT NOT NULL UNIQUE REFERENCES payment_records(provider_reference),
  subscription_id TEXT NOT NULL REFERENCES subscriptions(id),
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  created_at TEXT NOT NULL
);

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

INSERT INTO site_settings (setting_key, setting_value, updated_at)
VALUES
  ('business_name', '', CURRENT_TIMESTAMP),
  ('support_contact', '', CURRENT_TIMESTAMP),
  ('checkout_enabled', 'false', CURRENT_TIMESTAMP);

COMMIT;
