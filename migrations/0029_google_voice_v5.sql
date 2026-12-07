-- Google Voice plugin v5 (方案 v5.0 §7): address management and intake rules.
-- Additive only; no historical table is dropped and no message row is touched.
--
-- Model changes:
--   - gv_device_addresses gains an optional display name, a revision for
--     optimistic concurrency, and the owning user (the virtual source device
--     may need to be recreated with the same owner).
--   - gv_address_tombstones doubles as the reservation table: a deleted or
--     edited-away address stays reserved forever so a late forward cannot
--     reach a different address.
--   - New global filter settings + keyword tables (§4/§5).
--   - gv_verifications from 0028 is reused as the short-lived Gmail forward
--     confirmation store; its account_id column is no longer written.

ALTER TABLE gv_device_addresses ADD COLUMN name TEXT;
ALTER TABLE gv_device_addresses ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
ALTER TABLE gv_device_addresses ADD COLUMN user_id TEXT;

ALTER TABLE gv_address_tombstones ADD COLUMN address_id TEXT;

-- Backfill the owner from the virtual device; every address has one.
UPDATE gv_device_addresses
SET user_id = (SELECT d.user_id FROM devices d WHERE d.id = gv_device_addresses.device_id)
WHERE user_id IS NULL;

-- §7: the old account name may be copied onto the address name.
UPDATE gv_device_addresses
SET name = (
  SELECT a.name FROM gv_accounts a WHERE a.device_id = gv_device_addresses.device_id
)
WHERE name IS NULL AND revoked_at IS NULL;

-- §7: never silently re-enable what the admin explicitly paused. Paused
-- accounts refused mail in v4; their live addresses keep refusing it. Draft,
-- setting_up and active accounts all received mail, so their addresses stay
-- as they are (未完成旧向导的有效地址迁移为可用配置).
UPDATE gv_device_addresses
SET enabled = 0, updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE revoked_at IS NULL
  AND device_id IN (SELECT device_id FROM gv_accounts WHERE state = 'paused');

-- Global intake rules (§4). Default: receive every recognisable Voice SMS,
-- the keyword allowlist is opt-in.
CREATE TABLE IF NOT EXISTS gv_filter_settings (
  id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
  mode TEXT NOT NULL DEFAULT 'all' CHECK (mode IN ('all', 'allowlist')),
  smart_enabled INTEGER NOT NULL DEFAULT 1,
  compat_accept_unverified INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1,
  rules_version INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO gv_filter_settings (id, mode, smart_enabled, compat_accept_unverified, revision, rules_version, updated_at)
VALUES (1, 'all', 1, 0, 1, 1, CAST(strftime('%s', 'now') AS INTEGER) * 1000);

-- Keywords are global (§4); normalized for conflict-free dedup.
CREATE TABLE IF NOT EXISTS gv_keywords (
  id TEXT PRIMARY KEY NOT NULL,
  text TEXT NOT NULL,
  normalized TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Semantic expansions per keyword (§5.1/§5.2): dictionary or AI origin, each
-- term individually disableable so a wrong expansion never blocks removal.
CREATE TABLE IF NOT EXISTS gv_keyword_expansions (
  keyword_id TEXT NOT NULL,
  term TEXT NOT NULL,
  normalized TEXT NOT NULL,
  language TEXT,
  origin TEXT NOT NULL CHECK (origin IN ('dictionary', 'ai')),
  enabled INTEGER NOT NULL DEFAULT 1,
  generated_at INTEGER NOT NULL,
  PRIMARY KEY (keyword_id, normalized)
);

-- Editable example keywords (§4): prefilled but not enforced while the
-- default mode stays "all". Idempotent on re-run.
INSERT OR IGNORE INTO gv_keywords (id, text, normalized, enabled, created_at, updated_at)
SELECT lower(hex(randomblob(16))), k.text, k.normalized, 1,
       CAST(strftime('%s', 'now') AS INTEGER) * 1000,
       CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM (
  SELECT '验证码' AS text, '验证码' AS normalized
  UNION ALL SELECT '登录', '登录'
  UNION ALL SELECT '安全提醒', '安全提醒'
) AS k
WHERE NOT EXISTS (SELECT 1 FROM gv_keywords);

-- Compatibility-period cleanup (§7): the v4 challenge sessions and expired
-- confirmation payloads no longer participate in any business decision.
-- History SMS are never touched.
DELETE FROM gv_setup_sessions
WHERE expires_at < CAST(strftime('%s', 'now') AS INTEGER) * 1000 - 24 * 60 * 60 * 1000;

DELETE FROM gv_verifications
WHERE expires_at < CAST(strftime('%s', 'now') AS INTEGER) * 1000;

CREATE INDEX IF NOT EXISTS idx_gv_addresses_live
  ON gv_device_addresses(enabled, revoked_at);
CREATE INDEX IF NOT EXISTS idx_gv_keywords_enabled ON gv_keywords(enabled);
CREATE INDEX IF NOT EXISTS idx_gv_expansions_keyword ON gv_keyword_expansions(keyword_id, enabled);
