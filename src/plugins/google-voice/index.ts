// google-voice plugin runtime (email intake). Selected only when compiled.
// Email arrival is routed by the core email handler; this module owns the
// address book, source verification, parsing and the unified ingest call.
import type { PluginModule } from "../core/types";
import { manifest } from "./manifest";
import { routes, isReady } from "./routes";
import { handleEmail } from "./email";
import { tools } from "./tools";

const plugin: PluginModule = {
  manifest,
  routes,
  tools,
  ready: isReady,
  email: handleEmail,
};

export default plugin;
