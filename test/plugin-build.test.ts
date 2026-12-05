import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Build selection protocol (design §2/§5/§12). These run the real build script
// so the resolver, generator and manifest are exercised together.

const SCRIPT = "scripts/build-plugins.mjs";
const FILES = [
  "src/plugins/generated/registry.ts",
  "plugin-build.json",
  "public/plugins/generated/modules.json",
  "public/plugins/generated/menu.js",
];
// These tests rewrite generated files. Snapshot the tree on entry and restore
// it on exit so a run under one build combo never corrupts another file that
// imports the registry at its own start.
let snapshot: Record<string, string | null> = {};
beforeAll(() => {
  for (const file of FILES) snapshot[file] = existsSync(file) ? readFileSync(file, "utf8") : null;
});
afterAll(() => {
  for (const [file, content] of Object.entries(snapshot)) {
    if (content !== null) writeFileSync(file, content);
  }
});

function run(pluginValue: string | undefined, args: string[] = []) {
  const env = { ...process.env };
  delete env.plugin;
  if (pluginValue !== undefined) env.plugin = pluginValue;
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env });
}

function selected(pluginValue: string | undefined): string[] {
  const result = run(pluginValue, ["--print"]);
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout.trim()).selected as string[];
}

function manifest() {
  return JSON.parse(readFileSync("plugin-build.json", "utf8")) as {
    schemaVersion: number;
    coreVersion: string;
    selectedIds: string[];
    plugins: Array<{ id: string; version: string }>;
    buildId: string;
  };
}

const ALL = ["google-voice", "sms-activation"];

describe("plugin selection", () => {
  it("treats unset/empty/whitespace/all as every stable plugin", () => {
    for (const value of [undefined, "", "   ", "\t\n", "all", "ALL"]) {
      expect(selected(value), String(value)).toEqual(ALL);
    }
  });

  it("builds zero plugins for none", () => {
    expect(selected("none")).toEqual([]);
    expect(selected("NONE")).toEqual([]);
  });

  it("accepts a single or paired list, trimmed, de-duplicated and sorted", () => {
    expect(selected("google-voice")).toEqual(["google-voice"]);
    expect(selected("sms-activation")).toEqual(["sms-activation"]);
    expect(selected("google-voice,sms-activation")).toEqual(ALL);
    // directory order wins regardless of input order
    expect(selected("sms-activation,google-voice")).toEqual(ALL);
    expect(selected("google-voice,google-voice")).toEqual(["google-voice"]);
    expect(selected("  google-voice ,  sms-activation  ")).toEqual(ALL);
  });

  it("fails on unknown ids, empty list items, reserved mixing, and invalid ids", () => {
    for (const value of [
      "typo",
      "google-voice,",
      ",google-voice",
      "all,google-voice",
      "none,google-voice",
      "all,none",
      "GOOGLE-VOICE",
      "google--voice",
      "google voice",
    ]) {
      const result = run(value, ["--print"]);
      expect(result.status, value).toBe(1);
      const payload = JSON.parse(result.stderr.trim());
      expect(payload.kind).toBe("selection");
    }
  });

  it("never silently falls back to all", () => {
    const result = run("typo", ["--print"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
  });

  it("writes a manifest without secrets and matching the selection", () => {
    for (const value of ["none", "google-voice", "all"]) {
      expect(run(value).status).toBe(0);
      const build = manifest();
      const expected = selected(value);
      expect(build.selectedIds).toEqual(expected);
      expect(build.plugins.map((p) => p.id)).toEqual(expected);
      expect(build.schemaVersion).toBe(1);
      expect(typeof build.coreVersion).toBe("string");
      expect(build.buildId).toMatch(/^[0-9a-f]{16}$/);
      // No key material of any kind belongs in the build manifest.
      const text = readFileSync("plugin-build.json", "utf8");
      expect(text).not.toMatch(/api_key|apiKey|secret|token|password|CONTENT_KEY/i);
    }
    expect(run("all").status).toBe(0);
  });

  it("--check fails when generated files are stale", () => {
    expect(run("all").status).toBe(0);
    // The committed generated files now match `all`; checking `none` must fail.
    const stale = run("none", ["--check"]);
    expect(stale.status).toBe(1);
    expect(JSON.parse(stale.stderr.trim()).kind).toBe("selection");
  });
});

describe("generated registry", () => {
  it("imports only the selected plugins, statically", () => {
    expect(run("none").status).toBe(0);
    const empty = readFileSync("src/plugins/generated/registry.ts", "utf8");
    expect(empty).not.toMatch(/^import /m);
    expect(empty).toMatch(/COMPILED_PLUGINS[^=]*= \[\n\];/);

    expect(run("google-voice").status).toBe(0);
    const single = readFileSync("src/plugins/generated/registry.ts", "utf8");
    expect(single).toMatch(/import plugin_google_voice from "\.\.\/google-voice\/index";/);
    expect(single).not.toContain("sms-activation");

    expect(run("all").status).toBe(0);
    const both = readFileSync("src/plugins/generated/registry.ts", "utf8");
    expect(both).toContain("google-voice");
    expect(both).toContain("sms-activation");
  });

  it("cleans stale generated files across consecutive builds (all -> none -> single)", () => {
    expect(run("all").status).toBe(0);
    const menuAll = readFileSync("public/plugins/generated/menu.js", "utf8");
    expect(menuAll).toContain("google-voice");
    expect(menuAll).toContain("sms-activation");

    expect(run("none").status).toBe(0);
    const registryNone = readFileSync("src/plugins/generated/registry.ts", "utf8");
    expect(registryNone).not.toMatch(/^import /m);
    const menuNone = readFileSync("public/plugins/generated/menu.js", "utf8");
    expect(menuNone).not.toContain("google-voice");
    expect(menuNone).not.toContain("sms-activation");
    const modulesNone = JSON.parse(readFileSync("public/plugins/generated/modules.json", "utf8"));
    expect(modulesNone.modules).toEqual([]);

    expect(run("sms-activation").status).toBe(0);
    const registrySingle = readFileSync("src/plugins/generated/registry.ts", "utf8");
    expect(registrySingle).toContain("sms-activation");
    expect(registrySingle).not.toContain("google-voice");

    // Leave the tree on `all` so the rest of the suite sees both plugins.
    expect(run("all").status).toBe(0);
  });

  it("keeps frontend modules.json in step with the build manifest", () => {
    expect(run("all").status).toBe(0);
    const modules = JSON.parse(readFileSync("public/plugins/generated/modules.json", "utf8"));
    const build = manifest();
    expect(modules.modules.map((m: { id: string }) => m.id)).toEqual(build.selectedIds);
    for (const entry of modules.modules) {
      expect(entry.nameKey).toMatch(/^plugin\./);
      expect(entry.menu.href).toMatch(/^\/[a-z-]+\.html$/);
    }
  });

  it("keeps the catalog free of business imports", () => {
    const catalog = readFileSync("src/plugins/catalog.ts", "utf8");
    // The resolver imports it with Node's TS type stripping, so it must never
    // pull in a business module.
    expect(catalog).not.toMatch(/^\s*import\b/m);
    expect(existsSync("src/plugins/generated/registry.ts")).toBe(true);
  });
});
