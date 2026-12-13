// SMS-activation MCP tools (03 §9): read-only, scope-limited, and never
// consuming. The verification code is only included when the token carries the
// explicit otp:read permission AND the caller asks for it; there is no
// auto-consume tool. Only offered while the plugin is compiled+enabled+ready.
import { hasPermission, type AuthedToken } from "../../routes/ext-auth";
import type { McpToolDefinition, McpToolResult, PluginContext } from "../core/types";
import { findAccountScoped, findOrderScoped, listOrdersScoped } from "./store";
import { assertProviderContract, classifyProviderError, heroSmsGet, parseBalance, providerCapabilities } from "./herosms";
import { accountCircuitOpen } from "./purchase";
import { circuitBreakAccount } from "./store";
import { openAccountKey, providerRateAllows } from "./purchase";

const stringSchema = { type: "string" };

function text(value: string, structuredContent?: unknown): McpToolResult {
  return { content: [{ type: "text", text: value }], structuredContent };
}

function denied(permission: string): McpToolResult {
  return { content: [{ type: "text", text: `权限不足: 该工具需要 ${permission} 权限` }], isError: true };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// A01: a token with a non-empty device scope may only touch provider
// accounts whose virtual device is inside that scope and owned by the same
// user; accounts without an assigned device are refused for scoped tokens.
async function accountOf(args: Record<string, unknown>, token: AuthedToken, plugin: PluginContext) {
  const accountId = typeof args.account_id === "string" ? args.account_id : "";
  if (!UUID_RE.test(accountId)) return null;
  return findAccountScoped(plugin.env.DB, token.user_id, token.device_scope, accountId);
}

export const tools: readonly McpToolDefinition[] = [
  {
    name: "sms_activation_capabilities",
    description: "HeroSMS provider capabilities (unverified capabilities are reported as false)",
    title: "临时短信能力",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    outputSchema: {
      type: "object",
      properties: { provider: stringSchema, capabilities: { type: "object" } },
      required: ["provider", "capabilities"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    permission: "messages:read",
    handler: async (_args, _env, _token, _plugin, _signal) =>
      text(JSON.stringify({ provider: "herosms", capabilities: providerCapabilities() }, null, 2), {
        provider: "herosms",
        capabilities: providerCapabilities(),
      }),
  },
  {
    name: "sms_activation_balance",
    description: "Read the HeroSMS account balance (integer minor units) for one configured account",
    title: "临时短信余额",
    inputSchema: {
      type: "object",
      required: ["account_id"],
      properties: { account_id: { ...stringSchema, description: "供应商账号 UUID" } },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        account_id: stringSchema,
        balance_minor: { type: ["integer", "null"] },
        currency: stringSchema,
      },
      required: ["account_id", "balance_minor", "currency"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    permission: "sa:balance",
    handler: async (args, _env, token: AuthedToken, plugin, _signal) => {
      if (!hasPermission(token, "sa:balance")) return denied("sa:balance");
      const account = await accountOf(args, token, plugin);
      if (!account) return text("账号不存在", { account_id: String(args.account_id ?? ""), balance_minor: null, currency: "USD" });
      // Circuit breaker (A04): a bad key stops outbound calls on the account.
      if (accountCircuitOpen(account)) return text("账号已因坏密钥熔断，请重新保存 API Key", { account_id: account.id, balance_minor: null, currency: account.currency });
      const apiKey = await openAccountKey(plugin, account);
      if (!apiKey || !(await providerRateAllows(plugin, account.id))) {
        return text("凭证不可用或请求过于频繁", { account_id: account.id, balance_minor: null, currency: account.currency });
      }
      try {
        const response = await heroSmsGet(apiKey, "getBalance", {}, plugin.signal);
        const providerError = classifyProviderError(response);
        if (providerError) {
          if (providerError.kind === "bad_key") await circuitBreakAccount(plugin.env.DB, account.id, plugin.now);
          return text(`供应商错误: ${providerError.kind}`, { account_id: account.id, balance_minor: null, currency: account.currency });
        }
        // B01: balance success contract before the value is trusted.
        const balanceContract = assertProviderContract("getBalance", response);
        if (balanceContract) return text(`供应商响应异常: ${balanceContract.kind}`, { account_id: account.id, balance_minor: null, currency: account.currency });
        const balanceMinor = parseBalance(response.text);
        return text(
          `余额: ${balanceMinor === null ? "未知" : `${balanceMinor} ${account.currency} (最小单位)`}`,
          { account_id: account.id, balance_minor: balanceMinor, currency: account.currency },
        );
      } catch {
        return text("供应商请求失败", { account_id: account.id, balance_minor: null, currency: account.currency });
      }
    },
  },
  {
    name: "sms_activation_catalog",
    description: "Search the HeroSMS catalog (services, countries, or prices for a service+country)",
    title: "临时短信目录",
    inputSchema: {
      type: "object",
      required: ["account_id"],
      properties: {
        account_id: { ...stringSchema },
        kind: { type: "string", enum: ["services", "countries", "prices"], default: "prices" },
        service: stringSchema,
        country: { type: "integer" },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: { kind: stringSchema, raw: stringSchema },
      required: ["kind", "raw"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    permission: "sa:catalog",
    handler: async (args, _env, token: AuthedToken, plugin, _signal) => {
      if (!hasPermission(token, "sa:catalog")) return denied("sa:catalog");
      const account = await accountOf(args, token, plugin);
      if (!account) return text("账号不存在", { kind: "error", raw: "" });
      // Circuit breaker (A04): a bad key stops outbound calls on the account.
      if (accountCircuitOpen(account)) return text("账号已因坏密钥熔断，请重新保存 API Key", { kind: "error", raw: "" });
      const apiKey = await openAccountKey(plugin, account);
      if (!apiKey || !(await providerRateAllows(plugin, account.id))) return text("凭证不可用或请求过于频繁", { kind: "error", raw: "" });
      const kind = args.kind === "services" || args.kind === "countries" ? args.kind : "prices";
      const action = kind === "countries" ? "getCountries" : kind === "services" ? "getServicesList" : "getPrices";
      const params: Record<string, string | number | undefined> = {};
      if (action === "getPrices") {
        if (typeof args.service === "string") params.service = args.service;
        if (typeof args.country === "number") params.country = args.country;
      }
      try {
        const response = await heroSmsGet(apiKey, action, params, plugin.signal);
        const providerError = classifyProviderError(response);
        if (providerError) {
          if (providerError.kind === "bad_key") await circuitBreakAccount(plugin.env.DB, account.id, plugin.now);
          return text(`供应商错误: ${providerError.kind}`, { kind, raw: "" });
        }
        // B01: catalog success contract before the payload is surfaced.
        const catalogContract = assertProviderContract(action, response);
        if (catalogContract) return text(`供应商响应异常: ${catalogContract.kind}`, { kind, raw: "" });
        return text(response.text.slice(0, 2000), { kind, raw: response.text.slice(0, 4000) });
      } catch {
        return text("供应商请求失败", { kind, raw: "" });
      }
    },
  },
  {
    name: "sms_activation_orders",
    description: "List temporary-SMS orders (masked; no phone numbers or codes)",
    title: "临时短信订单列表",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "integer", minimum: 1, maximum: 100, default: 20 } },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        orders: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: stringSchema,
              service: stringSchema,
              country: { type: "integer" },
              state: stringSchema,
              cost_minor: { type: ["integer", "null"] },
              currency: { type: ["string", "null"] },
              has_code: { type: "boolean" },
              created_at: { type: "integer" },
            },
          },
        },
      },
      required: ["orders"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    permission: "messages:read",
    handler: async (args, _env, token: AuthedToken, plugin, _signal) => {
      const limit = typeof args.limit === "number" && Number.isInteger(args.limit) ? Math.min(Math.max(args.limit, 1), 100) : 20;
      const orders = (await listOrdersScoped(plugin.env.DB, token.user_id, token.device_scope, limit)).map((order) => {
        return {
          id: order.id,
          service: order.service,
          country: order.country,
          state: order.state,
          cost_minor: order.cost_minor,
          currency: order.currency,
          has_code: (order.sms_code ?? "").length > 0,
          created_at: order.created_at,
        };
      });
      return text(`共 ${orders.length} 条订单`, { orders });
    },
  },
  {
    name: "sms_activation_order_get",
    description:
      "Get one temporary-SMS order. The verification code is included ONLY when include_code is true AND the token has otp:read.",
    title: "临时短信订单详情",
    inputSchema: {
      type: "object",
      required: ["order_id"],
      properties: {
        order_id: { ...stringSchema },
        include_code: { type: "boolean", default: false },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        id: stringSchema,
        service: stringSchema,
        state: stringSchema,
        cost_minor: { type: ["integer", "null"] },
        currency: { type: ["string", "null"] },
        has_code: { type: "boolean" },
        code: { type: ["string", "null"] },
        created_at: { type: "integer" },
      },
      required: ["id", "service", "state"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    permission: "messages:read",
    handler: async (args, _env, token: AuthedToken, plugin, _signal) => {
      const orderId = typeof args.order_id === "string" ? args.order_id : "";
      if (!UUID_RE.test(orderId)) return text("订单不存在", { id: orderId, service: "", state: "not_found" });
      // A01: scoped tokens only reach orders whose account's virtual device
      // is inside their scope; the code is decrypted only after this passes.
      const order = await findOrderScoped(plugin.env.DB, token.user_id, token.device_scope, orderId);
      if (!order) return text("订单不存在", { id: orderId, service: "", state: "not_found" });
      // Code exposure needs the explicit otp:read permission on top of the ask.
      let code: string | null = null;
      if (args.include_code === true && hasPermission(token, "otp:read")) {
        code = await plugin.openSecret(order.sms_code);
      }
      const structured = {
        id: order.id,
        service: order.service,
        state: order.state,
        cost_minor: order.cost_minor,
        currency: order.currency,
        has_code: (order.sms_code ?? "").length > 0,
        code,
        created_at: order.created_at,
      };
      return text(
        [`订单 ${order.id}`, `服务: ${order.service} 国家: ${order.country}`, `状态: ${order.state}`, code !== null ? `验证码: ${code}` : "验证码: 未请求或无权限"].join("\n"),
        structured,
      );
    },
  },
];
