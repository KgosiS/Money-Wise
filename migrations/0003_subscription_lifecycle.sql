ALTER TABLE payment_records ADD COLUMN checkout_url TEXT;
ALTER TABLE payment_records ADD COLUMN checkout_expires_at TEXT;
ALTER TABLE payment_records ADD COLUMN activation_origin TEXT;
ALTER TABLE payment_records ADD COLUMN checkout_last_checked_at TEXT;

CREATE TABLE payment_refunds (
  provider_refund_reference TEXT PRIMARY KEY,
  payment_reference TEXT NOT NULL REFERENCES payment_records(provider_reference) ON DELETE CASCADE,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL CHECK (currency = 'ZAR'),
  status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'processed', 'failed')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_payment_refunds_payment_status
  ON payment_refunds(payment_reference, status);
