import { describe, expect, it } from "vitest";
import { deriveStatus, defaultRow, PLUGIN_DISABLED_CODE } from "../src/plugins/core/settings";
import { canServeNewWork } from "../src/plugins/core/types";
// @ts-expect-error - the build script is plain ESM without types
import { parseSelection, SelectionError } from "../scripts/build-plugins.mjs";
import { validateConfig } from "../src/plugins/core/config-store";
import {
  buildSourceCatalog,
  hiddenToPref,
  parseInboxSourcePref,
  parseSourceSelection,
  prefToHidden,
  readInboxSourcePrefJson,
  SOURCE_ICON_WHITELIST,
  validateSourceRegistry,
} from "../src/inbox-sources";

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

describe("unified inbox source catalog (04 §2)", () => {
  it("merges core and manifest sources without letting a plugin override a core id", () => {
    const catalog = buildSourceCatalog();
    expect(catalog.map((entry) => entry.id)).toEqual(["device", "unknown", "google-voice", "sms-activation"]);
    expect(validateSourceRegistry()).toEqual([]);
    const device = catalog.find((entry) => entry.id === "device");
    expect(device).toMatchObject({ pluginId: null, availability: "core", supportsDeviceFilter: true, iconKey: "icon-smartphone" });
    expect(catalog.find((entry) => entry.id === "unknown")).toMatchObject({ availability: "core", supportsDeviceFilter: false });
    const gv = catalog.find((entry) => entry.id === "google-voice");
    expect(gv).toMatchObject({ pluginId: "google-voice", availability: "plugin", iconKey: "icon-mail" });

    // A plugin that registers a core id (or duplicates one) is a registry
    // violation and the core id wins in the merge (04 §9: 插件来源注册不得
    // 覆盖核心 ID).
    const hostile = [
      { id: "evil", sources: [{ id: "device" }, { id: "shared" }] },
      { id: "evil-2", sources: [{ id: "shared" }] },
    ];
    expect(validateSourceRegistry(hostile).length).toBe(2);
    const merged = buildSourceCatalog(hostile);
    expect(merged.filter((entry) => entry.id === "device")).toHaveLength(1);
    expect(merged.find((entry) => entry.id === "device")?.availability).toBe("core");
  });

  it("keeps icons on the core whitelist and falls back to text", () => {
    const merged = buildSourceCatalog([{ id: "p", sources: [{ id: "p-source", iconKey: "icon-send" }, { id: "p-plain", iconKey: "icon-not-in-whitelist" }] }]);
    expect(merged.find((entry) => entry.id === "p-source")?.iconKey).toBe("icon-send");
    expect(merged.find((entry) => entry.id === "p-plain")?.iconKey).toBeNull();
    for (const iconKey of SOURCE_ICON_WHITELIST) expect(iconKey).toMatch(/^icon-[a-z-]+$/);
  });

  it("parses the 04 §7 source filter contract", () => {
    // Old client: no params at all.
    expect(parseSourceSelection({ mode: null, values: [] })).toEqual({ ok: true, sources: null });
    // Legacy comma form is a custom selection.
    expect(parseSourceSelection({ mode: null, values: ["google-voice,device"] })).toEqual({ ok: true, sources: ["google-voice", "device"] });
    // Repeated params dedupe.
    expect(parseSourceSelection({ mode: null, values: ["device", "device"] })).toEqual({ ok: true, sources: ["device"] });
    // custom without values = explicit empty selection (never "all").
    expect(parseSourceSelection({ mode: "custom", values: [] })).toEqual({ ok: true, sources: [] });
    expect(parseSourceSelection({ mode: "custom", values: [""] })).toEqual({ ok: true, sources: [] });
    // all with values, and illegal modes, are rejected.
    expect(parseSourceSelection({ mode: "all", values: ["device"] }).ok).toBe(false);
    expect(parseSourceSelection({ mode: "some", values: [] }).ok).toBe(false);
    // Format-illegal ids are rejected; format-legal unknown ids pass through.
    expect(parseSourceSelection({ mode: null, values: ["NOT_LEGAL"] }).ok).toBe(false);
    expect(parseSourceSelection({ mode: null, values: ["evil"] })).toEqual({ ok: true, sources: ["evil"] });
    expect(parseSourceSelection({ mode: null, values: ["a,b,c,d,e,f,g,h,i,j,k,l,m,n,o,p,q,r,s,t,u,v,w,x,y,z,aa,bb,cc,dd,ee,ff,gg"] }).ok).toBe(false);
  });

  it("validates the 04 §5 preference shape and keeps historical ids", () => {
    expect(parseInboxSourcePref({ mode: "all" })).toEqual({ mode: "all", sourceIds: [] });
    expect(parseInboxSourcePref({ mode: "all", sourceIds: [] })).toEqual({ mode: "all", sourceIds: [] });
    expect(parseInboxSourcePref({ mode: "custom", sourceIds: [] })).toEqual({ mode: "custom", sourceIds: [] });
    expect(parseInboxSourcePref({ mode: "custom", sourceIds: ["device", "future-source"] })).toEqual({ mode: "custom", sourceIds: ["device", "future-source"] });
    expect("error" in parseInboxSourcePref({ mode: "custom" })).toBe(true);
    expect("error" in parseInboxSourcePref({ mode: "everything", sourceIds: [] })).toBe(true);
    expect("error" in parseInboxSourcePref({ mode: "custom", sourceIds: "device" })).toBe(true);
    expect("error" in parseInboxSourcePref({ mode: "custom", sourceIds: ["NOT LEGAL"] })).toBe(true);
    // Unreadable stored JSON falls back to the default (all).
    expect(readInboxSourcePrefJson(null)).toEqual({ mode: "all", sourceIds: [] });
    expect(readInboxSourcePrefJson("not json")).toEqual({ mode: "all", sourceIds: [] });
    expect(readInboxSourcePrefJson(JSON.stringify({ mode: "custom", sourceIds: ["device"] }))).toEqual({ mode: "custom", sourceIds: ["device"] });
    // Legacy hidden[] mapping round-trips.
    expect(hiddenToPref([], ["device", "google-voice"])).toEqual({ mode: "all", sourceIds: [] });
    expect(hiddenToPref(["google-voice"], ["device", "google-voice"])).toEqual({ mode: "custom", sourceIds: ["device"] });
    expect(prefToHidden({ mode: "custom", sourceIds: ["device"] }, ["device", "google-voice"])).toEqual(["google-voice"]);
    expect(prefToHidden({ mode: "all", sourceIds: [] }, ["device", "google-voice"])).toEqual([]);
  });
});
