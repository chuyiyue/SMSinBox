-- SMS activation plugin (HeroSMS provider adapter). Additive only.
-- The provider key is stored encrypted with the core CONTENT_KEY envelope.
-- A missing key refuses the purchase instead of falling back to plaintext.
-- Money is ALWAYS integer minor units (e.g. cents); float amounts are forbidden
-- (03 §3). phone_number / sms_code / sms_text hold CONTENT_KEY-sealed
-- ciphertext, never plaintext; a missing key fails closed.

CREATE TABLE IF NOT EXISTS sa_accounts (
  id TEXT PRIMARY KEY NOT NULL,
  provider TEXT NOT NULL DEFAULT 'herosms',
  label TEXT NOT NULL,
  key_stored TEXT NOT NULL,
  budget_limit_minor INTEGER,
  budget_spent_minor INTEGER NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'USD',
  enabled INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sa_orders (
  id TEXT PRIMARY KEY NOT NULL,
  account_id TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'herosms',
  service TEXT NOT NULL,
  country INTEGER NOT NULL,
  operator TEXT,
  phone_number TEXT,
  provider_activation_id TEXT,
  status TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'purchased', 'settled', 'failed', 'unknown', 'canceled')),
  cost_minor INTEGER,
  currency TEXT,
  request_key TEXT NOT NULL UNIQUE,
  confirm_token TEXT,
  confirmed_at INTEGER,
  sms_code TEXT,
  sms_text TEXT,
  last_synced_at INTEGER,
  settle_after INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sa_orders_open
  ON sa_orders(state, settle_after) WHERE state IN ('pending', 'purchased', 'unknown');
CREATE INDEX IF NOT EXISTS idx_sa_orders_account ON sa_orders(account_id, created_at);

CREATE TABLE IF NOT EXISTS sa_order_events (
  id TEXT PRIMARY KEY NOT NULL,
  order_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  detail TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sa_order_events ON sa_order_events(order_id, created_at);
