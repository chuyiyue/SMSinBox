import { json, readLimitedBytes } from "../../http";
import { errorText, logError } from "../../log";
import { sha256Hex } from "../../auth";
import type { PluginContext, RouteDefinition } from "../core/types";
import { routeParams } from "../core/router";
import { manifest } from "./manifest";
import {
  confirmOrder,
  findOrder,
  findOrderByRequestKey,
  findQuote,
  insertPendingOrder,
  insertQuote,
  listAccounts,
  listOpenOrders,
} from "./store";
import type { OrderRow } from "./store";
import { signConfirmToken, validatePurchaseInput } from "./orders";
import { commandOrder, openAccountKey, purchaseConfirmedOrder, reconcileUnknownOrder, syncOrder, providerRateAllows, PurchaseError } from "./purchase";
import { createAccount, removeAccount, replaceAccountKey, toggleAccount } from "./accounts";
import { classifyProviderError, heroSmsGet, parseBalance, providerCapabilities, type ProviderResponse } from "./herosms";
import { toMinorUnits } from "./money";

export { manifest };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Ready when the table exists; new activity additionally needs an enabled account. */
export async function isReady(ctx: PluginContext): Promise<boolean> {
  try {
    await ctx.env.DB.prepare("SELECT 1 FROM sa_accounts LIMIT 1").first();
    return true;
  } catch {
    return false;
  }
}

/**
 * Draining = there is still money-bearing work to finish (open or unknown
 * orders), regardless of the admin's enable flag. The scheduler uses this to
 * keep settling after a plugin is disabled ("停用后保留已有订单同步和结算").
 * It never re-opens new business: the router's status gate still refuses new
 * orders whenever `enabled` is false.
 */
export async function isDraining(ctx: PluginContext): Promise<boolean> {
  try {
    const open = await listOpenOrders(ctx.env.DB, Number.MAX_SAFE_INTEGER, 1);
    return open.length > 0;
  } catch {
    return false;
  }
}

async function readJson(request: Request): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; response: Response }> {
  const bytes = await readLimitedBytes(request, 8 * 1024);
  if (bytes === null) return { ok: false, response: json({ ok: false, error: "请求体过大" }, 413) };
  if (bytes.byteLength === 0) return { ok: false, response: json({ ok: false, error: "请求体为空" }, 400) };
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { ok: false, response: json({ ok: false, error: "请求体无效" }, 400) };
    }
    return { ok: true, value: value as Record<string, unknown> };
  } catch {
    return { ok: false, response: json({ ok: false, error: "JSON 无法解析" }, 400) };
  }
}

/** Read-only provider call helper: key + rate limit + error classification. */
async function providerRead(
  plugin: PluginContext,
  accountId: string,
  action: Parameters<typeof heroSmsGet>[1],
  params: Record<string, string | number | undefined>,
): Promise<{ error: Response } | { response: ProviderResponse }> {
  const account = await plugin.env.DB.prepare("SELECT * FROM sa_accounts WHERE id = ?").bind(accountId).first();
  if (!account) return { error: json({ ok: false, error: "账号不存在" }, 404) } as const;
  const apiKey = await openAccountKey(plugin, account as never);
  if (!apiKey) return { error: json({ ok: false, error: "凭证加密未启用或无法解密" }, 409) } as const;
  if (!(await providerRateAllows(plugin, accountId))) {
    return { error: json({ ok: false, error: "供应商请求过于频繁，请稍后再试" }, 429, { "retry-after": "5" }) } as const;
  }
  try {
    const response = await heroSmsGet(apiKey, action, params);
    const providerError = classifyProviderError(response);
    if (providerError) return { error: json({ ok: false, error: `供应商错误: ${providerError.kind}` }, 502) } as const;
    return { response } as const;
  } catch (error) {
    logError({ message: "sa_provider_read_failed", error: errorText(error) });
    return { error: json({ ok: false, error: "供应商请求失败" }, 502) } as const;
  }
}

/** Public order shape: never leaks plaintext phone or code in list responses. */
function publicOrder(order: OrderRow) {
  return {
    id: order.id,
    account_id: order.account_id,
    provider: order.provider,
    service: order.service,
    country: order.country,
    operator: order.operator,
    state: order.state,
    status: order.status,
    cost_minor: order.cost_minor,
    currency: order.currency,
    has_phone: (order.phone_number ?? "").length > 0,
    has_code: (order.sms_code ?? "").length > 0,
    provider_activation_id: order.provider_activation_id,
    created_at: order.created_at,
    confirmed_at: order.confirmed_at,
    last_synced_at: order.last_synced_at,
    next_poll_at: order.next_poll_at,
  };
}

/** Detail shape for the admin console: decrypts phone (never the code list). */
async function detailOrder(plugin: PluginContext, order: OrderRow) {
  const phone = await plugin.openSecret(order.phone_number);
  return {
    ...publicOrder(order),
    phone_number: phone ? maskPhone(phone) : null,
  };
}

function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  if (digits.length <= 4) return "****";
  return `****${digits.slice(-4)}`;
}

export const routes: readonly RouteDefinition[] = [
  {
    path: "/capabilities",
    method: "GET",
    auth: "admin",
    handler: async () => {
      // §2: unverified capabilities stay false; the UI renders from this.
      return json({ ok: true, provider: "herosms", capabilities: providerCapabilities() });
    },
  },
  {
    path: "/accounts",
    method: "GET",
    auth: "admin",
    handler: async ({ plugin }) => {
      const accounts = await listAccounts(plugin.env.DB);
      // Never return the stored key material in a list.
      return json({
        ok: true,
        accounts: accounts.map((account) => ({
          id: account.id,
          label: account.label,
          provider: account.provider,
          enabled: account.enabled === 1,
          budget_limit_minor: account.budget_limit_minor,
          budget_spent_minor: account.budget_spent_minor,
          currency: account.currency,
          has_key: account.key_stored.length > 0,
          device_id: account.device_id,
        })),
      });
    },
  },
  {
    path: "/accounts",
    method: "POST",
    auth: "admin-sensitive",
    handler: async ({ request, plugin }) => {
      const body = await readJson(request);
      if (!body.ok) return body.response;
      return createAccount(plugin, body.value);
    },
  },
  {
    path: "/accounts/:accountId",
    method: "PATCH",
    auth: "admin-sensitive",
    handler: async ({ request, plugin }) => {
      const body = await readJson(request);
      if (!body.ok) return body.response;
      return toggleAccount(plugin, routeParams(request).accountId ?? "", body.value);
    },
  },
  {
    path: "/accounts/:accountId",
    method: "DELETE",
    auth: "admin-sensitive",
    handler: async ({ plugin, request }) => {
      return removeAccount(plugin, routeParams(request).accountId ?? "");
    },
  },
  // account.test + balance.get (read-only; never stores anything).
  {
    path: "/accounts/:accountId/balance",
    method: "GET",
    auth: "admin",
    handler: async ({ request, plugin }) => {
      const accountId = routeParams(request).accountId ?? "";
      const result = await providerRead(plugin, accountId, "getBalance", {});
      if ("error" in result) return result.error;
      const balanceMinor = parseBalance(result.response.text);
      const row = await plugin.env.DB.prepare("SELECT currency FROM sa_accounts WHERE id = ?").bind(accountId).first<{ currency: string }>();
      return json({
        ok: true,
        account_id: accountId,
        balance_minor: balanceMinor,
        currency: row?.currency ?? "USD",
        fetched_at: plugin.now,
      });
    },
  },
  // catalog.search (read-only): countries / services / prices.
  {
    path: "/catalog",
    method: "GET",
    auth: "admin",
    handler: async ({ plugin, url }) => {
      const accountId = url.searchParams.get("account_id") ?? "";
      if (!accountId || !UUID_RE.test(accountId)) return json({ ok: false, error: "请提供有效的 account_id" }, 400);
      const service = url.searchParams.get("service")?.trim() || undefined;
      const countryRaw = url.searchParams.get("country");
      const country = countryRaw !== null && /^\d+$/.test(countryRaw) ? Number(countryRaw) : undefined;
      const kind = url.searchParams.get("kind") ?? "prices";
      const action = kind === "countries" ? "getCountries" : kind === "services" ? "getServicesList" : "getPrices";
      const params: Record<string, string | number | undefined> = {};
      if (action === "getPrices") {
        params.service = service;
        params.country = country;
      } else if (action === "getServicesList") {
        params.country = country;
      }
      const result = await providerRead(plugin, accountId, action, params);
      if ("error" in result) return result.error;
      // Bound the payload: catalog lists can be large.
      const text = result.response.text.slice(0, 64 * 1024);
      return json({ ok: true, kind, raw: text, fetched_at: plugin.now });
    },
  },
  // quote.create: a short-lived (30 s) price snapshot the purchase can pin.
  {
    path: "/quotes",
    method: "POST",
    auth: "admin-sensitive",
    handler: async ({ request, plugin }) => {
      const body = await readJson(request);
      if (!body.ok) return body.response;
      const accountId = typeof body.value.account_id === "string" ? body.value.account_id : "";
      if (!UUID_RE.test(accountId)) return json({ ok: false, error: "供应商账号无效" }, 400);
      const service = typeof body.value.service === "string" ? body.value.service.trim().toLowerCase() : "";
      if (!/^[a-z0-9_-]{1,32}$/.test(service)) return json({ ok: false, error: "服务代码无效" }, 400);
      const country = parseMinorCountry(body.value.country);
      if (country === null) return json({ ok: false, error: "国家代码无效" }, 400);
      const operator = typeof body.value.operator === "string" && body.value.operator.trim() ? body.value.operator.trim() : null;

      const result = await providerRead(plugin, accountId, "getPrices", { service, country });
      if ("error" in result) return result.error;
      const priceMinor = extractPriceMinor(result.response.json, service, country);
      if (priceMinor === null) return json({ ok: false, error: "未找到该服务/国家的价格，请调整后重试" }, 404);
      const now = plugin.now;
      const id = crypto.randomUUID();
      const selectionHash = await sha256Hex(`${accountId}|${service}|${country}|${operator ?? ""}|${priceMinor}`);
      const quote = {
        id,
        account_id: accountId,
        service,
        country,
        operator,
        price_minor: priceMinor,
        currency: "USD",
        expires_at: now + 30_000,
        selection_hash: selectionHash,
        created_at: now,
      };
      await insertQuote(plugin.env.DB, quote);
      return json({ ok: true, quote: { ...quote, selection_hash: undefined } });
    },
  },

  // The purchase is two-step: create a pending, confirmed-nothing order and
  // return its token; the admin then POSTs /orders/:id/confirm.
  {
    path: "/orders",
    method: "POST",
    auth: "admin-sensitive",
    handler: async ({ request, plugin }) => {
      const body = await readJson(request);
      if (!body.ok) return body.response;
      const parsed = validatePurchaseInput(body.value);
      if ("error" in parsed) return json({ ok: false, error: parsed.error }, 400);
      // A pinned quote must be fresh and match the selection; a price change or
      // expiry forces a re-quote instead of a surprise charge.
      let costMinor = parsed.estimatedCostMinor;
      if (parsed.quoteId) {
        const quote = await findQuote(plugin.env.DB, parsed.quoteId);
        const expectedHash = await sha256Hex(`${parsed.accountId}|${parsed.service}|${parsed.country}|${parsed.operator ?? ""}|${quote?.price_minor ?? "x"}`);
        if (!quote || quote.account_id !== parsed.accountId || quote.expires_at <= plugin.now ||
            quote.selection_hash !== expectedHash || quote.service !== parsed.service || quote.country !== parsed.country) {
          return json({ ok: false, error: "报价已过期或与选择不一致，请重新获取报价", code: "QUOTE_STALE" }, 409);
        }
        costMinor = quote.price_minor;
      }
      const existing = await findOrderByRequestKey(plugin.env.DB, parsed.requestKey);
      if (existing) {
        // Idempotent: the same request_key returns the same order, never a
        // second purchase.
        return json({ ok: true, order: publicOrder(existing), duplicate: true });
      }
      const account = await plugin.env.DB
        .prepare("SELECT 1 FROM sa_accounts WHERE id = ? AND enabled = 1")
        .bind(parsed.accountId)
        .first();
      if (!account) return json({ ok: false, error: "供应商账号未启用" }, 409);
      const id = crypto.randomUUID();
      const { token, digest } = await signConfirmToken(id);
      const order = await insertPendingOrder(plugin.env.DB, {
        id,
        accountId: parsed.accountId,
        service: parsed.service,
        country: parsed.country,
        operator: parsed.operator,
        requestKey: parsed.requestKey,
        confirmToken: digest,
        costMinor,
        now: plugin.now,
      });
      if (!order) {
        // Lost a concurrent insert race: return the winning order idempotently.
        const winner = await findOrderByRequestKey(plugin.env.DB, parsed.requestKey);
        if (winner) return json({ ok: true, order: publicOrder(winner), duplicate: true });
        return json({ ok: false, error: "重复的购买请求" }, 409);
      }
      return json({ ok: true, order: publicOrder(order), confirm_token: token });
    },
  },
  {
    path: "/orders/:orderId/confirm",
    method: "POST",
    auth: "admin-sensitive",
    handler: async ({ request, plugin }) => {
      const orderId = routeParams(request).orderId ?? "";
      if (!UUID_RE.test(orderId)) return json({ ok: false, error: "订单不存在" }, 404);
      const body = await readJson(request);
      if (!body.ok) return body.response;
      const token = typeof body.value.token === "string" ? body.value.token : "";
      if (!token) return json({ ok: false, error: "请提供确认令牌" }, 400);
      const confirmed = await confirmOrder(plugin.env.DB, orderId, token, plugin.now);
      if (!confirmed) return json({ ok: false, error: "订单无法确认（已确认或令牌无效）" }, 409);
      const order = await findOrder(plugin.env.DB, orderId);
      if (!order) return json({ ok: false, error: "订单不存在" }, 404);
      try {
        const updated = await purchaseConfirmedOrder(plugin, order);
        return json({ ok: true, order: publicOrder(updated) });
      } catch (error) {
        logError({ message: "sa_purchase_failed", order_id: orderId, error: errorText(error) });
        const current = await findOrder(plugin.env.DB, orderId);
        const status = error instanceof PurchaseError ? error.status : 502;
        return json({ ok: false, error: error instanceof PurchaseError ? error.message : "购买失败，请核对订单状态", order: current ? publicOrder(current) : null }, status);
      }
    },
  },
  {
    path: "/orders",
    method: "GET",
    auth: "admin",
    handler: async ({ plugin, url }) => {
      const limit = bounded(url.searchParams.get("limit"), 50, 100);
      const orders = await plugin.env.DB
        .prepare("SELECT * FROM sa_orders ORDER BY created_at DESC LIMIT ?")
        .bind(limit)
        .all();
      const open = await listOpenOrders(plugin.env.DB, plugin.now, 100);
      return json({
        ok: true,
        orders: orders.results.map((row) => publicOrder(row as never)),
        open_count: open.length,
      });
    },
  },
  {
    path: "/orders/:orderId",
    method: "GET",
    auth: "admin",
    handler: async ({ request, plugin }) => {
      const orderId = routeParams(request).orderId ?? "";
      if (!UUID_RE.test(orderId)) return json({ ok: false, error: "订单不存在" }, 404);
      const order = await findOrder(plugin.env.DB, orderId);
      if (!order) return json({ ok: false, error: "订单不存在" }, 404);
      // Viewing an order refreshes it once (page-open polling, §6).
      if (order.provider_activation_id && order.state !== "unknown" &&
          (order.state === "purchased" || order.state === "pending") &&
          (order.next_poll_at === null || order.next_poll_at <= plugin.now)) {
        try {
          await syncOrder(plugin, order);
        } catch {
          // Viewing must work offline; the cron poller catches up.
        }
      }
      const fresh = await findOrder(plugin.env.DB, orderId);
      return json({ ok: true, order: await detailOrder(plugin, fresh ?? order) });
    },
  },
  // order.refresh: force a provider sync now (lease-free, but rate limited).
  {
    path: "/orders/:orderId/refresh",
    method: "POST",
    auth: "admin-sensitive",
    handler: async ({ request, plugin }) => {
      const orderId = routeParams(request).orderId ?? "";
      if (!UUID_RE.test(orderId)) return json({ ok: false, error: "订单不存在" }, 404);
      const order = await findOrder(plugin.env.DB, orderId);
      if (!order) return json({ ok: false, error: "订单不存在" }, 404);
      try {
        const updated = await syncOrder(plugin, order);
        return json({ ok: true, order: publicOrder(updated) });
      } catch (error) {
        const status = error instanceof PurchaseError ? error.status : 502;
        return json({ ok: false, error: "同步失败，稍后由轮询重试", code: "SYNC_FAILED" }, status);
      }
    },
  },
  // order.cancel / order.complete: independent, idempotent persisted commands.
  {
    path: "/orders/:orderId/cancel",
    method: "POST",
    auth: "admin-sensitive",
    handler: async ({ request, plugin }) => {
      const result = await runCommand(plugin, routeParams(request).orderId ?? "", "cancel");
      return json(result.ok ? { ok: true, order: result.order } : { ok: false, error: result.error }, result.status);
    },
  },
  {
    path: "/orders/:orderId/complete",
    method: "POST",
    auth: "admin-sensitive",
    handler: async ({ request, plugin }) => {
      const result = await runCommand(plugin, routeParams(request).orderId ?? "", "complete");
      return json(result.ok ? { ok: true, order: result.order } : { ok: false, error: result.error }, result.status);
    },
  },
  // reconcile.review: manual review of an `unknown` purchase outcome.
  {
    path: "/orders/:orderId/reconcile",
    method: "POST",
    auth: "admin-sensitive",
    handler: async ({ request, plugin }) => {
      const orderId = routeParams(request).orderId ?? "";
      if (!UUID_RE.test(orderId)) return json({ ok: false, error: "订单不存在" }, 404);
      const order = await findOrder(plugin.env.DB, orderId);
      if (!order) return json({ ok: false, error: "订单不存在" }, 404);
      if (order.state !== "unknown") return json({ ok: false, error: "仅未知结果订单需要对账", code: "NOT_UNKNOWN" }, 409);
      try {
        const updated = await reconcileUnknownOrder(plugin, order);
        return json({ ok: true, order: publicOrder(updated) });
      } catch (error) {
        logError({ message: "sa_reconcile_failed", order_id: orderId, error: errorText(error) });
        return json({ ok: false, error: "对账失败，请稍后重试或人工核对供应商后台" }, 502);
      }
    },
  },
  // Dedicated sensitive write path for the API key (03 v3 §2): the key is
  // sealed here, never echoed, never rendered by the generic config form.
  {
    path: "/accounts/:accountId/key",
    method: "PUT",
    auth: "admin-sensitive",
    handler: async ({ request, plugin }) => {
      const body = await readJson(request);
      if (!body.ok) return body.response;
      return replaceAccountKey(plugin, routeParams(request).accountId ?? "", body.value);
    },
  },
  {
    path: "/accounts/:accountId/key",
    method: "GET",
    auth: "admin-sensitive",
    handler: async ({ request, plugin }) => {
      const accountId = routeParams(request).accountId ?? "";
      const row = await plugin.env.DB.prepare("SELECT * FROM sa_accounts WHERE id = ?").bind(accountId).first();
      if (!row) return json({ ok: false, error: "账号不存在" }, 404);
      const key = await openAccountKey(plugin, row as never);
      // Never echo the key; only confirm it decrypts.
      return json({ ok: true, decrypted: key !== null });
    },
  },
];

async function runCommand(plugin: PluginContext, orderId: string, action: "cancel" | "complete") {
  if (!UUID_RE.test(orderId)) return { ok: false, error: "订单不存在", status: 404 };
  const order = await findOrder(plugin.env.DB, orderId);
  if (!order) return { ok: false, error: "订单不存在", status: 404 };
  try {
    const updated = await commandOrder(plugin, order, action);
    return { ok: true, order: publicOrder(updated), status: 200 };
  } catch (error) {
    const status = error instanceof PurchaseError ? error.status : 502;
    return { ok: false, error: error instanceof PurchaseError ? error.message : "操作失败", status };
  }
}

function parseMinorCountry(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

/** Best-effort price extraction from a getPrices payload (shapes vary; null = re-quote). */
function extractPriceMinor(json: unknown, service: string, country: number): number | null {
  const rows: Array<Record<string, unknown>> = [];
  const collect = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) collect(item);
      return;
    }
    const record = node as Record<string, unknown>;
    if (record.service !== undefined || record.price !== undefined || record.cost !== undefined) rows.push(record);
    for (const value of Object.values(record)) {
      if (value && typeof value === "object") collect(value);
    }
  };
  collect(json);
  for (const row of rows) {
    const rowService = String(row.service ?? row.serviceCode ?? "");
    const rowCountry = Number(row.country ?? row.countryCode ?? -1);
    if (rowService !== service || rowCountry !== country) continue;
    const minor = toMinorUnits(row.price ?? row.cost ?? row.activationCost);
    if (minor !== null) return minor;
  }
  return null;
}

function bounded(raw: string | null, fallback: number, max: number): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) return fallback;
  return Math.min(value, max);
}

export type { RouteDefinition };
