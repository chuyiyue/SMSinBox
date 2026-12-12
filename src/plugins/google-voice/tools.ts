// Google Voice MCP tools (v5 §8). The same capabilities as the admin routes,
// gated by the token's permissions and device scope. Read tools need
// devices:read; mutations need devices:create (the closest write permission
// the external token model offers). Confirmation payloads and raw mail are
// never exposed; deletes follow the core destructive-operation policy.
import { deviceInScope, hasPermission, type AuthedToken } from "../../routes/ext-auth";
import type { McpToolDefinition, McpToolResult, PluginContext } from "../core/types";
import {
  AddressBookError,
  AddressConflictError,
  createAddress,
  editAddress,
  listAddresses,
  softDeleteAddress,
} from "./address-book";
import {
  applyFilterUpdate,
  KeywordError,
  listExpansions,
  listKeywords,
  readFilterSettings,
  type FilterMode,
} from "./keywords";
import { readDiagnostics } from "./diagnostics";

const stringSchema = { type: "string" };
const boolSchema = { type: "boolean" };
const integerSchema = { type: "integer" };

function text(value: string, structuredContent?: unknown): McpToolResult {
  return { content: [{ type: "text", text: value }], structuredContent };
}

function denied(permission: string): McpToolResult {
  return { content: [{ type: "text", text: `权限不足: 该工具需要 ${permission} 权限` }], isError: true };
}

/** All addresses whose virtual source device is inside the token's scope. */
async function scopedAddresses(db: D1Database, token: AuthedToken) {
  const rows = await listAddresses(db);
  return token.device_scope.length === 0
    ? rows
    : rows.filter((row) => deviceInScope(token, row.device_id));
}

export const tools: readonly McpToolDefinition[] = [
  {
    name: "google_voice_list_addresses",
    description: "List the Google Voice inbox addresses within the token's scope",
    title: "Google Voice 地址列表",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    outputSchema: {
      type: "object",
      properties: {
        addresses: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: stringSchema,
              address: stringSchema,
              name: { type: ["string", "null"] },
              enabled: boolSchema,
              last_received_at: { type: ["integer", "null"] },
            },
          },
        },
      },
      required: ["addresses"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    permission: "devices:read",
    handler: async (args, _env, token, plugin: PluginContext, signal): Promise<McpToolResult> => {
      if (signal.aborted) return { content: [{ type: "text", text: "已取消" }], isError: true };
      if (!hasPermission(token, "devices:read")) return denied("devices:read");
      void args;
      const rows = await scopedAddresses(plugin.env.DB, token);
      const addresses = rows.map((row) => ({
        id: row.id,
        address: row.address,
        name: row.name,
        enabled: row.enabled === 1,
        last_received_at: row.last_received_at,
      }));
      const lines = [`共 ${addresses.length} 个收件地址:`];
      for (const row of addresses) {
        lines.push(`- ${row.address}${row.enabled ? "" : "（停用）"}${row.name ? `（${row.name}）` : ""}`);
      }
      return text(lines.join("\n"), { addresses });
    },
  },
  {
    name: "google_voice_create_address",
    description: "Create a Google Voice inbox address (mode auto generates gv + 8 base32 chars)",
    title: "新增 Google Voice 地址",
    inputSchema: {
      type: "object",
      required: ["domain_id", "mode"],
      properties: {
        domain_id: { ...stringSchema, description: "域名 ID" },
        mode: { type: "string", enum: ["auto", "custom"], description: "auto 或 custom" },
        local_part: { ...stringSchema, description: "custom 模式的地址前缀；auto 模式可带客户端预览" },
        name: { ...stringSchema, description: "可选名称" },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: { id: stringSchema, address: stringSchema },
      required: ["id", "address"],
    },
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: false },
    permission: "devices:create",
    handler: async (args, _env, token, plugin: PluginContext, signal): Promise<McpToolResult> => {
      if (signal.aborted) return { content: [{ type: "text", text: "已取消" }], isError: true };
      if (!hasPermission(token, "devices:create")) return denied("devices:create");
      try {
        const address = await createAddress(plugin.env.DB, {
          userId: token.user_id,
          domainId: String(args.domain_id ?? ""),
          mode: args.mode === "custom" ? "custom" : "auto",
          localPart: typeof args.local_part === "string" ? args.local_part : undefined,
          name: args.name,
          now: Date.now(),
        });
        return text(`已创建收件地址 ${address.address}，保存后即可接收，外部路由按页面指引配置`, {
          id: address.id,
          address: address.address,
        });
      } catch (error) {
        return mcpAddressError(error);
      }
    },
  },
  {
    name: "google_voice_update_address",
    description: "Update a Google Voice inbox address (name, enabled, prefix or domain; revision for concurrency)",
    title: "编辑 Google Voice 地址",
    inputSchema: {
      type: "object",
      required: ["address_id", "revision"],
      properties: {
        address_id: { ...stringSchema, description: "地址 ID" },
        revision: { ...integerSchema, description: "当前 revision，冲突返回错误" },
        name: { ...stringSchema, description: "新名称（可选）" },
        enabled: { ...boolSchema, description: "启停（可选）" },
        local_part: { ...stringSchema, description: "新前缀（可选）；修改后旧地址立即停止接收" },
        domain_id: { ...stringSchema, description: "新域名 ID（可选）" },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: { id: stringSchema, address: stringSchema, revision: integerSchema },
      required: ["id", "address", "revision"],
    },
    annotations: { readOnlyHint: false, openWorldHint: false },
    permission: "devices:create",
    handler: async (args, _env, token, plugin: PluginContext, signal): Promise<McpToolResult> => {
      if (signal.aborted) return { content: [{ type: "text", text: "已取消" }], isError: true };
      if (!hasPermission(token, "devices:create")) return denied("devices:create");
      const rows = await scopedAddresses(plugin.env.DB, token);
      const target = rows.find((row) => row.id === String(args.address_id ?? ""));
      if (!target) return text("未找到地址，或该地址不在授权范围内", null);
      try {
        const address = await editAddress(plugin.env.DB, {
          addressId: target.id,
          expectedRevision: Number(args.revision),
          name: args.name,
          enabled: typeof args.enabled === "boolean" ? args.enabled : undefined,
          localPart: typeof args.local_part === "string" ? args.local_part : undefined,
          domainId: typeof args.domain_id === "string" ? args.domain_id : undefined,
          now: Date.now(),
        });
        if (!address) return text("未找到地址，或该地址不在授权范围内", null);
        return text(`已保存，当前地址 ${address.address}`, {
          id: address.id,
          address: address.address,
          revision: address.revision,
        });
      } catch (error) {
        return mcpAddressError(error);
      }
    },
  },
  {
    name: "google_voice_delete_address",
    description: "Soft-delete a Google Voice inbox address: intake stops, history and the address reservation are kept",
    title: "删除 Google Voice 地址",
    inputSchema: {
      type: "object",
      required: ["address_id"],
      properties: { address_id: { ...stringSchema, description: "地址 ID" } },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: { deleted: boolSchema },
      required: ["deleted"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    permission: "devices:create",
    handler: async (args, _env, token, plugin: PluginContext, signal): Promise<McpToolResult> => {
      if (signal.aborted) return { content: [{ type: "text", text: "已取消" }], isError: true };
      if (!hasPermission(token, "devices:create")) return denied("devices:create");
      const rows = await scopedAddresses(plugin.env.DB, token);
      const target = rows.find((row) => row.id === String(args.address_id ?? ""));
      if (!target) return text("未找到地址，或该地址不在授权范围内", null);
      const ok = await softDeleteAddress(plugin.env.DB, target.id, Date.now());
      return text(ok ? "已删除，历史短信保留，地址不再接收" : "删除失败", { deleted: ok });
    },
  },
  {
    name: "google_voice_filter_settings",
    description: "Read the global Google Voice intake rules (mode, smart matching, keywords and expansions)",
    title: "Google Voice 接收规则",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    outputSchema: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["all", "allowlist"] },
        smart_enabled: boolSchema,
        filter_enabled: boolSchema,
        strict_source: boolSchema,
        keywords: { type: "array", items: stringSchema },
      },
      required: ["mode", "smart_enabled", "filter_enabled", "strict_source", "keywords"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    // A03: the intake rules are global (they cover every GV address), so
    // reading them requires the dedicated GV admin permission, not a
    // per-device read permission.
    permission: "gv:admin",
    handler: async (_args, _env, token, plugin: PluginContext, signal): Promise<McpToolResult> => {
      if (signal.aborted) return { content: [{ type: "text", text: "已取消" }], isError: true };
      if (!hasPermission(token, "gv:admin")) return denied("gv:admin");
      const settings = await readFilterSettings(plugin.env.DB);
      const keywords = await listKeywords(plugin.env.DB);
      const expansions = await listExpansions(plugin.env.DB);
      const keywordViews = keywords.map((keyword) => ({
        text: keyword.text,
        enabled: keyword.enabled === 1,
        expansions: expansions.filter((row) => row.keyword_id === keyword.id && row.enabled === 1).map((row) => row.term),
      }));
      const lines = [
        `接收模式: ${settings.mode === "allowlist" ? "关键词白名单" : "全部短信"}`,
        `智能匹配: ${settings.smartEnabled ? "开" : "关"}`,
        `过滤总开关: ${settings.filterEnabled ? "开" : "关"}`,
        `来源严格模式: ${settings.strictSource ? "开" : "关"}`,
      ];
      for (const keyword of keywordViews) {
        lines.push(`- ${keyword.text}${keyword.expansions.length ? `（扩展: ${keyword.expansions.join(", ")}）` : ""}`);
      }
      return text(lines.join("\n"), {
        mode: settings.mode,
        smart_enabled: settings.smartEnabled,
        filter_enabled: settings.filterEnabled,
        strict_source: settings.strictSource,
        keywords: keywordViews.map((keyword) => keyword.text),
      });
    },
  },
  {
    name: "google_voice_set_filter",
    description: "Update the global Google Voice intake rules (mode, smart matching, and/or the full keyword list)",
    title: "修改 Google Voice 接收规则",
    inputSchema: {
      type: "object",
      required: ["revision"],
      properties: {
        revision: { ...integerSchema, description: "当前设置 revision" },
        mode: { type: "string", enum: ["all", "allowlist"] },
        smart_enabled: boolSchema,
        filter_enabled: boolSchema,
        strict_source: boolSchema,
        keywords: { type: "array", items: stringSchema, description: "完整关键词列表（替换保存）" },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: { mode: { type: "string", enum: ["all", "allowlist"] }, revision: integerSchema },
      required: ["mode", "revision"],
    },
    annotations: { readOnlyHint: false, openWorldHint: false },
    // A03: the intake rules are global, so writing them is reserved for the
    // dedicated GV admin permission and refused outright for tokens that
    // carry a device scope — a scoped token must never be able to change
    // filtering for addresses outside its scope. The admin panel keeps its
    // own session-based route and is unaffected.
    permission: "gv:admin",
    handler: async (args, _env, token, plugin: PluginContext, signal): Promise<McpToolResult> => {
      if (signal.aborted) return { content: [{ type: "text", text: "已取消" }], isError: true };
      if (!hasPermission(token, "gv:admin")) return denied("gv:admin");
      if (token.device_scope.length > 0) return denied("gv:admin（全局规则不授予设备范围受限的令牌）");
      const revision = Number(args.revision);
      const current = await readFilterSettings(plugin.env.DB);
      if (!Number.isSafeInteger(revision) || current.revision !== revision) {
        return text("设置已被更新，请刷新后重试", null);
      }
      const mode = (args.mode === "all" || args.mode === "allowlist" ? args.mode : undefined) as FilterMode | undefined;
      try {
        // Keyword replacement and the settings version check land in one
        // atomic update: a revision conflict rolls both back.
        const result = await applyFilterUpdate(plugin.env.DB, {
          expectedRevision: revision,
          mode,
          smartEnabled: typeof args.smart_enabled === "boolean" ? args.smart_enabled : undefined,
          filterEnabled: typeof args.filter_enabled === "boolean" ? args.filter_enabled : undefined,
          strictSource: typeof args.strict_source === "boolean" ? args.strict_source : undefined,
          keywords: Array.isArray(args.keywords) ? (args.keywords as readonly unknown[]) : undefined,
          now: Date.now(),
        });
        if (result.conflict) return text("设置已被更新，请刷新后重试", null);
        const updated = result.settings;
        if (mode !== undefined || typeof args.smart_enabled === "boolean" || typeof args.filter_enabled === "boolean" || typeof args.strict_source === "boolean") {
          return text(`已保存，接收模式 ${updated.mode === "allowlist" ? "关键词白名单" : "全部短信"}`, {
            mode: updated.mode,
            revision: updated.revision,
          });
        }
        return text("已保存", { mode: updated.mode, revision: updated.revision });
      } catch (error) {
        if (error instanceof KeywordError) return text(error.message, null);
        throw error;
      }
    },
  },
  {
    name: "google_voice_diagnostics",
    description: "Anonymous intake diagnostics (counts by reason) for the token's Google Voice addresses",
    title: "Google Voice 诊断",
    inputSchema: {
      type: "object",
      properties: { address_id: { ...stringSchema, description: "可选，限定单个地址" } },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        counts: { type: "object", additionalProperties: integerSchema },
      },
      required: ["counts"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    permission: "devices:read",
    handler: async (args, _env, token, plugin: PluginContext, signal): Promise<McpToolResult> => {
      if (signal.aborted) return { content: [{ type: "text", text: "已取消" }], isError: true };
      if (!hasPermission(token, "devices:read")) return denied("devices:read");
      const rows = await scopedAddresses(plugin.env.DB, token);
      const wanted = typeof args.address_id === "string" ? args.address_id : "";
      const targets = wanted ? rows.filter((row) => row.id === wanted) : rows;
      if (targets.length === 0) return text("未找到地址，或该地址不在授权范围内", null);
      const merged: Record<string, number> = {};
      for (const row of targets) {
        const summary = await readDiagnostics(plugin.env.DB, row.id);
        for (const [reason, count] of Object.entries(summary.counts)) {
          merged[reason] = (merged[reason] ?? 0) + count;
        }
      }
      const lines = [`邮件接入统计（近 7 天）:`];
      for (const [reason, count] of Object.entries(merged)) lines.push(`- ${reason}: ${count}`);
      return text(lines.join("\n"), { counts: merged });
    },
  },
];

function mcpAddressError(error: unknown): McpToolResult {
  if (error instanceof AddressConflictError) {
    return { content: [{ type: "text", text: `冲突: ${error.message}` }], isError: true };
  }
  if (error instanceof AddressBookError) {
    return { content: [{ type: "text", text: error.message }], isError: true };
  }
  return { content: [{ type: "text", text: "服务器错误" }], isError: true };
}
