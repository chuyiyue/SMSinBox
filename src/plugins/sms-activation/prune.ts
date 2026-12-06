// Safe housekeeping when the plugin is disabled: never delete orders or money
// records. Only record the intent so a later re-enable reconciles unknowns.
import { errorText, logError } from "../../log";
import type { PluginContext } from "../core/types";

export async function pruneUnknownOrders(ctx: PluginContext): Promise<void> {
  try {
    const unknown = await ctx.env.DB
      .prepare("SELECT COUNT(*) AS total FROM sa_orders WHERE state = 'unknown'")
      .first<{ total: number }>();
    if ((unknown?.total ?? 0) > 0) {
      // Leave the rows; the admin-visible "unknown" state is the reconciliation
      // queue. This only records that draining began.
      await ctx.env.DB
        .prepare("INSERT INTO sa_order_events (id, order_id, kind, detail, created_at) SELECT lower(hex(randomblob(16))), id, 'draining', NULL, ? FROM sa_orders WHERE state = 'unknown'")
        .bind(ctx.now)
        .run();
    }
  } catch (error) {
    logError({ message: "sa_prune_failed", error: errorText(error) });
  }
}
