// Access to the build-generated static registry. This is the ONLY place the
// core reads compiled plugins from; the core never imports a business module
// directly, and the generated file imports only the selected plugins.
import { COMPILED_PLUGINS, COMPILED_IDS, SDK_VERSION } from "../generated/registry";
import type { PluginModule } from "./types";

export interface CompiledPlugin {
  id: string;
  module: PluginModule;
}

export function compiledPlugins(): readonly CompiledPlugin[] {
  return COMPILED_PLUGINS as readonly CompiledPlugin[];
}

export function compiledIds(): readonly string[] {
  return COMPILED_IDS;
}

export function isCompiled(id: string): boolean {
  return COMPILED_IDS.includes(id);
}

export function compiledModule(id: string): PluginModule | null {
  return COMPILED_PLUGINS.find((row) => row.id === id)?.module ?? null;
}

export function compiledVersion(id: string): string | null {
  return compiledModule(id)?.manifest.version ?? null;
}

export { SDK_VERSION };

/** The email handler, when exactly one compiled, enabled plugin claims email. */
export function emailHandlers(): readonly CompiledPlugin[] {
  return compiledPlugins().filter((row) => typeof row.module.email === "function");
}
