// Persistence for the temporary-SMS plugin. Money is involved, so every
// purchase goes through an idempotent request_key and an explicit confirm step;
// a network failure after the provider call is recorded as `unknown` and
// reconciled, never silently retried.
import { errorText, logError } from "../../log";
import { sha256Hex } from "../../auth";
import { ProviderError } from "./herosms";

export interface AccountRow {
  id: string;
  provider: string;
  label: string;
  key_stored: string;
  /** Integer minor units; NULL = budget not configured = purchases refused. */
  budget_limit_minor: number | null;
  budget_spent_minor: number;
  currency: string;
  enabled: number;
  /** Virtual inbox device (platform 'sms-activation') that receives the codes. */
  device_id: string | null;
  /** Stop-loss (A04): consecutive poll failures, first-failure time, next allowed call. */
  poll_failures: number;
  poll_first_failure_at: number | null;
  poll_retry_after: number | null;
  /** Set when the provider rejected the API key: the whole account is circuit-broken. */
  circuit_broken_at: number | null;
  created_at: number;
  updated_at: number;
}

export type OrderState = "pending" | "purchased" | "settled" | "failed" | "unknown" | "canceled";

export interface OrderRow {
  id: string;
  account_id: string;
  provider: string;
  service: string;
  country: number;
  operator: string | null;
  /** CONTENT_KEY-sealed ciphertext, never plaintext (fail closed on missing key). */
  phone_number: string | null;
  provider_activation_id: string | null;
  status: string;
  state: OrderState;
  /** Integer minor units. */
  cost_minor: number | null;
  currency: string | null;
  next_poll_at: number | null;
  request_key: string;
  confirm_token: string | null;
  confirmed_at: number | null;
  /** CONTENT_KEY-sealed ciphertext. */
  sms_code: string | null;
  sms_text: string | null;
  last_synced_at: number | null;
  settle_after: number | null;
  /** Stop-loss (A04): consecutive poll failures, first-failure time, manual-review flag. */
  poll_failures: number;
  poll_first_failure_at: number | null;
  manual_review: number;
  /** Set once the provider accepted SET_STATUS.SMS_SENT (never send it twice). */
  sms_sent_confirmed: number;
  /** B04: the pinned quote, re-validated at confirm time. */
  quote_id: string | null;
  created_at: number;
  updated_at: number;
}

export async function listAccounts(db: D1Database): Promise<AccountRow[]> {
  const result = await db.prepare("SELECT * FROM sa_accounts ORDER BY created_at ASC").all<AccountRow>();
  return result.results;
}

export async function findAccount(db: D1Database, id: string): Promise<AccountRow | null> {
  return db.prepare("SELECT * FROM sa_accounts WHERE id = ?").bind(id).first<AccountRow>();
}

export async function insertAccount(
  db: D1Database,
  account: {
    id: string;
    label: string;
    keyStored: string;
    budgetLimitMinor: number | null;
    currency: string;
    deviceId: string | null;
    now: number;
  },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO sa_accounts (id, provider, label, key_stored, budget_limit_minor, budget_spent_minor, currency, enabled, device_id, created_at, updated_at)
       VALUES (?, 'herosms', ?, ?, ?, 0, ?, 0, ?, ?, ?)`,
    )
    .bind(account.id, account.label, account.keyStored, account.budgetLimitMinor, account.currency, account.deviceId, account.now, account.now)
    .run();
}

export async function updateAccount(
  db: D1Database,
  id: string,
  patch: { enabled?: boolean; keyStored?: string; budgetLimitMinor?: number | null },
  now: number,
): Promise<boolean> {
  const sets: string[] = ["updated_at = ?"];
  const binds: Array<string | number | null> = [now];
  if (patch.enabled !== undefined) {
    sets.unshift("enabled = ?");
    binds.unshift(patch.enabled ? 1 : 0);
  }
  if (patch.keyStored !== undefined) {
    sets.unshift("key_stored = ?");
    binds.unshift(patch.keyStored);
  }
  if (patch.budgetLimitMinor !== undefined) {
    sets.unshift("budget_limit_minor = ?");
    binds.unshift(patch.budgetLimitMinor);
  }
  const result = await db.prepare(`UPDATE sa_accounts SET ${sets.join(", ")} WHERE id = ?`).bind(...binds, id).run();
  return Boolean(result.meta.changes);
}

/**
 * Reserve budget BEFORE calling the provider (03 §4). Returns false when the
 * reservation would exceed the limit OR when no budget is configured at all —
 * an unconfigured budget blocks purchases by default, it never means "no cap".
 */
export async function reserveBudget(
  db: D1Database,
  accountId: string,
  expectedCostMinor: number,
  now: number,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE sa_accounts SET budget_spent_minor = budget_spent_minor + ?, updated_at = ?
       WHERE id = ? AND budget_limit_minor IS NOT NULL AND budget_spent_minor + ? <= budget_limit_minor`,
    )
    .bind(expectedCostMinor, now, accountId, expectedCostMinor)
    .run();
  return Boolean(result.meta.changes);
}

export async function releaseBudget(db: D1Database, accountId: string, amountMinor: number, now: number): Promise<void> {
  await db
    .prepare("UPDATE sa_accounts SET budget_spent_minor = MAX(budget_spent_minor - ?, 0), updated_at = ? WHERE id = ?")
    .bind(amountMinor, now, accountId)
    .run();
}

/**
 * B04: atomically true up the spent budget by a signed delta (actual charge
 * minus reservation). Clamped at zero; the paired cost_settled event keeps the
 * reservation/actual/delta triple auditable.
 */
export async function adjustBudgetSpent(db: D1Database, accountId: string, deltaMinor: number, now: number): Promise<void> {
  await db
    .prepare("UPDATE sa_accounts SET budget_spent_minor = MAX(budget_spent_minor + ?, 0), updated_at = ? WHERE id = ?")
    .bind(deltaMinor, now, accountId)
    .run();
}

/** Provider activation ids already claimed by a local order on this account. */
export async function claimedActivationIds(db: D1Database, accountId: string): Promise<Set<string>> {
  const rows = await db
    .prepare("SELECT provider_activation_id FROM sa_orders WHERE account_id = ? AND provider_activation_id IS NOT NULL")
    .bind(accountId)
    .all<{ provider_activation_id: string }>();
  return new Set((rows.results ?? []).map((row) => row.provider_activation_id));
}

/**
 * B03: atomically claim a provider activation for an `unknown` order. The
 * NOT EXISTS guard plus the (account_id, provider_activation_id) unique index
 * make a concurrent double-claim impossible: a loser gets zero changes (or a
 * unique-violation error the caller maps to manual review). Returns false when
 * the claim did not land.
 */
export async function claimProviderActivation(
  db: D1Database,
  orderId: string,
  accountId: string,
  activationId: string,
  patch: { phoneSealed: string | null; costMinor: number | null; currency: string | null; now: number },
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE sa_orders SET state = 'purchased', provider_activation_id = ?, phone_number = COALESCE(?, phone_number),
         cost_minor = COALESCE(?, cost_minor), currency = COALESCE(?, currency), updated_at = ?
       WHERE id = ? AND state = 'unknown'
         AND NOT EXISTS (
           SELECT 1 FROM sa_orders WHERE account_id = ? AND provider_activation_id = ? AND id <> ?
         )`,
    )
    .bind(
      activationId,
      patch.phoneSealed,
      patch.costMinor,
      patch.currency,
      patch.now,
      orderId,
      accountId,
      activationId,
      orderId,
    )
    .run();
  return Boolean(result.meta.changes);
}

export async function findOrderByRequestKey(db: D1Database, requestKey: string): Promise<OrderRow | null> {
  return db.prepare("SELECT * FROM sa_orders WHERE request_key = ?").bind(requestKey).first<OrderRow>();
}

export async function findOrder(db: D1Database, id: string): Promise<OrderRow | null> {
  return db.prepare("SELECT * FROM sa_orders WHERE id = ?").bind(id).first<OrderRow>();
}

// ── Token-scope-limited reads (security fix A01). An empty scopeDeviceIds
// means the token is authorized for ALL devices and keeps the legacy
// unscoped behavior. A non-empty scope additionally constrains the owning
// user AND the account's virtual device at SQL level; accounts with no
// assigned device (device_id IS NULL) can never match a scoped token. ──────

/** Orders whose provider account belongs to a device inside the token scope. */
export async function listOrdersScoped(
  db: D1Database,
  userId: string,
  scopeDeviceIds: readonly string[],
  limit: number,
): Promise<OrderRow[]> {
  if (scopeDeviceIds.length === 0) {
    const result = await db.prepare("SELECT * FROM sa_orders ORDER BY created_at DESC LIMIT ?").bind(limit).all<OrderRow>();
    return result.results;
  }
  const placeholders = scopeDeviceIds.map(() => "?").join(", ");
  const result = await db
    .prepare(
      `SELECT o.* FROM sa_orders o
       JOIN sa_accounts a ON a.id = o.account_id
       JOIN devices d ON d.id = a.device_id
       WHERE d.user_id = ? AND a.device_id IN (${placeholders})
       ORDER BY o.created_at DESC LIMIT ?`,
    )
    .bind(userId, ...scopeDeviceIds, limit)
    .all<OrderRow>();
  return result.results;
}

/** One order, only when its provider account's device is inside the scope. */
export async function findOrderScoped(
  db: D1Database,
  userId: string,
  scopeDeviceIds: readonly string[],
  orderId: string,
): Promise<OrderRow | null> {
  if (scopeDeviceIds.length === 0) return findOrder(db, orderId);
  const placeholders = scopeDeviceIds.map(() => "?").join(", ");
  return db
    .prepare(
      `SELECT o.* FROM sa_orders o
       JOIN sa_accounts a ON a.id = o.account_id
       JOIN devices d ON d.id = a.device_id
       WHERE o.id = ? AND d.user_id = ? AND a.device_id IN (${placeholders})`,
    )
    .bind(orderId, userId, ...scopeDeviceIds)
    .first<OrderRow>();
}

/** One provider account, only when its virtual device is inside the scope. */
export async function findAccountScoped(
  db: D1Database,
  userId: string,
  scopeDeviceIds: readonly string[],
  accountId: string,
): Promise<AccountRow | null> {
  if (scopeDeviceIds.length === 0) return findAccount(db, accountId);
  const placeholders = scopeDeviceIds.map(() => "?").join(", ");
  return db
    .prepare(
      `SELECT a.* FROM sa_accounts a
       JOIN devices d ON d.id = a.device_id
       WHERE a.id = ? AND d.user_id = ? AND a.device_id IN (${placeholders})`,
    )
    .bind(accountId, userId, ...scopeDeviceIds)
    .first<AccountRow>();
}

/** Open orders that the poller should still settle (next_poll_at due first).
 *  Orders flagged manual_review (A04 stop-loss) are excluded: no more
 *  automatic polling, an admin handles them. */
export async function listOpenOrders(db: D1Database, now: number, limit = 20): Promise<OrderRow[]> {
  const result = await db
    .prepare(
      `SELECT * FROM sa_orders
       WHERE state IN ('pending', 'purchased', 'unknown')
         AND manual_review = 0
         AND (next_poll_at IS NULL OR next_poll_at <= ?)
         AND (settle_after IS NULL OR settle_after <= ?)
       ORDER BY COALESCE(next_poll_at, settle_after, created_at) ASC LIMIT ?`,
    )
    .bind(now, now, limit)
    .all<OrderRow>();
  return result.results;
}

export interface InsertOrderInput {
  id: string;
  accountId: string;
  service: string;
  country: number;
  operator: string | null;
  requestKey: string;
  confirmToken: string;
  /** Estimated price in integer minor units. */
  costMinor: number;
  /** Optional pinned quote, stored so confirm can re-validate it (B04). */
  quoteId: string | null;
  now: number;
}

/** Create the pending order + its confirmation token atomically. */
export async function insertPendingOrder(db: D1Database, input: InsertOrderInput): Promise<OrderRow | null> {
  try {
    await db
      .prepare(
        `INSERT INTO sa_orders
         (id, account_id, provider, service, country, operator, phone_number, provider_activation_id, status,
          state, cost_minor, currency, request_key, confirm_token, confirmed_at, sms_code, sms_text, last_synced_at,
          settle_after, next_poll_at, quote_id, created_at, updated_at)
         VALUES (?, ?, 'herosms', ?, ?, ?, NULL, NULL, 'pending', 'pending', ?, NULL, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, ?)`,
      )
      .bind(
        input.id,
        input.accountId,
        input.service,
        input.country,
        input.operator,
        input.costMinor,
        input.requestKey,
        input.confirmToken,
        input.quoteId,
        input.now,
        input.now,
      )
      .run();
  } catch (error) {
    if (isUniqueViolation(error)) return null; // concurrent duplicate request
    throw error;
  }
  return findOrder(db, input.id);
}

/** Mark the order confirmed, then it may call the provider exactly once. */
export async function confirmOrder(db: D1Database, id: string, token: string, now: number): Promise<boolean> {
  // The stored confirm_token is the digest, never the plaintext; compare the
  // incoming token's digest so a leaked DB row cannot be replayed as a token.
  const digest = await sha256Hex(token);
  const result = await db
    .prepare(
      "UPDATE sa_orders SET confirmed_at = ?, updated_at = ? WHERE id = ? AND state = 'pending' AND confirm_token = ? AND confirmed_at IS NULL",
    )
    .bind(now, now, id, digest)
    .run();
  return Boolean(result.meta.changes);
}

/** Record the purchase outcome. Called once, after the provider responded. */
export async function recordPurchase(
  db: D1Database,
  id: string,
  outcome: {
    state: OrderState;
    providerActivationId?: string | null;
    /** Already sealed (CONTENT_KEY); stored as-is. */
    phoneSealed?: string | null;
    costMinor?: number | null;
    currency?: string | null;
    now: number;
  },
): Promise<void> {
  await db
    .prepare(
      `UPDATE sa_orders SET
         state = ?, provider_activation_id = COALESCE(?, provider_activation_id),
         phone_number = COALESCE(?, phone_number), cost_minor = COALESCE(?, cost_minor), currency = COALESCE(?, currency),
         updated_at = ?
       WHERE id = ?`,
    )
    .bind(
      outcome.state,
      outcome.providerActivationId ?? null,
      outcome.phoneSealed ?? null,
      outcome.costMinor ?? null,
      outcome.currency ?? null,
      outcome.now,
      id,
    )
    .run();
}

export async function recordSync(
  db: D1Database,
  id: string,
  update: { smsCodeSealed?: string | null; smsTextSealed?: string | null; now: number },
): Promise<void> {
  await db
    .prepare(
      "UPDATE sa_orders SET sms_code = COALESCE(?, sms_code), sms_text = COALESCE(?, sms_text), last_synced_at = ?, updated_at = ? WHERE id = ?",
    )
    .bind(update.smsCodeSealed ?? null, update.smsTextSealed ?? null, update.now, update.now, id)
    .run();
}

export async function settleOrder(
  db: D1Database,
  id: string,
  state: OrderState,
  now: number,
): Promise<boolean> {
  const result = await db
    .prepare(
      "UPDATE sa_orders SET state = ?, settle_after = NULL, updated_at = ? WHERE id = ? AND state NOT IN ('settled', 'failed', 'canceled')",
    )
    .bind(state, now, id)
    .run();
  return Boolean(result.meta.changes);
}

export async function scheduleSettle(db: D1Database, id: string, settleAfter: number, now: number): Promise<void> {
  await db.prepare("UPDATE sa_orders SET settle_after = ?, updated_at = ? WHERE id = ?").bind(settleAfter, now, id).run();
}

/** Schedule the next provider poll for an order (03 §6 shared next_poll_at). */
export async function scheduleNextPoll(db: D1Database, id: string, nextPollAt: number, now: number): Promise<void> {
  await db.prepare("UPDATE sa_orders SET next_poll_at = ?, updated_at = ? WHERE id = ?").bind(nextPollAt, now, id).run();
}

// ── Stop-loss (security batch 3, audit A04): persisted poll-failure state,
// shared backoff bookkeeping and the account circuit breaker. Additive columns
// from migrations/0031; every helper is a single conditional UPDATE/SELECT. ──

export interface PollFailureState {
  failures: number;
  firstFailureAt: number;
}

/** Record one failed provider poll for an order; returns the new counters. */
export async function recordOrderPollFailure(
  db: D1Database,
  id: string,
  now: number,
  nextPollAt: number | null,
): Promise<PollFailureState> {
  const setNext = nextPollAt !== null ? ", next_poll_at = ?" : "";
  const binds: Array<string | number | null> = [now, now];
  if (nextPollAt !== null) binds.push(nextPollAt);
  binds.push(id);
  await db
    .prepare(
      `UPDATE sa_orders SET poll_failures = poll_failures + 1,
         poll_first_failure_at = COALESCE(poll_first_failure_at, ?), updated_at = ?${setNext}
       WHERE id = ?`,
    )
    .bind(...binds)
    .run();
  const row = await db
    .prepare("SELECT poll_failures, poll_first_failure_at FROM sa_orders WHERE id = ?")
    .bind(id)
    .first<{ poll_failures: number; poll_first_failure_at: number | null }>();
  return { failures: row?.poll_failures ?? 1, firstFailureAt: row?.poll_first_failure_at ?? now };
}

/** A successful provider answer resets the order's failure streak. */
export async function resetOrderPollFailures(db: D1Database, id: string, now: number): Promise<void> {
  await db
    .prepare("UPDATE sa_orders SET poll_failures = 0, poll_first_failure_at = NULL, updated_at = ? WHERE id = ?")
    .bind(now, id)
    .run();
}

/** At the failure-count / failure-window limit: stop automatic polling. */
export async function markOrderManualReview(db: D1Database, id: string, now: number): Promise<void> {
  await db.prepare("UPDATE sa_orders SET manual_review = 1, updated_at = ? WHERE id = ?").bind(now, id).run();
}

/**
 * Record one failed provider call for the account and set the shared
 * poll_retry_after gate (next allowed provider-call time = now + delayMs).
 */
export async function recordAccountPollFailure(
  db: D1Database,
  accountId: string,
  now: number,
  delayMs: number,
): Promise<PollFailureState> {
  await db
    .prepare(
      `UPDATE sa_accounts SET poll_failures = poll_failures + 1,
         poll_first_failure_at = COALESCE(poll_first_failure_at, ?),
         poll_retry_after = ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(now, now + delayMs, now, accountId)
    .run();
  const row = await db
    .prepare("SELECT poll_failures, poll_first_failure_at FROM sa_accounts WHERE id = ?")
    .bind(accountId)
    .first<{ poll_failures: number; poll_first_failure_at: number | null }>();
  return { failures: row?.poll_failures ?? 1, firstFailureAt: row?.poll_first_failure_at ?? now };
}

/** A successful provider answer resets the account's failure streak. */
export async function resetAccountPollFailures(db: D1Database, accountId: string, now: number): Promise<void> {
  await db
    .prepare("UPDATE sa_accounts SET poll_failures = 0, poll_first_failure_at = NULL, poll_retry_after = NULL, updated_at = ? WHERE id = ?")
    .bind(now, accountId)
    .run();
}

/** Bad API key: circuit-break the whole account (no outbound calls until the key is replaced). */
export async function circuitBreakAccount(db: D1Database, accountId: string, now: number): Promise<void> {
  await db
    .prepare("UPDATE sa_accounts SET circuit_broken_at = ?, updated_at = ? WHERE id = ? AND circuit_broken_at IS NULL")
    .bind(now, now, accountId)
    .run();
}

/** Replacing the key clears the circuit and the failure streak. */
export async function clearAccountCircuit(db: D1Database, accountId: string, now: number): Promise<void> {
  await db
    .prepare(
      "UPDATE sa_accounts SET circuit_broken_at = NULL, poll_failures = 0, poll_first_failure_at = NULL, poll_retry_after = NULL, updated_at = ? WHERE id = ?",
    )
    .bind(now, accountId)
    .run();
}

/** Record that the provider accepted SET_STATUS.SMS_SENT (sent exactly once). */
export async function markSmsSentConfirmed(db: D1Database, id: string, now: number): Promise<void> {
  await db.prepare("UPDATE sa_orders SET sms_sent_confirmed = 1, updated_at = ? WHERE id = ?").bind(now, id).run();
}

// ── Quotes (03 §4): short-lived price snapshots; a purchase may pin one ────

export interface QuoteRow {
  id: string;
  account_id: string;
  service: string;
  country: number;
  operator: string | null;
  price_minor: number;
  currency: string;
  expires_at: number;
  selection_hash: string;
  created_at: number;
}

export async function insertQuote(db: D1Database, quote: QuoteRow): Promise<void> {
  await db
    .prepare(
      `INSERT INTO sa_quotes (id, account_id, service, country, operator, price_minor, currency, expires_at, selection_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(quote.id, quote.account_id, quote.service, quote.country, quote.operator, quote.price_minor, quote.currency, quote.expires_at, quote.selection_hash, quote.created_at)
    .run();
}

export async function findQuote(db: D1Database, id: string): Promise<QuoteRow | null> {
  return db.prepare("SELECT * FROM sa_quotes WHERE id = ?").bind(id).first<QuoteRow>();
}

export async function appendEvent(
  db: D1Database,
  orderId: string,
  kind: string,
  detail: string | null,
  now: number,
): Promise<void> {
  try {
    await db
      .prepare("INSERT INTO sa_order_events (id, order_id, kind, detail, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(crypto.randomUUID(), orderId, kind, detail?.slice(0, 200) ?? null, now)
      .run();
  } catch (error) {
    logError({ message: "sa_event_failed", error: errorText(error) });
  }
}

/** Map a provider error to the state we persist, without ever retrying. */
export function orderStateForProviderError(error: ProviderError): OrderState {
  if (error.kind === "no_numbers" || error.kind === "insufficient_funds" || error.kind === "bad_key") return "failed";
  if (error.kind === "invalid" || error.kind === "permanent") return "failed";
  // transient/rate_limited: the provider may or may not have created a number.
  return "unknown";
}

// ── Per-account provider rate limit (03 §6): conservative 5 RPS, well below
// the documented 50 RPS account ceiling; shared by every provider call. ──────
import { consumeRateLimitWindow, isUniqueViolation } from "../../db";

export const PROVIDER_RPS_LIMIT = 5;

/** Returns the hit count in the current 1-second window for this account. */
export async function consumeProviderRate(db: D1Database, accountId: string, now: number): Promise<number> {
  return consumeRateLimitWindow(db, `sa:${accountId}`, now, 1000);
}
