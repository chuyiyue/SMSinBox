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
    // The timeout aborts a real signal that is propagated into the plugin
    // context (A04): the plugin loop stops starting new outbound requests
    // instead of only losing the Promise.race.
    const controller = new AbortController();
    const pluginCtx = await buildPluginContext({ id, env, status, ctx, now, signal: controller.signal });
    try {
      await withTimeout(module.scheduled!(pluginCtx), PLUGIN_TASK_TIMEOUT_MS, controller);
      results.push({ id, ok: true, skipped: false });
    } catch (error) {
      logError({ message: "plugin_scheduled_failed", plugin_id: id, error: errorText(error) });
      results.push({ id, ok: false, skipped: false });
    }
  }
  return results;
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

async function withTimeout<T>(promise: Promise<T>, ms: number, controller?: AbortController): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          // Cancel the propagated signal too: the plugin's in-flight work
          // sees the abort instead of running past the task budget.
          controller?.abort(new Error("plugin_task_timeout"));
          reject(new Error("plugin_task_timeout"));
        }, ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
