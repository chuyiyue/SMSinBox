// google-voice plugin runtime (email intake + housekeeping). Selected only
// when compiled. Email arrival is routed by the core email handler; this
// module owns the address book, intake rules, confirmation inbox and the
// unified ingest call (v5).
import type { PluginContext, PluginModule } from "../core/types";
import { manifest } from "./manifest";
import { routes, isReady } from "./routes";
import { handleEmail } from "./email";
import { tools } from "./tools";
import { pruneConfirmations } from "./confirmations";
import { pruneDiagnostics } from "./diagnostics";
import { pruneDeliveryKeys } from "./delivery";
import { pruneQuarantine } from "./quarantine";

/** Housekeeping (v5 §3/§6): short-lived confirmations and anonymous diagnostics. */
async function scheduled(ctx: PluginContext): Promise<void> {
  const now = ctx.now;
  await pruneConfirmations(ctx.env.DB, now);
  await pruneDiagnostics(ctx.env.DB, now);
  await pruneDeliveryKeys(ctx.env.DB, now);
  await pruneQuarantine(ctx.env.DB, now);
  // Intake bookkeeping is diagnostic metadata only; 7 days covers the
  // realistic Gmail retry window with margin.
  await ctx.env.DB
    .prepare("DELETE FROM gv_ingest_events WHERE created_at < ?")
    .bind(now - 7 * 24 * 60 * 60 * 1000)
    .run()
    .catch(() => undefined);
  // Compatibility-period cleanup: the v4 challenge sessions are dead data.
  await ctx.env.DB
    .prepare("DELETE FROM gv_setup_sessions WHERE expires_at < ?")
    .bind(now - 24 * 60 * 60 * 1000)
    .run()
    .catch(() => undefined);
}

const plugin: PluginModule = {
  manifest,
  routes,
  tools,
  ready: isReady,
  email: handleEmail,
  scheduled,
};

export default plugin;
