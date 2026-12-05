// plugin_settings store (§6). One row per plugin; missing row means DISABLED.
// The database is the administrator's intent and must never be re-derived
// from the build on redeploy: only an explicit admin action writes here, and
// configuration writes are version-conditional.
import type { PluginSettingsRow, PluginStatus } from "./types";
import { errorText, logError } from "../../log";

export const PLUGIN_DISABLED_CODE = "PLUGIN_DISABLED";
export const PLUGIN_NOT_BUILT_CODE = "PLUGIN_NOT_BUILT";
export const PLUGIN_FORBIDDEN_CODE = "PLUGIN_FORBIDDEN";

/** Thrown/returned by the settings store when D1 cannot be read. */
export class PluginSettingsUnavailable extends Error {
  constructor() {
    super("plugin_settings_unavailable");
  }
}

// A missing row is disabled — never infer enablement from the build.
export function defaultRow(pluginId: string, now: number): PluginSettingsRow {
  return {
    plugin_id: pluginId,
    enabled: 0,
    visible: 1,
    config_version: 0,
    updated_at: now,
  };
}

export async function readSettingsRow(db: D1Database, pluginId: string): Promise<PluginSettingsRow | null> {
  try {
    return await db
      .prepare("SELECT plugin_id, enabled, visible, config_version, updated_at FROM plugin_settings WHERE plugin_id = ?")
      .bind(pluginId)
      .first<PluginSettingsRow>();
  } catch (error) {
    // A broken/missing table must refuse new business, not pretend disabled.
    logError({ message: "plugin_settings_read_failed", plugin_id: pluginId, error: errorText(error) });
    throw new PluginSettingsUnavailable();
  }
}

/**
 * First-run initialization: create the row with defaults exactly once.
 * `enabled` may be seeded from a legacy config only by the caller that owns
 * that migration; `INSERT ... ON CONFLICT DO NOTHING` makes it idempotent so
 * a redeploy or a concurrent first request cannot overwrite a live choice.
 */
export async function initializeRow(
  db: D1Database,
  pluginId: string,
  now: number,
  seed: { enabled: boolean; visible?: boolean } = { enabled: false },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO plugin_settings (plugin_id, enabled, visible, config_version, updated_at)
       VALUES (?, ?, ?, 0, ?)
       ON CONFLICT(plugin_id) DO NOTHING`,
    )
    .bind(pluginId, seed.enabled ? 1 : 0, seed.visible === false ? 0 : 1, now)
    .run();
}

export interface SettingsUpdate {
  enabled?: boolean;
  visible?: boolean;
}

/**
 * Version-conditional update: only the expected config_version may be
 * overwritten. Returns the new version, or null when the row moved (a
 * concurrent admin write) or does not exist yet.
 */
export async function updateSettings(
  db: D1Database,
  pluginId: string,
  expectedVersion: number,
  update: SettingsUpdate,
  now: number,
): Promise<{ version: number } | null> {
  const sets: string[] = ["config_version = config_version + 1", "updated_at = ?"];
  const binds: Array<string | number> = [now];
  if (update.enabled !== undefined) {
    sets.unshift("enabled = ?");
    binds.unshift(update.enabled ? 1 : 0);
  }
  if (update.visible !== undefined) {
    sets.unshift("visible = ?");
    binds.unshift(update.visible ? 1 : 0);
  }
  // ORDER: enabled, visible, updated_at then the WHERE bindings.
  const result = await db
    .prepare(`UPDATE plugin_settings SET ${sets.join(", ")} WHERE plugin_id = ? AND config_version = ?`)
    .bind(...binds, pluginId, expectedVersion)
    .run();
  return result.meta.changes ? { version: expectedVersion + 1 } : null;
}

export interface StatusInputs {
  id: string;
  compiled: boolean;
  version: string | null;
  row: PluginSettingsRow | null;
  ready: boolean;
  draining: boolean;
  now: number;
}

/**
 * Derive the five-state status. `compiled` comes from the generated registry,
 * everything else from D1 + the plugin's own readiness hook. A plugin that is
 * not built is never enabled/visible regardless of any stale row.
 */
export function deriveStatus(input: StatusInputs): PluginStatus {
  const row = input.row ?? defaultRow(input.id, input.now);
  const enabled = input.compiled && row.enabled === 1;
  const visible = input.compiled && enabled && row.visible === 1;
  const ready = input.compiled && enabled && input.ready;
  const draining = input.compiled && input.draining;
  let phase: PluginStatus["phase"];
  if (!input.compiled) phase = "disabled";
  else if (draining) phase = "draining";
  else if (!enabled) phase = "disabled";
  else if (!ready) phase = "unconfigured";
  else phase = "ready";
  return {
    id: input.id,
    compiled: input.compiled,
    enabled,
    visible,
    ready,
    draining,
    phase,
    version: input.compiled ? input.version : null,
    configVersion: row.config_version,
    updatedAt: input.row ? row.updated_at : null,
  };
}

export interface AuditEntry {
  pluginId: string;
  action: string;
  actorUserId: string | null;
  detail?: string | null;
  now: number;
}

export async function recordAudit(db: D1Database, entry: AuditEntry): Promise<void> {
  try {
    await db
      .prepare(
        "INSERT INTO plugin_audit (id, plugin_id, action, actor_user_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind(crypto.randomUUID(), entry.pluginId, entry.action, entry.actorUserId, entry.detail ?? null, entry.now)
      .run();
  } catch (error) {
    // Audit failure must not break the admin action it describes, but it is
    // not silent either.
    logError({ message: "plugin_audit_failed", plugin_id: entry.pluginId, error: errorText(error) });
  }
}
