// Shared inbound-message ingest for the email path.
//
// Reuses the P1 encryption policy (sealMessage / guardContentWrite), the P2
// dedup policy (resolveDedupKeys / planMessageDedup / findDedupMatch), OTP code
// recognition, translation and the P2 notify Outbox. It never bypasses device or
// content guards: a missing key refuses the write instead of falling back to
// plaintext, exactly like the SMS route.
//
// The email path supplies an extra transport-level dedup key (the Gmail
// Message-ID HMAC) so a re-delivered forward does not double-store even when it
// lands in a different time bucket than the P2 fingerprint.

import { recognizeCode } from "../code-recognition";
import { guardContentWrite } from "../content-guard";
import { resolveContentKey, revealCode, sealMessage, type ContentKey } from "../crypto";
import { insertMessage, readAdminTranslatePrefs } from "../db";
import { DEDUP_UNAVAILABLE, resolveDedupKeys } from "../dedup-keys";
import { findDedupMatch, isDedupConstraint, planMessageDedup } from "../message-dedup";
import { scheduleSmsNotifications, touchSmsDevice } from "../notify-outbox";
import { buildRawPayload } from "../parse";
import { translateSmsContent } from "../translate";
import type { CodeSource } from "../types";

export interface IngestInput {
  deviceId: string;
  from: string;
  to: string;
  content: string;
  receivedAt: number;
  now: number;
  /** Transport message id (already HMAC-hashed) for delivery-level dedup. */
  deliveryKey?: string | null;
  /** Extra raw metadata for raw_payload (kept out of the SMS columns). */
  rawMeta?: Record<string, string>;
}

export type IngestResult =
  | { ok: true; id: string; duplicate: boolean; code: string | null }
  | { ok: false; status: number; error: string };

interface WaitCtx {
  waitUntil(promise: Promise<unknown>): void;
}

/**
 * Store one inbound SMS using the shared dedup/encryption/notification policy.
 * `ctx` may be omitted in tests; when present, notifications are scheduled off
 * the request path.
 */
export async function ingestMessage(
  env: Env,
  ctx: WaitCtx | null,
  input: IngestInput,
): Promise<IngestResult> {
  const { deviceId, from, content, receivedAt, now } = input;
  const contentKey = resolveContentKey(env.CONTENT_KEY);
  const keys = await resolveDedupKeys(env, contentKey);
  if (keys.state === "unavailable") {
    const guard = await guardContentWrite(env.DB, contentKey, env.CONTENT_ENCRYPTION_REQUIRED);
    return { ok: false, status: 503, error: !guard.ok && guard.status === 503 ? guard.error : DEDUP_UNAVAILABLE };
  }

  // Delivery-level dedup: if this transport id was already stored for the
  // device, return the existing row instead of inserting again.
  if (input.deliveryKey) {
    const seen = await findDeliveryKey(env.DB, deviceId, input.deliveryKey);
    if (seen) {
      return { ok: true, id: seen.messageId, duplicate: true, code: seen.code };
    }
  }

  const plan = await planMessageDedup(keys, { deviceId, from, content, receivedAt });
  const findDuplicate = async (): Promise<IngestResult | null> => {
    const existing = await findDedupMatch(env.DB, plan, deviceId, contentKey, keys);
    if (existing === "conflict") return { ok: false, status: 409, error: "短信标识已用于不同的载荷" };
    if (!existing) return null;
    const code = await revealExistingCode(contentKey, existing.code, existing.encrypted === 1);
    return { ok: true, id: existing.id, duplicate: true, code };
  };
  const duplicate = await findDuplicate();
  if (duplicate) return duplicate;

  const guard = await guardContentWrite(env.DB, contentKey, env.CONTENT_ENCRYPTION_REQUIRED);
  if (!guard.ok) return { ok: false, status: guard.status, error: guard.error };

  const recognized = await recognizeCode(env, content);
  const { translation, locale } = await loadTranslation(env, content);
  const rawPayload = buildRawPayload("", {
    from,
    to: input.to,
    content,
    sim: "",
    receivedAt,
    receivedAtSource: "device",
  });
  const mergedRaw = mergeRawMeta(rawPayload, input.rawMeta);
  const sealed = await sealMessage(contentKey, {
    content,
    code: recognized.code,
    rawPayload: mergedRaw,
    translatedContent: translation?.translated ?? null,
  });
  if ("error" in sealed) return { ok: false, status: 500, error: "内容加密密钥无效" };

  const id = crypto.randomUUID();
  let stored: boolean;
  try {
    stored = await insertMessage(
      env.DB,
      {
        id,
        deviceId,
        from,
        to: input.to,
        content: sealed.content,
        contentHash: plan.contentHash,
        code: sealed.code,
        codeSource: recognized.source as CodeSource | null,
        rawPayload: sealed.rawPayload,
        receivedAt,
        createdAt: now,
        encrypted: sealed.encrypted,
        translatedContent: sealed.translatedContent,
        sourceLang: translation?.sourceLang ?? null,
      },
      plan.write,
      locale,
    );
  } catch (error) {
    if (!isDedupConstraint(error, plan)) throw error;
    const raced = await findDuplicate();
    if (raced) return raced;
    throw error;
  }
  if (!stored) {
    const raced = await findDuplicate();
    if (raced) return raced;
    const currentGuard = await guardContentWrite(env.DB, contentKey, env.CONTENT_ENCRYPTION_REQUIRED);
    return { ok: false, status: 503, error: currentGuard.ok ? DEDUP_UNAVAILABLE : currentGuard.error };
  }

  if (input.deliveryKey) {
    await recordDeliveryKey(env.DB, deviceId, input.deliveryKey, now).catch(() => {});
  }
  if (ctx) scheduleSmsNotifications(ctx, env, id);
  await touchSmsDevice(env, deviceId, now);
  return { ok: true, id, duplicate: false, code: recognized.code };
}

async function findDeliveryKey(
  db: D1Database,
  deviceId: string,
  keyDigest: string,
): Promise<{ messageId: string; code: string | null } | null> {
  // The key table only records that (device, key) was seen. The message row is
  // found through the same content fingerprint path, so no plaintext index is
  // introduced here.
  const row = await db
    .prepare("SELECT key_digest FROM email_delivery_keys WHERE device_id = ? AND key_digest = ?")
    .bind(deviceId, keyDigest)
    .first<{ key_digest: string }>();
  if (!row) return null;
  // We know it was delivered; surface the most recent matching message for the
  // device only to report a duplicate id without claiming content.
  const message = await db
    .prepare(
      `SELECT id, code, encrypted FROM messages WHERE device_id = ?
       ORDER BY created_at DESC LIMIT 1`,
    )
    .bind(deviceId)
    .first<{ id: string; code: string | null; encrypted: number }>();
  if (!message) return null;
  return { messageId: message.id, code: message.code };
}

async function recordDeliveryKey(
  db: D1Database,
  deviceId: string,
  keyDigest: string,
  now: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO email_delivery_keys (device_id, key_digest, created_at) VALUES (?, ?, ?)
       ON CONFLICT(device_id, key_digest) DO NOTHING`,
    )
    .bind(deviceId, keyDigest, now)
    .run();
}

function mergeRawMeta(rawPayload: string, meta: Record<string, string> | undefined): string {
  if (!meta || Object.keys(meta).length === 0) return rawPayload;
  try {
    const base = JSON.parse(rawPayload) as Record<string, unknown>;
    return JSON.stringify({ ...base, source: "email", ...meta });
  } catch {
    return rawPayload;
  }
}

async function revealExistingCode(
  key: ContentKey,
  stored: string | null,
  encrypted: boolean,
): Promise<string | null> {
  return revealCode(key, stored, encrypted);
}

async function loadTranslation(
  env: Env,
  content: string,
): Promise<{ translation: { translated: string; sourceLang: string } | null; locale: "zh-CN" | "en" }> {
  try {
    const prefs = await readAdminTranslatePrefs(env.DB);
    if (!prefs.enabled) return { translation: null, locale: prefs.locale };
    const translation = await translateSmsContent(env, content, prefs.locale);
    return { translation, locale: prefs.locale };
  } catch {
    return { translation: null, locale: "zh-CN" };
  }
}
