// Panel registry for the settings page plugin section. users.js calls
// attachPluginPanel(plugin, host) under each compiled plugin's card; the
// matching panel module renders into it. Panels never fake state: a control
// that needs a route the build lacks is not rendered, and a plugin that is
// not compiled gets no panel at all.
import { renderGoogleVoicePanel } from "./plugin-config-panels-gv.js";
import { renderSmsActivationPanel } from "./plugin-config-panels-sms.js";

// Panel host class: the plugin drawer (default) or the plugin's own page, so
// each host can style its own chrome without touching the panel markup.
// Renderers that attach document-level listeners return a teardown; the last
// few are kept so a closed drawer's listeners are released.
const disposed = new Set();
const PANELS = {
  "google-voice": renderGoogleVoicePanel,
  "sms-activation": renderSmsActivationPanel,
};

export function attachPluginPanel(plugin, host, options = {}) {
  if (!plugin.compiled) return false;
  const renderer = PANELS[plugin.id];
  if (typeof renderer !== "function") return false;
  const section = document.createElement("section");
  section.className = `plugin-panel${options.host ? ` is-${options.host}` : ""}`;
  section.setAttribute("data-plugin-config-panel", plugin.id);
  host.append(section);
  const result = renderer(section, plugin, options);
  if (typeof result === "function") {
    // The renderer returns a teardown: the panel's hash listener must not
    // outlive the drawer it was mounted in, or the reopened panel answers to
    // a stale copy.
    disposed.add({ section, teardown: result });
    while (disposed.size > 3) {
      const oldest = disposed.values().next().value;
      disposed.delete(oldest);
      oldest.teardown();
    }
  }
  return true;
}
