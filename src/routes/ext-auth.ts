// Shared authentication and authorization for external API (REST + MCP).
// Both endpoints use Bearer tokens with the same permission/scope logic.

import { readBearer, sha256Hex } from "../auth";
import {
  API_TOKEN_LAST_USED_UPDATE_INTERVAL_MS,
  consumeRateLimit,
  findApiTokenByHash,
  touchApiTokenLastUsed,
} from "../db";
import { json } from "../http";
import { logError } from "../log";
import type { ApiTokenRecord, ApiTokenView } from "../types";

export type ExtPermission =
  | "messages:read"
  | "otp:read"
  | "devices:read"
  | "devices:status"
  | "devices:create"
  | "devices:push"
  | "sa:balance"
  | "sa:catalog"
  | "gv:admin";

export const EXT_PERMISSIONS: ExtPermission[] = [
  "messages:read",
  "otp:read",
  "devices:read",
  "devices:status",
  "devices:create",
  "devices:push",
  "sa:balance",
  "sa:catalog",
  "gv:admin",
];

export interface AuthedToken {
  id: string;
  user_id: string;
  name: string;
  token_hash: string;
  permissions: ExtPermission[];
  // device_scope: empty array means ALL devices are authorized
  device_scope: string[];
  expires_at: number | null;
}

/** Rate limit for external API tokens: 120 requests per minute per token. */
export const EXT_RATE_LIMIT = 120;

/**
 * A13: every MCP request now passes a rate limit. Ping and id-less
 * notifications share this wider but still finite per-token bucket, so a
 * keep-alive ping storm cannot run unbounded; id-carrying calls (tool
 * execution, initialize, ...) keep the regular EXT_RATE_LIMIT bucket.
 */
export const EXT_LIGHT_RATE_LIMIT = 600;

/** Minimum interval between last_used_at writes for an external API token. */
export const EXT_LAST_USED_UPDATE_INTERVAL_MS = API_TOKEN_LAST_USED_UPDATE_INTERVAL_MS;

/**
 * Threshold for determining whether a device is considered "online".
 * A device is "online" if its last_seen_at timestamp is within the last 15 minutes (900,000 ms).
 * If last_seen_at is set but older than 15 minutes, it is "offline".
 * If last_seen_at is null, it is "unseen".
 */
export const DEVICE_ONLINE_THRESHOLD_MS = 15 * 60 * 1000;

export type DeviceStatus = "online" | "offline" | "unseen";

export function deriveDeviceStatus(lastSeenAt: number | null, now = Date.now()): DeviceStatus {
  if (lastSeenAt == null) return "unseen";
  return now - lastSeenAt < DEVICE_ONLINE_THRESHOLD_MS ? "online" : "offline";
}

/**
 * Authenticate an incoming request using Bearer token.
 * Returns AuthedToken on success, or a Response (error) on failure.
 * Rate-limits by default (120/min per token) and updates last_used_at on
 * success. A13: `light` selects the wider ping/notification bucket
 * (EXT_LIGHT_RATE_LIMIT/min); there is no longer a way to skip limiting.
 */
export async function requireExtToken(
  request: Request,
  env: Env,
  { light = false }: { light?: boolean } = {},
): Promise<AuthedToken | Response> {
  const authHeader = request.headers.get("Authorization");
  const plaintext = readBearer(authHeader);
  if (!plaintext) {
    return extError(401, "UNAUTHENTICATED", "Bearer token required");
  }

  const tokenHash = await sha256Hex(plaintext);
  const record = await findApiTokenByHash(env.DB, tokenHash);

  if (!record) {
    return extError(401, "TOKEN_INVALID", "Token not found");
  }
  if (record.revoked_at != null) {
    return extError(401, "TOKEN_REVOKED", "Token has been revoked");
  }
  if (record.disabled_at != null) {
    return extError(401, "TOKEN_DISABLED", "Token is disabled");
  }
  if (record.expires_at != null && record.expires_at < Date.now()) {
    return extError(401, "TOKEN_EXPIRED", "Token has expired");
  }

  // SEC-01: the stored authorization scope must parse strictly before any
  // capability is granted. A damaged record (invalid JSON, non-array,
  // non-string or blank element) must never silently degrade to an empty
  // scope (= all devices). Parse before rate limiting and before touching
  // last_used_at so a rejected token leaves no trace of use.
  const permissionsParsed = parseStrictStringArray(record.permissions);
  if (permissionsParsed == null) {
    logError({ message: "ext_token_scope_invalid", token_id: record.id, field: "permissions" });
    return extError(403, "TOKEN_SCOPE_INVALID", "Token authorization scope is invalid");
  }
  const deviceScopeParsed = parseStrictStringArray(record.device_scope);
  if (deviceScopeParsed == null) {
    logError({ message: "ext_token_scope_invalid", token_id: record.id, field: "device_scope" });
    return extError(403, "TOKEN_SCOPE_INVALID", "Token authorization scope is invalid");
  }
  // Unknown permissions are never granted; only the current enum counts.
  // An empty permissions array is legitimate and grants no capability.
  const permissions = permissionsParsed.filter((p): p is ExtPermission =>
    (EXT_PERMISSIONS as readonly string[]).includes(p),
  );

  // Rate limit by token hash, prefixed with "ext:" to avoid collisions with
  // device tokens. A13: every request is limited; light traffic (MCP ping and
  // notifications) draws from a separate, wider bucket instead of none.
  const rateLimitKey = light ? `ext-light:${tokenHash}` : `ext:${tokenHash}`;
  const limit = light ? EXT_LIGHT_RATE_LIMIT : EXT_RATE_LIMIT;
  const count = await consumeRateLimit(env.DB, rateLimitKey, Date.now());
  if (count > limit) {
    return extError(429, "RATE_LIMITED", "Too many requests, please slow down");
  }

  // Refresh last_used_at at most once per interval to avoid a DB write on
  // every request in an external API or MCP session.
  const now = Date.now();
  if (record.last_used_at == null || now - record.last_used_at > EXT_LAST_USED_UPDATE_INTERVAL_MS) {
    await touchApiTokenLastUsed(env.DB, record.id, now);
  }

  return {
    id: record.id,
    user_id: record.user_id,
    name: record.name,
    token_hash: tokenHash,
    permissions,
    device_scope: deviceScopeParsed,
    expires_at: record.expires_at,
  };
}

export function hasPermission(token: AuthedToken, perm: ExtPermission): boolean {
  return token.permissions.includes(perm);
}

/**
 * Returns true if the token authorizes access to the given device.
 * Empty scope means all devices are allowed.
 */
export function deviceInScope(token: AuthedToken, deviceId: string): boolean {
  if (token.device_scope.length === 0) return true;
  return token.device_scope.includes(deviceId);
}

export function extError(status: number, code: string, message: string): Response {
  return json({ ok: false, error: { code, message } }, status);
}

export function extOk(data: unknown): Response {
  return json({ ok: true, data });
}

export function extOkPaged(data: unknown[], page: { limit: number; offset: number; total: number }): Response {
  return json({ ok: true, data, page });
}

/**
 * Strict parser for authorization scope, used only for authentication.
 * Returns null for invalid JSON, non-arrays, or any non-string / blank
 * element; a legitimate empty array returns [] (all devices for
 * device_scope, no capability for permissions). Never silently coerces a
 * damaged record into a wider authorization.
 */
export function parseStrictStringArray(value: string): string[] | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return null;
    if (!parsed.every((v) => typeof v === "string" && v.trim().length > 0)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function tokenRecordToView(row: ApiTokenRecord, now = Date.now()): ApiTokenView {
  // Display only: a damaged record is flagged instead of being shown as
  // "all devices". Auth never uses this path (see requireExtToken).
  const permissionsParsed = parseStrictStringArray(row.permissions);
  const deviceScopeParsed = parseStrictStringArray(row.device_scope);
  const permissions = (permissionsParsed ?? []).filter((p) =>
    (EXT_PERMISSIONS as readonly string[]).includes(p),
  );
  const device_scope = deviceScopeParsed ?? [];
  let status: ApiTokenView["status"] = "active";
  if (row.revoked_at != null) {
    status = "revoked";
  } else if (row.disabled_at != null) {
    status = "disabled";
  } else if (row.expires_at != null && row.expires_at < now) {
    status = "expired";
  }
  return {
    id: row.id,
    name: row.name,
    token_prefix: row.token_prefix,
    token: null,
    permissions,
    device_scope,
    expires_at: row.expires_at,
    disabled_at: row.disabled_at,
    revoked_at: row.revoked_at,
    created_at: row.created_at,
    last_used_at: row.last_used_at,
    status,
    ...(permissionsParsed == null ? { permissions_invalid: true } : {}),
    ...(deviceScopeParsed == null ? { device_scope_invalid: true } : {}),
  };
}
