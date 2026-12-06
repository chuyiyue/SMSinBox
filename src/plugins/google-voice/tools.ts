// Google Voice MCP tools. These are read-only and scoped to the token's
// devices, and they are only offered while the plugin is compiled+enabled+
// ready. The core re-checks that on every call (§7); these handlers assume the
// caller already passed that gate.
import { deviceInScope, hasPermission, type AuthedToken } from "../../routes/ext-auth";
import type { McpToolDefinition, McpToolResult, PluginContext } from "../core/types";
import { listAddressesForDevice } from "./address-book";
import { readDiagnostics } from "./diagnostics";

const stringSchema = { type: "string" };
const integerSchema = { type: "integer" };

function text(value: string, structuredContent?: unknown): McpToolResult {
  return { content: [{ type: "text", text: value }], structuredContent };
}

export const tools: readonly McpToolDefinition[] = [
  {
    name: "google_voice_list_addresses",
    description: "List the Google Voice inbox addresses bound to a device within the token's scope",
    title: "Google Voice 地址",
    inputSchema: {
      type: "object",
      required: ["device_id"],
      properties: { device_id: { ...stringSchema, description: "设备 UUID" } },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        device_id: stringSchema,
        addresses: {
          type: "array",
          items: {
            type: "object",
            properties: {
              address: stringSchema,
              is_primary: { type: "boolean" },
              enabled: { type: "boolean" },
              last_received_at: { type: ["integer", "null"] },
            },
          },
        },
      },
      required: ["device_id", "addresses"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    permission: "devices:read",
    handler: async (args, _env, token, plugin: PluginContext, signal) => toolListAddresses(args, token, plugin, signal),
  },
  {
    name: "google_voice_diagnostics",
    description: "Anonymous intake diagnostics (counts by reason) for a device's Google Voice addresses",
    title: "Google Voice 诊断",
    inputSchema: {
      type: "object",
      required: ["device_id"],
      properties: { device_id: { ...stringSchema, description: "设备 UUID" } },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        device_id: stringSchema,
        counts: { type: "object", additionalProperties: integerSchema },
      },
      required: ["device_id", "counts"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    permission: "devices:read",
    handler: async (args, _env, token, plugin: PluginContext, signal) => toolDiagnostics(args, token, plugin, signal),
  },
];

function scopedDevice(args: Record<string, unknown>, token: AuthedToken): { id: string } | null {
  const id = typeof args.device_id === "string" ? args.device_id.trim() : "";
  if (!id || !deviceInScope(token, id)) return null;
  return { id };
}

async function toolListAddresses(
  args: Record<string, unknown>,
  token: AuthedToken,
  plugin: PluginContext,
  signal: AbortSignal,
): Promise<McpToolResult> {
  if (signal.aborted) return { content: [{ type: "text", text: "已取消" }], isError: true };
  if (!hasPermission(token, "devices:read")) return denied();
  const device = scopedDevice(args, token);
  if (!device) return text("未找到设备，或该设备不在授权范围内", null);
  // Ownership is enforced by the device scope: a scoped token may only read
  // its own devices, and address rows carry the device id.
  const owned = await plugin.env.DB.prepare("SELECT 1 FROM devices WHERE id = ? AND user_id = ?")
    .bind(device.id, token.user_id)
    .first();
  if (!owned) return text("未找到设备，或该设备不在授权范围内", null);
  const rows = await listAddressesForDevice(plugin.env.DB, device.id);
  const addresses = rows.map((row) => ({
    address: row.address,
    is_primary: row.is_primary === 1,
    enabled: row.enabled === 1,
    last_received_at: row.last_received_at,
  }));
  const lines = [`设备 ${device.id} 共有 ${addresses.length} 个收件地址:`];
  for (const row of addresses) {
    lines.push(`- ${row.address}${row.is_primary ? "（主地址）" : ""}${row.enabled ? "" : "（停用）"}`);
  }
  return text(lines.join("\n"), { device_id: device.id, addresses });
}

async function toolDiagnostics(
  args: Record<string, unknown>,
  token: AuthedToken,
  plugin: PluginContext,
  signal: AbortSignal,
): Promise<McpToolResult> {
  if (signal.aborted) return { content: [{ type: "text", text: "已取消" }], isError: true };
  const device = scopedDevice(args, token);
  if (!device) return text("未找到设备，或该设备不在授权范围内", null);
  const owned = await plugin.env.DB.prepare("SELECT 1 FROM devices WHERE id = ? AND user_id = ?")
    .bind(device.id, token.user_id)
    .first();
  if (!owned) return text("未找到设备，或该设备不在授权范围内", null);
  const rows = await listAddressesForDevice(plugin.env.DB, device.id);
  const merged: Record<string, number> = {};
  for (const row of rows) {
    const summary = await readDiagnostics(plugin.env.DB, row.id);
    for (const [reason, count] of Object.entries(summary.counts)) {
      merged[reason] = (merged[reason] ?? 0) + count;
    }
  }
  const lines = [`设备 ${device.id} 的邮件接入统计:`];
  for (const [reason, count] of Object.entries(merged)) lines.push(`- ${reason}: ${count}`);
  return text(lines.join("\n"), { device_id: device.id, counts: merged });
}

function denied(): McpToolResult {
  return { content: [{ type: "text", text: "权限不足: 该工具需要 devices:read 权限" }], isError: true };
}
