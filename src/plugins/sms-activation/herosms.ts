// HeroSMS provider adapter (buyer / account API).
//
// VERIFIED (2026-12-05) against the live endpoint and the official partner
// protocol docs + the maintained SMS-Activate-compatible reference client:
//   - transport: HTTP GET, query params, base https://hero-sms.com/stubs/handler_api.php
//   - auth: `api_key` query param. Missing -> UNPROCESSABLE_ENTITY; bad -> BAD_KEY
//   - actions: getBalance, getNumberV2 / getNumber, getStatusV2 / getStatus,
//     setStatus(id,status: 1|3|6|8), getActiveActivations, getHistory,
//     getAllSms, finishActivation, cancelActivation, getServicesList,
//     getCountries, getOperators, getPrices, serviceCountRent, getRentNumber
//
// NOT VERIFIED, therefore NOT enabled here:
//   - any buyer-side inbound webhook. The public buyer docs are JS-rendered and
//     document no signature scheme for an inbound push, so the plugin polls.
//
// The provider URL is a fixed allowlist; a user can never inject an arbitrary
// proxy. The buyer API and the partner/protocol API are kept strictly apart:
// this file speaks only to the buyer handler_api.php endpoint.
import { toMinorUnits } from "./money";
import { readBodyCapped } from "../../stream-read";

const BUYER_BASE = "https://hero-sms.com/stubs/handler_api.php";

/** Response-body cap: truncation semantics stay at the 16 KiB level (A06). */
export const HERO_SMS_MAX_BODY_BYTES = 16 * 1024;
/** Retry-After hints are honored only up to this bound (A04 outbound discipline). */
export const HERO_RETRY_AFTER_CAP_MS = 5 * 60 * 1000;
/** Per-request wall clock, covering response headers AND the body read. */
export const HERO_SMS_TIMEOUT_MS = 15_000;

/** Anything else is refused before a fetch is built. */
export const PROVIDER_ORIGIN_ALLOWLIST: readonly string[] = ["https://hero-sms.com"];

export type HeroSmsAction =
  | "getBalance"
  | "getNumberV2"
  | "getStatusV2"
  | "getStatus"
  | "setStatus"
  | "getActiveActivations"
  | "getHistory"
  | "getAllSms"
  | "cancelActivation"
  | "finishActivation"
  | "getServicesList"
  | "getCountries"
  | "getOperators"
  | "getPrices";

export class ProviderError extends Error {
  constructor(
    public readonly kind:
      | "bad_key"
      | "no_numbers"
      | "insufficient_funds"
      | "rate_limited"
      | "transient"
      | "permanent"
      | "invalid",
    message: string,
  ) {
    super(message);
  }
}

export interface ProviderResponse {
  status: number;
  text: string;
  json: unknown;
  /** Bounded Retry-After hint (ms, already capped); null when absent/unusable. */
  retryAfterMs?: number | null;
}

/**
 * A single GET with a hard timeout and an optional propagated cancel signal
 * (A04: cron / order-loop / HTTP share one signal, so a scheduler timeout or
 * an aborted request cancels the in-flight provider call, not just the race).
 * The timeout covers headers AND the body; the body is read through the shared
 * capped reader and the timer is cleared only when the read has finished.
 * Callers add retry policy; there is never an un-backed-off retry here.
 */
export async function heroSmsGet(
  apiKey: string,
  action: HeroSmsAction,
  params: Record<string, string | number | undefined>,
  signal?: AbortSignal,
): Promise<ProviderResponse> {
  const url = new URL(BUYER_BASE);
  if (!PROVIDER_ORIGIN_ALLOWLIST.includes(url.origin)) throw new ProviderError("invalid", "provider origin not allowed");
  url.searchParams.set("api_key", apiKey);
  url.searchParams.set("action", action);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    url.searchParams.set(key, String(value));
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HERO_SMS_TIMEOUT_MS);
  const onExternalAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  let response: Response;
  try {
    response = await fetch(url.toString(), {
      method: "GET",
      headers: { accept: "application/json", "user-agent": "SMSinBox/plugin-sms-activation" },
      // B01: never follow a redirect. `manual` lets us refuse every 3xx
      // explicitly and cancel the response body instead of leaking the
      // request (and possibly the api_key query param) to another origin.
      redirect: "manual",
      signal: controller.signal,
    });
  } catch {
    // The fetch-error path must release the timeout timer too, not only the
    // external abort listener.
    clearTimeout(timer);
    throw new ProviderError("transient", "provider network error");
  } finally {
    if (signal) signal.removeEventListener("abort", onExternalAbort);
  }
  if (response.redirected || (response.status >= 300 && response.status < 400)) {
    void response.body?.cancel().catch(() => undefined);
    clearTimeout(timer);
    throw new ProviderError("invalid", "provider redirect refused");
  }
  // The timer stays armed until the capped body read has finished: a slow
  // response body is part of the request budget, not just the headers.
  let body: { text: string; truncated: boolean };
  try {
    body = await readBodyCapped(response, HERO_SMS_MAX_BODY_BYTES, controller.signal);
  } catch {
    throw new ProviderError("transient", "provider response read error");
  } finally {
    clearTimeout(timer);
  }
  const text = body.text;
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, text, json, retryAfterMs: boundedRetryAfterMs(response) };
}

/** Parse Retry-After (delta-seconds or HTTP-date) into a capped millisecond hint. */
function boundedRetryAfterMs(response: Response): number | null {
  const raw = response.headers.get("retry-after")?.trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return Math.min(Number(raw) * 1000, HERO_RETRY_AFTER_CAP_MS);
  const asDate = Date.parse(raw);
  if (Number.isFinite(asDate)) return Math.min(Math.max(0, asDate - Date.now()), HERO_RETRY_AFTER_CAP_MS);
  return null;
}

/**
 * Interpret the provider's error envelope. HeroSMS answers HTTP 200 with a JSON
 * error body like {"title":"BAD_KEY","details":"Unauthorized"}.
 */
export function classifyProviderError(res: ProviderResponse): ProviderError | null {
  const body = res.json as Record<string, unknown> | null;
  const title = typeof body?.title === "string" ? body.title : "";
  if (title === "BAD_KEY") return new ProviderError("bad_key", "api key rejected");
  if (title === "NO_NUMBERS" || /NO_NUMBERS/.test(res.text)) return new ProviderError("no_numbers", "no numbers available");
  if (/NO_BALANCE|INSUFFICIENT/i.test(title) || /NO_BALANCE/.test(res.text)) {
    return new ProviderError("insufficient_funds", "insufficient balance");
  }
  if (res.status === 429) return new ProviderError("rate_limited", "rate limited");
  if (res.status >= 500) return new ProviderError("transient", "provider unavailable");
  if (res.status >= 400) return new ProviderError("permanent", `provider status ${res.status}`);
  if (title === "UNPROCESSABLE_ENTITY") return new ProviderError("invalid", "provider rejected the request");
  return null;
}

function isListPayload(json: unknown): boolean {
  if (Array.isArray(json)) return true;
  return Boolean(json && typeof json === "object" && Array.isArray((json as Record<string, unknown>).data));
}

/**
 * B01: per-action success-contract check. classifyProviderError only recognizes
 * documented error envelopes; this validates that a 2xx answer actually has the
 * shape the action promises, so callers update orders / clear failure counters
 * only after the contract holds (never on a redirected or garbage body).
 * Returns null when the response satisfies the action's success contract.
 */
export function assertProviderContract(action: HeroSmsAction, res: ProviderResponse): ProviderError | null {
  if (res.status < 200 || res.status >= 300) return new ProviderError("permanent", `provider status ${res.status}`);
  const text = res.text.trim();
  switch (action) {
    case "getBalance":
      return parseBalance(res.text) === null ? new ProviderError("invalid", "unrecognized balance body") : null;
    case "getNumberV2":
      return parseActivation(res.json) === null ? new ProviderError("invalid", "unrecognized activation body") : null;
    case "getStatusV2":
    case "getStatus":
      return text.length === 0 ? new ProviderError("invalid", "empty status body") : null;
    case "setStatus":
      return /^ACCESS_/i.test(text) || (res.json !== null && typeof res.json === "object" && !Array.isArray(res.json) && !("title" in (res.json as Record<string, unknown>)))
        ? null
        : new ProviderError("invalid", "unrecognized setStatus body");
    case "getActiveActivations":
    case "getHistory":
    case "getAllSms":
      return isListPayload(res.json) ? null : new ProviderError("invalid", "unrecognized list body");
    default:
      // Catalog reads (services/countries/operators/prices): any non-empty
      // JSON object or text body is acceptable; an empty 200 is not.
      return res.json !== null || text.length > 0 ? null : new ProviderError("invalid", "empty catalog body");
  }
}

/**
 * Capability matrix (03 §2). Everything not positively verified against the
 * buyer documentation + a real account stays FALSE; the UI renders actions
 * from this list and must not promise an unverified capability.
 */
export interface ProviderCapabilities {
  supportsWebhook: boolean;
  supportsPurchaseIdempotency: boolean;
  supportsOrderHistory: boolean;
  supportsPriceCap: boolean;
  supportsMultipleSms: boolean;
  supportsCancel: boolean;
  supportsComplete: boolean;
}

export function providerCapabilities(): ProviderCapabilities {
  return {
    // No signed/authenticated buyer webhook exists in the verifiable docs.
    supportsWebhook: false,
    // The provider does not echo a client idempotency key; we keep a local
    // request_key instead, so provider-side idempotency stays unverified.
    supportsPurchaseIdempotency: false,
    // getActiveActivations / getHistory are documented buyer actions and are
    // used for reconciliation of `unknown` purchases.
    supportsOrderHistory: true,
    // maxPrice exists as a parameter but its enforcement is unverified.
    supportsPriceCap: false,
    supportsMultipleSms: false,
    // setStatus 8 (cancel) / 6 (complete) are documented.
    supportsCancel: true,
    supportsComplete: true,
  };
}

/** Parse the legacy text balance `ACCESS_BALANCE:12.34` into minor units. */
export function parseBalance(text: string): number | null {
  const match = /ACCESS_BALANCE[:\s]*([0-9]+(?:\.[0-9]+)?)/i.exec(text);
  if (!match) return null;
  return toMinorUnits(match[1]);
}

export interface ActivationBought {
  activationId: string;
  phoneNumber: string;
  /** Integer minor units (converted once at this boundary); null if absent. */
  costMinor: number | null;
  currency: string | null;
  countryCode: number | null;
}

export const NUMERIC_ID_RE = /^\d{1,20}$/;

/**
 * Normalize the getNumberV2 object. Field names are camelCase; unknown extras
 * are ignored. Returns null when the shape is not an activation (which the
 * caller treats as an UNKNOWN purchase outcome — it must never blindly retry).
 */
export function parseActivation(json: unknown): ActivationBought | null {
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  const record = json as Record<string, unknown>;
  const id = record.activationId ?? record.id;
  const phone = record.phoneNumber ?? record.phone ?? record.number;
  if (id === undefined || typeof phone !== "string" || !phone.trim()) return null;
  const activationId = String(id);
  if (!NUMERIC_ID_RE.test(activationId)) return null;
  const currency = record.currency;
  return {
    activationId,
    phoneNumber: phone.trim(),
    costMinor: toMinorUnits(record.activationCost ?? record.cost),
    currency: typeof currency === "string" && /^[A-Za-z]{3}$/.test(currency) ? currency.toUpperCase() : (typeof currency === "number" ? String(currency) : null),
    countryCode: numberOrNull(record.countryCode ?? record.country),
  };
}

function numberOrNull(value: unknown): number | null {
  const number = typeof value === "string" ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) ? number : null;
}

export interface StatusSnapshot {
  /** raw provider status token, e.g. STATUS_WAIT_CODE, STATUS_OK:<code> */
  raw: string;
  code: string | null;
  text: string | null;
  isFinal: boolean;
  isCanceled: boolean;
}

/**
 * Parse getStatusV2 (JSON) OR the legacy getStatus text (`STATUS_WAIT_CODE`,
 * `STATUS_OK:1234`, `STATUS_CANCEL`) into one snapshot so the poller has one
 * code path. Unknown shapes are treated as "still waiting" (never final).
 */
export function parseStatus(json: unknown, text: string): StatusSnapshot {
  if (json && typeof json === "object" && !Array.isArray(json)) {
    const record = json as Record<string, unknown>;
    const sms = record.sms as Record<string, unknown> | undefined;
    const call = record.call as Record<string, unknown> | undefined;
    const code = typeof sms?.code === "string" ? sms.code : typeof call?.code === "string" ? call.code : null;
    const body = typeof sms?.text === "string" ? sms.text : typeof call?.text === "string" ? call.text : null;
    if (code || body) {
      return { raw: "V2", code, text: body, isFinal: false, isCanceled: false };
    }
    return { raw: "V2_EMPTY", code: null, text: null, isFinal: false, isCanceled: false };
  }
  const trimmed = text.trim();
  if (trimmed.startsWith("STATUS_OK:")) {
    const code = trimmed.slice("STATUS_OK:".length).trim();
    return { raw: trimmed, code: code || null, text: null, isFinal: true, isCanceled: false };
  }
  if (trimmed === "STATUS_CANCEL") return { raw: trimmed, code: null, text: null, isFinal: true, isCanceled: true };
  if (trimmed.startsWith("STATUS_WAIT")) return { raw: trimmed, code: null, text: null, isFinal: false, isCanceled: false };
  // `ACCESS_*`, error text, etc. are not a status transition.
  return { raw: trimmed.slice(0, 40), code: null, text: null, isFinal: false, isCanceled: false };
}

/**
 * A09: settlement event details are internal enum tokens only. The provider's
 * raw status (e.g. `STATUS_OK:<code>`) can carry the one-time password and
 * must never be persisted in sa_order_events.detail.
 */
export function settlementEventDetail(snapshot: StatusSnapshot, deadlineReached: boolean): string {
  if (snapshot.isCanceled) return "status_cancel";
  if (snapshot.code) return "status_ok";
  if (deadlineReached) return "settle_deadline";
  return "status_other";
}

/** setStatus is the only completion/cancel writer; values are fixed by API. */
export const SET_STATUS = { SMS_SENT: 1, REQUEST_CODE: 3, COMPLETE: 6, CANCEL: 8 } as const;

export function statusParamName(value: number): string | null {
  for (const [name, code] of Object.entries(SET_STATUS)) if (code === value) return name;
  return null;
}
