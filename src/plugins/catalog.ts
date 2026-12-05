// Build-time plugin catalog. Deliberately imports NO business code so the
// resolver and the build script can run without pulling plugin modules in.
//
// id         stable lowercase ASCII id, used in routes and the `plugin` var
// nameKey    i18n key for the display name (public/i18n.js)
// version    plugin's own semver, copied into plugin-build.json
// sdk        compatible SDK range (major versions only for the first cut)
// entry      the module `scripts/build-plugins.mjs` imports statically
// menu       nav entry rendered by the frontend when the plugin is visible
// routes     fixed namespace is /api/plugins/{id}; `prefixes` are display-only
// permissions MCP/ext permission names the plugin may expose
// events     capabilities the runtime may dispatch to this plugin

export const SDK_VERSION = "3.0.0";

/** @typedef {"stable" | "experimental"} PluginStability */

export const PLUGIN_CATALOG = [
  {
    id: "google-voice",
    nameKey: "plugin.googleVoice",
    version: "1.0.0",
    sdk: "^3.0.0",
    stability: "stable",
    entry: "../plugins/google-voice/index.ts",
    menu: { key: "google-voice", href: "/google-voice.html", icon: "icon-inbox" },
    eventHandlers: ["email"],
    permissions: ["plugin:google-voice:manage"],
    migrations: ["0024_google_voice.sql"],
  },
  {
    id: "sms-activation",
    nameKey: "plugin.smsActivation",
    version: "1.0.0",
    sdk: "^3.0.0",
    stability: "stable",
    entry: "../plugins/sms-activation/index.ts",
    menu: { key: "sms-activation", href: "/sms-activation.html", icon: "icon-bell" },
    eventHandlers: ["scheduled"],
    permissions: ["plugin:sms-activation:manage"],
    migrations: ["0025_sms_activation.sql"],
  },
];

export function catalogIds() {
  // Directory order is the catalog order; keep it stable and sorted.
  return PLUGIN_CATALOG.map((plugin) => plugin.id);
}
