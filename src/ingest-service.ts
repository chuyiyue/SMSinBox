// The one SMS write path. Both the device ingest routes and the plugin SDK
// (email intake) call this, so encryption guards, dedup, translation, outbox
// and device presence can never drift into a second, weaker implementation.
import { guardContentWrite } from "./content-guard";
import { resolveContentKey, revealCode, sealMessage } from "./crypto";
import { DEDUP_UNAVAILABLE, IDEMPOTENCY_UNAVAILABLE, resolveDedupKeys } from "./dedup-keys";
import { findMessageBySourceExternalId, insertMessage, readAdminTranslatePrefs } from "./db";
import { findDedupMatch, isDedupConstraint, planMessageDedup } from "./message-dedup";
import { recognizeCode } from "./code-recognition";
import { logError, logInfo } from "./log";
import { scheduleSmsNotifications, touchSmsDevice } from "./notify-outbox";
import { buildRawPayload } from "./parse";
import { translateSmsContent } from "./translate";
import type { DeviceRecord, MessageSource, SmsInput } from "./types";

export interface IngestStoreInput {
  device: DeviceRecord;
  /** Raw request body kept in raw_payload (already size-limited by the caller). */
  bodyText: string;
  sms: SmsInput;
  /** Stable client-supplied message id, when one is available and verified. */
  clientId?: string;
  /**
   * What to do when a client id is supplied but the deployment is still on
   * legacy (unkeyed) dedup: the device ingest route refuses idempotent writes
   * there (it promised the client one), whereas an email transport id is best
   * effort and may fall back to content dedup.
   */
  clientIdPolicy?: "enforce" | "best-effort";
  /** Raw client timestamp for the idempotent fingerprint, when the client sent one. */
  clientTimestamp?: number | string | null;
  /** Opt out of translation for paths where a second AI call is unwelcome. */
  translate?: boolean;
  /**
   * Unified-inbox source triple (GV §15 / SA §11). Device ingest passes
   * { sourceType: "device" }; plugins pass their own type + ref + external id.
   */
  source?: MessageSource;
  /**
   * A code supplied by the source itself (e.g. the SMS-activation provider).
   * It wins over AI/regex recognition and is stored with code_source "provider".
   */
  providerCode?: string | null;
  /**
   * Google Voice intake metadata (receive-first): the source verdict and the
   * display-layer filter verdict. `filterState: "hidden"` keeps the message
   * out of notifications and AI processing; it stays stored and the admin
   * can release it.
   */
  gv?: {
    filterState: "hidden" | null;
    filterReason: string | null;
    sourceState: string;
    /**
     * A02 (audit 2026-12-12): false pauses push/OTP-AI/translation for this
     * message while the mail itself is still stored and visible
     * (receive-first). Set by the GV email plugin when the source is not a
     * trusted bound forwarder or the filter config could not be read.
     */
    automation?: boolean;
  };
  /**
   * False restricts code recognition to the local regex (no Workers AI call);
   * used for display-filtered messages.
   */
  recognize?: boolean;
}

export type IngestStoreResult =
  | { ok: true; id: string; code: string | null; duplicate?: true; conflict?: true }
  | { ok: false; status: number; error: string };

/**
 * A02 (audit 2026-12-12): whether a stored message may enter the automation
 * pipeline (notification outbox, Workers-AI recognition/translation).
 * Non-GV sources (device ingest passes no gv metadata) are always allowed; a
 * GV message is automated only when it is not display-hidden, the email
 * plugin did not pause automation (fail-closed on config read failure), and
 * its source verdict is "trusted".
 */
function gvAutomationAllowed(gv: IngestStoreInput["gv"] | undefined): boolean {
  if (!gv) return true;
  if (gv.filterState === "hidden") return false;
  if (gv.automation === false) return false;
  return gv.sourceState === "trusted";
}

export async function storeIngestMessage(
  env: Env,
  ctx: { waitUntil(promise: Promise<unknown>): void },
  input: IngestStoreInput,
): Promise<IngestStoreResult> {
  const { device, sms } = input;
  const contentKey = resolveContentKey(env.CONTENT_KEY);
  const keys = await resolveDedupKeys(env, contentKey);
  if (keys.state === "unavailable") {
    const guard = await guardContentWrite(env.DB, contentKey, env.CONTENT_ENCRYPTION_REQUIRED);
    return { ok: false, status: 503, error: !guard.ok && guard.status === 503 ? guard.error : DEDUP_UNAVAILABLE };
  }
  // A client id needs the protected key version; the device route refuses the
  // write when it promised idempotency, the email bridge falls back to content
  // dedup rather than rejecting a genuine message.
  if (input.clientId !== undefined && keys.state === "legacy" && input.clientIdPolicy === "enforce") {
    return { ok: false, status: 503, error: IDEMPOTENCY_UNAVAILABLE };
  }
  const clientId = input.clientId !== undefined && keys.state === "protected" ? input.clientId : undefined;
  const plan = await planMessageDedup(
    keys,
    { ...sms, deviceId: device.id },
    clientId === undefined
      ? undefined
      : { id: clientId, to: sms.to, sim: sms.sim, timestamp: input.clientTimestamp ?? null },
  );
  const now = Date.now();
  const duplicate = await duplicateResult(env, device.id, await findDedupMatch(env.DB, plan, device.id, contentKey, keys), now, contentKey);
  if (duplicate) return duplicate;

  const guard = await guardContentWrite(env.DB, contentKey, env.CONTENT_ENCRYPTION_REQUIRED);
  if (!guard.ok) return { ok: false, status: guard.status, error: guard.error };

  // A02 (audit 2026-12-12): a stored GV message enters the automation
  // pipeline (push outbox, AI recognition/translation) only when its source
  // verdict is a trusted, bound forwarding identity. Display-hidden and
  // automation-paused messages are still stored; device ingest (no gv
  // metadata) is unaffected.
  const automation = gvAutomationAllowed(input.gv);

  // A provider-supplied code is authoritative for its message; recognition
  // only runs when the source did not provide one (never overwrite it). A
  // display-filtered or automation-paused message gets the regex path only
  // (no AI call).
  const recognized = input.providerCode
    ? { code: input.providerCode, source: "provider" as const }
    : await recognizeCode(env, sms.content, input.recognize !== false && automation);
  const code = recognized.code;
  const { translation, locale } = input.translate === false || !automation
    ? { translation: null as null, locale: "zh-CN" as const }
    : await loadTranslation(env, sms.content);
  const sealed = await sealMessage(contentKey, {
    content: sms.content,
    code,
    rawPayload: buildRawPayload(input.bodyText, sms),
    translatedContent: translation?.translated ?? null,
  });
  if ("error" in sealed) return { ok: false, status: 500, error: "内容加密密钥无效" };
  const id = crypto.randomUUID();
  let stored: boolean;
  try {
    stored = await insertMessage(env.DB, {
      id,
      deviceId: device.id,
      from: sms.from,
      to: sms.to,
      content: sealed.content,
      contentHash: plan.contentHash,
      code: sealed.code,
      codeSource: recognized.source,
      rawPayload: sealed.rawPayload,
      receivedAt: sms.receivedAt,
      createdAt: now,
      encrypted: sealed.encrypted,
      translatedContent: sealed.translatedContent,
      sourceLang: translation?.sourceLang ?? null,
      sourceType: input.source?.source_type ?? "device",
      sourceRef: input.source?.source_ref ?? null,
      sourceExternalId: input.source?.source_external_id ?? null,
      gv: input.gv
        ? { filterState: input.gv.filterState, filterReason: input.gv.filterReason, sourceState: input.gv.sourceState }
        : null,
    }, plan.write, automation ? locale : undefined);
  } catch (error) {
    if (!isDedupConstraint(error, plan)) throw error;
    const raced = await duplicateResult(env, device.id, await findDedupMatch(env.DB, plan, device.id, contentKey, keys), now, contentKey);
    if (raced) return raced;
    throw error;
  }
  if (!stored) {
    const raced = await duplicateResult(env, device.id, await findDedupMatch(env.DB, plan, device.id, contentKey, keys), now, contentKey);
    if (raced) return raced;
    // The insert may have been refused by the (source_type, source_ref,
    // source_external_id) unique guard instead: that is a duplicate delivery.
    const source = input.source;
    if (source?.source_external_id && source.source_ref) {
      const existing = await findMessageBySourceExternalId(env.DB, source.source_type, source.source_ref, source.source_external_id);
      if (existing) {
        const code = await revealCode(contentKey, existing.code, existing.encrypted === 1);
        await touchSmsDevice(env, device.id, now);
        logInfo({ message: "sms_duplicate", device_id: device.id, message_id: existing.id, via: "source_external_id" });
        return { ok: true, id: existing.id, code, duplicate: true };
      }
    }
    const currentGuard = await guardContentWrite(env.DB, contentKey, env.CONTENT_ENCRYPTION_REQUIRED);
    return { ok: false, status: 503, error: currentGuard.ok ? DEDUP_UNAVAILABLE : currentGuard.error };
  }

  // A display-filtered (hidden) or automation-paused (A02: untrusted source,
  // fail-closed config) message never enters the notification outbox:
  // releasing it later is a display action and does not retroactively notify.
  if (automation) scheduleSmsNotifications(ctx, env, id);
  await touchSmsDevice(env, device.id, now);
  logInfo({
    message: "sms_stored",
    device_id: device.id,
    message_id: id,
    has_code: code !== null,
    code_source: recognized.source,
    translated: translation !== null,
  });
  return { ok: true, id, code };
}

async function duplicateResult(
  env: Env,
  deviceId: string,
  existing: Awaited<ReturnType<typeof findDedupMatch>>,
  now: number,
  contentKey: ReturnType<typeof resolveContentKey>,
): Promise<IngestStoreResult | null> {
  if (existing === "conflict") return { ok: false, status: 409, error: "短信标识已用于不同的载荷" };
  if (!existing) return null;
  const code = await revealCode(contentKey, existing.code, existing.encrypted === 1);
  await touchSmsDevice(env, deviceId, now);
  logInfo({ message: "sms_duplicate", device_id: deviceId, message_id: existing.id, has_code: code !== null });
  return { ok: true, id: existing.id, code, duplicate: true };
}

// Preference lookup and the model call both fail closed. A throw, a timeout,
// or a rejected translation leaves the two columns null and still stores the SMS.
export async function loadTranslation(
  env: Env,
  content: string,
): Promise<{ translation: { translated: string; sourceLang: string } | null; locale: "zh-CN" | "en" }> {
  try {
    const prefs = await readAdminTranslatePrefs(env.DB);
    if (!prefs.enabled) return { translation: null, locale: prefs.locale };
    const translation = await translateSmsContent(env, content, prefs.locale);
    return { translation, locale: prefs.locale };
  } catch {
    logError({ message: "sms_translate_failed" });
    return { translation: null, locale: "zh-CN" };
  }
}

export { IDEMPOTENCY_UNAVAILABLE };
