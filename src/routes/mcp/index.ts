// MCP (Model Context Protocol) Server endpoint at /mcp
// Implements Streamable HTTP JSON-RPC 2.0 for SMS and device tools.
// Authenticated with Bearer token, shared with REST external API.

import { json, readLimitedBytes } from "../../http";
import { APP_VERSION } from "../../version";
import { hasPermission, requireExtToken } from "../ext-auth";
import { executeMcpTool, MCP_TOOL_REGISTRY } from "./tools";

export { parseTimestamp } from "./format";

type WaitCtx = { waitUntil(promise: Promise<unknown>): void };

const MCP_MAX_BODY_BYTES = 64 * 1024;
const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const MCP_LATEST_PROTOCOL_VERSION = MCP_PROTOCOL_VERSIONS[0];

export async function handleMcp(request: Request, env: Env, _ctx: WaitCtx = { waitUntil() {} }): Promise<Response> {
  const method = request.method.toUpperCase();

  if (method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        allow: "POST, OPTIONS",
      },
    });
  }

  if (method !== "POST") {
    return json({ ok: false, error: "POST required for MCP JSON-RPC" }, 405, { allow: "POST" });
  }

  let body: Record<string, unknown> | null = null;
  let parseFailed = false;
  try {
    const bytes = await readLimitedBytes(request, MCP_MAX_BODY_BYTES);
    if (!bytes) return json({ ok: false, error: "Request body too large" }, 413);
    body = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  } catch {
    parseFailed = true;
  }

  const rpcMethod = body?.method;
  // Notifications and ping still require a valid token.
  const skipRateLimit = typeof rpcMethod === "string" && (body?.id === undefined || rpcMethod === "ping");
  const auth = await requireExtToken(request, env, { skipRateLimit });
  if (auth instanceof Response) return auth;
  const token = auth;

  if (parseFailed) {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }

  if (!body || typeof body !== "object") {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }, 400);
  }

  const id = (body.id as string | number | null) ?? null;

  if (typeof rpcMethod !== "string") {
    return json({ jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request: missing method" } });
  }

  // JSON-RPC notifications carry no id and never get a response body:
  // acknowledge any of them (notifications/initialized,
  // notifications/cancelled, ...) with an empty 202.
  if (body.id === undefined || body.id === null) {
    return new Response(null, { status: 202 });
  }

  // MCP ping
  if (rpcMethod === "ping") {
    return json({ jsonrpc: "2.0", id, result: {} });
  }

  // MCP initialize (with protocol version negotiation)
  if (rpcMethod === "initialize") {
    const initParams = body.params as Record<string, unknown> | undefined;
    const requestedVersion = typeof initParams?.protocolVersion === "string" ? initParams.protocolVersion : null;
    const protocolVersion =
      requestedVersion && MCP_PROTOCOL_VERSIONS.includes(requestedVersion)
        ? requestedVersion
        : MCP_LATEST_PROTOCOL_VERSION;
    return json({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion,
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: "smsinbox-mcp",
          version: APP_VERSION,
        },
      },
    });
  }

  // MCP tools/list
  if (rpcMethod === "tools/list") {
    return json({
      jsonrpc: "2.0",
      id,
      result: {
        tools: MCP_TOOL_REGISTRY
          .filter(({ permission }) => hasPermission(token, permission))
          .map(({ name, description, inputSchema, outputSchema, title, annotations }) => ({
            name,
            description,
            inputSchema,
            outputSchema,
            title,
            annotations,
          })),
      },
    });
  }

  // MCP tools/call
  if (rpcMethod === "tools/call") {
    const params = body.params as Record<string, unknown> | undefined;
    const toolName = typeof params?.name === "string" ? params.name : "";
    const args = (params?.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<string, unknown>;

    // Unknown tools are a protocol-level invalid-params error, not a
    // tool result.
    const tool = MCP_TOOL_REGISTRY.find(({ name }) => name === toolName);
    if (!tool) {
      return json({
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: `Unknown tool: ${toolName}` },
      });
    }

    const callResult = await executeMcpTool(tool, args, env, token, new URL(request.url).origin, request.signal);
    return json({
      jsonrpc: "2.0",
      id,
      result: callResult,
    });
  }

  return json({
    jsonrpc: "2.0",
    id,
    error: {
      code: -32601,
      message: `Method not found: ${rpcMethod}`,
    },
  });
}
