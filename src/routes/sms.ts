import { readBearer, secretsEqual, sha256Hex } from "../auth";
import {
  looksLikeDeviceJwt,
  resolveDeviceJwtSecret,
  verifyDeviceToken,
} from "../device-jwt";
import {
  consumeRateLimit,
  findDeviceById,
  findDeviceByPushTokenHash,
  findDeviceByTokenHash,
  RATE_LIMIT_PER_MINUTE,
} from "../db";
import { json, MAX_BODY_BYTES, readLimitedBytes } from "../http";
import { storeIngestMessage } from "../ingest-service";
import { parseSmsPayload, validMessageId } from "../parse";
import type { DeviceRecord } from "../types";

const INGEST_PREFIX = "/api/v1/ingest/";
// Legacy secrets are "psh_" + base64url; current secrets are 32 lowercase
// hex characters (symbol-free). Both stay valid until the device rotates.
const PUSH_TOKEN_PATTERN = /^(?:psh_[A-Za-z0-9_-]+|[0-9a-f]{32})$/;

export function buildTestSms(nonce: string): string {
  return `SMSinBox 测试短信。验证码 654321。序号 ${nonce}`;
}

// Reject before hashing. The charset is either the legacy psh_ base64url
// shape or the current 32-hex shape, and the length cap matches readBearer
// so a huge path never becomes a SHA-256 input.
export function readIngestSecret(pathname: string): string | null {
  if (!pathname.startsWith(INGEST_PREFIX)) return null;
  const raw = pathname.slice(INGEST_PREFIX.length);
  if (!raw || raw.includes("/")) return null;
  let secret: string;
  try {
    secret = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (secret.length < 16 || secret.length > 256 || !PUSH_TOKEN_PATTERN.test(secret)) return null;
  return secret;
}

export async function handleSms(
  request: Request,
  env: Env,
  ctx: { waitUntil(promise: Promise<unknown>): void },
): Promise<Response> {
  const bytes = await readLimitedBytes(request, MAX_BODY_BYTES);
  if (bytes === null) return json({ ok: false, error: "请求体过大" }, 413);

  const token = readBearer(request.headers.get("authorization"));
  if (!token) return json({ ok: false, error: "缺少设备 token" }, 401);

  const now = Date.now();
  const auth = await authenticateDevice(env, token, now);
  if (auth instanceof Response) return auth;
  return storeSms(request, env, ctx, auth.device, bytes, auth.rateKey, now);
}

type DeviceAuth = { device: DeviceRecord; rateKey: string; mode: "jwt" | "legacy" };

// Two credentials coexist during the migration window:
//   - system-signed JWT (new devices; no per-device secret, no HMAC)
//   - legacy random Bearer token
// The JWT path is checked first. A device row is the source of truth, so
// deleting the device (or changing token_version/token_hash) revokes it.
async function authenticateDevice(
  env: Env,
  token: string,
  now: number,
): Promise<DeviceAuth | Response> {
  if (looksLikeDeviceJwt(token)) {
    const secret = await resolveDeviceJwtSecret(env);
    if (!secret) return json({ ok: false, error: "设备认证尚未配置，请联系管理员" }, 503);
    const verified = await verifyDeviceToken(token, secret, now);
    if (!verified.ok) return json({ ok: false, error: verified.error }, 401);
    const device = await findDeviceById(env.DB, verified.claims.sub);
    if (!device || device.token_version !== verified.claims.ver) {
      return json({ ok: false, error: "设备 token 无效" }, 401);
    }
    const tokenHash = await sha256Hex(verified.claims.jti);
    if (!(await secretsEqual(tokenHash, device.token_hash))) {
      return json({ ok: false, error: "设备 token 已撤销" }, 401);
    }
    // Rate limits use the stored credential hash, the same value deleteDevice
    // clears, so a deleted device cannot leave a live window behind. A fresh
    // jti (token rotation) naturally starts a fresh window.
    return { device, rateKey: tokenHash, mode: "jwt" };
  }

  const tokenHash = await sha256Hex(token);
  const device = await findDeviceByTokenHash(env.DB, tokenHash);
  if (!device) return json({ ok: false, error: "设备 token 无效" }, 401);
  return { device, rateKey: tokenHash, mode: "legacy" };
}

export async function handleIngest(
  request: Request,
  env: Env,
  ctx: { waitUntil(promise: Promise<unknown>): void },
): Promise<Response> {
  const bytes = await readLimitedBytes(request, MAX_BODY_BYTES);
  if (bytes === null) return json({ ok: false, error: "请求体过大" }, 413);

  // The path is the only credential. Authorization is ignored so a foreign
  // Bearer cannot choose a different device.
  const secret = readIngestSecret(new URL(request.url).pathname);
  if (!secret) return json({ ok: false, error: "推送链接无效" }, 401);
  const tokenHash = await sha256Hex(secret);
  const device = await findDeviceByPushTokenHash(env.DB, tokenHash);
  if (!device) return json({ ok: false, error: "推送链接无效" }, 401);
  if (device.push_revoked_at != null) return json({ ok: false, error: "推送链接已撤销" }, 401);

  return storeSms(request, env, ctx, device, bytes, tokenHash, Date.now());
}

async function storeSms(
  request: Request,
  env: Env,
  ctx: { waitUntil(promise: Promise<unknown>): void },
  device: DeviceRecord,
  bytes: Uint8Array,
  rateKey: string,
  now: number,
): Promise<Response> {
  const hits = await consumeRateLimit(env.DB, rateKey, now);
  if (hits > RATE_LIMIT_PER_MINUTE) {
    return json({ ok: false, error: "请求过于频繁" }, 429, { "retry-after": "60" });
  }

  const bodyText = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(bytes);
  const parsed = parseSmsPayload(request.headers.get("content-type"), bodyText, now);
  if (!parsed.ok) return json({ ok: false, error: parsed.error }, 400);
  const headerId = request.headers.get("idempotency-key");
  if (headerId !== null && (!validMessageId(headerId) ||
      (parsed.messageId !== undefined && parsed.messageId !== headerId))) {
    return json({ ok: false, error: "短信标识无效或不一致" }, 400);
  }
  const result = await storeIngestMessage(env, ctx, {
    device,
    bodyText,
    sms: parsed.sms,
    clientId: headerId ?? parsed.messageId,
    clientIdPolicy: "enforce",
    clientTimestamp: parsed.clientTimestamp ?? null,
    source: { source_type: "device", source_ref: device.id, source_external_id: null },
  });
  if (!result.ok) return json({ ok: false, error: result.error }, result.status);
  return json({ ok: true, id: result.id, code: result.code, ...(result.duplicate ? { duplicate: true } : {}) });
}
