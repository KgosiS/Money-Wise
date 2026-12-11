-- Unverified email addresses are billing contacts, not account identifiers.
DROP INDEX IF EXISTS idx_users_email_unique;
