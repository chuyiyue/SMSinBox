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
  assertProviderContract,
  classifyProviderError,
  heroSmsGet,
  parseActivation,
  parseStatus,
  settlementEventDetail,
  NUMERIC_ID_RE,
  type ProviderResponse,
  type StatusSnapshot,
} from "./herosms";
import { toMinorUnits } from "./money";
import {
  adjustBudgetSpent,
  appendEvent,
  circuitBreakAccount,
  claimProviderActivation,
  claimedActivationIds,
  consumeProviderRate,
  PROVIDER_RPS_LIMIT,
  findAccount,
  findOrder,
  findQuote,
  markOrderManualReview,
  markSmsSentConfirmed,
  orderStateForProviderError,
  recordAccountPollFailure,
  recordOrderPollFailure,
  recordPurchase,
  recordSync,
  releaseBudget,
  resetAccountPollFailures,
  resetOrderPollFailures,
  reserveBudget,
  scheduleNextPoll,
  scheduleSettle,
  settleOrder,
} from "./store";
import type { AccountRow, OrderRow } from "./store";
import { HERO_RETRY_AFTER_CAP_MS } from "./herosms";

/** Fallback reservation when no quote was pinned (integer minor units). */
export const PRICE_GUESS_MINOR = 100; // 1.00 in a 2-decimal currency
/** How long an order stays open before it is force-settled (ms). */
export const SETTLE_AFTER_MS = 20 * 60 * 1000;
/** Default provider poll cadence for an open order (ms). */
export const POLL_INTERVAL_MS = 60_000;
/** Backoff after a provider rate limit (respects the 50 RPS ceiling). */
export const RATE_LIMIT_BACKOFF_MS = 30_000;

// ── Stop-loss (A04): outbound discipline for the provider polling loop. ──
/** Consecutive poll failures after which an order goes to manual review. */
export const MAX_POLL_FAILURES = 8;
/** Failure window: if failures span longer than this, the order goes manual. */
export const MAX_POLL_FAILURE_WINDOW_MS = 30 * 60 * 1000;
/** Exponential backoff base/cap for provider poll failures (ms). */
export const POLL_BACKOFF_BASE_MS = 30_000;
export const POLL_BACKOFF_CAP_MS = 30 * 60 * 1000;

/**
 * Next poll delay after `failures` consecutive failures. A bounded
 * Retry-After hint from the provider is respected as-is (capped); otherwise a
 * jittered exponential backoff applies, capped at POLL_BACKOFF_CAP_MS.
 * There is never an immediate retry.
 */
export function pollBackoffMs(failures: number, retryAfterMs: number | null | undefined, rand: () => number = Math.random): number {
  if (retryAfterMs !== null && retryAfterMs !== undefined && retryAfterMs > 0) return Math.min(retryAfterMs, HERO_RETRY_AFTER_CAP_MS);
  const exp = Math.min(POLL_BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1), POLL_BACKOFF_CAP_MS);
  return Math.round(exp * (0.75 + rand() * 0.5)); // jitter in [0.75x, 1.25x)
}

/** True while the account is circuit-broken (bad API key): no outbound calls. */
export function accountCircuitOpen(account: AccountRow): boolean {
  return account.circuit_broken_at !== null && account.circuit_broken_at !== undefined;
}

/**
 * Persist one provider failure for the order AND the account: the account's
 * shared poll_retry_after gate backs off (Retry-After aware), the order's
 * failure streak grows, and at the count/window limit the order is flagged
 * manual_review so the poller never touches it again automatically. A bad
 * key additionally circuit-breaks the whole account.
 */
async function registerPollFailure(
  ctx: PluginContext,
  order: OrderRow,
  account: AccountRow,
  retryAfterMs: number | null | undefined,
  error: unknown,
  now: number,
): Promise<void> {
  const env = ctx.env;
  if (error instanceof ProviderError && error.kind === "bad_key") {
    await circuitBreakAccount(env.DB, account.id, now);
    await appendEvent(env.DB, order.id, "account_circuit_broken", "bad_key", now);
  }
  const accountFailures = (account.poll_failures ?? 0) + 1;
  const delay = pollBackoffMs(accountFailures, retryAfterMs);
  await recordAccountPollFailure(env.DB, account.id, now, delay);
  const orderFailure = await recordOrderPollFailure(env.DB, order.id, now, now + delay);
  if (
    orderFailure.failures >= MAX_POLL_FAILURES ||
    now - orderFailure.firstFailureAt >= MAX_POLL_FAILURE_WINDOW_MS
  ) {
    await markOrderManualReview(env.DB, order.id, now);
    await appendEvent(env.DB, order.id, "manual_review", `poll_failures=${orderFailure.failures}`, now);
  }
}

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

/**
 * B04: settle the reservation against the ACTUAL provider charge. The delta
 * between reserved and actual cost is applied to the account's spent budget in
 * one atomic UPDATE and written to the order's event log, so the ledger always
 * reconciles (reserved -> actual -> delta). A null actual cost is funds
 * ambiguity: the reservation is kept (never guessed, never released).
 */
async function settleActualCost(
  env: Env,
  order: OrderRow,
  account: AccountRow,
  reservedMinor: number,
  actualMinor: number | null,
  now: number,
): Promise<void> {
  if (actualMinor === null || actualMinor === undefined) {
    await appendEvent(env.DB, order.id, "cost_unknown", `reserved=${reservedMinor}`, now);
    return;
  }
  const delta = actualMinor - reservedMinor;
  if (delta !== 0) await adjustBudgetSpent(env.DB, account.id, delta, now);
  await appendEvent(
    env.DB,
    order.id,
    "cost_settled",
    `reserved=${reservedMinor};actual=${actualMinor};delta=${delta}`,
    now,
  );
}

/**
 * B04: re-validate a pinned quote at confirm time. The order stores the quote
 * id; if the quote is gone, expired, or no longer matches the order's selection
 * and price, the purchase is refused so the admin re-quotes instead of paying a
 * stale estimate.
 */
async function revalidatePinnedQuote(env: Env, order: OrderRow, now: number): Promise<void> {
  if (!order.quote_id) return;
  const quote = await findQuote(env.DB, order.quote_id);
  const expectedHash = await sha256Hex(`${order.account_id}|${order.service}|${order.country}|${order.operator ?? ""}|${quote?.price_minor ?? "x"}`);
  if (
    !quote ||
    quote.account_id !== order.account_id ||
    quote.expires_at <= now ||
    quote.selection_hash !== expectedHash ||
    quote.service !== order.service ||
    quote.country !== order.country ||
    quote.price_minor !== order.cost_minor
  ) {
    throw new PurchaseError(409, "报价已过期或与订单不一致，请重新获取报价");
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
  if (accountCircuitOpen(account)) throw new PurchaseError(409, "账号已因坏密钥熔断，请重新保存 API Key 后再试");
  const apiKey = await openAccountKey(ctx, account);
  if (!apiKey) throw new PurchaseError(503, "凭证加密未启用，拒绝购买");
  // B04: a pinned quote is re-validated now, at confirm time, not only at order
  // creation; the reservation below is re-checked against the live budget.
  await revalidatePinnedQuote(env, order, now);

  // Reserve budget BEFORE any provider call. No configured budget (NULL) or an
  // over-limit reservation both refuse without touching the provider.
  const estimatedMinor = order.cost_minor ?? PRICE_GUESS_MINOR;
  const reserved = await reserveBudget(env.DB, account.id, estimatedMinor, now);
  if (!reserved) throw new PurchaseError(409, "未配置预算或预算不足，已阻止购买");

  if (!(await providerRateAllows(ctx, account.id))) {
    await releaseBudget(env.DB, account.id, estimatedMinor, now);
    throw new PurchaseError(429, "供应商请求过于频繁，请稍后再试");
  }

  let response: ProviderResponse;
  try {
    response = await heroSmsGet(apiKey, "getNumberV2", {
      service: order.service,
      country: order.country,
      operator: order.operator ?? undefined,
    }, ctx.signal);
  } catch (error) {
    // Network/timeout failure: persist with backoff, then record `unknown` so
    // getActiveActivations reconciles on a later poll — never a blind retry.
    await registerPollFailure(ctx, order, account, null, error, now);
    await recordPurchase(env.DB, order.id, { state: "unknown", now });
    await appendEvent(env.DB, order.id, "unknown_error", errorText(error), now);
    const fresh = await findOrder(env.DB, order.id);
    await scheduleNextPoll(env.DB, order.id, Math.max(now + RATE_LIMIT_BACKOFF_MS, fresh?.next_poll_at ?? 0), now);
    return (await findOrder(env.DB, order.id))!;
  }
  const providerError = classifyProviderError(response);
  if (providerError) {
    // Persist the failure with backoff first (bad key circuit-breaks the account).
    await registerPollFailure(ctx, order, account, response.retryAfterMs, providerError, now);
    const state = orderStateForProviderError(providerError);
    await recordPurchase(env.DB, order.id, { state, now });
    await appendEvent(env.DB, order.id, "provider_error", providerError.kind, now);
    if (state === "failed") await releaseBudget(env.DB, account.id, estimatedMinor, now);
    else {
      const fresh = await findOrder(env.DB, order.id);
      await scheduleNextPoll(env.DB, order.id, Math.max(now + RATE_LIMIT_BACKOFF_MS, fresh?.next_poll_at ?? 0), now);
    }
    return (await findOrder(env.DB, order.id))!;
  }
  // B01: the success contract is validated BEFORE any failure streak is
  // cleared or the order is updated. An unparsable 2xx body stays `unknown`
  // (the request went out; we cannot prove no number was created) and does
  // NOT reset the stop-loss counters.
  const activation = parseActivation(response.json);
  if (!activation) {
    await recordPurchase(env.DB, order.id, { state: "unknown", now });
    // A09: fixed token, never the provider's raw response body.
    await appendEvent(env.DB, order.id, "unknown_shape", "unparsed_body", now);
    return (await findOrder(env.DB, order.id))!;
  }
  await resetAccountPollFailures(env.DB, account.id, now);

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
  // B04: true up the account's spent budget with the actual provider charge.
  await settleActualCost(env, order, account, estimatedMinor, activation.costMinor, now);
  await scheduleSettle(env.DB, order.id, now + SETTLE_AFTER_MS, now);
  await scheduleNextPoll(env.DB, order.id, now + POLL_INTERVAL_MS, now);
  await appendEvent(env.DB, order.id, "purchased", activation.activationId, now);
  return (await findOrder(env.DB, order.id))!;
}

/** Sync ONE order from the provider (used by the poller and by page views). */
export async function syncOrder(ctx: PluginContext, order: OrderRow): Promise<OrderRow> {
  const env = ctx.env;
  const now = ctx.now;
  // Propagated cancellation (A04): a stopped cron tick / expired lease / aborted
  // HTTP request must not start a new provider request.
  if (ctx.signal?.aborted) return order;
  if (!order.provider_activation_id) return order;
  if (order.manual_review) return order; // stop-loss: manual handling only
  const account = await findAccount(env.DB, order.account_id);
  if (!account) return order;
  // Circuit breaker (A04): a bad key stops every outbound call on the account.
  if (accountCircuitOpen(account)) {
    await appendEvent(env.DB, order.id, "account_circuit_open", null, now);
    return order;
  }
  // Shared account backoff gate (A04): while poll_retry_after is in the future,
  // no order of this account may start a provider request.
  if (account.poll_retry_after !== null && account.poll_retry_after !== undefined && account.poll_retry_after > now) {
    await scheduleNextPoll(env.DB, order.id, account.poll_retry_after, now);
    return order;
  }
  const apiKey = await openAccountKey(ctx, account);
  if (!apiKey) return order;
  if (!(await providerRateAllows(ctx, account.id))) {
    // Too hot: push the next poll out instead of hammering the provider.
    await scheduleNextPoll(env.DB, order.id, now + RATE_LIMIT_BACKOFF_MS, now);
    return order;
  }

  let response: ProviderResponse;
  try {
    // getStatusV2 returns the code; fall back to the legacy text status.
    response = await heroSmsGet(apiKey, "getStatusV2", { id: order.provider_activation_id }, ctx.signal);
  } catch (error) {
    // Persist the failure with jittered backoff (Retry-After aware) before
    // rethrowing, so the settle loop's catch never masks the stop-loss state.
    await registerPollFailure(ctx, order, account, null, error, now);
    throw error;
  }
  const providerError = classifyProviderError(response);
  if (providerError) {
    await registerPollFailure(ctx, order, account, response.retryAfterMs, providerError, now);
    throw providerError;
  }
  // B01: validate the getStatus success contract before resetting any failure
  // streak; a 2xx with an unusable body counts as a failed poll, not a success.
  const contractError = assertProviderContract("getStatusV2", response);
  if (contractError) {
    await registerPollFailure(ctx, order, account, response.retryAfterMs, contractError, now);
    throw contractError;
  }
  // The provider answered with a well-formed status: reset both failure streaks.
  await resetOrderPollFailures(env.DB, order.id, now);
  await resetAccountPollFailures(env.DB, account.id, now);
  const snapshot = parseStatus(response.json, response.text);

  const hadCode = Boolean(order.sms_code);
  if (snapshot.code) {
    const codeSealed = await ctx.sealSecret(snapshot.code);
    const textSealed = snapshot.text ? await ctx.sealSecret(snapshot.text) : null;
    if (codeSealed) {
      await recordSync(env.DB, order.id, { smsCodeSealed: codeSealed, smsTextSealed: textSealed, now });
      // Tell the provider we got it (idempotent per docs) — exactly once:
      // the success is recorded (sms_sent_confirmed) and the request draws
      // from the same per-account budget as every other provider call.
      if (!order.sms_sent_confirmed) {
        const confirmed = await confirmSmsSent(ctx, account, apiKey, order.provider_activation_id);
        if (confirmed) {
          await markSmsSentConfirmed(env.DB, order.id, now);
          await appendEvent(env.DB, order.id, "sms_sent_confirmed", null, now);
        } else {
          // The confirmation failed: count it in the same failure budget so a
          // persistently failing setStatus converges to manual review, and do
          // not resend within this poll.
          await recordOrderPollFailure(env.DB, order.id, now, null);
          await appendEvent(env.DB, order.id, "set_status_failed", null, now);
        }
      }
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
    // A09: enum-only detail — snapshot.raw may be `STATUS_OK:<code>` and must
    // never reach D1.
    const deadlineReached = order.settle_after !== null && now >= order.settle_after;
    await appendEvent(env.DB, order.id, "settled", settlementEventDetail(snapshot, deadlineReached), now);
  } else {
    await scheduleNextPoll(env.DB, order.id, now + POLL_INTERVAL_MS, now);
  }
  return (await findOrder(env.DB, order.id))!;
}

/**
 * SET_STATUS.SMS_SENT confirmation. Draws from the same per-account request
 * budget as every other provider call and honors the propagated cancel
 * signal. Returns true only when the provider accepted it; the caller records
 * the success so the confirmation is never sent twice.
 */
async function confirmSmsSent(
  ctx: PluginContext,
  account: AccountRow,
  apiKey: string,
  activationId: string,
): Promise<boolean> {
  if (ctx.signal?.aborted) return false;
  if (!(await providerRateAllows(ctx, account.id))) return false;
  try {
    const response = await heroSmsGet(apiKey, "setStatus", { id: activationId, status: SET_STATUS.SMS_SENT }, ctx.signal);
    return classifyProviderError(response) === null;
  } catch (error) {
    logError({ message: "sa_set_status_failed", error: errorText(error) });
    return false;
  }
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

/**
 * Reconcile an order we recorded as `unknown`: ask the provider what actually
 * exists. We never re-issue a purchase here; a real number is adopted, and an
 * absence marks the order failed (budget released).
 */
export async function reconcileUnknownOrder(ctx: PluginContext, order: OrderRow): Promise<OrderRow> {
  const env = ctx.env;
  const now = ctx.now;
  if (ctx.signal?.aborted) return order;
  if (order.manual_review) return order;
  const account = await findAccount(env.DB, order.account_id);
  if (!account) return order;
  if (accountCircuitOpen(account)) {
    await appendEvent(env.DB, order.id, "account_circuit_open", null, now);
    return order;
  }
  if (account.poll_retry_after !== null && account.poll_retry_after !== undefined && account.poll_retry_after > now) {
    await scheduleNextPoll(env.DB, order.id, account.poll_retry_after, now);
    return order;
  }
  const apiKey = await openAccountKey(ctx, account);
  if (!apiKey) return order;
  if (!(await providerRateAllows(ctx, account.id))) {
    await scheduleNextPoll(env.DB, order.id, now + RATE_LIMIT_BACKOFF_MS, now);
    return order;
  }

  let response: ProviderResponse;
  try {
    response = await heroSmsGet(apiKey, "getActiveActivations", { start: 0, limit: 100 }, ctx.signal);
  } catch (error) {
    await registerPollFailure(ctx, order, account, null, error, now);
    throw error;
  }
  const providerError = classifyProviderError(response);
  if (providerError) {
    await registerPollFailure(ctx, order, account, response.retryAfterMs, providerError, now);
    return order;
  }
  // B01: the list response must satisfy the action's contract before any state
  // is reset or claimed; a malformed body is no evidence either way.
  const contractError = assertProviderContract("getActiveActivations", response);
  const rows = contractError ? [] : extractActiveActivations(response.json);
  // The provider page size we requested; a full page means the list may be
  // incomplete, so it is NOT proof that no activation exists.
  const RECONCILE_PAGE_LIMIT = 100;
  const listComplete = !contractError && rows.length < RECONCILE_PAGE_LIMIT;
  // B03: only activations that are (a) shaped like an activation, (b) inside
  // our service/country request scope, and (c) not already claimed by another
  // local order on this account can be candidates; exactly one candidate is
  // the only case we auto-claim.
  const claimed = await claimedActivationIds(env.DB, account.id);
  const candidates = rows.filter((row) => {
    if (!isProvableActivation(row)) return false;
    if (claimed.has(String(row.activationId ?? row.id))) return false;
    return matchesOrder(row, order);
  });
  if (candidates.length === 1) {
    const match = candidates[0]!;
    const activationId = String(match.activationId ?? match.id);
    const phone = typeof match.phoneNumber === "string" ? match.phoneNumber : null;
    const phoneSealed = phone ? await ctx.sealSecret(phone) : null;
    const costMinor = toMinorUnits(match.cost);
    // Atomic claim: the (account_id, provider_activation_id) unique index plus
    // the NOT EXISTS guard make a concurrent double-claim impossible; a lost
    // race lands in the catch below and goes to manual review.
    const claimedOk = await claimProviderActivation(env.DB, order.id, account.id, activationId, {
      phoneSealed,
      costMinor,
      currency: typeof match.currency === "string" ? match.currency : null,
      now,
    });
    if (claimedOk) {
      await resetOrderPollFailures(env.DB, order.id, now);
      await resetAccountPollFailures(env.DB, account.id, now);
      await scheduleSettle(env.DB, order.id, now + SETTLE_AFTER_MS, now);
      await scheduleNextPoll(env.DB, order.id, now + POLL_INTERVAL_MS, now);
      await appendEvent(env.DB, order.id, "reconciled", activationId, now);
      // B04: settle the reservation against the activation's actual cost.
      const fresh = (await findOrder(env.DB, order.id))!;
      await settleActualCost(env, fresh, account, order.cost_minor ?? PRICE_GUESS_MINOR, costMinor, now);
      return fresh;
    }
    await markOrderManualReview(env.DB, order.id, now);
    await appendEvent(env.DB, order.id, "reconcile_claim_conflict", activationId, now);
    return (await findOrder(env.DB, order.id))!;
  }
  if (candidates.length === 0 && listComplete) {
    // Only a complete, well-formed list with zero candidates is positive
    // evidence of absence: settle failed and release the reservation.
    await resetOrderPollFailures(env.DB, order.id, now);
    await resetAccountPollFailures(env.DB, account.id, now);
    await settleOrder(env.DB, order.id, "failed", now);
    await releaseBudget(env.DB, account.id, order.cost_minor ?? PRICE_GUESS_MINOR, now);
    await appendEvent(env.DB, order.id, "reconciled_absent", null, now);
    return (await findOrder(env.DB, order.id))!;
  }
  // B03: ambiguous candidates, an incomplete page, or an abnormal response —
  // keep the funds reservation and hand the order to a human. Never guess by
  // service/country, never release the budget without absence evidence.
  await markOrderManualReview(env.DB, order.id, now);
  await appendEvent(
    env.DB,
    order.id,
    contractError ? "reconcile_bad_response" : candidates.length > 1 ? "reconcile_ambiguous" : "reconcile_incomplete",
    contractError ? contractError.kind : `candidates=${candidates.length}`,
    now,
  );
  return (await findOrder(env.DB, order.id))!;
}

/** A provider row is only claimable when it carries a numeric activation id. */
function isProvableActivation(row: Record<string, unknown>): boolean {
  const id = row.activationId ?? row.id;
  return id !== undefined && id !== null && NUMERIC_ID_RE.test(String(id));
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
  if (accountCircuitOpen(account)) throw new PurchaseError(409, "账号已因坏密钥熔断，请重新保存 API Key 后再试");
  const apiKey = await openAccountKey(ctx, account);
  if (!apiKey) throw new PurchaseError(503, "凭证加密未启用");
  if (!order.provider_activation_id) throw new PurchaseError(409, "订单尚无供应商激活 ID");
  if (order.state === "settled" || order.state === "canceled") return order; // command idempotent
  if (!(await providerRateAllows(ctx, account.id))) throw new PurchaseError(429, "供应商请求过于频繁，请稍后再试");

  const status = action === "cancel" ? SET_STATUS.CANCEL : SET_STATUS.COMPLETE;
  const response = await heroSmsGet(apiKey, "setStatus", { id: order.provider_activation_id, status }, ctx.signal);
  const providerError = classifyProviderError(response);
  if (providerError) {
    // A bad key seen on any provider call circuit-breaks the whole account.
    if (providerError.kind === "bad_key") await circuitBreakAccount(env.DB, account.id, now);
    throw providerError;
  }
  // B01: only a contract-conforming success settles the order.
  const contractError = assertProviderContract("setStatus", response);
  if (contractError) throw contractError;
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

