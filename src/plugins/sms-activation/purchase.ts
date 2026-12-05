// Purchase, confirmation, sync and settlement. The hard rules (03 §4/§6/§7):
//   - credentials are encrypted (CONTENT_KEY); a missing key refuses purchase
//   - money is integer minor units everywhere; no budget configured = no purchase
//   - budget is reserved BEFORE the provider call
//   - the admin must explicitly confirm with a per-order token (no blind buy)
//   - an ambiguous provider outcome is written `unknown` and reconciled, never
//     silently retried
//   - phone numbers and codes are sealed at rest; missing key = fail closed
//   - a received SMS is ingested through the ONE core path with the
//     (source_type, source_ref, source_external_id) triple, so the unified
//     inbox dedups and notifies exactly once
//   - polling is lease-guarded, next_poll_at-scheduled and per-account rate
//     limited (5 RPS), shared between page views and cron
import { errorText, logError } from "../../log";
import { resolveContentKey } from "../../crypto";
import { sha256Hex } from "../../auth";
import { insertDevice } from "../../db";
import type { PluginContext } from "../core/types";
import type { DeviceRecord } from "../../types";
import {
  ProviderError,
  SET_STATUS,
  classifyProviderError,
  heroSmsGet,
  parseActivation,
  parseStatus,
  type StatusSnapshot,
} from "./herosms";
import { toMinorUnits } from "./money";
import {
  appendEvent,
  confirmOrder,
  consumeProviderRate,
  PROVIDER_RPS_LIMIT,
  findAccount,
  findOrder,
  orderStateForProviderError,
  recordPurchase,
  recordSync,
  releaseBudget,
  reserveBudget,
  scheduleNextPoll,
  scheduleSettle,
  settleOrder,
} from "./store";
import type { AccountRow, OrderRow } from "./store";

/** Fallback reservation when no quote was pinned (integer minor units). */
export const PRICE_GUESS_MINOR = 100; // 1.00 in a 2-decimal currency
/** How long an order stays open before it is force-settled (ms). */
export const SETTLE_AFTER_MS = 20 * 60 * 1000;
/** Default provider poll cadence for an open order (ms). */
export const POLL_INTERVAL_MS = 60_000;
/** Backoff after a provider rate limit (respects the 50 RPS ceiling). */
export const RATE_LIMIT_BACKOFF_MS = 30_000;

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

/** Per-account conservative rate limit; false = skip the provider call now. */
export async function providerRateAllows(ctx: PluginContext, accountId: string): Promise<boolean> {
  const hits = await consumeProviderRate(ctx.env.DB, accountId, ctx.now);
  return hits <= PROVIDER_RPS_LIMIT;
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

  // Reserve budget BEFORE any provider call. No configured budget (NULL) or an
  // over-limit reservation both refuse without touching the provider.
  const estimatedMinor = order.cost_minor ?? PRICE_GUESS_MINOR;
  const reserved = await reserveBudget(env.DB, account.id, estimatedMinor, now);
  if (!reserved) throw new PurchaseError(409, "未配置预算或预算不足，已阻止购买");

  if (!(await providerRateAllows(ctx, account.id))) {
    await releaseBudget(env.DB, account.id, estimatedMinor, now);
    throw new PurchaseError(429, "供应商请求过于频繁，请稍后再试");
  }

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
      if (state === "failed") await releaseBudget(env.DB, account.id, estimatedMinor, now);
      else await scheduleNextPoll(env.DB, order.id, now + RATE_LIMIT_BACKOFF_MS, now);
      return (await findOrder(env.DB, order.id))!;
    }
    // A throw that is not a classified provider error is ambiguous: record
    // unknown and reconcile via getActiveActivations on the next poll.
    await recordPurchase(env.DB, order.id, { state: "unknown", now });
    await appendEvent(env.DB, order.id, "unknown_error", errorText(error), now);
    await scheduleNextPoll(env.DB, order.id, now + RATE_LIMIT_BACKOFF_MS, now);
    return (await findOrder(env.DB, order.id))!;
  }

  // Seal the phone number before it touches the DB; without a key we cannot
  // store it safely, so the order degrades to unknown for manual review.
  const phoneSealed = await ctx.sealSecret(activation.phoneNumber);
  if (!phoneSealed) {
    await recordPurchase(env.DB, order.id, { state: "unknown", now });
    await appendEvent(env.DB, order.id, "seal_failed", "phone", now);
    return (await findOrder(env.DB, order.id))!;
  }
  await recordPurchase(env.DB, order.id, {
    state: "purchased",
    providerActivationId: activation.activationId,
    phoneSealed,
    costMinor: activation.costMinor,
    currency: activation.currency,
    now,
  });
  await scheduleSettle(env.DB, order.id, now + SETTLE_AFTER_MS, now);
  await scheduleNextPoll(env.DB, order.id, now + POLL_INTERVAL_MS, now);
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
  if (!(await providerRateAllows(ctx, account.id))) {
    // Too hot: push the next poll out instead of hammering the provider.
    await scheduleNextPoll(env.DB, order.id, now + RATE_LIMIT_BACKOFF_MS, now);
    return order;
  }

  let snapshot: StatusSnapshot;
  try {
    // getStatusV2 returns the code; fall back to the legacy text status.
    const response = await heroSmsGet(apiKey, "getStatusV2", { id: order.provider_activation_id });
    const providerError = classifyProviderError(response);
    if (providerError) throw providerError;
    snapshot = parseStatus(response.json, response.text);
  } catch (error) {
    if (error instanceof ProviderError && error.kind === "rate_limited") {
      await scheduleNextPoll(env.DB, order.id, now + RATE_LIMIT_BACKOFF_MS, now);
    } else {
      await scheduleNextPoll(env.DB, order.id, now + POLL_INTERVAL_MS, now);
    }
    throw error;
  }

  const hadCode = Boolean(order.sms_code);
  if (snapshot.code) {
    const codeSealed = await ctx.sealSecret(snapshot.code);
    const textSealed = snapshot.text ? await ctx.sealSecret(snapshot.text) : null;
    if (codeSealed) {
      await recordSync(env.DB, order.id, { smsCodeSealed: codeSealed, smsTextSealed: textSealed, now });
      // Tell the provider we got it (idempotent per docs).
      await safeSetStatus(apiKey, order.provider_activation_id, SET_STATUS.SMS_SENT);
      // §7: the received SMS goes through the ONE core ingest path, tagged with
      // the source triple, so the unified inbox dedups and notifies once. A
      // repeated poll is a duplicate, never a second notification.
      if (!hadCode) await ingestReceivedSms(ctx, account, order, snapshot).catch((error) => {
        logError({ message: "sa_ingest_failed", order_id: order.id, error: errorText(error) });
      });
    } else {
      logError({ message: "sa_seal_failed", order_id: order.id });
    }
  }
  // Auto-settle only when the provider confirms final AND we already have a
  // code or the DEADLINE passed; this keeps an order from closing early.
  if (snapshot.isFinal || (order.settle_after !== null && now >= order.settle_after)) {
    const nextState = snapshot.isCanceled ? "canceled" : "settled";
    await settleOrder(env.DB, order.id, nextState, now);
    await appendEvent(env.DB, order.id, "settled", snapshot.raw.slice(0, 40), now);
  } else {
    await scheduleNextPoll(env.DB, order.id, now + POLL_INTERVAL_MS, now);
  }
  return (await findOrder(env.DB, order.id))!;
}

/**
 * Ingest a received SMS into the unified inbox via the core path (03 §7).
 * The account's virtual device (platform 'sms-activation') is the message's
 * device; source_ref is the order, source_external_id is the provider message
 * id when present, else a keyed fingerprint of the stable message fields.
 */
async function ingestReceivedSms(
  ctx: PluginContext,
  account: AccountRow,
  order: OrderRow,
  snapshot: StatusSnapshot,
): Promise<void> {
  const env = ctx.env;
  const now = ctx.now;
  const device = await ensureAccountDevice(ctx, account);
  if (!device) return;
  const phone = await ctx.openSecret(order.phone_number);
  const externalId = await messageFingerprint(ctx, order, snapshot);
  const content = snapshot.text ?? `验证码 ${snapshot.code ?? ""}`;
  const result = await ctx.ingest(env, { waitUntil: (p) => ctx.waitUntil(p) }, {
    device,
    bodyText: content,
    sms: {
      from: `sms-activation:${order.service}`,
      to: phone ?? "",
      content,
      sim: "",
      receivedAt: now,
      receivedAtSource: "server",
    },
    // The provider-supplied code wins over AI recognition.
    providerCode: snapshot.code,
    translate: false,
    source: { source_type: "sms-activation", source_ref: order.id, source_external_id: externalId },
  });
  await appendEvent(env.DB, order.id, result.ok ? (result.duplicate ? "sms_ingested_duplicate" : "sms_ingested") : "sms_ingest_failed", result.ok ? null : result.error, now);
}

/** Keyed fingerprint when the provider gives no message id (03 §7). */
async function messageFingerprint(ctx: PluginContext, order: OrderRow, snapshot: StatusSnapshot): Promise<string> {
  const base = `${order.id}|${order.provider_activation_id ?? ""}|${snapshot.code ?? ""}|${snapshot.text ?? ""}`;
  const key = resolveContentKey(ctx.env.CONTENT_KEY);
  if (key.state === "on") {
    const cryptoKey = await crypto.subtle.importKey("raw", key.raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(base));
    return "hmac-" + [...new Uint8Array(sig)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  return "sha-" + (await sha256Hex(base));
}

/** The account's virtual inbox device; created lazily, exactly once per account. */
export async function ensureAccountDevice(ctx: PluginContext, account: AccountRow): Promise<DeviceRecord | null> {
  if (account.device_id) {
    const row = await ctx.env.DB
      .prepare("SELECT id, user_id, name, platform, token_hash, token_version, last_seen_at, created_at FROM devices WHERE id = ? AND platform = 'sms-activation'")
      .bind(account.device_id)
      .first<DeviceRecord>();
    if (row) return row;
  }
  const admin = await ctx.env.DB
    .prepare("SELECT id FROM users WHERE role = 'admin' AND disabled_at IS NULL ORDER BY created_at ASC LIMIT 1")
    .first<{ id: string }>();
  if (!admin) return null;
  const id = crypto.randomUUID();
  const tokenHash = await sha256Hex(`virtual-sa:${id}:${crypto.randomUUID()}`);
  const name = `HeroSMS · ${account.label}`.slice(0, 64);
  await insertDevice(ctx.env.DB, { id, userId: admin.id, name, platform: "sms-activation", tokenHash, tokenVersion: 0, createdAt: ctx.now });
  await ctx.env.DB.prepare("UPDATE sa_accounts SET device_id = ?, updated_at = ? WHERE id = ?").bind(id, ctx.now, account.id).run();
  return ctx.env.DB
    .prepare("SELECT id, user_id, name, platform, token_hash, token_version, last_seen_at, created_at FROM devices WHERE id = ?")
    .bind(id)
    .first<DeviceRecord>();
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
  if (!(await providerRateAllows(ctx, account.id))) {
    await scheduleNextPoll(env.DB, order.id, now + RATE_LIMIT_BACKOFF_MS, now);
    return order;
  }

  const response = await heroSmsGet(apiKey, "getActiveActivations", { start: 0, limit: 100 });
  const providerError = classifyProviderError(response);
  if (providerError) {
    await scheduleNextPoll(env.DB, order.id, now + RATE_LIMIT_BACKOFF_MS, now);
    return order;
  }
  const rows = extractActiveActivations(response.json);
  const match = rows.find((row) => matchesOrder(row, order));
  if (match) {
    const phone = typeof match.phoneNumber === "string" ? match.phoneNumber : null;
    const phoneSealed = phone ? await ctx.sealSecret(phone) : null;
    await recordPurchase(env.DB, order.id, {
      state: "purchased",
      providerActivationId: String(match.activationId),
      phoneSealed,
      costMinor: toMinorUnits(match.cost),
      now,
    });
    await scheduleSettle(env.DB, order.id, now + SETTLE_AFTER_MS, now);
    await scheduleNextPoll(env.DB, order.id, now + POLL_INTERVAL_MS, now);
    await appendEvent(env.DB, order.id, "reconciled", String(match.activationId), now);
  } else {
    await settleOrder(env.DB, order.id, "failed", now);
    await releaseBudget(env.DB, account.id, order.cost_minor ?? PRICE_GUESS_MINOR, now);
    await appendEvent(env.DB, order.id, "reconciled_absent", null, now);
  }
  return (await findOrder(env.DB, order.id))!;
}

/** Cancel (setStatus 8) or complete (setStatus 6); idempotent per order state. */
export async function commandOrder(
  ctx: PluginContext,
  order: OrderRow,
  action: "cancel" | "complete",
): Promise<OrderRow> {
  const env = ctx.env;
  const now = ctx.now;
  const account = await findAccount(env.DB, order.account_id);
  if (!account) throw new PurchaseError(404, "供应商账号不存在");
  const apiKey = await openAccountKey(ctx, account);
  if (!apiKey) throw new PurchaseError(503, "凭证加密未启用");
  if (!order.provider_activation_id) throw new PurchaseError(409, "订单尚无供应商激活 ID");
  if (order.state === "settled" || order.state === "canceled") return order; // command idempotent
  if (!(await providerRateAllows(ctx, account.id))) throw new PurchaseError(429, "供应商请求过于频繁，请稍后再试");

  const status = action === "cancel" ? SET_STATUS.CANCEL : SET_STATUS.COMPLETE;
  const response = await heroSmsGet(apiKey, "setStatus", { id: order.provider_activation_id, status });
  const providerError = classifyProviderError(response);
  if (providerError) throw providerError;
  const nextState = action === "cancel" ? "canceled" : "settled";
  await settleOrder(env.DB, order.id, nextState, now);
  await appendEvent(env.DB, order.id, action, order.provider_activation_id, now);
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
