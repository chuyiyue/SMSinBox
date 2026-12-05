#!/usr/bin/env node
// Preflight before removing a plugin from the build (design §9). A build item
// removal is final for code: the plugin can no longer drain. This checks the
// production D1 (when reachable) for live work that must be settled first.
//
// It NEVER claims safety when it cannot read the production state: exit code 1
// with `"reachable": false` means the operator must run the check themselves.
//
// Usage: node scripts/preflight-plugins.mjs --plugin sms-activation [--remote]
import { spawnSync } from "node:child_process";

function readArg(name, fallback = null) {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : process.argv[index + 1];
}

const pluginId = readArg("--plugin");
if (!pluginId) {
  process.stderr.write(`${JSON.stringify({ ok: false, error: "请用 --plugin 指定要移除的插件" })}\n`);
  process.exit(2);
}

function query(sql) {
  const args = ["wrangler", "d1", "execute", "smsinbox", "--remote", "--json", "--command", sql];
  const result = spawnSync("npx", args, { encoding: "utf8" });
  if (result.status !== 0) return { reachable: false, error: (result.stderr || "").slice(0, 300) };
  try {
    const parsed = JSON.parse(result.stdout);
    // wrangler returns [{ results: [...] }] for a SELECT.
    const rows = Array.isArray(parsed) ? parsed[0]?.results ?? [] : [];
    return { reachable: true, rows };
  } catch {
    return { reachable: false, error: "无法解析 wrangler 输出" };
  }
}

function report(plugin) {
  if (plugin === "sms-activation") {
    const result = query(
      "SELECT state, COUNT(*) AS total FROM sa_orders WHERE state IN ('pending','purchased','unknown') GROUP BY state",
    );
    if (!result.reachable) return { reachable: false, error: result.error, blocked: null };
    const counts = Object.fromEntries(result.rows.map((row) => [String(row.state), Number(row.total)]));
    const blocked = (counts.pending ?? 0) + (counts.purchased ?? 0) + (counts.unknown ?? 0) > 0;
    return { reachable: true, plugin, counts, blocked };
  }
  if (plugin === "google-voice") {
    // The only hard gate is that Gmail forwarding must stop; the plugin itself
    // holds no money. Surface a reminder, never a silent pass.
    return {
      reachable: true,
      plugin,
      blocked: false,
      reminder: "邮件可能仍在被 Gmail 转发：请先停止转发或接受拒收风险",
    };
  }
  return { reachable: true, plugin, blocked: false, note: "该插件无移除前置条件" };
}

const outcome = report(pluginId);
process.stdout.write(`${JSON.stringify(outcome, null, 2)}\n`);
if (!outcome.reachable || outcome.blocked) process.exit(1);
