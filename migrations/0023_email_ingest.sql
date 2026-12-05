-- Google Voice → Gmail → Cloudflare Email Routing intake (first version).
-- Increment only: new tables + nullable/compat columns. Historical SMS tables
-- are untouched. The feature is off until an administrator enables it.
--
-- Routing is by envelope recipient only: device_email_addresses.address is the
-- full lowercase local@domain. A revoked address keeps its row as a tombstone
-- (device_id becomes NULL on device deletion) so the address is never
-- re-allocated to another device.

CREATE TABLE email_domains (
  id TEXT PRIMARY KEY,
  domain TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_probe_at INTEGER
);

CREATE TABLE device_email_addresses (
  id TEXT PRIMARY KEY,
  -- Nullable so a deleted device leaves a tombstone behind (ON DELETE SET
  -- NULL) instead of freeing the address for reuse.
  device_id TEXT REFERENCES devices(id) ON DELETE SET NULL,
  domain_id TEXT NOT NULL REFERENCES email_domains(id),
  address TEXT NOT NULL UNIQUE,
  local_part TEXT NOT NULL,
  is_primary INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_received_at INTEGER
);

CREATE INDEX idx_device_email_addresses_device ON device_email_addresses(device_id);
CREATE INDEX idx_device_email_addresses_domain ON device_email_addresses(domain_id);
-- At most one live primary address per device. Revoked rows are excluded so a
-- device can keep a tombstoned primary and still promote a new address.
CREATE UNIQUE INDEX idx_device_email_primary
  ON device_email_addresses(device_id)
  WHERE is_primary = 1 AND revoked_at IS NULL AND device_id IS NOT NULL;

-- Short-lived setup challenges: domain probes, Gmail forwarding confirmation,
-- the positive SMS test and the optional negative test. Only digests and
-- sealed payloads live here; plaintext challenges are never stored.
CREATE TABLE email_setup_sessions (
  id TEXT PRIMARY KEY,
  device_id TEXT REFERENCES devices(id) ON DELETE SET NULL,
  address_id TEXT REFERENCES device_email_addresses(id) ON DELETE SET NULL,
  domain_id TEXT REFERENCES email_domains(id) ON DELETE SET NULL,
  purpose TEXT NOT NULL
    CHECK (purpose IN ('domain_probe', 'forwarding_confirmation', 'sms_test', 'negative_test')),
  probe_address TEXT,
  challenge_digest TEXT,
  encrypted_payload TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'matched', 'expired', 'not_seen', 'error')),
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  matched_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_email_setup_address ON email_setup_sessions(address_id, purpose, status);
CREATE INDEX idx_email_setup_expires ON email_setup_sessions(expires_at);

-- Anonymous per-day counters. Never stores the subject, sender, body or raw
-- MIME of an email — only the reason enum, device, day and count.
CREATE TABLE email_diagnostic_daily (
  device_id TEXT NOT NULL,
  address_id TEXT,
  day TEXT NOT NULL,
  reason TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  last_seen_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, day, reason)
);

CREATE INDEX idx_email_diagnostic_day ON email_diagnostic_daily(day);

-- Transport-layer dedup for forwarded mail. The stored digest is an HMAC over
-- the device and the external Message-ID (never the plaintext id).
CREATE TABLE email_delivery_keys (
  device_id TEXT NOT NULL,
  key_digest TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, key_digest)
);

CREATE INDEX idx_email_delivery_created ON email_delivery_keys(created_at);

-- Optional Voice number for a Google Voice virtual device. Existing rows keep
-- NULL and behave exactly as before.
ALTER TABLE devices ADD COLUMN voice_number TEXT;
