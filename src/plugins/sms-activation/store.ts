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
  budget_limit: number | null;
  budget_spent: number;
  currency: string;
  enabled: number;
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
  phone_number: string | null;
  provider_activation_id: string | null;
  status: string;
  state: OrderState;
  cost: number | null;
  currency: string | null;
  request_key: string;
  confirm_token: string | null;
  confirmed_at: number | null;
  sms_code: string | null;
  sms_text: string | null;
  last_synced_at: number | null;
  settle_after: number | null;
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
    budgetLimit: number | null;
    currency: string;
    now: number;
  },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO sa_accounts (id, provider, label, key_stored, budget_limit, budget_spent, currency, enabled, created_at, updated_at)
       VALUES (?, 'herosms', ?, ?, ?, 0, ?, 0, ?, ?)`,
    )
    .bind(account.id, account.label, account.keyStored, account.budgetLimit, account.currency, account.now, account.now)
    .run();
}

export async function updateAccount(
  db: D1Database,
  id: string,
  patch: { enabled?: boolean; keyStored?: string; budgetLimit?: number | null },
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
  if (patch.budgetLimit !== undefined) {
    sets.unshift("budget_limit = ?");
    binds.unshift(patch.budgetLimit);
  }
  const result = await db.prepare(`UPDATE sa_accounts SET ${sets.join(", ")} WHERE id = ?`).bind(...binds, id).run();
  return Boolean(result.meta.changes);
}

/** Reserve budget BEFORE calling the provider; returns false if over limit. */
export async function reserveBudget(
  db: D1Database,
  accountId: string,
  expectedCost: number,
  now: number,
): Promise<boolean> {
  // Conditional update: only reserve when the reservation keeps us within the
  // limit (NULL limit = no budget).
  const result = await db
    .prepare(
      `UPDATE sa_accounts SET budget_spent = budget_spent + ?, updated_at = ?
       WHERE id = ? AND (budget_limit IS NULL OR budget_spent + ? <= budget_limit)`,
    )
    .bind(expectedCost, now, accountId, expectedCost)
    .run();
  return Boolean(result.meta.changes);
}

export async function releaseBudget(db: D1Database, accountId: string, amount: number, now: number): Promise<void> {
  await db
    .prepare("UPDATE sa_accounts SET budget_spent = MAX(budget_spent - ?, 0), updated_at = ? WHERE id = ?")
    .bind(amount, now, accountId)
    .run();
}

export async function findOrderByRequestKey(db: D1Database, requestKey: string): Promise<OrderRow | null> {
  return db.prepare("SELECT * FROM sa_orders WHERE request_key = ?").bind(requestKey).first<OrderRow>();
}

export async function findOrder(db: D1Database, id: string): Promise<OrderRow | null> {
  return db.prepare("SELECT * FROM sa_orders WHERE id = ?").bind(id).first<OrderRow>();
}

/** Open orders that the poller should still settle. */
export async function listOpenOrders(db: D1Database, now: number, limit = 20): Promise<OrderRow[]> {
  const result = await db
    .prepare(
      `SELECT * FROM sa_orders
       WHERE state IN ('pending', 'purchased', 'unknown')
         AND (settle_after IS NULL OR settle_after <= ?)
       ORDER BY created_at ASC LIMIT ?`,
    )
    .bind(now, limit)
    .all<OrderRow>();
  return result.results;
}

export async function countOpenOrders(db: D1Database): Promise<{ open: number; unknown: number; pendingSettle: number }> {
  const row = await db
    .prepare(
      `SELECT
         SUM(state IN ('pending','purchased','unknown')) AS open,
         SUM(state = 'unknown') AS unknown,
         SUM(state IN ('pending','purchased')) AS pending_settle
       FROM sa_orders`,
    )
    .first<{ open: number | null; unknown: number | null; pending_settle: number | null }>();
  return {
    open: Number(row?.open ?? 0),
    unknown: Number(row?.unknown ?? 0),
    pendingSettle: Number(row?.pending_settle ?? 0),
  };
}

export interface InsertOrderInput {
  id: string;
  accountId: string;
  service: string;
  country: number;
  operator: string | null;
  requestKey: string;
  confirmToken: string;
  cost: number;
  now: number;
}

/** Create the pending order + its confirmation token atomically. */
export async function insertPendingOrder(db: D1Database, input: InsertOrderInput): Promise<OrderRow | null> {
  try {
    await db
      .prepare(
        `INSERT INTO sa_orders
         (id, account_id, provider, service, country, operator, phone_number, provider_activation_id, status,
          state, cost, currency, request_key, confirm_token, confirmed_at, sms_code, sms_text, last_synced_at,
          settle_after, created_at, updated_at)
         VALUES (?, ?, 'herosms', ?, ?, ?, NULL, NULL, 'pending', 'pending', ?, NULL, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
      )
      .bind(
        input.id,
        input.accountId,
        input.service,
        input.country,
        input.operator,
        input.cost,
        input.requestKey,
        input.confirmToken,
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
    phoneNumber?: string | null;
    cost?: number | null;
    currency?: string | null;
    smsText?: string | null;
    now: number;
  },
): Promise<void> {
  await db
    .prepare(
      `UPDATE sa_orders SET
         state = ?, provider_activation_id = COALESCE(?, provider_activation_id),
         phone_number = COALESCE(?, phone_number), cost = COALESCE(?, cost), currency = COALESCE(?, currency),
         sms_text = COALESCE(?, sms_text), updated_at = ?
       WHERE id = ?`,
    )
    .bind(
      outcome.state,
      outcome.providerActivationId ?? null,
      outcome.phoneNumber ?? null,
      outcome.cost ?? null,
      outcome.currency ?? null,
      outcome.smsText ?? null,
      outcome.now,
      id,
    )
    .run();
}

export async function recordSync(
  db: D1Database,
  id: string,
  update: { smsCode?: string | null; smsText?: string | null; now: number },
): Promise<void> {
  await db
    .prepare(
      "UPDATE sa_orders SET sms_code = COALESCE(?, sms_code), sms_text = COALESCE(?, sms_text), last_synced_at = ?, updated_at = ? WHERE id = ?",
    )
    .bind(update.smsCode ?? null, update.smsText ?? null, update.now, update.now, id)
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

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && error.message.includes("UNIQUE constraint failed");
}
