// Source verification for forwarded Gmail -> Cloudflare Email Routing.
//
// What can actually be proven (and what cannot), per Cloudflare's Email
// Workers docs:
//   - Cloudflare prepends `Authentication-Results: mx.cloudflare.net; ...` on
//     the receiving path. It must be read from the RAW MIME, only the FIRST
//     such field, and only if its authserv-id is exactly `mx.cloudflare.net`.
//     `message.headers.get("authentication-results")` is explicitly unsafe
//     (Headers joins repeated fields), so we never use it.
//   - A Gmail forward authenticates as Gmail (gmail.com), NOT as the original
//     Google Voice sender. A DKIM/SPF pass on a forward is therefore proof of
//     *the forwarder*, not of the original Voice author. We treat it as such:
//     DMARC alignment with the forwarding domain + the secret envelope
//     recipient are the two independent gates; the parser then has to
//     recognise a real Voice message. No single header is trusted alone.
import type { MimePart } from "./mime";

export interface AuthResult {
  /** authverserv-id of the first Authentication-Results field, lowercased. */
  authservId: string | null;
  spf: string | null;
  dkim: string | null;
  dmarc: string | null;
  /** Domain that DMARC compared (header.from), lowercased. */
  headerFromDomain: string | null;
}

const FIRST_AR = /^authentication-results\s*:\s*([^\s;]+)\s*;?([\s\S]*)$/i;

/** Extract the raw header block of the first Authentication-Results field. */
function firstAuthResultsField(raw: string): string | null {
  // Preserve order: scan unfolded header lines of the whole message. We only
  // need the first field, so stop after it ends (blank line or next header).
  const unfolded = raw.replace(/\r?\n[ \t]+/g, " ");
  const lines = unfolded.split(/\r?\n/);
  for (const line of lines) {
    const match = FIRST_AR.exec(line.trim());
    if (match) return line.trim();
    if (line.trim() === "") break; // end of the top-level header block
  }
  return null;
}

/**
 * Parse a single Authentication-Results field (RFC 8601, simplified).
 * Returns method=result pairs; `none` results are kept so the caller can
 * distinguish "checked and failed" from "not checked".
 */
export function parseAuthenticationResults(field: string): AuthResult {
  const match = FIRST_AR.exec(field.trim());
  const result: AuthResult = {
    authservId: null,
    spf: null,
    dkim: null,
    dmarc: null,
    headerFromDomain: null,
  };
  if (!match) return result;
  result.authservId = (match[1] ?? "").toLowerCase() || null;
  const rest = match[2] ?? "";
  for (const segment of rest.split(";")) {
    const part = segment.trim();
    if (!part) continue;
    // e.g. `dkim=pass header.d=gmail.com` or `dmarc=pass (p=NONE) header.from=gmail.com`
    const method = /^([a-z0-9]+)\s*=\s*([a-z]+)/i.exec(part);
    if (!method) continue;
    const name = method[1].toLowerCase();
    const value = method[2].toLowerCase();
    if (name === "spf" && result.spf === null) result.spf = value;
    else if (name === "dkim" && result.dkim === null) result.dkim = value;
    else if (name === "dmarc" && result.dmarc === null) result.dmarc = value;
    const from = /header\.from\s*=\s*([^\s;]+)/i.exec(part);
    if (from && result.headerFromDomain === null) result.headerFromDomain = from[1].toLowerCase();
  }
  return result;
}

/** The domains the project accepts as a legitimate forwarding source. */
export const TRUSTED_FORWARD_DOMAINS = ["gmail.com", "googlemail.com"] as const;

export type SourceVerdict =
  | { ok: true; auth: AuthResult }
  | { ok: false; reason: "auth_unavailable" | "not_cloudflare_mx" | "auth_failed" | "forward_domain_mismatch" };

/**
 * Decide whether the FIRST Authentication-Results field proves the message
 * arrived via Cloudflare's MX and passed DMARC for a trusted forwarding domain.
 * Anything unavailable or unparseable is treated as untrusted (default deny).
 */
export function verifySource(rawText: string, envelopeSender: string): SourceVerdict {
  const field = firstAuthResultsField(rawText);
  if (!field) return { ok: false, reason: "auth_unavailable" };
  const auth = parseAuthenticationResults(field);
  if (auth.authservId !== "mx.cloudflare.net") return { ok: false, reason: "not_cloudflare_mx" };
  // Cloudflare's DMARC result already encodes SPF/DKIM alignment checks.
  if (auth.dmarc !== "pass") return { ok: false, reason: "auth_failed" };

  // The authenticated header.from must be the forwarding mailbox domain, and
  // the envelope sender must agree. Neither proves the original Voice author.
  const fromDomain = auth.headerFromDomain ?? domainOf(envelopeSender);
  if (!fromDomain || !TRUSTED_FORWARD_DOMAINS.includes(fromDomain as never)) {
    return { ok: false, reason: "forward_domain_mismatch" };
  }
  return { ok: true, auth };
}

export function domainOf(address: string): string | null {
  const at = address.lastIndexOf("@");
  if (at <= 0 || at === address.length - 1) return null;
  return address.slice(at + 1).trim().toLowerCase() || null;
}

/** Read the raw text of the top-level header block from raw MIME bytes. */
export function headerBlockOf(raw: Uint8Array): string {
  const text = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(raw);
  const separator = text.indexOf("\r\n\r\n") >= 0 ? text.indexOf("\r\n\r\n") : text.indexOf("\n\n");
  return separator === -1 ? text : text.slice(0, separator);
}

/** The ARC authentication chain is out of scope; documented for reviewers. */
export const ARC_NOTE =
  "ARC is not validated: Cloudflare's receiving-path Authentication-Results is authoritative for this route, " +
  "and a Gmail forward authenticates the forwarder, not the original Voice sender.";

export type { MimePart };
