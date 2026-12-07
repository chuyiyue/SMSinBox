// The Google Voice email handler (v5 §5.3). Runs inside the core email()
// entry point, only when this plugin is compiled AND enabled AND ready.
//
// Order (v5 §5.3):
//   1. envelope recipient -> address book (never To/Cc headers)
//   2. rate + size limits
//   3. source verdict from the trusted receiving chain
//      - verified: Cloudflare AR + DMARC pass for an accepted source domain
//      - uncertain: quarantined by default (reason recorded, nothing stored);
//        only the admin's explicit compat policy may store it, marked
//        unverified (v5 §6)
//   4. bounded MIME parse -> plain text
//   5. Gmail forward confirmation -> short-lived sealed record, never an SMS
//   6. classification -> a real Voice SMS shape
//   7. keyword rules (mode "all" stores; allowlist requires a match)
//   8. unified ingest with source google-voice + stable address id
//
// Keywords never prove sender identity (v5 §6): a forged From that happens to
// contain a keyword still dies at step 3.
import { sha256Hex } from "../../auth";
import { errorText, logError } from "../../log";
import { consumeRateLimit } from "../../db";
import type { EmailDisposition, EmailEvent, PluginContext, PluginConfigView } from "../core/types";
import { decodeMimeHeader } from "../core/email-limits";
import { resolveIncomingAddress, touchAddressReceived } from "./address-book";
import { headerBlockOf, verifySource } from "./auth";
import { bumpDiagnostic } from "./diagnostics";
import { deliveryKeyDigest, recordDeliveryKey } from "./delivery";
import { isGoogleConfirmationLink, recordConfirmation } from "./confirmations";
import { matchSmsKeywords, readFilterSettings } from "./keywords";
import { parseMime, primaryTextPart, type MimePart } from "./mime";
import { classify } from "./parser";
import type { SmsInput } from "../../types";

/** Default size cap; the admin can configure it (schema bounds apply). */
export const DEFAULT_MAX_RAW_BYTES = 256 * 1024;
export const MIN_RAW_BYTES = 16 * 1024;
export const MAX_RAW_BYTES_CAP = 512 * 1024;
/** Per-address, per-minute intake cap; catch-all abuse must not become a DoS. */
export const ADDRESS_RATE_LIMIT = 20;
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
  addressId: string;
  state: "stored" | "duplicate" | "rejected" | "quarantined";
  reason: string;
  messageId: string | undefined;
  dedupeSeed: string;
}

/**
 * Intake bookkeeping (v5 §6/§7): one row per delivered message. A discarded
 * or quarantined row stores only the reason, time, address and a digest hash
 * — never content, never a code, never a link. Pruned after 7 days.
 */
async function recordIngestEvent(ctx: PluginContext, input: IngestEventInput): Promise<void> {
  try {
    const dedupKey = await sha256Hex(`${input.addressId}|${input.dedupeSeed}|${input.state}|${input.reason}`);
    await ctx.env.DB
      .prepare(
        `INSERT INTO gv_ingest_events (id, account_id, address_id, dedup_key, state, reason, message_id, error_code, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
         ON CONFLICT(dedup_key) DO NOTHING`,
      )
      .bind(crypto.randomUUID(), "", input.addressId, dedupKey, input.state, input.reason, input.messageId, ctx.now)
      .run();
  } catch (error) {
    logError({ message: "gv_ingest_event_failed", error: errorText(error) });
  }
}

export async function handleEmail(event: EmailEvent, ctx: PluginContext): Promise<EmailDisposition> {
  const env = ctx.env;
  const now = ctx.now;

  // 1) Route by the authenticated envelope recipient. Unknown/deleted/disabled
  //    addresses are refused and create no device (v5 §2.2/§11).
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
  const maxRawBytes = configuredMaxRawBytes(ctx.config);
  const messageId = scopedTransportId(rawMessageId(raw));
  if (raw.byteLength > maxRawBytes) {
    await bumpDiagnostic(env.DB, address.id, "too_large", now);
    event.setReject("Message too large");
    await recordIngestEvent(ctx, {
      addressId: address.id, state: "rejected", reason: "too_large",
      messageId, dedupeSeed: String(raw.byteLength),
    });
    return { action: "reject", reason: "too_large" };
  }

  // 2) Source verdict from the trusted receiving chain (v5 §6). Without
  //    trusted evidence the default is to keep the message OUT of the inbox
  //    and record why; the admin's compat policy (default off) is the only
  //    way an unverified message gets stored, and it is marked as such.
  const settings = await readFilterSettings(env.DB).catch(() => null);
  const compatAcceptUnverified = settings?.compatAcceptUnverified === true;
  const verdict = verifySource(headerBlockOf(raw), event.from);
  let unverified = false;
  if (!verdict.ok) {
    if (!compatAcceptUnverified) {
      if (verdict.reason === "auth_uncertain") {
        // Inconclusive evidence: accept (so Gmail does not retry forever) but
        // store nothing but the anonymous trace.
        await bumpDiagnostic(env.DB, address.id, "auth_failed", now);
        await recordIngestEvent(ctx, {
          addressId: address.id, state: "quarantined", reason: "AUTH_UNCERTAIN",
          messageId, dedupeSeed: `${event.from}|${now}`,
        });
        return { action: "accept", detail: "auth_uncertain" };
      }
      await bumpDiagnostic(env.DB, address.id, "auth_failed", now);
      event.setReject(`Source authentication failed (${verdict.reason})`);
      await recordIngestEvent(ctx, {
        addressId: address.id, state: "rejected", reason: verdict.reason,
        messageId, dedupeSeed: `${event.from}|${now}`,
      });
      return { action: "reject", reason: verdict.reason };
    }
    // Explicit, default-off admin compat policy: store, but mark it. The
    // message still follows the device's notification configuration — this
    // is surfaced in the settings copy.
    unverified = true;
    await bumpDiagnostic(env.DB, address.id, "unverified_stored", now);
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
      addressId: address.id, state: "quarantined", reason: "PARSE_UNSUPPORTED",
      messageId, dedupeSeed: "malformed",
    });
    event.setReject("Malformed message");
    return { action: "reject", reason: "malformed" };
  }
  const body = primaryTextPart(parts);
  if (!body) {
    await bumpDiagnostic(env.DB, address.id, "unparsed", now);
    await recordIngestEvent(ctx, {
      addressId: address.id, state: "quarantined", reason: "PARSE_UNSUPPORTED",
      messageId, dedupeSeed: "no_body",
    });
    event.setReject("No usable text body");
    return { action: "reject", reason: "no_body" };
  }

  const subject = decodeMimeHeader(topHeaders.get("subject") ?? "");
  const sender = decodeMimeHeader(topHeaders.get("from") ?? event.from);

  // 4) Gmail forward confirmation (v5 §3): diverted before any SMS logic.
  //    It is never stored as a message and never reaches notifications or AI.
  const classification = classify({ sender, subject, text: body.text, headers: topHeaders });
  if (classification.kind === "gmail_confirmation") {
    await handleGmailConfirmation(ctx, address.id, body.text, !unverified, now);
    await bumpDiagnostic(env.DB, address.id, "gmail_confirmation", now);
    return { action: "accept", detail: "gmail_confirmation" };
  }

  if (classification.kind === "irrelevant") {
    await bumpDiagnostic(env.DB, address.id, "irrelevant", now);
    await recordIngestEvent(ctx, {
      addressId: address.id, state: "rejected", reason: "irrelevant",
      messageId, dedupeSeed: `${event.from}|${now}`,
    });
    event.setReject("Not a Google Voice message");
    return { action: "reject", reason: "irrelevant" };
  }
  if (classification.kind === "unsupported" || classification.kind === "unparsed") {
    await bumpDiagnostic(env.DB, address.id, classification.kind === "unsupported" ? "unsupported" : "unparsed", now);
    // Accept-and-drop unsupported/unparsed shapes (MMS/voicemail): rejecting
    // would make Gmail retry forever.
    await recordIngestEvent(ctx, {
      addressId: address.id, state: "quarantined", reason: "PARSE_UNSUPPORTED",
      messageId, dedupeSeed: `${event.from}|${now}`,
    });
    return { action: "accept", detail: classification.reason };
  }

  // 5) Keyword rules (v5 §4/§5). Global; keywords only decide whether the
  //    CONTENT is stored — never whether the sender is trusted.
  if (settings) {
    const match = await matchSmsKeywords(env.DB, classification.sms.content, settings);
    if (!match.matched) {
      // Silently drop (v5 §6): accept so Gmail does not retry, store nothing
      // but the anonymous reason.
      await bumpDiagnostic(env.DB, address.id, "keyword_filtered", now);
      await recordIngestEvent(ctx, {
        addressId: address.id, state: "rejected", reason: "KEYWORD_NOT_MATCHED",
        messageId, dedupeSeed: `${event.from}|${now}`,
      });
      return { action: "accept", detail: "keyword_filtered" };
    }
  }

  // 6) Unified ingest (v5 §8). The device is the address's stable virtual
  //    source (adapter detail); the source triple carries the stable
  //    address id and the recipient snapshot keeps the address as received.
  const device = await ensureVirtualDevice(ctx, address);
  if (!device) {
    event.setReject("Address is detached from its virtual source");
    return { action: "reject", reason: "device_missing" };
  }

  const sms: SmsInput = {
    from: classification.sms.from,
    to: address.address,
    content: classification.sms.content,
    sim: "",
    receivedAt: now,
    receivedAtSource: "server",
  };
  // Message-ID is transport-level only (it may repeat across forwards); the
  // delivery key scopes it to the address and doubles as source_external_id,
  // so the core's unique index makes the dedup atomic even without an
  // upstream message id (stable mail identity + content digest, v5 §8).
  const transportId = scopedTransportId(topHeaders.get("message-id"));
  const deliveryKey = await deliveryKeyDigest(address.id, transportId ?? null, classification.sms.from, classification.sms.content);
  const result = await ctx.ingest(env, { waitUntil: (p) => ctx.waitUntil(p) }, {
    device: device as never,
    bodyText: classification.sms.content,
    sms,
    clientId: transportId,
    clientIdPolicy: "best-effort",
    source: { source_type: "google-voice", source_ref: address.id, source_external_id: deliveryKey },
  });
  if (!result.ok) {
    // A transient/DB failure must not look like success; throw so the SMTP
    // transaction fails and Gmail can retry per its own policy.
    throw new Error(`gv_ingest_failed:${result.error}`);
  }
  if (!result.duplicate) await recordDeliveryKey(env.DB, device.id, deliveryKey, now);
  await bumpDiagnostic(env.DB, address.id, result.duplicate ? "duplicate" : "valid_sms", now);
  await recordIngestEvent(ctx, {
    addressId: address.id, state: result.duplicate ? "duplicate" : "stored",
    reason: unverified ? "stored_unverified" : "ok",
    messageId: transportId, dedupeSeed: deliveryKey,
  });
  await touchAddressReceived(env.DB, address.id, now);
  return { action: "accept", detail: result.duplicate ? "duplicate" : "stored" };
}

interface VirtualDeviceRow {
  id: string;
  user_id: string;
  name: string;
  platform: string | null;
  token_hash: string;
  token_version: number;
  last_seen_at: number | null;
  created_at: number;
}

const VIRTUAL_DEVICE_COLUMNS = "id, user_id, name, platform, token_hash, token_version, last_seen_at, created_at";

/**
 * The virtual source device for an address. Migrated addresses keep their
 * historical device (so history stays attached); if that device row was
 * removed, it is recreated with the same id and owner so the mapping stays
 * stable. This is an adapter detail, never a management surface (v5 §2).
 */
async function ensureVirtualDevice(
  ctx: PluginContext,
  address: { device_id: string; user_id: string | null },
): Promise<VirtualDeviceRow | null> {
  const device = await ctx.env.DB
    .prepare(`SELECT ${VIRTUAL_DEVICE_COLUMNS} FROM devices WHERE id = ?`)
    .bind(address.device_id)
    .first<VirtualDeviceRow>();
  if (device) return device;
  if (!address.user_id) return null;
  try {
    const tokenHash = await sha256Hex(`virtual:${address.device_id}:${crypto.randomUUID()}`);
    await ctx.env.DB
      .prepare(
        "INSERT INTO devices (id, user_id, name, platform, token_hash, token_version, created_at) VALUES (?, ?, ?, 'google-voice', ?, 0, ?)",
      )
      .bind(address.device_id, address.user_id, "Google Voice", tokenHash, ctx.now)
      .run();
  } catch (error) {
    logError({ message: "gv_virtual_source_recreate_failed", error: errorText(error) });
    return null;
  }
  return ctx.env.DB
    .prepare(`SELECT ${VIRTUAL_DEVICE_COLUMNS} FROM devices WHERE id = ?`)
    .bind(address.device_id)
    .first<VirtualDeviceRow>();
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

async function handleGmailConfirmation(
  ctx: PluginContext,
  addressId: string,
  text: string,
  trusted: boolean,
  now: number,
): Promise<void> {
  // Extract a short code and/or a strictly-validated confirmation link. Both
  // are shown to the admin only; the Worker never opens the link, never
  // renders HTML, never loads remote images, and never logs either value.
  const code = /\b(\d{6,9})\b/.exec(text)?.[1] ?? null;
  const safeLink = [...text.matchAll(/https:\/\/[^\s"'<>]+/gi)]
    .map((match) => match[0])
    .find((link) => isGoogleConfirmationLink(link)) ?? null;
  const sealed = await ctx.sealSecret(JSON.stringify({ code, link: safeLink }));
  if (!sealed) return;
  await recordConfirmation(ctx.env.DB, { addressId, encrypted: sealed, trusted }, now);
}
