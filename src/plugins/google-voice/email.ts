// The Google Voice email handler, receive-first (Roye 2026-12-09). Runs inside
// the core email() entry point, only when this plugin is compiled AND enabled
// AND ready.
//
// The entry point only applies TRANSPORT-level gates; content judgement moved
// to the display layer. Nothing that reaches a configured address is lost.
//
// Order:
//   1. envelope recipient -> address book (never To/Cc headers)
//   2. rate + size limits (anti-abuse, still refused at the door)
//   3. source verdict from the trusted receiving chain -> metadata only
//      (trusted / unverified / uncertain), stored with the message or the
//      quarantined mail; strict mode hides unverified mail at display time
//   4. bounded MIME parse; a broken shape is quarantined for the admin,
//      never refused
//   5. Gmail forward confirmation (any language) -> sealed record, never an
//      SMS; it always reaches the admin regardless of any filter setting
//   6. classification:
//      - voice SMS -> unified ingest, possibly hidden from the default view
//        by the keyword allowlist or strict source mode (admin can release)
//      - everything else (non-Voice, MMS, voicemail, unparsable) -> stored in
//        gv_quarantine in full for the admin; accepted, never dropped
//
// Keywords never prove sender identity (v5 §6): a forged From that happens to
// contain a keyword still carries an unverified source verdict.
import { sha256Hex } from "../../auth";
import { errorText, logError } from "../../log";
import { consumeRateLimit } from "../../db";
import type { EmailDisposition, EmailEvent, PluginContext } from "../core/types";
import { decodeMimeHeader } from "../core/email-limits";
import { resolveIncomingAddress, touchAddressReceived } from "./address-book";
import { addressOfHeader, AUTHENTICATED_SOURCE_DOMAINS, domainOf, headerBlockOf, verifySource } from "./auth";
import { bumpDiagnostic } from "./diagnostics";
import { deliveryKeyDigest, recordDeliveryKey } from "./delivery";
import { extractConfirmationCode, extractConfirmationLink, plainConfirmationPayload, recordConfirmation } from "./confirmations";
import { matchSmsKeywords, readFilterSettings } from "./keywords";
import { decodedPartText, parseMime, primaryTextPart, type MimePart } from "./mime";
import { classify } from "./parser";
import { storeQuarantined, type SourceState } from "./quarantine";
import type { SmsInput } from "../../types";

/**
 * Default size cap. Not an admin-panel setting anymore: the panel entry was
 * removed (2026-12-10) and a legacy value stored in plugin_config is ignored.
 * Override goes through the GV_MAX_RAW_BYTES Worker var, honored only inside
 * the schema bounds; anything else falls back to the default.
 */
export const DEFAULT_MAX_RAW_BYTES = 256 * 1024;
export const MIN_RAW_BYTES = 16 * 1024;
export const MAX_RAW_BYTES_CAP = 512 * 1024;
/** Per-address, per-minute intake cap; catch-all abuse must not become a DoS. */
export const ADDRESS_RATE_LIMIT = 20;
export const DEVICE_RATE_LIMIT = 60;
export const GLOBAL_RATE_LIMIT = 300;

export function configuredMaxRawBytes(env: Env): number {
  const value = Number(env.GV_MAX_RAW_BYTES);
  if (Number.isSafeInteger(value) && value >= MIN_RAW_BYTES && value <= MAX_RAW_BYTES_CAP) {
    return value;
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
 * Intake bookkeeping: one row per delivered message. A rejected or
 * quarantined row stores only the reason, time, address and a digest hash —
 * the content of quarantined mail lives in gv_quarantine, never here. Pruned
 * after 7 days.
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
  const maxRawBytes = configuredMaxRawBytes(env);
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

  // 2) Source verdict (receive-first): metadata, never a gate. The verdict
  //    travels with the message (and with quarantined mail) so the admin sees
  //    trusted/unverified/uncertain; strict source mode hides unverified mail
  //    at the display layer, never at the door.
  const settings = await readFilterSettings(env.DB).catch(() => null);
  const verdict = verifySource(headerBlockOf(raw), event.from);
  const sourceState: SourceState = verdict.ok
    ? "trusted"
    : verdict.reason === "auth_uncertain" ? "uncertain" : "unverified";
  if (sourceState !== "trusted") {
    await bumpDiagnostic(env.DB, address.id, "unverified_stored", now);
  }

  // 3) Bounded MIME parse. A broken shape is kept for the admin in full, not
  //    refused: the content must never be lost at the door.
  let parts: MimePart[];
  let topHeaders: Map<string, string>;
  let body: { text: string; html: boolean } | null;
  try {
    const parsed = parseMime(raw);
    parts = parsed.parts;
    topHeaders = parsed.headers;
    body = primaryTextPart(parts);
  } catch {
    await bumpDiagnostic(env.DB, address.id, "unparsed", now);
    await storeQuarantined(ctx, {
      addressId: address.id,
      sender: event.from,
      subject: "",
      content: rawHead(raw),
      classification: "malformed",
      detail: null,
      sourceState,
    });
    await recordIngestEvent(ctx, {
      addressId: address.id, state: "quarantined", reason: "unparsed",
      messageId, dedupeSeed: `${event.from}|${now}`,
    });
    return { action: "accept", detail: "malformed" };
  }
  if (!body) {
    await bumpDiagnostic(env.DB, address.id, "unparsed", now);
    await storeQuarantined(ctx, {
      addressId: address.id,
      sender: decodeMimeHeader(topHeaders.get("from") ?? event.from),
      subject: decodeMimeHeader(topHeaders.get("subject") ?? ""),
      content: rawHead(raw),
      classification: "no_body",
      detail: null,
      sourceState,
    });
    await recordIngestEvent(ctx, {
      addressId: address.id, state: "quarantined", reason: "unparsed",
      messageId, dedupeSeed: "no_body",
    });
    return { action: "accept", detail: "no_body" };
  }

  const subject = decodeMimeHeader(topHeaders.get("subject") ?? "");
  const sender = decodeMimeHeader(topHeaders.get("from") ?? event.from);

  // A02 (audit 2026-12-12): a Cloudflare DMARC pass only proves the DOMAIN of
  // the original sender, so the stored source verdict stays verdict-only
  // metadata. Automation additionally requires the visible From addr-spec to
  // be one of the accepted authenticated forwarding identities (the sender
  // accounts this address's forward is bound to) — a domain-level pass for a
  // lookalike or non-Google From never unlocks push/OTP/AI.
  const fromAddress = addressOfHeader(sender);
  const fromDomain = fromAddress === null ? null : domainOf(fromAddress);
  const boundTrusted =
    sourceState === "trusted" &&
    fromDomain !== null &&
    AUTHENTICATED_SOURCE_DOMAINS.includes(fromDomain as never);

  // 4) Gmail forward confirmation (v5 §3, any language): diverted before any
  //    SMS logic. It always reaches the admin regardless of filter settings;
  //    since 0.2.29 the mail content (text + HTML) is stored with the
  //    confirmation record — never as an SMS message, never to notifications
  //    or AI.
  const classification = classify({ sender, subject, text: body.text, headers: topHeaders });
  if (classification.kind === "gmail_confirmation") {
    // The clickable confirmation link lives in the HTML part of the mail
    // (the plain-text part usually carries only the code), so both are
    // scanned; only isGoogleConfirmationLink-validated links are stored.
    await handleGmailConfirmation(ctx, address.id, body.text, htmlPartText(parts), sourceState === "trusted", now);
    await bumpDiagnostic(env.DB, address.id, "gmail_confirmation", now);
    await recordIngestEvent(ctx, {
      addressId: address.id, state: "stored", reason: "gmail_confirmation",
      messageId, dedupeSeed: `${event.from}|${now}`,
    });
    return { action: "accept", detail: "gmail_confirmation" };
  }

  if (classification.kind === "irrelevant") {
    await bumpDiagnostic(env.DB, address.id, "irrelevant", now);
    // Not a Voice SMS: kept in full for the admin, never refused (the
    // 2026-12-09 incident: a genuine verification mail died here and the
    // content was lost forever).
    await storeQuarantined(ctx, {
      addressId: address.id,
      sender,
      subject,
      content: body.text,
      classification: "irrelevant",
      detail: classification.reason,
      sourceState,
    });
    await recordIngestEvent(ctx, {
      addressId: address.id, state: "quarantined", reason: "irrelevant",
      messageId, dedupeSeed: `${event.from}|${now}`,
    });
    return { action: "accept", detail: "quarantined" };
  }
  if (classification.kind === "unsupported" || classification.kind === "unparsed") {
    await bumpDiagnostic(env.DB, address.id, classification.kind === "unsupported" ? "unsupported" : "unparsed", now);
    // MMS/voicemail/unparsable shapes are real mail: accepted and kept in
    // full for the admin, never stored as an SMS, never dropped.
    await storeQuarantined(ctx, {
      addressId: address.id,
      sender,
      subject,
      content: body.text,
      classification: classification.kind === "unsupported" ? "unsupported" : "unparsed",
      detail: classification.reason,
      sourceState,
    });
    await recordIngestEvent(ctx, {
      addressId: address.id, state: "quarantined",
      reason: classification.kind === "unsupported" ? "unsupported" : "unparsed",
      messageId, dedupeSeed: `${event.from}|${now}`,
    });
    return { action: "accept", detail: "quarantined" };
  }

  // 5) Display-layer rules (receive-first): the message is stored either way;
  //    at most it is hidden from the default view (and from notifications and
  //    AI processing) until the admin releases it. Keywords only decide
  //    display; the source verdict stays its own metadata.
  const strictHide = settings?.filterEnabled === true && settings.strictSource && sourceState !== "trusted";
  let keywordMatched = true;
  if (settings?.filterEnabled === true && settings.mode === "allowlist") {
    keywordMatched = (await matchSmsKeywords(env.DB, classification.sms.content, settings)).matched;
  }
  const hidden = strictHide || !keywordMatched;
  const filterReason = strictHide ? "unverified_source" : keywordMatched ? null : "keyword_not_matched";
  if (strictHide) await bumpDiagnostic(env.DB, address.id, "source_filtered", now);
  if (!keywordMatched) await bumpDiagnostic(env.DB, address.id, "keyword_filtered", now);

  // A02 (audit 2026-12-12): automation — push notifications, OTP/AI
  // recognition and AI translation — runs only for a trusted, bound
  // forwarding identity with readable filter config. Fail-closed on a
  // settings read failure: the mail is still stored and stays visible
  // (receive-first untouched), only the automation pauses.
  const automation = settings !== null && boundTrusted;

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
    gv: { filterState: hidden ? "hidden" : null, filterReason, sourceState, automation },
    translate: hidden || !automation ? false : undefined,
    recognize: hidden || !automation ? false : undefined,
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
    reason: result.duplicate
      ? "ok"
      : hidden
        ? (strictHide ? "SOURCE_UNVERIFIED" : "KEYWORD_NOT_MATCHED")
        : sourceState !== "trusted" ? "stored_unverified" : "ok",
    messageId: transportId, dedupeSeed: deliveryKey,
  });
  await touchAddressReceived(env.DB, address.id, now);
  return { action: "accept", detail: result.duplicate ? "duplicate" : hidden ? "filtered" : "stored" };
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

/** Bounded decoded head of the raw MIME, for quarantined broken shapes. */
function rawHead(raw: Uint8Array): string {
  const text = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(raw);
  return text.slice(0, 4096);
}

function scopedTransportId(messageId: string | null | undefined): string | undefined {
  if (!messageId) return undefined;
  const value = messageId.trim();
  if (!/^[\x21-\x7e]{1,128}$/.test(value)) return undefined;
  return value;
}

/**
 * The first decoded text/html part, when the mail carries one. The Gmail
 * forward confirmation keeps its clickable link only in this part; a decode
 * failure must not lose the confirmation, so it degrades to null (the
 * plain-text body is still scanned).
 */
function htmlPartText(parts: MimePart[]): string | null {
  for (const part of parts) {
    const type = part.contentType.split(";")[0].trim().toLowerCase();
    if (type !== "text/html") continue;
    try {
      return decodedPartText(part);
    } catch {
      return null;
    }
  }
  return null;
}

async function handleGmailConfirmation(
  ctx: PluginContext,
  addressId: string,
  text: string,
  html: string | null,
  trusted: boolean,
  now: number,
): Promise<void> {
  // Extract a short code and/or a strictly-validated confirmation link from
  // the plain-text body and the HTML part. The mail content itself is stored
  // too (0.2.29): a missed extraction must never lose the mail, so the admin
  // can always read the full text and the HTML part in the panel and find the
  // link by hand. All of it is shown to the admin only; the Worker never
  // opens the link, never renders HTML, never loads remote images, and never
  // logs either value.
  const code = extractConfirmationCode(text);
  const safeLink = extractConfirmationLink(text, html);
  const payload = JSON.stringify({ code, link: safeLink, text, html });
  // With CONTENT_KEY the payload is sealed as before; without it (plaintext
  // deployments) sealSecret returns null and the payload is stored behind the
  // plain marker so the admin read path can still reveal it. Either way the
  // record lands in gv_verifications with the same 24 h TTL.
  const sealed = await ctx.sealSecret(payload);
  await recordConfirmation(ctx.env.DB, { addressId, encrypted: sealed ?? plainConfirmationPayload(payload), trusted }, now);
}
