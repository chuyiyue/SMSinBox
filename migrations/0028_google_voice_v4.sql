-- Google Voice plugin v4 (02 v4 §11): account state model, per-dimension
-- setup checks, an isolated Gmail verification inbox and quarantine bookkeeping.
-- Additive only: the v3 address/domain tables stay as they are (their rows are
-- the migration source), and the backfill never regenerates an address or
-- flips a stored enable flag.

-- v4 §3: domains gain a routing mode, an optional zone id, a default marker
-- and a DNS-check timestamp. Existing rows default to per-address routing.
ALTER TABLE gv_email_domains ADD COLUMN mode TEXT NOT NULL DEFAULT 'per-address';
ALTER TABLE gv_email_domains ADD COLUMN zone_id TEXT;
ALTER TABLE gv_email_domains ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0;
ALTER TABLE gv_email_domains ADD COLUMN dns_checked_at INTEGER;

-- v4 §11: one account row per Google Voice virtual device. state follows v4 §9.
CREATE TABLE IF NOT EXISTS gv_accounts (
  id TEXT PRIMARY KEY NOT NULL,
  device_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  voice_number TEXT,
  state TEXT NOT NULL DEFAULT 'draft'
    CHECK (state IN ('draft', 'setting_up', 'active', 'paused', 'archived')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- v4 §14 migration backfill: existing virtual devices become accounts in
-- place. A device that already received mail keeps serving (active)
-- otherwise it is still being set up. Nothing is enabled that was not.
INSERT OR IGNORE INTO gv_accounts (id, device_id, name, voice_number, state, created_at, updated_at)
SELECT
  d.id,
  d.id,
  d.name,
  NULL,
  CASE WHEN EXISTS (
    SELECT 1 FROM gv_device_addresses a
    WHERE a.device_id = d.id AND a.revoked_at IS NULL AND a.last_received_at IS NOT NULL
  ) THEN 'active' ELSE 'setting_up' END,
  d.created_at,
  CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM devices d
WHERE d.platform = 'google-voice';

-- v4 §9: verification state per dimension, never a single boolean. The unique
-- key keeps the latest record per dimension; evidence_type separates a user
-- confirmation from an actually received message.
CREATE TABLE IF NOT EXISTS gv_setup_checks (
  account_id TEXT NOT NULL,
  check_type TEXT NOT NULL
    CHECK (check_type IN ('domain', 'route', 'gmail_forward', 'sms_positive', 'negative_observation')),
  status TEXT NOT NULL
    CHECK (status IN ('pending', 'user_confirmed', 'passed', 'failed', 'observed', 'untested')),
  evidence_type TEXT NOT NULL,
  error_code TEXT,
  checked_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, check_type)
);

-- v4 §7: isolated Gmail verification inbox. The payload is sealed
-- (code and/or a validated HTTPS Google link) and expires after ~24 h.
CREATE TABLE IF NOT EXISTS gv_verifications (
  id TEXT PRIMARY KEY NOT NULL,
  account_id TEXT NOT NULL,
  address_id TEXT NOT NULL,
  encrypted_payload TEXT NOT NULL,
  source_state TEXT NOT NULL DEFAULT 'pending'
    CHECK (source_state IN ('pending', 'trusted', 'unverified_source')),
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_gv_verifications_account
  ON gv_verifications(account_id, expires_at);

-- v4 §11/§10: intake + quarantine events. A quarantined message stores only
-- the reason, time, account and a digest hash — never the raw mail.
CREATE TABLE IF NOT EXISTS gv_ingest_events (
  id TEXT PRIMARY KEY NOT NULL,
  account_id TEXT NOT NULL,
  address_id TEXT,
  dedup_key TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL
    CHECK (state IN ('stored', 'duplicate', 'rejected', 'quarantined')),
  reason TEXT,
  message_id TEXT,
  error_code TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_gv_ingest_account ON gv_ingest_events(account_id, created_at);
CREATE INDEX IF NOT EXISTS idx_gv_accounts_state ON gv_accounts(state);
