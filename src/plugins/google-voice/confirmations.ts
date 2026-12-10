// Short-lived Gmail forward confirmations (v5 §3). Gmail itself demands a
// one-time confirmation before it will forward to a new address; when that
// confirmation mail arrives, the identified confirmation info (a code and/or
// a strictly validated Google link) AND the mail content itself (plain-text
// body + HTML part, 0.2.29) are stored — sealed with CONTENT_KEY, admin-only,
// ~24 h retention. Storing the mail is the point of receiving it: if the
// extraction ever misses the link, the admin can still read the full mail in
// the panel and click the link by hand. It never enters the SMS inbox, never
// triggers notifications or AI, is never fetched, and no HTML is ever
// rendered server-side. A surfaced link is still only one that provably
// points at Gmail's own forward-settings surface; an unknown origin shows
// the code only.
import { errorText, logError } from "../../log";

export interface ConfirmationRow {
  id: string;
  address_id: string;
  encrypted_payload: string;
  source_state: string;
  expires_at: number;
  created_at: number;
}

export interface ConfirmationView {
  id: string;
  address_id: string;
  source_state: string;
  expires_at: number;
  created_at: number;
  code: string | null;
  link: string | null;
  /** The stored mail content (0.2.29); null on records written before it. */
  text: string | null;
  html: string | null;
}

export const CONFIRMATION_TTL_MS = 24 * 60 * 60 * 1000;

// Deployments without CONTENT_KEY cannot seal (ctx.sealSecret returns null);
// the confirmation payload is then stored behind this marker instead, so the
// admin read path can tell the two storage shapes apart. The record stays
// admin-only with the same 24 h TTL; it never enters notifications, AI, logs
// or any HTML rendering.
export const PLAIN_CONFIRMATION_PREFIX = "plain1:";

export function plainConfirmationPayload(payload: string): string {
  return PLAIN_CONFIRMATION_PREFIX + payload;
}

/**
 * One reveal path for a stored confirmation payload: sealed first (deployments
 * with CONTENT_KEY), then the plain marker (deployments without). Anything
 * else is unreadable and shows as an empty entry, never as an error.
 */
export async function openConfirmationPayload(
  stored: string,
  open: (stored: string) => Promise<string | null>,
): Promise<string | null> {
  const opened = await open(stored);
  if (opened !== null) return opened;
  if (stored.startsWith(PLAIN_CONFIRMATION_PREFIX)) return stored.slice(PLAIN_CONFIRMATION_PREFIX.length);
  return null;
}

export async function recordConfirmation(
  db: D1Database,
  input: { addressId: string; encrypted: string; trusted: boolean },
  now: number,
): Promise<void> {
  // account_id is a v4 column kept for schema compatibility; it carries no
  // meaning here.
  await db
    .prepare(
      `INSERT INTO gv_verifications (id, account_id, address_id, encrypted_payload, source_state, expires_at, consumed_at, created_at)
       VALUES (?, '', ?, ?, ?, ?, NULL, ?)`,
    )
    .bind(crypto.randomUUID(), input.addressId, input.encrypted, input.trusted ? "trusted" : "unverified_source", now + CONFIRMATION_TTL_MS, now)
    .run();
}

export async function listConfirmations(
  db: D1Database,
  open: (stored: string) => Promise<string | null>,
  addressId: string,
): Promise<ConfirmationView[]> {
  const rows = addressId
    ? await db
      .prepare("SELECT id, address_id, encrypted_payload, source_state, expires_at, created_at FROM gv_verifications WHERE address_id = ? AND expires_at > ? ORDER BY created_at DESC LIMIT 50")
      .bind(addressId, Date.now())
      .all<ConfirmationRow>()
    : await db
      .prepare("SELECT id, address_id, encrypted_payload, source_state, expires_at, created_at FROM gv_verifications WHERE expires_at > ? ORDER BY created_at DESC LIMIT 50")
      .bind(Date.now())
      .all<ConfirmationRow>();
  const views: ConfirmationView[] = [];
  for (const row of rows.results) {
    let code: string | null = null;
    let link: string | null = null;
    let text: string | null = null;
    let html: string | null = null;
    const opened = await openConfirmationPayload(row.encrypted_payload, open);
    if (opened) {
      try {
        const payload = JSON.parse(opened) as { code?: unknown; link?: unknown; text?: unknown; html?: unknown };
        code = typeof payload.code === "string" ? payload.code : null;
        link = typeof payload.link === "string" ? payload.link : null;
        text = typeof payload.text === "string" ? payload.text : null;
        html = typeof payload.html === "string" ? payload.html : null;
      } catch {
        // A damaged payload shows as an unreadable entry, never as an error.
      }
    }
    views.push({
      id: row.id,
      address_id: row.address_id,
      source_state: row.source_state,
      expires_at: row.expires_at,
      created_at: row.created_at,
      code,
      link,
      text,
      html,
    });
  }
  return views;
}

export async function deleteConfirmation(db: D1Database, id: string): Promise<boolean> {
  const result = await db.prepare("DELETE FROM gv_verifications WHERE id = ?").bind(id).run();
  return Boolean(result.meta.changes);
}

/** Prune expired entries; retention stays short (v5 §3). */
export async function pruneConfirmations(db: D1Database, now: number): Promise<void> {
  try {
    await db.prepare("DELETE FROM gv_verifications WHERE expires_at < ?").bind(now - 60 * 60 * 1000).run();
  } catch (error) {
    logError({ message: "gv_confirmation_prune_failed", error: errorText(error) });
  }
}

/**
 * Decode the HTML entities that can appear inside an href URL (&amp; and the
 * numeric forms). Unknown entities are left untouched, so a link that cannot
 * be decoded cleanly simply fails validation instead of being mangled.
 */
export function decodeHtmlEntities(value: string): string {
  return value.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (entity, body: string) => {
    if (body.startsWith("#")) {
      const code = body[1] === "x" || body[1] === "X" ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      if (!Number.isSafeInteger(code) || code <= 0 || code > 0x10ffff) return entity;
      try {
        return String.fromCodePoint(code);
      } catch {
        return entity;
      }
    }
    switch (body.toLowerCase()) {
      case "amp": return "&";
      case "lt": return "<";
      case "gt": return ">";
      case "quot": return '"';
      case "apos": return "'";
      case "nbsp": return " ";
      default: return entity;
    }
  });
}

const URL_CANDIDATE = /https:\/\/[^\s"'<>]+/gi;

/**
 * Extract the confirmation link from the plain-text body and, when present,
 * the raw HTML part (the Gmail confirmation mail carries the clickable link
 * only in its <a href>). Candidates from HTML are entity-decoded first; every
 * candidate must still pass isGoogleConfirmationLink, so only Gmail's own
 * mail settings surface is ever surfaced. Returns null when no candidate
 * validates — the code alone is still stored in that case.
 */
export function extractConfirmationLink(text: string, html: string | null): string | null {
  const fromText = [...text.matchAll(URL_CANDIDATE)]
    .map((match) => match[0])
    .find((link) => isGoogleConfirmationLink(link));
  if (fromText) return fromText;
  if (!html) return null;
  return [...html.matchAll(URL_CANDIDATE)]
    .map((match) => decodeHtmlEntities(match[0]))
    .find((link) => isGoogleConfirmationLink(link)) ?? null;
}

/**
 * A verified-looking HTTPS confirmation hint (never fetched). The target may
 * sit in the path (mail-forward, settings), in the fragment
 * (#settings/fwdandpop, the shape current Gmail links use), or be Gmail's
 * verify-forward form /mail/vf-<token> on mail.google.com or
 * mail-settings.google.com (vf- = verify forwarding; the uf- cancel form is
 * never a confirmation). The host must still be Gmail's own mail settings
 * surface so an attacker-controlled URL is never displayed as "the link".
 */
export function isGoogleConfirmationLink(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return false;
    if (url.hostname !== "mail.google.com" && url.hostname !== "mail-settings.google.com") return false;
    if (/^\/mail\/vf-.+/.test(url.pathname)) return true;
    if (url.hostname !== "mail.google.com") return false;
    if (!/^\/mail\/u\/\d+/.test(url.pathname)) return false;
    if (/\/(?:mail[-_]?forward|settings)/i.test(url.pathname)) return true;
    return /(?:settings|forward|fwd)/i.test(url.hash);
  } catch {
    return false;
  }
}

// A confirmation code is a 6-9 digit run that is NOT part of an email address
// or domain: the digits must not touch a word character, "@" or a dot on the
// left (smsinbox@1791147.xyz, v1.123456), and on the right a dot only passes
// when it is not followed by a word character (458297. stays a code,
// 1791147.xyz does not).
const CODE_CANDIDATE = /(?<![\w@.\/])\d{6,9}(?![\w@\/]|\.\w)/g;

/**
 * Extract the first code-looking digit run that is not part of an email
 * address, a domain or a URL (2026-12-10: smsinbox@1791147.xyz used to leak
 * its domain digits as a fake confirmation code). Returns null when the body
 * carries no real code — Gmail's current confirmations carry a link only.
 */
export function extractConfirmationCode(text: string): string | null {
  return text.match(CODE_CANDIDATE)?.[0] ?? null;
}
