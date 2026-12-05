// Plugin scheduling (§7): a cron tick only runs plugins that are compiled AND
// enabled (or allowed to drain). Each task is isolated: a throw in one plugin
// never blocks the core cleanup or another plugin. Work is time- and volume-
// limited, and guarded by a D1 conditional lease.
import { errorText, logError } from "../../log";
import { buildPluginContext } from "./context";
import { compiledPlugins } from "./registry";
import { resolveStatus } from "./status";
import type { PluginModule, PluginStatus } from "./types";

type WaitCtx = { waitUntil(promise: Promise<unknown>): void };

/** Hard budget so one slow plugin cannot consume the whole cron tick. */
const PLUGIN_TASK_TIMEOUT_MS = 20_000;
/** Overall cap on plugins handled per tick. */
const MAX_PLUGINS_PER_TICK = 8;

export interface ScheduledRun {
  id: string;
  ok: boolean;
  skipped: boolean;
}

export async function runScheduledPlugins(env: Env, ctx: WaitCtx): Promise<ScheduledRun[]> {
  const now = Date.now();
  const modules = compiledPlugins().filter((row) => typeof row.module.scheduled === "function").slice(0, MAX_PLUGINS_PER_TICK);
  const results: ScheduledRun[] = [];
  for (const { id, module } of modules) {
    let status: PluginStatus;
    try {
      status = await resolveStatus(id, { env, now, ctx });
    } catch {
      results.push({ id, ok: false, skipped: true });
      continue;
    }
    // Scheduling runs when enabled, and ALSO when disabled but still draining:
    // "停用后禁止新订单，保留已有订单同步和结算" (§7). A disabled plugin can
    // never accept new business — the router gate handles that — but it must
    // finish the work it already owns.
    const draining = module.draining ? await safeDraining(module, env, ctx, id, status, now) : false;
    if ((!status.compiled || !status.enabled) && !draining) {
      results.push({ id, ok: true, skipped: true });
      continue;
    }
    const pluginCtx = await buildPluginContext({ id, env, status, ctx, now });
    try {
      await withTimeout(module.scheduled!(pluginCtx), PLUGIN_TASK_TIMEOUT_MS);
      results.push({ id, ok: true, skipped: false });
    } catch (error) {
      logError({ message: "plugin_scheduled_failed", plugin_id: id, error: errorText(error) });
      results.push({ id, ok: false, skipped: false });
    }
  }
  return results;
}

/** Called once when the admin disables a plugin, to let it start draining. */
export async function notifyPluginDisabled(env: Env, ctx: WaitCtx, id: string): Promise<void> {
  const module = compiledPlugins().find((row) => row.id === id)?.module;
  if (!module?.onDisable) return;
  try {
    const status = await resolveStatus(id, { env, now: Date.now(), ctx });
    const pluginCtx = await buildPluginContext({ id, env, status, ctx, now: Date.now() });
    await withTimeout(module.onDisable(pluginCtx), PLUGIN_TASK_TIMEOUT_MS);
  } catch (error) {
    logError({ message: "plugin_disable_hook_failed", plugin_id: id, error: errorText(error) });
  }
}

async function safeDraining(
  module: PluginModule,
  env: Env,
  ctx: WaitCtx,
  id: string,
  status: PluginStatus,
  now: number,
): Promise<boolean> {
  if (!module.draining) return false;
  try {
    const pluginCtx = await buildPluginContext({ id, env, status, ctx, now });
    return await module.draining(pluginCtx);
  } catch {
    return false;
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error("plugin_task_timeout")), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
