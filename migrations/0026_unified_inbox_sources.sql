-- Unified inbox source contract (GV §15 / SA §11) + sms-activation polling & quotes.
-- Additive only: no DROP, no rewrite of historical tables. Existing rows keep
-- source_type='device', which is exactly what the device ingest path writes.

ALTER TABLE messages ADD COLUMN source_type TEXT NOT NULL DEFAULT 'device';
ALTER TABLE messages ADD COLUMN source_ref TEXT;
ALTER TABLE messages ADD COLUMN source_external_id TEXT;

-- Core idempotency on (source_type, source_ref, source_external_id): a plugin
-- re-delivering the same external message hits this unique index atomically.
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_source_external
  ON messages(source_type, source_ref, source_external_id)
  WHERE source_external_id IS NOT NULL AND source_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_messages_source
  ON messages(source_type, received_at DESC);

-- sms-activation: one virtual inbox device per provider account (no per-number
-- physical device), per-order poll scheduling, and short-lived quotes.
ALTER TABLE sa_accounts ADD COLUMN device_id TEXT;

ALTER TABLE sa_orders ADD COLUMN next_poll_at INTEGER;
CREATE INDEX IF NOT EXISTS idx_sa_orders_poll
  ON sa_orders(state, next_poll_at) WHERE state IN ('pending', 'purchased', 'unknown');

CREATE TABLE IF NOT EXISTS sa_quotes (
  id TEXT PRIMARY KEY NOT NULL,
  account_id TEXT NOT NULL,
  service TEXT NOT NULL,
  country INTEGER NOT NULL,
  operator TEXT,
  price_minor INTEGER NOT NULL,
  currency TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  selection_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sa_quotes_account ON sa_quotes(account_id, created_at);
