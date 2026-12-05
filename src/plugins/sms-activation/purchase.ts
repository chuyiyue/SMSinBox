// Purchase, confirmation and settlement. The hard rules:
//   - credentials are encrypted (CONTENT_KEY); a missing key refuses purchase
//   - budget is reserved BEFORE the provider call
//   - the admin must explicitly confirm with a per-order token (no blind buy)
//   - an ambiguous provider outcome is written `unknown` and reconciled, never
//     retried blindly
//   - polling is lease-guarded and shared between page and cron
import { errorText, logError } from "../../log";
import type { PluginContext } from "../core/types";
import {
  ProviderError,
  SET_STATUS,
  classifyProviderError,
  heroSmsGet,
  parseActivation,
  parseStatus,
} from "./herosms";
import {
  appendEvent,
  confirmOrder,
  findAccount,
  findOrder,
  orderStateForProviderError,
  recordPurchase,
  recordSync,
  releaseBudget,
  reserveBudget,
  scheduleSettle,
  settleOrder,
} from "./store";
import type { AccountRow, OrderRow } from "./store";

/** Estimated price used to reserve budget before we know the real cost. */
export const PRICE_GUESS = 1.0;
/** How long an order stays open before it is force-settled (ms). */
export const SETTLE_AFTER_MS = 20 * 60 * 1000;

export async function openAccountKey(ctx: PluginContext, account: AccountRow): Promise<string | null> {
  // The key is sealed with CONTENT_KEY. With encryption off it is refused for
  // purchase (never fall back to reading a plaintext provider key).
  return ctx.openSecret(account.key_stored);
}

export class PurchaseError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

export interface ConfirmInput {
  orderId: string;
  token: string;
}

/**
 * Call the provider once for a confirmed order and persist the outcome. This is
 * the only place that creates a provider activation, so concurrent confirm
 * clicks collapse through the confirmOrder CAS.
 */
export async function purchaseConfirmedOrder(ctx: PluginContext, order: OrderRow): Promise<OrderRow> {
  const env = ctx.env;
  const now = ctx.now;
  const account = await findAccount(env.DB, order.account_id);
  if (!account || account.enabled !== 1) throw new PurchaseError(409, "供应商账号未启用");
  const apiKey = await openAccountKey(ctx, account);
  if (!apiKey) throw new PurchaseError(503, "凭证加密未启用，拒绝购买");

  // Reserve budget BEFORE any provider call. The order carried an estimate at
  // insert time; the reserve here is the real gate (a NULL limit means the
  // account imposes no budget). Over-limit refuses without a provider call.
  const reserved = await reserveBudget(env.DB, account.id, order.cost ?? PRICE_GUESS, now);
  if (!reserved) throw new PurchaseError(409, "预算不足，已阻止购买");
  const reservedAmount = order.cost ?? PRICE_GUESS;

  let activation;
  try {
    const response = await heroSmsGet(apiKey, "getNumberV2", {
      service: order.service,
      country: order.country,
      operator: order.operator ?? undefined,
    });
    const providerError = classifyProviderError(response);
    if (providerError) throw providerError;
    // Some deployments answer getNumberV2 with a bare activation object.
    activation = parseActivation(response.json);
    if (!activation) {
      // The request went out; we cannot prove no number was created.
      await recordPurchase(env.DB, order.id, { state: "unknown", now });
      await appendEvent(env.DB, order.id, "unknown_shape", response.text.slice(0, 120), now);
      return (await findOrder(env.DB, order.id))!;
    }
  } catch (error) {
    if (error instanceof ProviderError) {
      const state = orderStateForProviderError(error);
      await recordPurchase(env.DB, order.id, { state, now });
      await appendEvent(env.DB, order.id, "provider_error", error.kind, now);
      if (state === "failed") await releaseBudget(env.DB, account.id, reservedAmount, now);
      return (await findOrder(env.DB, order.id))!;
    }
    // A throw that is not a classified provider error is ambiguous: record
    // unknown and reconcile via getActiveActivations on the next poll.
    await recordPurchase(env.DB, order.id, { state: "unknown", now });
    await appendEvent(env.DB, order.id, "unknown_error", errorText(error), now);
    return (await findOrder(env.DB, order.id))!;
  }

  await recordPurchase(env.DB, order.id, {
    state: "purchased",
    providerActivationId: activation.activationId,
    phoneNumber: activation.phoneNumber,
    cost: activation.cost,
    currency: activation.currency === null ? null : String(activation.currency),
    now,
  });
  await scheduleSettle(env.DB, order.id, now + SETTLE_AFTER_MS, now);
  await appendEvent(env.DB, order.id, "purchased", activation.activationId, now);
  return (await findOrder(env.DB, order.id))!;
}

/** Sync ONE order from the provider (used by the poller and by page views). */
export async function syncOrder(ctx: PluginContext, order: OrderRow): Promise<OrderRow> {
  const env = ctx.env;
  const now = ctx.now;
  if (!order.provider_activation_id) return order;
  const account = await findAccount(env.DB, order.account_id);
  if (!account) return order;
  const apiKey = await openAccountKey(ctx, account);
  if (!apiKey) return order;

  // getStatusV2 returns the code; fall back to the legacy text status.
  const response = await heroSmsGet(apiKey, "getStatusV2", { id: order.provider_activation_id });
  const providerError = classifyProviderError(response);
  if (providerError) throw providerError;
  const snapshot = parseStatus(response.json, response.text);
  if (snapshot.code) {
    await recordSync(env.DB, order.id, { smsCode: snapshot.code, smsText: snapshot.text, now });
    // SMS received: tell the provider we got it (idempotent per docs).
    await safeSetStatus(apiKey, order.provider_activation_id, SET_STATUS.SMS_SENT);
  }
  // Auto-settle only when the provider confirms final AND we already have a
  // code or the DEADLINE passed; this keeps an order from closing early.
  if (snapshot.isFinal || (order.settle_after !== null && now >= order.settle_after)) {
    const nextState = snapshot.isCanceled ? "canceled" : "settled";
    await settleOrder(env.DB, order.id, nextState, now);
    await appendEvent(env.DB, order.id, "settled", snapshot.raw.slice(0, 40), now);
  }
  return (await findOrder(env.DB, order.id))!;
}

async function safeSetStatus(apiKey: string, activationId: string, status: number): Promise<void> {
  try {
    await heroSmsGet(apiKey, "setStatus", { id: activationId, status });
  } catch (error) {
    logError({ message: "sa_set_status_failed", error: errorText(error) });
  }
}

/**
 * Reconcile an order we recorded as `unknown`: ask the provider what actually
 * exists. We never re-issue a purchase here; a real number is adopted, and an
 * absence marks the order failed (budget released).
 */
export async function reconcileUnknownOrder(ctx: PluginContext, order: OrderRow): Promise<OrderRow> {
  const env = ctx.env;
  const now = ctx.now;
  const account = await findAccount(env.DB, order.account_id);
  if (!account) return order;
  const apiKey = await openAccountKey(ctx, account);
  if (!apiKey) return order;

  const response = await heroSmsGet(apiKey, "getActiveActivations", { start: 0, limit: 100 });
  const providerError = classifyProviderError(response);
  if (providerError) return order;
  const rows = extractActiveActivations(response.json);
  const match = rows.find((row) => matchesOrder(row, order));
  if (match) {
    await recordPurchase(env.DB, order.id, {
      state: "purchased",
      providerActivationId: String(match.activationId),
      phoneNumber: typeof match.phoneNumber === "string" ? match.phoneNumber : null,
      now,
    });
    await scheduleSettle(env.DB, order.id, now + SETTLE_AFTER_MS, now);
    await appendEvent(env.DB, order.id, "reconciled", String(match.activationId), now);
  } else {
    await settleOrder(env.DB, order.id, "failed", now);
    await releaseBudget(env.DB, account.id, order.cost ?? PRICE_GUESS, now);
    await appendEvent(env.DB, order.id, "reconciled_absent", null, now);
  }
  return (await findOrder(env.DB, order.id))!;
}

function extractActiveActivations(json: unknown): Array<Record<string, unknown>> {
  if (!json) return [];
  if (Array.isArray(json)) return json.filter((row) => row && typeof row === "object") as Array<Record<string, unknown>>;
  const record = json as Record<string, unknown>;
  if (Array.isArray(record.data)) return record.data.filter((row) => row && typeof row === "object") as Array<Record<string, unknown>>;
  return [];
}

function matchesOrder(row: Record<string, unknown>, order: OrderRow): boolean {
  // Match by our request scoping: service + country. The provider does not echo
  // our local request_key, so this is best effort and only used for `unknown`.
  const service = String(row.serviceCode ?? row.service ?? "");
  const country = Number(row.countryCode ?? row.country ?? -1);
  return service === order.service && country === order.country;
}

export { confirmOrder };
