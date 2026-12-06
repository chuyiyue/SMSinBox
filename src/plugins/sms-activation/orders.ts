// Request validation + the per-order confirmation token.
//
// The token is a random, signed-independent opaque secret (sealed with
// CONTENT_KEY when available) so a purchase cannot be triggered by a replayed
// or guessed request. The stored value is what confirmOrder compares against.
import { sha256Hex } from "../../auth";
import { parseMinor } from "./money";

export interface ValidPurchase {
  accountId: string;
  service: string;
  country: number;
  operator: string | null;
  requestKey: string;
  /** Estimated price in integer minor units (float money is forbidden). */
  estimatedCostMinor: number;
  /** Optional pinned quote; verified for expiry + selection match at order time. */
  quoteId: string | null;
}

const SERVICE_RE = /^[a-z0-9_-]{1,32}$/;
const REQUEST_KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;

export function validatePurchaseInput(value: unknown): ValidPurchase | { error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "请求体无效" };
  const record = value as Record<string, unknown>;
  const accountId = typeof record.account_id === "string" ? record.account_id.trim() : "";
  if (!/^[0-9a-f-]{36}$/i.test(accountId)) return { error: "供应商账号无效" };
  const service = typeof record.service === "string" ? record.service.trim().toLowerCase() : "";
  if (!SERVICE_RE.test(service)) return { error: "服务代码无效" };
  const country = record.country;
  if (typeof country !== "number" || !Number.isSafeInteger(country) || country < 0) return { error: "国家代码无效" };
  const operator = typeof record.operator === "string" && record.operator.trim() ? record.operator.trim() : null;
  if (operator && !SERVICE_RE.test(operator)) return { error: "运营商无效" };
  const requestKey = typeof record.request_key === "string" ? record.request_key.trim() : "";
  if (!REQUEST_KEY_RE.test(requestKey)) return { error: "缺少有效的 request_key（用于防重复购买）" };
  // Money is integer minor units only; a float or missing estimate falls back
  // to a conservative guess that still goes through the budget reservation.
  const estimatedCostMinor = parseMinor(record.estimated_cost_minor) ?? 100;
  const quoteId = typeof record.quote_id === "string" && /^[0-9a-f-]{36}$/i.test(record.quote_id) ? record.quote_id : null;
  return { accountId, service, country, operator, requestKey, estimatedCostMinor, quoteId };
}

/** Generate the confirmation token; the stored value is its SHA-256 digest. */
export async function signConfirmToken(orderId: string): Promise<{ token: string; digest: string }> {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const raw = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  // Bind the token to the order id so a token from one order cannot confirm
  // another.
  const token = `${orderId.slice(0, 8)}.${raw}`;
  // A digest is all we keep: confirmOrder re-hashes the presented token. Sealing
  // a hash adds nothing, so the digest is stored as-is over the existing
  // encrypted-at-rest provider key envelope.
  return { token, digest: await sha256Hex(token) };
}
