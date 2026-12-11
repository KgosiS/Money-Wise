ALTER TABLE users ADD COLUMN email_verified_at TEXT;

UPDATE plans
SET description = 'R149.00 per month. Automatically renews monthly until cancelled. Cancel before the next renewal; access continues through the paid period.',
    version = version + 1,
    updated_at = CURRENT_TIMESTAMP
WHERE plan_key = 'monthly' AND version = 1
  AND description = 'R149.00 per month. Checkout and recurring billing are not yet enabled.';

UPDATE plans
SET description = 'R1,490.00 per year. Automatically renews annually until cancelled. Cancel before the next renewal; access continues through the paid period.',
    version = version + 1,
    updated_at = CURRENT_TIMESTAMP
WHERE plan_key = 'annual' AND version = 1
  AND description = 'R1,490.00 per year. Checkout and recurring billing are not yet enabled.';

INSERT INTO plan_price_history
  (plan_key, version, name, description, interval_months, currency, amount_minor,
   features_json, enabled, created_at)
SELECT plan_key, version, name, description, interval_months, currency, amount_minor,
       features_json, enabled, CURRENT_TIMESTAMP
FROM plans
WHERE version = 2 AND plan_key IN ('monthly', 'annual')
  AND NOT EXISTS (
    SELECT 1 FROM plan_price_history history
    WHERE history.plan_key = plans.plan_key AND history.version = plans.version
  );

UPDATE site_settings
SET setting_value = 'true', updated_at = CURRENT_TIMESTAMP
WHERE setting_key = 'checkout_enabled';
