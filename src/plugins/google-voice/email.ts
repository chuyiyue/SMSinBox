// The Google Voice email handler. Runs inside the core email() entry point,
// only when this plugin is compiled AND enabled AND ready (the core gates it).
//
// Ordering matters for safety (02 v4 §10):
//   1. envelope recipient -> address book (never To/Cc headers)
//   2. source verdict from the trusted receiving chain
//      - verified: Cloudflare AR + DMARC pass for an accepted source domain
//      - uncertain: quarantine record for admin review, never stored as SMS
//      - no chain evidence: reject
//   3. bounded MIME parse -> plain text
//   4. classify (confirmation / SMS / irrelevant / unsupported / unparsed)
//   5. only a real, authenticated Voice SMS reaches the unified ingest
import { sha256Hex } from "../../auth";
import { errorText, logError } from "../../log";
import { consumeRateLimit } from "../../db";
import type { EmailDisposition, EmailEvent, PluginContext, PluginConfigView } from "../core/types";
import { decodeMimeHeader } from "../core/email-limits";
import { resolveIncomingAddress } from "./address-book";
import { headerBlockOf, verifySource } from "./auth";
import { recordCheck } from "./checks";
import { bumpDiagnostic } from "./diagnostics";
import { deliveryKeyDigest, recordDeliveryKey } from "./delivery";
import { parseMime, primaryTextPart, type MimePart } from "./mime";
import { classify } from "./parser";
import { consumeSession, findOpenSessionsForAddress, matchesChallenge, isGoogleConfirmationLink } from "./setup";
import { recordVerification } from "./verification";
import type { SmsInput } from "../../types";

/** v4 §10 default size cap; the admin can configure it (schema bounds apply). */
export const DEFAULT_MAX_RAW_BYTES = 256 * 1024;
export const MIN_RAW_BYTES = 16 * 1024;
export const MAX_RAW_BYTES_CAP = 512 * 1024;
/** Per-address, per-minute intake cap; Catch-all abuse must not become a DoS. */
export const ADDRESS_RATE_LIMIT = 20;
/** Per-device and global per-minute caps on top of the per-address one. */
export const DEVICE_RATE_LIMIT = 60;
export const GLOBAL_RATE_LIMIT = 300;

export function configuredMaxRawBytes(config: PluginConfigView): number {
  const value = config.values.maxRawBytes;
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return Math.min(Math.max(value, MIN_RAW_BYTES), MAX_RAW_BYTES_CAP);
  }
  return DEFAULT_MAX_RAW_BYTES;
}

interface IngestEventInput {
  accountId: string;
  addressId: string;
  state: "stored" | "duplicate" | "rejected" | "quarantined";
  reason: string;
  messageId: string | undefined;
  dedupeSeed: string;
}

/**
 * Intake bookkeeping (v4 §10/§11): one row per delivered message. Quarantined
 * rows store only the reason, time, account and a digest hash — never content,
 * never a code, never a link.
 */
async function recordIngestEvent(ctx: PluginContext, input: IngestEventInput): Promise<void> {
  try {
    const dedupKey = await sha256Hex(`${input.accountId}|${input.dedupeSeed}|${input.reason}`);
    await ctx.env.DB
      .prepare(
        `INSERT INTO gv_ingest_events (id, account_id, address_id, dedup_key, state, reason, message_id, error_code, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
         ON CONFLICT(dedup_key) DO NOTHING`,
      )
      .bind(crypto.randomUUID(), input.accountId, input.addressId, dedupKey, input.state, input.reason, input.messageId, ctx.now)
      .run();
  } catch (error) {
    logError({ message: "gv_ingest_event_failed", error: errorText(error) });
  }
}

export async function handleEmail(event: EmailEvent, ctx: PluginContext): Promise<EmailDisposition> {
  const env = ctx.env;
  const now = ctx.now;

  // 1) Route by the authenticated envelope recipient. Unknown/revoked/disabled
  //    addresses (or a paused/archived account) are refused and create no device.
  const resolved = await resolveIncomingAddress(env.DB, event.to).catch((error) => {
    logError({ message: "gv_address_lookup_failed", error: errorText(error) });
    return null;
  });
  if (!resolved) {
    event.setReject("Recipient is not a configured Google Voice address");
    return { action: "reject", reason: "unknown_address" };
  }
  const { address } = resolved;
  const accountId = address.device_id;

  if ((await consumeRateLimit(env.DB, `gv:${address.id}`, now)) > ADDRESS_RATE_LIMIT) {
    await bumpDiagnostic(env.DB, address.id, "rate_limited", now);
    event.setReject("Too many messages for this address");
    return { action: "reject", reason: "rate_limited" };
  }
  if ((await consumeRateLimit(env.DB, `gv:device:${address.device_id}`, now)) > DEVICE_RATE_LIMIT ||
      (await consumeRateLimit(env.DB, "gv:global", now)) > GLOBAL_RATE_LIMIT) {
    await bumpDiagnostic(env.DB, address.id, "rate_limited", now);
    event.setReject("Too many messages");
    return { action: "reject", reason: "rate_limited" };
  }

  const raw = event.raw;
  const maxRawBytes = configuredMaxRawBytes(ctx.config);
  const messageId = scopedTransportId(rawMessageId(raw));
  if (raw.byteLength > maxRawBytes) {
    await bumpDiagnostic(env.DB, address.id, "auth_failed", now);
    event.setReject("Message too large");
    await recordIngestEvent(ctx, {
      accountId, addressId: address.id, state: "rejected", reason: "too_large",
      messageId, dedupeSeed: String(raw.byteLength),
    });
    return { action: "reject", reason: "too_large" };
  }

  // 2) Source verdict from the trusted receiving chain.
  const verdict = verifySource(headerBlockOf(raw), event.from);
  if (!verdict.ok && verdict.reason !== "auth_uncertain") {
    // No trusted chain evidence at all: refuse, and leave a trace for the admin.
    await bumpDiagnostic(env.DB, address.id, "auth_failed", now);
    event.setReject(`Source authentication failed (${verdict.reason})`);
    await recordIngestEvent(ctx, {
      accountId, addressId: address.id, state: "rejected", reason: verdict.reason,
      messageId, dedupeSeed: `${event.from}|${now}`,
    });
    return { action: "reject", reason: verdict.reason };
  }
  const authOk = verdict.ok;
  if (!authOk) {
    // v4 §10: inconclusive evidence quarantines the message for admin review —
    // accept (do not make Gmail retry forever) but store nothing but the trace.
    await bumpDiagnostic(env.DB, address.id, "auth_failed", now);
    await recordIngestEvent(ctx, {
      accountId, addressId: address.id, state: "quarantined", reason: "AUTH_UNCERTAIN",
      messageId, dedupeSeed: `${event.from}|${now}`,
    });
    return { action: "accept", detail: "auth_uncertain" };
  }

  // 3) Bounded MIME parse. Structural abuse -> refuse, do not guess.
  let parts: MimePart[];
  let topHeaders: Map<string, string>;
  try {
    const parsed = parseMime(raw);
    parts = parsed.parts;
    topHeaders = parsed.headers;
  } catch {
    await bumpDiagnostic(env.DB, address.id, "unparsed", now);
    await recordIngestEvent(ctx, {
      accountId, addressId: address.id, state: "quarantined", reason: "PARSE_UNSUPPORTED",
      messageId, dedupeSeed: "malformed",
    });
    event.setReject("Malformed message");
    return { action: "reject", reason: "malformed" };
  }
  const body = primaryTextPart(parts);
  if (!body) {
    await bumpDiagnostic(env.DB, address.id, "unparsed", now);
    await recordIngestEvent(ctx, {
      accountId, addressId: address.id, state: "quarantined", reason: "PARSE_UNSUPPORTED",
      messageId, dedupeSeed: "no_body",
    });
    event.setReject("No usable text body");
    return { action: "reject", reason: "no_body" };
  }

  const subject = decodeMimeHeader(topHeaders.get("subject") ?? "");
  const sender = decodeMimeHeader(topHeaders.get("from") ?? event.from);

  // v4 §5.2/§8: a routing probe and a negative probe match by envelope
  // recipient + marker on ANY mail — classification never gates them, so an
  // ordinary test mail can prove the route (and a wrongly forwarded ordinary
  // mail can disprove the filter).
  const routeProbe = await matchProbe(ctx, address.id, "routing", body.text, now);
  if (routeProbe) {
    await bumpDiagnostic(env.DB, address.id, "valid_sms", now);
    try {
      await env.DB.prepare("UPDATE gv_email_domains SET last_probe_at = ? WHERE id = ?").bind(now, address.domain_id).run();
    } catch {
      // Probe bookkeeping is best effort.
    }
    await recordCheck(env.DB, { accountId, checkType: "route", status: "passed", evidence: "received_message" }, now)
      .catch(() => undefined);
    await recordCheck(env.DB, { accountId, checkType: "domain", status: "passed", evidence: "received_message" }, now)
      .catch(() => undefined);
    await recordIngestEvent(ctx, {
      accountId, addressId: address.id, state: "rejected", reason: "routing_probe",
      messageId, dedupeSeed: `${event.from}|${now}`,
    });
    return { action: "accept", detail: "routing" };
  }
  const negativeProbe = await matchProbe(ctx, address.id, "negative_test", body.text, now);
  if (negativeProbe) {
    await bumpDiagnostic(env.DB, address.id, "irrelevant", now);
    await recordCheck(env.DB, {
      accountId, checkType: "negative_observation", status: "failed", evidence: "received_message",
      errorCode: "WRONG_FORWARD_OBSERVED",
    }, now).catch(() => undefined);
    await recordIngestEvent(ctx, {
      accountId, addressId: address.id, state: "quarantined", reason: "WRONG_FORWARD_OBSERVED",
      messageId, dedupeSeed: `${event.from}|${now}`,
    });
    return { action: "accept", detail: "negative_observed" };
  }

  // 4) Classify.
  const classification = classify({ sender, subject, text: body.text, headers: topHeaders });

  if (classification.kind === "gmail_confirmation") {
    await handleGmailConfirmation(ctx, address.id, accountId, body.text, authOk, now);
    await bumpDiagnostic(env.DB, address.id, "gmail_confirmation", now);
    return { action: "accept", detail: "gmail_confirmation" };
  }
  if (classification.kind === "irrelevant") {
    await bumpDiagnostic(env.DB, address.id, "irrelevant", now);
    await recordIngestEvent(ctx, {
      accountId, addressId: address.id, state: "rejected", reason: "irrelevant",
      messageId, dedupeSeed: `${event.from}|${now}`,
    });
    event.setReject("Not a Google Voice message");
    return { action: "reject", reason: "irrelevant" };
  }
  if (classification.kind === "unsupported") {
    await bumpDiagnostic(env.DB, address.id, "unsupported", now);
    // Accept-and-drop unsupported types (MMS/voicemail): rejecting would make
    // Gmail retry forever. v4 §10: quarantine the shape for the admin.
    await recordIngestEvent(ctx, {
      accountId, addressId: address.id, state: "quarantined", reason: "PARSE_UNSUPPORTED",
      messageId, dedupeSeed: `${classification.reason}|${now}`,
    });
    return { action: "accept", detail: classification.reason };
  }
  if (classification.kind === "unparsed") {
    await bumpDiagnostic(env.DB, address.id, "unparsed", now);
    await recordIngestEvent(ctx, {
      accountId, addressId: address.id, state: "quarantined", reason: "PARSE_UNSUPPORTED",
      messageId, dedupeSeed: `${event.from}|${now}`,
    });
    return { action: "accept", detail: "unparsed" };
  }

  // It is a real SMS. A positive E2E test goes through the FULL pipeline —
  // route, auth, parse, ingest, dedup — because that is what it verifies;
  // its marker records the sms_positive dimension with real evidence.
  const positiveProbe = await matchProbe(ctx, address.id, "sms_test", classification.sms.content, now);
  if (positiveProbe) {
    await recordCheck(env.DB, { accountId, checkType: "sms_positive", status: "passed", evidence: "received_message" }, now)
      .catch(() => undefined);
  }

  // 5) Unified ingest. The device is the one this address is bound to; the
  //    envelope recipient proves ownership, not the To header.
  const device = await env.DB
    .prepare("SELECT id, user_id, name, platform, token_hash, token_version, last_seen_at, created_at FROM devices WHERE id = ?")
    .bind(address.device_id)
    .first<{
      id: string;
      user_id: string;
      name: string;
      platform: string | null;
      token_hash: string;
      token_version: number;
      last_seen_at: number | null;
      created_at: number;
    }>();
  if (!device) {
    event.setReject("Address is detached from any device");
    return { action: "reject", reason: "device_missing" };
  }

  const sms: SmsInput = {
    from: classification.sms.from,
    to: "",
    content: classification.sms.content,
    sim: "",
    receivedAt: now,
    receivedAtSource: "server",
  };
  // Message-ID is transport-level only (it may repeat across forwards); the
  // delivery key scopes it to the device and is recorded in gv_delivery_keys.
  // It becomes source_external_id, so the core's unique index makes the
  // dedup atomic; the content fingerprint remains the P2 backstop.
  const transportId = scopedTransportId(topHeaders.get("message-id"));
  const deliveryKey = await deliveryKeyDigest(device.id, transportId ?? null, classification.sms.from, classification.sms.content);
  // The atomic dedup is the core's unique index on the source triple; the
  // delivery-key table is only bookkeeping, recorded AFTER a successful (or
  // duplicate) ingest so a DB failure never looks like a stored duplicate.
  const result = await ctx.ingest(env, { waitUntil: (p) => ctx.waitUntil(p) }, {
    device: device as never,
    bodyText: classification.sms.content,
    sms,
    clientId: transportId,
    clientIdPolicy: "best-effort",
    source: { source_type: "google-voice", source_ref: device.id, source_external_id: deliveryKey },
  });
  if (!result.ok) {
    // A transient/DB failure must not look like success; throw so the SMTP
    // transaction fails and Gmail can retry per its own policy.
    throw new Error(`gv_ingest_failed:${result.error}`);
  }
  if (!result.duplicate) await recordDeliveryKey(env.DB, device.id, deliveryKey, now);
  await bumpDiagnostic(env.DB, address.id, result.duplicate ? "duplicate" : "valid_sms", now);
  await recordIngestEvent(ctx, {
    accountId, addressId: address.id, state: result.duplicate ? "duplicate" : "stored", reason: "ok",
    messageId: transportId, dedupeSeed: deliveryKey,
  });
  await touchAddress(ctx, address.id, now);
  // A stored, authenticated real SMS is the E2E positive evidence (v4 §8);
  // it also completes a setting-up account.
  await recordCheck(env.DB, { accountId, checkType: "sms_positive", status: "passed", evidence: "received_message" }, now)
    .catch(() => undefined);
  await promoteOnFirstSms(env.DB, accountId, now).catch(() => undefined);
  return { action: "accept", detail: result.duplicate ? "duplicate" : "stored" };
}

/** draft/setting_up accounts that receive a real SMS become active (v4 §9). */
async function promoteOnFirstSms(db: D1Database, accountId: string, now: number): Promise<void> {
  await db
    .prepare("UPDATE gv_accounts SET state = 'active', updated_at = ? WHERE id = ? AND state IN ('draft', 'setting_up')")
    .bind(now, accountId)
    .run();
}

function rawMessageId(raw: Uint8Array): string | null {
  const header = headerBlockOf(raw);
  const match = /^message-id\s*:\s*(.+)$/im.exec(header);
  return match?.[1]?.trim() ?? null;
}

function scopedTransportId(messageId: string | null | undefined): string | undefined {
  if (!messageId) return undefined;
  const value = messageId.trim();
  if (!/^[\x21-\x7e]{1,128}$/.test(value)) return undefined;
  return value;
}

async function touchAddress(ctx: PluginContext, addressId: string, now: number): Promise<void> {
  try {
    await ctx.env.DB.prepare("UPDATE gv_device_addresses SET last_received_at = ? WHERE id = ?").bind(now, addressId).run();
  } catch {
    // Presence is best effort; never fail intake over it.
  }
}

async function handleGmailConfirmation(
  ctx: PluginContext,
  addressId: string,
  accountId: string,
  text: string,
  authOk: boolean,
  now: number,
): Promise<void> {
  // Extract a short code and/or a strictly-validated confirmation link. Both
  // are shown to the admin in the isolated inbox; the Worker never opens the
  // link and never logs either value (v4 §7).
  const code = /\b(\d{6,9})\b/.exec(text)?.[1] ?? null;
  const safeLink = [...text.matchAll(/https:\/\/[^\s"'<>]+/gi)]
    .map((match) => match[0])
    .find((link) => isGoogleConfirmationLink(link)) ?? null;
  const sealed = await ctx.sealSecret(JSON.stringify({ code, link: safeLink }));
  if (!sealed) return;
  await recordVerification(ctx.env.DB, { accountId, addressId, encrypted: sealed, sourceTrusted: authOk }, now);
}

async function matchProbe(
  ctx: PluginContext,
  addressId: string,
  purpose: "routing" | "sms_test" | "negative_test",
  content: string,
  now: number,
): Promise<boolean> {
  const sessions = await findOpenSessionsForAddress(ctx.env.DB, addressId, now);
  const session = sessions.find((row) => row.purpose === purpose && matchesChallenge(row, content));
  if (!session) return false;
  return consumeSession(ctx.env.DB, session.id, now);
}
