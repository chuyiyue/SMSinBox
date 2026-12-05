// Inbound email router — the Worker `email()` entry.
//
// Flow (all rejections are silent drops, never SMTP bounces, to avoid
// backscatter and address enumeration):
//   1. Probe addresses (domain tests) are matched by the short-lived session
//      probe_address, isolated from device addresses.
//   2. Everything else routes ONLY by the envelope recipient (`message.to`),
//      never by a To/Cc header the sender controls. Unregistered, revoked,
//      disabled, or deleted addresses are dropped and never create a device.
//   3. Source authentication is the launch gate. A message becomes an SMS only
//      when a DKIM signature verifies and aligns to the From domain and signs
//      with a trusted Google domain. There is no bypass switch.
//   4. Classification: Voice SMS → parse → shared ingest; Gmail forwarding
//      confirmation → encrypted short-lived setup payload (never SMS, never AI);
//      unsupported MMS/voicemail, unrelated mail, and negative-test mail →
//      counters only, no body/subject/sender/raw storage.

import { sha256Hex } from "../../auth";
import { consumeRateLimitWindow } from "../../db";
import { logError, logInfo } from "../../log";
import { ingestMessage } from "../../services/message-ingest";
import { parseVoiceEmail } from "../../sources/google-voice/parser";
import { authenticateSource, DEFAULT_TRUSTED_SIGNERS, type DnsTxtResolver } from "./auth";
import {
  type EmailAddressRow,
  findPendingSessionByAddress,
  findRoutingAddress,
  markSessionMatched,
  recordDiagnostic,
  touchAddressReceived,
} from "../../db-email";
import {
  type DiagnosticReason,
  isEmailIntakeEnabled,
} from "./diagnostics";
import { MAX_EMAIL_BYTES, MimeError, parseEmail, readStreamCapped, type ParsedEmail } from "./mime";

declare global {
  interface Env {
    /** Comma-separated DKIM signer domains accepted as Google sources. */
    EMAIL_TRUSTED_SIGNERS?: string;
    /** Optional override for the raw email size cap (bytes). */
    EMAIL_MAX_BYTES?: string;
    /** Optional DNS TXT resolver override (tests). */
    EMAIL_DNS_RESOLVER?: DnsTxtResolver;
  }
}

const PER_MINUTE_LIMIT = 60;
const GLOBAL_MINUTE_LIMIT = 300;
const PROCESS_BUDGET_MS = 10_000;
const CONFIRMATION_TTL_MS = 30 * 60 * 1000;

export async function handleEmailMessage(
  message: ForwardableEmailMessage,
  env: Env,
  ctx: ExecutionContext,
): Promise<void> {
  const started = Date.now();
  try {
    await routeEmail(message, env, ctx, started);
  } catch (error) {
    // Never log message content, subjects, senders, codes, or raw MIME.
    logError({ message: "email_route_failed", kind: errorKind(error) });
  }
}

async function routeEmail(
  message: ForwardableEmailMessage,
  env: Env,
  ctx: ExecutionContext,
  started: number,
): Promise<void> {
  const recipient = normalizeAddress(message.to);

  // 1. Domain-test probe addresses: isolated from any device address.
  if (recipient) {
    const probe = await findPendingSessionByAddress(env.DB, recipient, ["domain_probe"], started);
    if (probe) {
      await handleDomainProbe(env, message, probe.id, probe.challenge_digest, started);
      return;
    }
  }

  // Global switch is off by default.
  if (!(await isEmailIntakeEnabled(env))) {
    // No device to attribute; drop silently.
    return;
  }

  if (!(await withinBudget(env, started))) return;

  if (!recipient) return;

  // 2. Exact envelope-recipient routing.
  const routing = await findRoutingAddress(env.DB, recipient);
  if (!routing) return; // unknown or revoked address: drop, never create a device.
  const address = routing.address;
  const deviceId = address.device_id;
  if (!deviceId || !routing.deviceEnabled) {
    await safeDiagnostic(env, deviceId, address.id, "revoked_address", started);
    return;
  }
  if (routing.domain.enabled !== 1) {
    await safeDiagnostic(env, deviceId, address.id, "domain_disabled", started);
    return;
  }
  if (address.enabled !== 1) {
    await safeDiagnostic(env, deviceId, address.id, "address_disabled", started);
    return;
  }

  // 3. Rate limits: per address and global. A limit refusal drops, never 5xx.
  if (!(await withinRate(env, recipient, started))) {
    await safeDiagnostic(env, deviceId, address.id, "rate_limited", started);
    return;
  }

  // 4. Size cap before buffering anything.
  const maxBytes = resolveMaxBytes(env);
  if (message.rawSize > maxBytes) {
    await safeDiagnostic(env, deviceId, address.id, "too_large", started);
    return;
  }
  const read = await readStreamCapped(message.raw, maxBytes);
  if (read.bytes === null) {
    await safeDiagnostic(env, deviceId, address.id, "too_large", started);
    return;
  }

  // 5. MIME parse.
  let parsed: ParsedEmail;
  try {
    parsed = parseEmail(read.bytes);
  } catch (error) {
    const reason: DiagnosticReason = error instanceof MimeError && error.reason === "too_large" ? "too_large" : "parse_failed";
    await safeDiagnostic(env, deviceId, address.id, reason, started);
    return;
  }

  // Pending sessions for this address, used to classify confirmation / tests.
  const confirmationSession = await findPendingSessionByAddress(
    env.DB, address.address, ["forwarding_confirmation"], started,
  );

  // 6. Source authentication gate (fail closed).
  const auth = await authenticateSource(parsed.headers, read.bytes, parsed.from, {
    resolver: env.EMAIL_DNS_RESOLVER,
    trustedSignerDomains: trustedSigners(env),
    now: started,
  });

  // 7. Classification.
  const voice = parseVoiceEmail({
    subject: parsed.subject,
    text: parsed.text,
    fromHeader: parsed.from,
    now: started,
  });

  // Gmail forwarding confirmation: authenticated Google mail that is not a
  // Voice SMS, while a confirmation session is pending for this address.
  if (confirmationSession && voice.kind !== "sms") {
    if (!auth.ok) {
      await safeDiagnostic(env, deviceId, address.id, authReason(auth.reason), started);
      return;
    }
    await storeConfirmation(env, confirmationSession.id, parsed, started);
    await safeDiagnostic(env, deviceId, address.id, "stored", started);
    logInfo({ message: "email_confirmation_received", device_id: deviceId });
    return;
  }

  // Negative test: a non-Voice email arriving at the device address during the
  // observation window means forwarding may be too broad. Counter only.
  const negative = await findPendingSessionByAddress(env.DB, address.address, ["negative_test"], started);
  if (negative && voice.kind !== "sms") {
    await markSessionMatched(env.DB, negative.id, started);
    await safeDiagnostic(env, deviceId, address.id, "unrelated", started);
    logInfo({ message: "email_negative_test_received", device_id: deviceId });
    return;
  }

  if (voice.kind === "mms_unsupported" || voice.kind === "voicemail_unsupported") {
    await safeDiagnostic(env, deviceId, address.id, voice.kind, started);
    return;
  }

  if (voice.kind === "unrecognized") {
    await safeDiagnostic(env, deviceId, address.id, "unrelated", started);
    return;
  }

  // A Voice SMS must pass source authentication before any storage/AI work.
  if (!auth.ok) {
    await safeDiagnostic(env, deviceId, address.id, authReason(auth.reason), started);
    return;
  }

  // 8. Positive SMS test challenge: mark matched when the body carries it.
  const smsTest = await findPendingSessionByAddress(env.DB, address.address, ["sms_test"], started);
  if (smsTest?.challenge_digest) {
    const digest = await sha256Hex(stripWhitespace(voice.sms.body));
    if (digest === smsTest.challenge_digest) {
      await markSessionMatched(env.DB, smsTest.id, started);
      logInfo({ message: "email_sms_test_matched", device_id: deviceId });
    }
  }

  // 9. Shared ingest (P1 crypto + P2 dedup + Outbox + SSE).
  const receivedAt = voice.sms.receivedAt ?? parsed.date ?? started;
  const deliveryKey = parsed.messageId
    ? await sha256Hex(`email:${deviceId}:${parsed.messageId}`)
    : null;
  const result = await ingestMessage(env, ctx, {
    deviceId,
    from: voice.sms.from,
    to: address.address,
    content: voice.sms.body,
    receivedAt,
    now: started,
    deliveryKey,
    rawMeta: { channel: "email", signer: auth.signer ?? "" },
  });
  if (!result.ok) {
    await safeDiagnostic(env, deviceId, address.id, result.status === 429 ? "rate_limited" : "db_error", started);
    return;
  }
  await touchAddressReceived(env.DB, address.id, started).catch(() => {});
  await safeDiagnostic(env, deviceId, address.id, result.duplicate ? "duplicate" : "stored", started);
  logInfo({
    message: result.duplicate ? "email_duplicate" : "email_stored",
    device_id: deviceId,
    message_id: result.id,
  });
}

async function handleDomainProbe(
  env: Env,
  message: ForwardableEmailMessage,
  sessionId: string,
  challengeDigest: string | null,
  now: number,
): Promise<void> {
  if (!challengeDigest) return;
  const maxBytes = resolveMaxBytes(env);
  if (message.rawSize > maxBytes) return;
  const read = await readStreamCapped(message.raw, maxBytes);
  if (read.bytes === null) return;
  let parsed: ParsedEmail;
  try {
    parsed = parseEmail(read.bytes);
  } catch {
    return;
  }
  // The probe proves the address routes mail here. Only the challenge match is
  // recorded; no body, subject, or sender is stored.
  const digest = await sha256Hex(stripWhitespace(parsed.text));
  if (digest === challengeDigest) {
    await markSessionMatched(env.DB, sessionId, now);
    logInfo({ message: "email_domain_probe_matched" });
  }
}

// Extract only the necessary confirmation code or a strictly-validated Google
// HTTPS link. Never fetch it. Stored encrypted with a short TTL.
async function storeConfirmation(
  env: Env,
  sessionId: string,
  parsed: ParsedEmail,
  now: number,
): Promise<void> {
  const link = extractGoogleConfirmationLink(parsed.text);
  const code = extractConfirmationCode(parsed.text);
  if (!link && !code) return;
  const payload = JSON.stringify({ link, code, received_at: now });
  const { sealString, resolveContentKey } = await import("../../crypto");
  const key = resolveContentKey(env.CONTENT_KEY);
  let stored = payload;
  if (key.state === "on") {
    const sealed = await sealString(key, payload);
    if (sealed) stored = sealed;
  }
  await env.DB
    .prepare(
      `UPDATE email_setup_sessions
       SET encrypted_payload = ?, status = 'matched', matched_at = ?, updated_at = ?,
           expires_at = MIN(expires_at, ?)
       WHERE id = ? AND status = 'pending'`,
    )
    .bind(stored, now, now, now + CONFIRMATION_TTL_MS, sessionId)
    .run();
}

export function extractGoogleConfirmationLink(text: string): string | null {
  const match = /https:\/\/mail\.google\.com\/[^\s<>"')]+/i.exec(text);
  if (!match) return null;
  try {
    const url = new URL(match[0]);
    if (url.protocol !== "https:" || url.host !== "mail.google.com") return null;
    return url.toString();
  } catch {
    return null;
  }
}

function extractConfirmationCode(text: string): string | null {
  // A standalone 6-9 digit token near "confirmation"/"验证码" wording.
  const labeled = /(?:confirmation code|verification code|code|验证码)\D{0,12}([0-9]{4,9})/i.exec(text);
  if (labeled?.[1]) return labeled[1];
  return null;
}

function stripWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function normalizeAddress(value: string): string | null {
  if (!value) return null;
  const trimmed = value.trim().toLowerCase();
  if (trimmed.length === 0 || trimmed.length > 320) return null;
  const at = trimmed.lastIndexOf("@");
  if (at <= 0 || at === trimmed.length - 1) return null;
  return trimmed;
}

function resolveMaxBytes(env: Env): number {
  const override = Number(env.EMAIL_MAX_BYTES);
  if (Number.isInteger(override) && override > 0 && override <= 2 * 1024 * 1024) return override;
  return MAX_EMAIL_BYTES;
}

function trustedSigners(env: Env): string[] {
  const raw = env.EMAIL_TRUSTED_SIGNERS?.trim();
  if (!raw) return DEFAULT_TRUSTED_SIGNERS;
  const list = raw.split(",").map((item) => item.trim().toLowerCase()).filter(Boolean);
  return list.length ? list : DEFAULT_TRUSTED_SIGNERS;
}

function authReason(reason: string): DiagnosticReason {
  return reason === "verified" ? "stored" : reason.startsWith("dkim") ? "auth_failed" : "auth_unverified";
}

async function withinRate(env: Env, recipient: string, now: number): Promise<boolean> {
  const perAddress = await consumeRateLimitWindow(env.DB, `email:addr:${await sha256Hex(recipient)}`, now, 60_000);
  if (perAddress > PER_MINUTE_LIMIT) return false;
  const global = await consumeRateLimitWindow(env.DB, "email:global", now, 60_000);
  if (global > GLOBAL_MINUTE_LIMIT) return false;
  return true;
}

// Hard per-message time budget check. The global request count is enforced
// once in withinRate(); counting it here too would double the window spend.
async function withinBudget(_env: Env, started: number): Promise<boolean> {
  return Date.now() - started < PROCESS_BUDGET_MS;
}

async function safeDiagnostic(
  env: Env,
  deviceId: string | null,
  addressId: string | null,
  reason: DiagnosticReason,
  now: number,
): Promise<void> {
  if (!deviceId) return;
  try {
    await recordDiagnostic(env.DB, deviceId, addressId, reason, now);
  } catch {
    // Diagnostic counters are best-effort; a failure must not fail the message.
  }
}

function errorKind(error: unknown): string {
  if (error instanceof MimeError) return `mime:${error.reason}`;
  return error instanceof Error ? error.name : "unknown";
}

export type { EmailAddressRow };
