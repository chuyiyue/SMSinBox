// Resolve live status for one or all compiled plugins. Never throws: a D1
// failure is surfaced as "compiled but DB unavailable", and callers that gate
// new business must treat that as no permission.
import { errorText, logError } from "../../log";
import { readConfig } from "./config-store";
import { buildPluginContext } from "./context";
import { compiledIds, compiledModule, compiledPlugins, compiledVersion } from "./registry";
import { PluginSettingsUnavailable, deriveStatus, readSettingsRow } from "./settings";
import type { PluginContext, PluginModule, PluginStatus } from "./types";

export interface ResolveOptions {
  env: Env;
  now: number;
  ctx: { waitUntil(promise: Promise<unknown>): void };
}

export interface CompiledEntry {
  id: string;
  module: PluginModule;
}

/** Status for every compiled plugin (management page, orchestrators). */
export async function resolveAllStatuses(options: ResolveOptions): Promise<PluginStatus[]> {
  const ids = compiledIds();
  const results = await Promise.all(ids.map((id) => resolveStatus(id, options).catch((error) => {
    logError({ message: "plugin_status_failed", plugin_id: id, error: errorText(error) });
    return null;
  })));
  return results.filter((row): row is PluginStatus => row !== null);
}

/**
 * Live status for one plugin id.
 * - unknown id -> a compiled:false status (never enables anything)
 * - settings read failure -> compiled:true but enabled:false + ready:false,
 *   so callers reading `canServeNewWork` refuse new business.
 */
export async function resolveStatus(id: string, options: ResolveOptions): Promise<PluginStatus> {
  const { env, now } = options;
  const module = compiledModule(id);
  if (!module) {
    return {
      id,
      compiled: false,
      enabled: false,
      visible: false,
      ready: false,
      draining: false,
      phase: "disabled",
      version: null,
      configVersion: 0,
      updatedAt: null,
    };
  }
  let row;
  try {
    row = await readSettingsRow(env.DB, id);
  } catch (error) {
    if (error instanceof PluginSettingsUnavailable) {
      return {
        id,
        compiled: true,
        enabled: false,
        visible: false,
        ready: false,
        draining: false,
        phase: "disabled",
        version: compiledVersion(id),
        configVersion: 0,
        updatedAt: null,
      };
    }
    throw error;
  }
  const enabled = row?.enabled === 1;
  let ready = false;
  let draining = false;
  if (enabled && module.ready) {
    const ctx = await buildStatusContext(id, module, options);
    try {
      ready = await module.ready(ctx);
    } catch (error) {
      logError({ message: "plugin_ready_failed", plugin_id: id, error: errorText(error) });
      ready = false;
    }
  } else if (!enabled && row && module.draining) {
    // `draining` describes "disabled by the admin but still finishing owned
    // work" (§6). An enabled plugin with open orders is simply working.
    const ctx = await buildStatusContext(id, module, options);
    try {
      draining = await module.draining(ctx);
    } catch {
      draining = false;
    }
  }
  return deriveStatus({
    id,
    compiled: true,
    version: compiledVersion(id),
    row: row ?? null,
    ready,
    draining,
    now,
  });
}

/** Build a context only for readiness, reusing the same config the plugin sees. */
async function buildStatusContext(id: string, module: PluginModule, options: ResolveOptions): Promise<PluginContext> {
  // A provisional status; the plugin's ready hook should not depend on it.
  const status: PluginStatus = {
    id,
    compiled: true,
    enabled: true,
    visible: true,
    ready: false,
    draining: false,
    phase: "unconfigured",
    version: compiledVersion(id),
    configVersion: 0,
    updatedAt: null,
  };
  // Populate config version lazily so the hook sees the real value.
  try {
    const config = await readConfig(options.env.DB, id);
    status.configVersion = config.version;
  } catch {
    // Leave the provisional value; readiness will fail closed anyway.
  }
  void module;
  return buildPluginContext({ id, env: options.env, status, ctx: options.ctx, now: options.now });
}

export { compiledPlugins };
