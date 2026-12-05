-- Plugin framework v3: compile-time selection, runtime enable/disable.
-- Additive only. Safe to apply even when a plugin is not built.

CREATE TABLE IF NOT EXISTS plugin_settings (
  plugin_id TEXT PRIMARY KEY NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  visible INTEGER NOT NULL DEFAULT 1,
  config_version INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS plugin_config (
  plugin_id TEXT PRIMARY KEY NOT NULL,
  config_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS plugin_task_leases (
  task_key TEXT PRIMARY KEY NOT NULL,
  lease_id TEXT NOT NULL,
  lease_until INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS plugin_audit (
  id TEXT PRIMARY KEY NOT NULL,
  plugin_id TEXT NOT NULL,
  action TEXT NOT NULL,
  actor_user_id TEXT,
  detail TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_plugin_audit_plugin
  ON plugin_audit(plugin_id, created_at);
CREATE INDEX IF NOT EXISTS idx_plugin_task_leases_until
  ON plugin_task_leases(lease_until);
