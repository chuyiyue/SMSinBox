// Plugin MCP tools (§7). The core MCP server merges these into tools/list and
// tools/call. Both the list and the call re-check "compiled + enabled + ready"
// so a client that cached an old tools/list cannot call a now-disabled tool.
// Plugin tools may never shadow a core tool name.
import { errorText, logError } from "../../log";
import { buildPluginContext } from "./context";
import { compiledPlugins } from "./registry";
import { resolveStatus } from "./status";
import { canServeNewWork } from "./types";
import type { AuthedToken } from "../../routes/ext-auth";
import { hasPermission } from "../../routes/ext-auth";
import type { McpToolDefinition, McpToolResult, PluginStatus } from "./types";

type WaitCtx = { waitUntil(promise: Promise<unknown>): void };

export interface PluginToolEntry {
  pluginId: string;
  tool: McpToolDefinition;
}

export function coreToolNameConflict(name: string, coreNames: ReadonlySet<string>): boolean {
  return coreNames.has(name);
}

/** Every plugin tool that is *potentially* available (compiled and enabled). */
export async function availablePluginTools(
  env: Env,
  ctx: WaitCtx,
  token: AuthedToken,
  coreNames: ReadonlySet<string>,
): Promise<PluginToolEntry[]> {
  const now = Date.now();
  const out: PluginToolEntry[] = [];
  const seen = new Set<string>();
  for (const { id, module } of compiledPlugins()) {
    if (!module.tools?.length) continue;
    const status = await safeStatus(id, env, ctx, now);
    if (!canServeNewWork(status)) continue;
    for (const tool of module.tools) {
      // A plugin must not override a core tool, nor another plugin's tool.
      if (coreToolNameConflict(tool.name, coreNames) || seen.has(tool.name)) {
        logError({ message: "plugin_tool_name_conflict", plugin_id: id, tool: tool.name });
        continue;
      }
      if (!hasPermission(token, tool.permission)) continue;
      seen.add(tool.name);
      out.push({ pluginId: id, tool });
    }
  }
  return out;
}

export interface PluginToolCall {
  pluginId: string;
  tool: McpToolDefinition;
}

/**
 * Re-validate at call time and return either the definition to run or an
 * error result. A disabled/unready plugin is reported as a tool error, not a
 * protocol error, because the tool itself is still known.
 */
export async function resolvePluginToolCall(
  env: Env,
  ctx: WaitCtx,
  name: string,
  token: AuthedToken,
  coreNames: ReadonlySet<string>,
): Promise<{ ok: true; call: PluginToolCall; status: PluginStatus } | { ok: false; result: McpToolResult | null }> {
  if (coreNames.has(name)) return { ok: false, result: null };
  const now = Date.now();
  for (const { id, module } of compiledPlugins()) {
    const tool = module.tools?.find((candidate) => candidate.name === name);
    if (!tool) continue;
    const status = await safeStatus(id, env, ctx, now);
    if (!canServeNewWork(status)) {
      return {
        ok: false,
        result: { content: [{ type: "text", text: "该插件工具当前不可用（插件已停用或未就绪）" }], isError: true },
      };
    }
    if (!hasPermission(token, tool.permission)) {
      return {
        ok: false,
        result: { content: [{ type: "text", text: `权限不足: 该工具需要 ${tool.permission} 权限` }], isError: true },
      };
    }
    return { ok: true, call: { pluginId: id, tool }, status };
  }
  return { ok: false, result: null };
}

export async function executePluginTool(
  env: Env,
  ctx: WaitCtx,
  call: PluginToolCall,
  status: PluginStatus,
  args: Record<string, unknown>,
  token: AuthedToken,
  signal: AbortSignal,
): Promise<McpToolResult> {
  const pluginCtx = await buildPluginContext({ id: call.pluginId, env, status, ctx, now: Date.now() });
  try {
    return await call.tool.handler(args, env, token, pluginCtx, signal);
  } catch (error) {
    logError({ message: "plugin_tool_failed", plugin_id: call.pluginId, tool: call.tool.name, error: errorText(error) });
    return { content: [{ type: "text", text: "工具执行失败，请稍后重试" }], isError: true };
  }
}

async function safeStatus(id: string, env: Env, ctx: WaitCtx, now: number): Promise<PluginStatus> {
  try {
    return await resolveStatus(id, { env, now, ctx });
  } catch (error) {
    // Fail closed: DB trouble means the tool is not offered.
    logError({ message: "plugin_status_failed", plugin_id: id, error: errorText(error) });
    return {
      id,
      compiled: true,
      enabled: false,
      visible: false,
      ready: false,
      draining: false,
      phase: "disabled",
      version: null,
      configVersion: 0,
      updatedAt: null,
    };
  }
}

/** The public shape sent in tools/list (drop the handler and plugin id). */
export function toolListEntry(tool: McpToolDefinition) {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
    title: tool.title,
    annotations: tool.annotations,
  };
}
