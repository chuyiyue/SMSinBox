import type { PluginManifest } from "../core/types";

export const PLUGIN_ID = "google-voice";

export const manifest: PluginManifest = {
  id: PLUGIN_ID,
  version: "2.0.0",
  sdk: "^3.0.0",
  stability: "stable",
  nameKey: "plugin.googleVoice",
  menu: { key: "google-voice", href: "/google-voice.html", icon: "icon-inbox" },
  routes: ["/api/plugins/google-voice/..."],
  permissions: ["plugin:google-voice:manage"],
  migrations: ["0024_google_voice.sql", "0029_google_voice_v5.sql", "0030_google_voice_receive_first.sql"],
  eventHandlers: ["email", "scheduled"],
  // No wizard state, no challenge TTL: intake rules live in gv_filter_settings,
  // addresses in the address book. maxRawBytes bounds the raw MIME size
  // (default 256 KiB, configurable within the bounds; the hard stream cap
  // stays 512 KiB).
  configSchema: {
    maxRawBytes: { type: "integer", min: 16 * 1024, max: 512 * 1024, default: 256 * 1024 },
  },
  readyWithoutConfig: true,
};
