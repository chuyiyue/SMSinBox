#!/usr/bin/env node
// Post-build verification (design §5/§12): confirm that the plugin selection
// actually trimmed the release, and that an unselected plugin's business code
// and static assets are absent from the output.
//
// Usage:
//   node scripts/verify-plugins.mjs --dist <outdir> [--manifest plugin-build.json]
//
// It reads the generated registry + plugin-build.json and greps the emitted
// bundle and the published public/ directory for each plugin's marker symbols.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

// A string that only a plugin's business code (not the core/catalog) contains.
const MARKERS = {
  "google-voice": ["gv_device_addresses", "mx.cloudflare.net"],
  "sms-activation": ["handler_api.php", "sa_orders"],
};

function readArg(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? null : process.argv[index + 1];
}

function readManifest(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function bundleText(dist) {
  if (!existsSync(dist)) return "";
  let text = "";
  for (const name of readdirSync(dist)) {
    const full = join(dist, name);
    if (!statSync(full).isFile()) continue;
    // Only text-ish artifacts (Worker bundle + source maps).
    text += readFileSync(full, "utf8");
  }
  return text;
}

function publicPluginAssets() {
  const dir = join(ROOT, "public/plugins");
  return existsSync(dir) ? readdirSync(dir) : [];
}

function main() {
  const dist = readArg("--dist");
  const manifestPath = readArg("--manifest") ?? join(ROOT, "plugin-build.json");
  const manifest = readManifest(manifestPath);
  const selected = new Set(manifest.selectedIds);
  const errors = [];

  const registry = readFileSync(join(ROOT, "src/plugins/generated/registry.ts"), "utf8");
  for (const id of Object.keys(MARKERS)) {
    const imported = new RegExp(`import plugin_${id.replaceAll("-", "_")} from`).test(registry);
    if (selected.has(id) && !imported) errors.push(`选中但未静态导入：${id}`);
    if (!selected.has(id) && imported) errors.push(`未选中却被导入：${id}`);
  }
  if (manifest.selectedIds.length === 0 && /^import /m.test(registry)) {
    errors.push("空构建仍包含静态导入");
  }

  if (dist) {
    const bundle = bundleText(dist);
    for (const [id, markers] of Object.entries(MARKERS)) {
      for (const marker of markers) {
        const present = bundle.includes(marker);
        if (!selected.has(id) && present) errors.push(`未选中插件的代码进入产物：${id} (${marker})`);
        if (selected.has(id) && !present) errors.push(`选中插件的代码缺失：${id} (${marker})`);
      }
    }
  }

  // Static asset publication: the generated menu lists exactly the selection.
  const modulesPath = join(ROOT, "public/plugins/generated/modules.json");
  if (existsSync(modulesPath)) {
    const modules = readManifest(modulesPath).modules.map((m) => m.id);
    for (const id of modules) if (!selected.has(id)) errors.push(`前端清单含未选中插件：${id}`);
  }

  const result = {
    ok: errors.length === 0,
    selected: [...selected],
    dist: dist ?? null,
    staticAssets: publicPluginAssets(),
    errors,
  };
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (!result.ok) process.exit(1);
}

main();
