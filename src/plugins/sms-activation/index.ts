import type { PluginModule } from "../core/types";
import { manifest } from "./manifest";
import { routes, isReady, isDraining } from "./routes";
import { runSettlement } from "./settle";
import { pruneUnknownOrders } from "./prune";
import { tools } from "./tools";

const plugin: PluginModule = {
  manifest,
  routes,
  tools,
  ready: isReady,
  draining: isDraining,
  scheduled: runSettlement,
  // Disabling the plugin starts draining (existing orders finish, new ones stop).
  onDisable: pruneUnknownOrders,
};

export default plugin;
