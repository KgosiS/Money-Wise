ALTER TABLE subscriptions ADD COLUMN provider_plan_code TEXT;
ALTER TABLE subscriptions ADD COLUMN provider_customer_code TEXT;
ALTER TABLE subscriptions ADD COLUMN provider_subscription_token TEXT;

ALTER TABLE activation_invitations ADD COLUMN email_status TEXT NOT NULL DEFAULT 'queued'
  CHECK (email_status IN ('queued', 'sent', 'failed'));
ALTER TABLE activation_invitations ADD COLUMN email_sent_at TEXT;
ALTER TABLE activation_invitations ADD COLUMN email_failure_code TEXT;

CREATE INDEX idx_subscriptions_provider_customer_plan
  ON subscriptions(provider_customer_code, provider_plan_code);
