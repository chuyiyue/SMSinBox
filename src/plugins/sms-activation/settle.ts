// Scheduled settlement for the temporary-SMS plugin. Runs only when the core
// decides this plugin is compiled AND enabled (see core/scheduler.ts). Each
// tick takes a D1 lease so overlapping cron and a page poll never settle the
// same order twice. Bounded in count and time.
import { errorText, logError } from "../../log";
import type { PluginContext } from "../core/types";
import { reconcileUnknownOrder, syncOrder } from "./purchase";
import { appendEvent, listOpenOrders } from "./store";

export const LEASE_KEY = "settle";
export const LEASE_TTL_MS = 45_000;
export const MAX_ORDERS_PER_TICK = 15;
/** Stop starting new provider requests this long before the lease expires (A04). */
export const LEASE_SAFETY_MS = 2_000;

export async function runSettlement(ctx: PluginContext): Promise<void> {
  if (!(await anyAccountEnabled(ctx))) return;

  const lease = await ctx.acquireLease(LEASE_KEY, LEASE_TTL_MS);
  if (!lease) return; // another invocation is already settling
  // Propagate the shared cancel signal (A04): the scheduler's timeout aborts it,
  // and the order loop checks it before every new provider request — the
  // Promise.race reject alone would leave the loop running past the lease.
  const controller = new AbortController();
  const onAbort = () => controller.abort(ctx.signal.reason);
  if (ctx.signal.aborted) controller.abort(ctx.signal.reason);
  else ctx.signal.addEventListener("abort", onAbort, { once: true });
  const runCtx: PluginContext = { ...ctx, signal: controller.signal };
  try {
    const orders = await listOpenOrders(ctx.env.DB, ctx.now, MAX_ORDERS_PER_TICK);
    for (const order of orders) {
      if (controller.signal.aborted) break;
      if (Date.now() >= lease.until - LEASE_SAFETY_MS) break; // lease about to expire
      try {
        if (order.state === "unknown") await reconcileUnknownOrder(runCtx, order);
        else await syncOrder(runCtx, order);
      } catch (error) {
        // One order's failure is isolated; the lease is still released below.
        logError({ message: "sa_settle_failed", order_id: order.id, error: errorText(error) });
        await appendEvent(ctx.env.DB, order.id, "settle_error", errorText(error), ctx.now);
      }
    }
  } finally {
    ctx.signal.removeEventListener("abort", onAbort);
    await lease.release();
  }
}

async function anyAccountEnabled(ctx: PluginContext): Promise<boolean> {
  const row = await ctx.env.DB.prepare("SELECT 1 FROM sa_accounts WHERE enabled = 1 LIMIT 1").first();
  return Boolean(row);
}

