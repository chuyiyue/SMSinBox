// Source verification for forwarded Gmail -> Cloudflare Email Routing.
//
// What can actually be proven (and what cannot), per 02 v4 §10 and
// Cloudflare's Email Workers docs:
//   - Cloudflare prepends `Authentication-Results: mx.cloudflare.net; ...` on
//     the receiving path. It must be read from the RAW MIME, only the FIRST
//     such field, and only if its authserv-id is exactly `mx.cloudflare.net`.
//     `message.headers.get("authentication-results")` is explicitly unsafe
//     (Headers joins repeated fields), so we never use it.
//   - A Gmail forward keeps the ORIGINAL Google/Voice sender in From. The
//     Cloudflare DMARC result is computed over that original message: a pass
//     proves the original sender's DKIM survived the forward. A fail/none
//     means the forward may have broken authentication — that is NOT proof of
//     a forgery, and per v4 it must surface as "uncertain" (quarantine for
//     admin review) instead of a flat reject that would also eat genuine
//     forwards.
//   - We never mechanically require the ORIGINAL SPF to pass (a forward
//     legitimately breaks it) and never trust a mail-supplied
//     Authentication-Results whose authserv-id is not Cloudflare's.
export interface AuthResult {
  /** authserv-id of the first Authentication-Results field, lowercased. */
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

/**
 * Source domains accepted as a legitimate (receiving-chain-authenticated)
 * author: the Voice notification senders and Gmail itself. Membership is only
 * consulted AFTER Cloudflare's own DMARC pass, so it never acts on a
 * self-declared From.
 */
export const AUTHENTICATED_SOURCE_DOMAINS = [
  "gmail.com",
  "googlemail.com",
  "google.com",
  "txt.voice.google.com",
  "voice.google.com",
] as const;

export type SourceVerdict =
  | { ok: true; auth: AuthResult }
  /** No trusted receiving-chain evidence at all: reject, never store. */
  | { ok: false; reason: "auth_unavailable" | "not_cloudflare_mx" }
  /** Cloudflare's evidence exists but is inconclusive: quarantine, do not claim verification (v4 §10). */
  | { ok: false; reason: "auth_uncertain"; auth: AuthResult };

/**
 * Decide what the FIRST Authentication-Results field proves. Only Cloudflare's
 * own field counts as receiving-chain evidence; a DMARC pass for an accepted
 * source domain is the only path to "verified". Everything inconclusive is
 * `auth_uncertain` so the caller quarantines it for admin review instead of
 * silently trusting or rejecting it.
 */
export function verifySource(rawText: string, envelopeSender: string): SourceVerdict {
  const field = firstAuthResultsField(rawText);
  if (!field) return { ok: false, reason: "auth_unavailable" };
  const auth = parseAuthenticationResults(field);
  if (auth.authservId !== "mx.cloudflare.net") return { ok: false, reason: "not_cloudflare_mx" };

  const fromDomain = auth.headerFromDomain ?? domainOf(envelopeSender);
  if (auth.dmarc !== "pass" || !fromDomain || !AUTHENTICATED_SOURCE_DOMAINS.includes(fromDomain as never)) {
    // A forward can break the original message's authentication (v4 §10); an
    // unknown authenticated domain is equally not something we may trust.
    return { ok: false, reason: "auth_uncertain", auth };
  }
  return { ok: true, auth };
}

export function domainOf(address: string): string | null {
  const at = address.lastIndexOf("@");
  if (at <= 0 || at === address.length - 1) return null;
  return address.slice(at + 1).trim().toLowerCase() || null;
}

/**
 * Extract the addr-spec from a decoded From header value, tolerating the
 * display-name form (`Google Voice <voice-noreply@google.com>`). Returns the
 * lowercased addr-spec, or null when the header carries no address. Used to
 * bind the visible sender to the DMARC-authenticated domain (A02): a
 * domain-level pass alone never proves the specific forwarding account.
 */
export function addressOfHeader(value: string): string | null {
  const bracket = /<([^<>@\s]+@[^<>@\s]+)>/.exec(value);
  if (bracket) return bracket[1].toLowerCase();
  const bare = /[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+/.exec(value);
  return bare ? bare[0].toLowerCase() : null;
}

/** Read the raw text of the top-level header block from raw MIME bytes. */
export function headerBlockOf(raw: Uint8Array): string {
  const text = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(raw);
  const separator = text.indexOf("\r\n\r\n") >= 0 ? text.indexOf("\r\n\r\n") : text.indexOf("\n\n");
  return separator === -1 ? text : text.slice(0, separator);
}

