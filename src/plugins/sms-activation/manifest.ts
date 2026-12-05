import type { PluginManifest } from "../core/types";

export const manifest: PluginManifest = {
  id: "sms-activation",
  version: "1.0.0",
  sdk: "^3.0.0",
  stability: "stable",
  nameKey: "plugin.smsActivation",
  menu: { key: "sms-activation", href: "/sms-activation.html", icon: "icon-bell" },
  routes: ["/api/plugins/sms-activation/..."],
  permissions: ["plugin:sms-activation:manage"],
  migrations: ["0025_sms_activation.sql"],
  eventHandlers: ["scheduled"],
  configSchema: {
    // The provider is fixed by code; this is only the polling cadence hint.
    pollSeconds: { type: "integer", min: 30, max: 300, default: 60 },
  },
  // Needs at least one enabled HeroSMS account with a stored key.
  readyWithoutConfig: false,
};
