// Panel registry for the settings page plugin section. users.js calls
// attachPluginPanel(plugin, host) under each compiled plugin's card; the
// matching panel module renders into it. Panels never fake state: a control
// that needs a route the build lacks is not rendered, and a plugin that is
// not compiled gets no panel at all.
import { renderGoogleVoicePanel } from "./plugin-config-panels-gv.js";
import { renderSmsActivationPanel } from "./plugin-config-panels-sms.js";

const PANELS = {
  "google-voice": renderGoogleVoicePanel,
  "sms-activation": renderSmsActivationPanel,
};

export function attachPluginPanel(plugin, host) {
  if (!plugin.compiled) return false;
  const renderer = PANELS[plugin.id];
  if (typeof renderer !== "function") return false;
  const section = document.createElement("section");
  section.className = "plugin-panel";
  section.setAttribute("data-plugin-config-panel", plugin.id);
  host.append(section);
  renderer(section, plugin);
  return true;
}
