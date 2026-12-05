// Scheduled settlement for the temporary-SMS plugin. Runs only when the core
// decides this plugin is compiled AND enabled (see core/scheduler.ts). Each
// tick takes a D1 lease so overlapping cron and a page poll never settle the
// same order twice. Bounded in count and time.
import { errorText, logError } from "../../log";
import type { PluginContext } from "../core/types";
import { reconcileUnknownOrder, syncOrder } from "./purchase";
import { appendEvent, findAccount, listOpenOrders } from "./store";

export const LEASE_KEY = "settle";
export const LEASE_TTL_MS = 45_000;
export const MAX_ORDERS_PER_TICK = 15;

export async function runSettlement(ctx: PluginContext): Promise<void> {
  if (!(await anyAccountEnabled(ctx))) return;

  const lease = await ctx.acquireLease(LEASE_KEY, LEASE_TTL_MS);
  if (!lease) return; // another invocation is already settling
  try {
    const orders = await listOpenOrders(ctx.env.DB, ctx.now, MAX_ORDERS_PER_TICK);
    for (const order of orders) {
      try {
        if (order.state === "unknown") await reconcileUnknownOrder(ctx, order);
        else await syncOrder(ctx, order);
      } catch (error) {
        // One order's failure is isolated; the lease is still released below.
        logError({ message: "sa_settle_failed", order_id: order.id, error: errorText(error) });
        await appendEvent(ctx.env.DB, order.id, "settle_error", errorText(error), ctx.now);
      }
    }
  } finally {
    await lease.release();
  }
}

async function anyAccountEnabled(ctx: PluginContext): Promise<boolean> {
  const row = await ctx.env.DB.prepare("SELECT 1 FROM sa_accounts WHERE enabled = 1 LIMIT 1").first();
  return Boolean(row);
}

export { findAccount };
