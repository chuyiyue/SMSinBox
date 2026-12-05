// Built-in management endpoints, always present regardless of what is compiled:
//   GET  /api/plugins                 -> compiled + catalog metadata + status
//   POST /api/plugins/:id/enable      -> { enabled: boolean }
//   POST /api/plugins/:id/visible     -> { visible: boolean }
//   POST /api/plugins/:id/config      -> { config_version, values? } (schema-validated, non-secret)
//
// Catalog metadata for un-built plugins comes from the static catalog, so the
// UI can say "not included, redeploy" WITHOUT an install button (§6).
import { PLUGIN_CATALOG } from "../catalog";
import { json, readLimitedBytes } from "../../http";
import { errorText, logError } from "../../log";
import { requireSensitiveUser, requireUser } from "../../session";
import { configErrorResponse, readConfig, writeConfig } from "./config-store";
import { compiledIds, compiledModule, compiledVersion } from "./registry";
import {
  PluginSettingsUnavailable,
  initializeRow,
  readSettingsRow,
  recordAudit,
  updateSettings,
} from "./settings";
import { resolveAllStatuses, resolveStatus } from "./status";

type WaitCtx = { waitUntil(promise: Promise<unknown>): void };

const BASE = "/api/plugins";

/**
 * Static catalog view. Includes un-built plugins so the management page can
 * show them (read-only), but never their business modules.
 */
export async function handlePluginManagement(request: Request, env: Env, ctx: WaitCtx): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== BASE && !url.pathname.startsWith(`${BASE}/`)) return null;
  const method = request.method.toUpperCase();

  if (url.pathname === BASE) {
    if (method !== "GET") return json({ ok: false, error: "方法不允许" }, 405, { allow: "GET" });
    const user = await requireUser(request, env);
    if (user instanceof Response) return user;
    return listPlugins(env, ctx);
  }

  const tail = url.pathname.slice(BASE.length + 1);
  const slash = tail.indexOf("/");
  const id = slash === -1 ? tail : tail.slice(0, slash);
  const action = slash === -1 ? "" : tail.slice(slash + 1);
  if (!id) return json({ ok: false, error: "未找到" }, 404);

  if (action === "config") {
    if (method === "GET") {
      const user = await requireUser(request, env);
      if (user instanceof Response) return user;
      return readConfigEndpoint(env, id);
    }
    if (method === "POST") {
      const user = await requireSensitiveUser(request, env);
      if (user instanceof Response) return user;
      return writeConfigEndpoint(request, env, id, user.id);
    }
    return json({ ok: false, error: "方法不允许" }, 405, { allow: "GET, POST" });
  }

  if (action === "enable" || action === "visible") {
    if (method !== "POST") return json({ ok: false, error: "方法不允许" }, 405, { allow: "POST" });
    const user = await requireSensitiveUser(request, env);
    if (user instanceof Response) return user;
    return toggleEndpoint(request, env, ctx, id, action, user.id);
  }

  // Not a built-in management action: fall through so the plugin's own
  // /api/plugins/{id}/... routes can handle it (never swallow them here).
  return null;
}

async function listPlugins(env: Env, ctx: WaitCtx): Promise<Response> {
  const now = Date.now();
  const statuses = await resolveAllStatuses({ env, now, ctx });
  const byId = new Map(statuses.map((row) => [row.id, row]));
  const compiled = new Set(compiledIds());
  // Initialize rows lazily for compiled plugins so the UI sees a stable row.
  // This is a first-run default only; it never overwrites an existing choice.
  for (const id of compiled) {
    try {
      await initializeRow(env.DB, id, now, { enabled: false });
    } catch (error) {
      logError({ message: "plugin_init_failed", plugin_id: id, error: errorText(error) });
    }
  }
  const refreshed = await resolveAllStatuses({ env, now, ctx });
  const finalById = new Map(refreshed.map((row) => [row.id, row]));
  const plugins = PLUGIN_CATALOG.map((entry) => {
    const isCompiledHere = compiled.has(entry.id);
    // For a compiled plugin, use the live status. For one that is not built,
    // synthesize a read-only "unbuilt" status so the UI never sees `null`.
    const status = isCompiledHere
      ? (finalById.get(entry.id) ?? byId.get(entry.id) ?? null)
      : {
        id: entry.id,
        compiled: false,
        enabled: false,
        visible: false,
        ready: false,
        draining: false,
        phase: "disabled" as const,
        version: null,
        configVersion: 0,
        updatedAt: null,
      };
    return {
      id: entry.id,
      name_key: entry.nameKey,
      version: isCompiledHere ? compiledVersion(entry.id) : entry.version,
      sdk: entry.sdk,
      stability: entry.stability,
      menu: entry.menu ?? null,
      permissions: entry.permissions,
      event_handlers: entry.eventHandlers,
      migrations: entry.migrations ?? [],
      compiled: isCompiledHere,
      // Un-built plugins are shown read-only: no install button (§6).
      status,
    };
  });
  return json({ ok: true, plugins, build: { compiled: [...compiled] } });
}

async function readConfigEndpoint(env: Env, id: string): Promise<Response> {
  if (!PLUGIN_CATALOG.some((entry) => entry.id === id)) return json({ ok: false, error: "未找到" }, 404);
  try {
    const config = await readConfig(env.DB, id);
    const module = compiledModule(id);
    return json({
      ok: true,
      plugin_id: id,
      compiled: module !== null,
      config_version: config.version,
      values: config.values,
      schema: module?.manifest.configSchema ?? null,
    });
  } catch (error) {
    if (error instanceof PluginSettingsUnavailable) {
      return json({ ok: false, error: "插件设置暂不可用" }, 503);
    }
    throw error;
  }
}

async function writeConfigEndpoint(request: Request, env: Env, id: string, actorUserId: string): Promise<Response> {
  const catalogEntry = PLUGIN_CATALOG.find((entry) => entry.id === id);
  if (!catalogEntry) return json({ ok: false, error: "未找到" }, 404);
  const module = compiledModule(id);
  if (!module) return json({ ok: false, error: "插件未包含在此构建中" }, 404);
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const record = body.value as Record<string, unknown>;
  const expectedVersion = typeof record.config_version === "number" && Number.isSafeInteger(record.config_version)
    ? record.config_version
    : NaN;
  if (!Number.isSafeInteger(expectedVersion)) return json({ ok: false, error: "缺少 config_version" }, 400);
  const values = record.values;
  const result = await writeConfig(env.DB, id, module.manifest.configSchema, expectedVersion, values, Date.now());
  if (result.ok) await recordAudit(env.DB, { pluginId: id, action: "config_written", actorUserId, now: Date.now() });
  return configErrorResponse(result);
}

async function toggleEndpoint(
  request: Request,
  env: Env,
  ctx: WaitCtx,
  id: string,
  action: "enable" | "visible",
  actorUserId: string,
): Promise<Response> {
  const catalogEntry = PLUGIN_CATALOG.find((entry) => entry.id === id);
  if (!catalogEntry) return json({ ok: false, error: "未找到" }, 404);
  const compiled = compiledIds().includes(id);
  const body = await readJson(request);
  if (!body.ok) return body.response;
  // The request body key matches the stored column ("enabled"/"visible"), not
  // the action word in the path ("enable").
  const key = action === "enable" ? "enabled" : "visible";
  const flag = (body.value as Record<string, unknown>)[key];
  if (typeof flag !== "boolean") return json({ ok: false, error: "请指定布尔值" }, 400);

  const now = Date.now();
  // A non-compiled plugin cannot be enabled: the row would be a lie.
  if (action === "enable" && !compiled) {
    return json({ ok: false, error: "插件未包含在此构建中，需重新部署", code: "PLUGIN_NOT_BUILT" }, 404);
  }
  await initializeRow(env.DB, id, now, { enabled: false });
  const existing = await readSettingsRow(env.DB, id);
  if (!existing) return json({ ok: false, error: "插件设置暂不可用" }, 503);
  const changed = await updateSettings(env.DB, id, existing.config_version, action === "enable" ? { enabled: flag } : { visible: flag }, now);
  if (!changed) return json({ ok: false, error: "配置已被更新，请刷新后重试" }, 409);
  await recordAudit(env.DB, {
    pluginId: id,
    action: action === "enable" ? (flag ? "enabled" : "disabled") : flag ? "shown" : "hidden",
    actorUserId,
    now,
  });
  const status = await resolveStatus(id, { env, now, ctx });
  return json({ ok: true, plugin_id: id, status });
}

async function readJson(request: Request): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  const bytes = await readLimitedBytes(request, 16 * 1024);
  if (bytes === null) return { ok: false, response: json({ ok: false, error: "请求体过大" }, 413) };
  if (bytes.byteLength === 0) return { ok: false, response: json({ ok: false, error: "请求体为空" }, 400) };
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) as unknown };
  } catch {
    return { ok: false, response: json({ ok: false, error: "JSON 无法解析" }, 400) };
  }
}
