// Per-plugin configuration values (non-secret). Secrets live in the plugin's
// own table sealed with CONTENT_KEY; this store holds only JSON-safe settings.
//
// Writes are version-conditional through plugin_settings.config_version, so a
// configuration change and the enable flag advance together and a concurrent
// admin can never silently overwrite the other's edit.
import { json } from "../../http";
import { errorText, logError } from "../../log";
import { PluginSettingsUnavailable, readSettingsRow } from "./settings";
import type { ConfigFieldSchema, PluginConfigView } from "./types";

const MAX_CONFIG_BYTES = 16 * 1024;

export async function readConfig(db: D1Database, pluginId: string): Promise<PluginConfigView> {
  let raw: { config_json: string; updated_at: number } | null;
  let version = 0;
  try {
    const row = await readSettingsRow(db, pluginId);
    version = row?.config_version ?? 0;
    raw = await db
      .prepare("SELECT config_json, updated_at FROM plugin_config WHERE plugin_id = ?")
      .bind(pluginId)
      .first<{ config_json: string; updated_at: number }>();
  } catch (error) {
    if (error instanceof PluginSettingsUnavailable) throw error;
    logError({ message: "plugin_config_read_failed", plugin_id: pluginId, error: errorText(error) });
    throw new PluginSettingsUnavailable();
  }
  if (!raw) return { values: {}, version, updatedAt: 0 };
  try {
    const parsed = JSON.parse(raw.config_json) as Record<string, unknown>;
    return { values: parsed && typeof parsed === "object" ? parsed : {}, version, updatedAt: raw.updated_at };
  } catch {
    // A damaged blob is treated as empty config (which is "unconfigured"), never
    // as a licence to run with defaults that might be unsafe.
    return { values: {}, version, updatedAt: raw.updated_at };
  }
}

export type ConfigWriteResult =
  | { ok: true; version: number }
  | { ok: false; status: 409; error: string }
  | { ok: false; status: 400; error: string };

/**
 * Validate a raw body against the schema, then persist atomically with the
 * version bump. Unknown keys are dropped; secret fields are refused here (they
 * belong to the plugin's own sealed table, never this JSON blob).
 */
export async function writeConfig(
  db: D1Database,
  pluginId: string,
  schema: Record<string, ConfigFieldSchema> | undefined,
  expectedVersion: number,
  body: unknown,
  now: number,
): Promise<ConfigWriteResult> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, status: 400, error: "请求体无效" };
  const parsed = validateConfig(schema, body as Record<string, unknown>);
  if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };
  const jsonText = JSON.stringify(parsed.values);
  if (jsonText.length > MAX_CONFIG_BYTES) return { ok: false, status: 400, error: "配置过大" };

  // One batch: the version-conditional bump and the blob write commit together.
  // The blob inserts only if the bump won, so a lost CAS never leaves config
  // and version out of step.
  const [bumped] = await db.batch([
    db
      .prepare(
        "UPDATE plugin_settings SET config_version = config_version + 1, updated_at = ? WHERE plugin_id = ? AND config_version = ?",
      )
      .bind(now, pluginId, expectedVersion),
    db
      .prepare(
        `INSERT INTO plugin_config (plugin_id, config_json, updated_at)
         SELECT ?, ?, ? WHERE (SELECT config_version FROM plugin_settings WHERE plugin_id = ?) = ?
         ON CONFLICT(plugin_id) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at`,
      )
      .bind(pluginId, jsonText, now, pluginId, expectedVersion + 1),
  ]);
  if (!bumped?.meta.changes) return { ok: false, status: 409, error: "配置已被管理员更新，请刷新后重试" };
  return { ok: true, version: expectedVersion + 1 };
}

export function validateConfig(
  schema: Record<string, ConfigFieldSchema> | undefined,
  body: Record<string, unknown>,
): { ok: true; values: Record<string, unknown> } | { ok: false; error: string } {
  if (!schema) return { ok: true, values: {} };
  const values: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(schema)) {
    if (field.secret) continue; // secrets have their own endpoint/table
    const present = Object.prototype.hasOwnProperty.call(body, key);
    if (!present) {
      if (field.required) return { ok: false, error: `缺少配置项：${key}` };
      if (field.default !== undefined) values[key] = field.default;
      continue;
    }
    const value = body[key];
    if (field.type === "boolean") {
      if (typeof value !== "boolean") return { ok: false, error: `配置项 ${key} 需要布尔值` };
      values[key] = value;
    } else if (field.type === "integer") {
      if (typeof value !== "number" || !Number.isSafeInteger(value)) return { ok: false, error: `配置项 ${key} 需要整数` };
      if (field.min !== undefined && value < field.min) return { ok: false, error: `配置项 ${key} 过小` };
      if (field.max !== undefined && value > field.max) return { ok: false, error: `配置项 ${key} 过大` };
      values[key] = value;
    } else if (field.type === "enum") {
      if (typeof value !== "string" || !(field.values ?? []).includes(value)) {
        return { ok: false, error: `配置项 ${key} 取值无效` };
      }
      values[key] = value;
    } else {
      if (typeof value !== "string") return { ok: false, error: `配置项 ${key} 需要字符串` };
      const trimmed = value.trim();
      if (field.maxLength !== undefined && trimmed.length > field.maxLength) {
        return { ok: false, error: `配置项 ${key} 过长` };
      }
      if (field.required && trimmed.length === 0) return { ok: false, error: `配置项 ${key} 不能为空` };
      values[key] = trimmed;
    }
  }
  return { ok: true, values };
}

export function configErrorResponse(result: ConfigWriteResult): Response {
  if (result.ok) return json({ ok: true, config_version: result.version });
  return json({ ok: false, error: result.error }, result.status);
}
