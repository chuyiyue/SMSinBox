import { json, readLimitedBytes } from "../../http";
import { errorText, logError } from "../../log";
import type { PluginContext, RouteDefinition } from "../core/types";
import { routeParams } from "../core/router";
import { manifest } from "./manifest";
import {
  confirmOrder,
  findOrder,
  findOrderByRequestKey,
  insertPendingOrder,
  listAccounts,
  listOpenOrders,
} from "./store";
import { signConfirmToken, validatePurchaseInput } from "./orders";
import { openAccountKey, purchaseConfirmedOrder, syncOrder } from "./purchase";
import { createAccount, removeAccount, toggleAccount } from "./accounts";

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

export const routes: readonly RouteDefinition[] = [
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
          budget_limit: account.budget_limit,
          budget_spent: account.budget_spent,
          currency: account.currency,
          has_key: account.key_stored.length > 0,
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
        cost: parsed.estimatedCost,
        now: plugin.now,
      });
      if (!order) {
        // Lost a concurrent insert race: return the winning order idempotently.
        // Its confirm_token belongs to the other request; this caller must not
        // receive a second token, but the order identity is the same.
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
        const status = error instanceof Error && "status" in error ? Number((error as { status: number }).status) : 502;
        return json({ ok: false, error: "购买失败，请核对订单状态", order: current ? publicOrder(current) : null }, status);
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
      // Viewing an order refreshes it once (page-open polling).
      if (order.provider_activation_id && order.state !== "unknown" &&
          (order.state === "purchased" || order.state === "pending")) {
        try {
          await syncOrder(plugin, order);
        } catch {
          // Viewing must work offline; the cron poller catches up.
        }
      }
      const fresh = await findOrder(plugin.env.DB, orderId);
      return json({ ok: true, order: publicOrder(fresh ?? order) });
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

function publicOrder(order: {
  id: string;
  service: string;
  country: number;
  operator: string | null;
  phone_number: string | null;
  provider_activation_id: string | null;
  state: string;
  status: string;
  cost: number | null;
  currency: string | null;
  created_at: number;
  confirmed_at: number | null;
  sms_code: string | null;
}) {
  return {
    id: order.id,
    service: order.service,
    country: order.country,
    operator: order.operator,
    phone_number: order.phone_number,
    state: order.state,
    cost: order.cost,
    currency: order.currency,
    has_code: (order.sms_code ?? "").length > 0,
    created_at: order.created_at,
    confirmed_at: order.confirmed_at,
  };
}

function bounded(raw: string | null, fallback: number, max: number): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) return fallback;
  return Math.min(value, max);
}

export type { RouteDefinition };
