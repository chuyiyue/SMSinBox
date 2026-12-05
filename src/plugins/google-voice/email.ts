// The Google Voice email handler. Runs inside the core email() entry point,
// only when this plugin is compiled AND enabled AND ready (the core gates it).
//
// Ordering matters for safety:
//   1. envelope recipient -> address book (never To/Cc headers)
//   2. source authentication of the FIRST Authentication-Results field
//   3. bounded MIME parse -> plain text
//   4. classify (confirmation / SMS / irrelevant / unsupported / unparsed)
//   5. only a real, authenticated Voice SMS reaches the unified ingest
import { errorText, logError } from "../../log";
import { consumeRateLimit } from "../../db";
import type { EmailDisposition, EmailEvent, PluginContext } from "../core/types";
import { decodeMimeHeader } from "../core/email-limits";
import { resolveIncomingAddress } from "./address-book";
import { headerBlockOf, verifySource } from "./auth";
import { bumpDiagnostic } from "./diagnostics";
import { deliveryKeyDigest, recordDeliveryKey } from "./delivery";
import { parseMime, primaryTextPart, type MimePart } from "./mime";
import { classify } from "./parser";
import { consumeSession, findOpenSessionForAddress, matchesChallenge, setConfirmation, isGoogleConfirmationLink } from "./setup";
import type { SmsInput } from "../../types";

export const MAX_RAW_BYTES = 512 * 1024;
/** Per-address, per-minute intake cap; Catch-all abuse must not become a DoS. */
export const ADDRESS_RATE_LIMIT = 20;
/** Per-device and global per-minute caps on top of the per-address one. */
export const DEVICE_RATE_LIMIT = 60;
export const GLOBAL_RATE_LIMIT = 300;

export async function handleEmail(event: EmailEvent, ctx: PluginContext): Promise<EmailDisposition> {
  const env = ctx.env;
  const now = ctx.now;

  // 1) Route by the authenticated envelope recipient. Unknown/revoked/disabled
  //    addresses are refused and create no device.
  const resolved = await resolveIncomingAddress(env.DB, event.to).catch((error) => {
    logError({ message: "gv_address_lookup_failed", error: errorText(error) });
    return null;
  });
  if (!resolved) {
    event.setReject("Recipient is not a configured Google Voice address");
    return { action: "reject", reason: "unknown_address" };
  }
  const { address } = resolved;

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
  if (raw.byteLength > MAX_RAW_BYTES) {
    await bumpDiagnostic(env.DB, address.id, "auth_failed", now);
    event.setReject("Message too large");
    return { action: "reject", reason: "too_large" };
  }

  // 2) Source authentication from the raw FIRST Authentication-Results field.
  const verdict = verifySource(headerBlockOf(raw), event.from);
  if (!verdict.ok) {
    await bumpDiagnostic(env.DB, address.id, "auth_failed", now);
    event.setReject(`Source authentication failed (${verdict.reason})`);
    return { action: "reject", reason: verdict.reason };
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
    event.setReject("Malformed message");
    return { action: "reject", reason: "malformed" };
  }
  const body = primaryTextPart(parts);
  if (!body) {
    await bumpDiagnostic(env.DB, address.id, "unparsed", now);
    event.setReject("No usable text body");
    return { action: "reject", reason: "no_body" };
  }

  const subject = decodeMimeHeader(topHeaders.get("subject") ?? "");
  const sender = decodeMimeHeader(topHeaders.get("from") ?? event.from);

  // 4) Classify.
  const classification = classify({ sender, subject, text: body.text, headers: topHeaders });

  if (classification.kind === "gmail_confirmation") {
    await handleGmailConfirmation(ctx, address.id, body.text, now);
    await bumpDiagnostic(env.DB, address.id, "gmail_confirmation", now);
    return { action: "accept", detail: "gmail_confirmation" };
  }
  if (classification.kind === "irrelevant") {
    await bumpDiagnostic(env.DB, address.id, "irrelevant", now);
    event.setReject("Not a Google Voice message");
    return { action: "reject", reason: "irrelevant" };
  }
  if (classification.kind === "unsupported") {
    await bumpDiagnostic(env.DB, address.id, "unsupported", now);
    // Accept-and-drop unsupported types (MMS/voicemail): rejecting would make
    // Gmail retry forever, and they are legitimately "received" messages.
    return { action: "accept", detail: classification.reason };
  }
  if (classification.kind === "unparsed") {
    await bumpDiagnostic(env.DB, address.id, "unparsed", now);
    return { action: "accept", detail: "unparsed" };
  }

  // It is a real SMS. A matching open test consumes the session instead of
  // being stored. A routing probe that matches also marks the domain as
  // recently probed (the probe only proves that address's route is reachable).
  const probe = await matchProbe(ctx, address.id, classification.sms.content, now);
  if (probe) {
    await bumpDiagnostic(env.DB, address.id, probe === "negative_test" ? "irrelevant" : "valid_sms", now);
    if (probe === "routing") {
      try {
        await env.DB.prepare("UPDATE gv_email_domains SET last_probe_at = ? WHERE id = ?").bind(now, address.domain_id).run();
      } catch {
        // Probe bookkeeping is best effort.
      }
    }
    return { action: "accept", detail: probe };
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
  await touchAddressAddress(ctx, address.id, now);
  return { action: "accept", detail: result.duplicate ? "duplicate" : "stored" };
}

function scopedTransportId(messageId: string | null | undefined): string | undefined {
  if (!messageId) return undefined;
  const value = messageId.trim();
  if (!/^[\x21-\x7e]{1,128}$/.test(value)) return undefined;
  return value;
}

async function touchAddressAddress(ctx: PluginContext, addressId: string, now: number): Promise<void> {
  try {
    await ctx.env.DB.prepare("UPDATE gv_device_addresses SET last_received_at = ? WHERE id = ?").bind(now, addressId).run();
  } catch {
    // Presence is best effort; never fail intake over it.
  }
}

async function handleGmailConfirmation(
  ctx: PluginContext,
  addressId: string,
  text: string,
  now: number,
): Promise<void> {
  const session = await findOpenSessionForAddress(ctx.env.DB, addressId, now);
  if (!session) return;
  // Extract a short code and/or a strictly-validated confirmation link. Both
  // are shown to the admin; the Worker never opens the link.
  const code = /\b(\d{6,9})\b/.exec(text)?.[1] ?? null;
  const safeLink = [...text.matchAll(/https:\/\/[^\s"'<>]+/gi)]
    .map((match) => match[0])
    .find((link) => isGoogleConfirmationLink(link)) ?? null;
  const sealed = await ctx.sealSecret(JSON.stringify({ code, link: safeLink }));
  if (sealed) await setConfirmation(ctx.env.DB, session.id, sealed);
}

async function matchProbe(
  ctx: PluginContext,
  addressId: string,
  content: string,
  now: number,
): Promise<"routing" | "sms_test" | "negative_test" | null> {
  const session = await findOpenSessionForAddress(ctx.env.DB, addressId, now);
  if (!session || !matchesChallenge(session, content)) return null;
  const consumed = await consumeSession(ctx.env.DB, session.id, now);
  return consumed ? session.purpose : null;
}
