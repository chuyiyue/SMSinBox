import type { PluginManifest } from "../core/types";

export const PLUGIN_ID = "google-voice";

export const manifest: PluginManifest = {
  id: PLUGIN_ID,
  version: "1.0.0",
  sdk: "^3.0.0",
  stability: "stable",
  nameKey: "plugin.googleVoice",
  menu: { key: "google-voice", href: "/google-voice.html", icon: "icon-inbox" },
  routes: ["/api/plugins/google-voice/..."],
  permissions: ["plugin:google-voice:manage"],
  migrations: ["0024_google_voice.sql"],
  eventHandlers: ["email"],
  // No global toggle config beyond the schema below: domains and addresses
  // are managed per account. maxRawBytes follows 02 v4 §10 (default 256 KiB,
  // configurable within the bounds; the hard stream cap stays 512 KiB).
  configSchema: {
    maxRawBytes: { type: "integer", min: 16 * 1024, max: 512 * 1024, default: 256 * 1024 },
    setupTtlMinutes: { type: "integer", min: 5, max: 60, default: 30 },
  },
  readyWithoutConfig: true,
};
