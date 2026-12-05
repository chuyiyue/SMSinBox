-- Google Voice plugin (email intake). Additive only, no historical table rewrite.
-- The address tombstone survives device deletion so a revoked address is never
-- handed back out (old Gmail forwards must not leak into a new device).

CREATE TABLE IF NOT EXISTS gv_email_domains (
  id TEXT PRIMARY KEY NOT NULL,
  domain TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_probe_at INTEGER
);

CREATE TABLE IF NOT EXISTS gv_device_addresses (
  id TEXT PRIMARY KEY NOT NULL,
  device_id TEXT NOT NULL,
  domain_id TEXT NOT NULL,
  address TEXT NOT NULL UNIQUE,
  is_primary INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_received_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_gv_address_single_primary
  ON gv_device_addresses(device_id) WHERE is_primary = 1 AND revoked_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_gv_address_live
  ON gv_device_addresses(address) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_gv_address_device ON gv_device_addresses(device_id);

-- Tombstones: a revoked address stays reserved forever.
CREATE TABLE IF NOT EXISTS gv_address_tombstones (
  address TEXT PRIMARY KEY NOT NULL,
  device_id TEXT NOT NULL,
  revoked_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS gv_setup_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  device_id TEXT NOT NULL,
  address_id TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('routing', 'sms_test', 'negative_test')),
  challenge_marker TEXT NOT NULL,
  challenge_digest TEXT,
  encrypted_confirmation TEXT,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_gv_setup_open
  ON gv_setup_sessions(device_id, expires_at) WHERE consumed_at IS NULL;

CREATE TABLE IF NOT EXISTS gv_diagnostic_daily (
  address_id TEXT NOT NULL,
  day TEXT NOT NULL,
  reason TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  last_seen_at INTEGER NOT NULL,
  PRIMARY KEY (address_id, day, reason)
);

CREATE TABLE IF NOT EXISTS gv_delivery_keys (
  device_id TEXT NOT NULL,
  key_digest TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (device_id, key_digest)
);
