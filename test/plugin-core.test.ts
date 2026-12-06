import { describe, expect, it } from "vitest";
import { deriveStatus, defaultRow, PLUGIN_DISABLED_CODE } from "../src/plugins/core/settings";
import { canServeNewWork } from "../src/plugins/core/types";
// @ts-expect-error - the build script is plain ESM without types
import { parseSelection, SelectionError } from "../scripts/build-plugins.mjs";
import { validateConfig } from "../src/plugins/core/config-store";

// Pure state derivation (§6). No DB, no network.
describe("plugin state derivation", () => {
  const base = { id: "google-voice", compiled: true, version: "1.0.0", now: 1 };

  it("treats a missing settings row as disabled", () => {
    expect(defaultRow("x", 5).enabled).toBe(0);
    const status = deriveStatus({ ...base, row: null, ready: true, draining: false });
    expect(status.enabled).toBe(false);
    expect(status.visible).toBe(false);
    expect(status.phase).toBe("disabled");
    expect(canServeNewWork(status)).toBe(false);
  });

  it("requires compiled && enabled && ready to serve, and surfaces draining when disabled", () => {
    const row = { plugin_id: "google-voice", enabled: 1, visible: 1, config_version: 3, updated_at: 9 };
    expect(deriveStatus({ ...base, row, ready: true, draining: false }).phase).toBe("ready");
    expect(canServeNewWork(deriveStatus({ ...base, row, ready: true, draining: false }))).toBe(true);
    expect(deriveStatus({ ...base, row, ready: false, draining: false }).phase).toBe("unconfigured");
    // A disabled plugin that is still finishing owned work surfaces draining.
    const disabledRow = { plugin_id: "sms-activation", enabled: 0, visible: 1, config_version: 1, updated_at: 1 };
    expect(deriveStatus({ ...base, id: "sms-activation", row: disabledRow, ready: false, draining: true }).phase).toBe("draining");
    // Draining never grants new business: the plugin is still disabled.
    expect(canServeNewWork(deriveStatus({ ...base, id: "sms-activation", row: disabledRow, ready: false, draining: true }))).toBe(false);
    // Not built overrides a stale enabled row.
    const unbuilt = deriveStatus({ ...base, compiled: false, row, ready: true, draining: false });
    expect(unbuilt.enabled).toBe(false);
    expect(unbuilt.visible).toBe(false);
    expect(canServeNewWork(unbuilt)).toBe(false);
  });

  it("keeps visible separate from enabled authorization", () => {
    const hidden = { plugin_id: "sms-activation", enabled: 1, visible: 0, config_version: 1, updated_at: 1 };
    const status = deriveStatus({ ...base, id: "sms-activation", row: hidden, ready: true, draining: false });
    expect(status.visible).toBe(false);
    // Hiding the menu does not change authorization.
    expect(canServeNewWork(status)).toBe(true);
  });

  it("exposes a stable disabled code", () => {
    expect(PLUGIN_DISABLED_CODE).toBe("PLUGIN_DISABLED");
  });
});

describe("selection parser is shared by the build script", () => {
  it("accepts the documented cases and rejects the forbidden ones", () => {
    const ids = ["google-voice", "sms-activation"];
    expect(parseSelection(undefined, ids)).toEqual(ids);
    expect(parseSelection("none", ids)).toEqual([]);
    expect(parseSelection("sms-activation, google-voice", ids)).toEqual(ids);
    for (const bad of ["all,google-voice", "none,google-voice", "bogus", "google-voice,", "Google-Voice"]) {
      expect(() => parseSelection(bad, ids), bad).toThrow(SelectionError);
    }
  });
});

describe("config validation", () => {
  const schema = {
    enabled: { type: "boolean" as const },
    size: { type: "integer" as const, min: 1, max: 10 },
    mode: { type: "enum" as const, values: ["a", "b"] },
    note: { type: "string" as const, maxLength: 4 },
    secret: { type: "string" as const, secret: true },
  };

  it("validates types, ranges and drops secret fields", () => {
    const ok = validateConfig(schema, { enabled: true, size: 5, mode: "a", note: "hi", secret: "x" });
    expect(ok).toEqual({ ok: true, values: { enabled: true, size: 5, mode: "a", note: "hi" } });
    expect(validateConfig(schema, { enabled: "yes" }).ok).toBe(false);
    expect(validateConfig(schema, { size: 11 }).ok).toBe(false);
    expect(validateConfig(schema, { mode: "c" }).ok).toBe(false);
    expect(validateConfig(schema, { note: "toolong" }).ok).toBe(false);
  });
});

