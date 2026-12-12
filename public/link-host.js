// Destination host for an auto-linked SMS URL.
//
// The link text stays the raw URL from the message. The parsed hostname is
// shown as well, in ASCII (punycode), so a lookalike or userinfo trick is
// visible before hover or click. A failed parse yields an empty host and
// the caller still renders the original link.

const URL_RE = /https?:\/\/[^\s<>"']+/gi;
const TRAILING_PUNCTUATION = /[.,);:，。、]$/;

export function linkDestinationHost(href) {
  try {
    const url = new URL(href);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    return url.hostname;
  } catch {
    return "";
  }
}

// Strict validator for Gmail's own verify-forwarding route (A08, audit
// 2026-12-12): ONLY https://mail-settings.google.com/mail/vf-<token> and
// https://mail.google.com/mail/vf-<token> qualify. Port, userinfo and path
// boundaries are all checked: any explicit port, any userinfo, an empty
// token, extra path segments, and the /mail/uf-... cancel form are refused.
// Everything else stays plain text — never a clickable confirm button.
const GMAIL_VERIFY_FORWARD_HOSTS = new Set(["mail-settings.google.com", "mail.google.com"]);
const GMAIL_VERIFY_FORWARD_PATH = /^\/mail\/vf-[^/]+$/;

export function isGmailVerifyForwardUrl(href) {
  try {
    const url = new URL(String(href));
    if (url.protocol !== "https:") return false;
    if (!GMAIL_VERIFY_FORWARD_HOSTS.has(url.hostname)) return false;
    // url.port is "" for the default 443; any explicit port is refused.
    if (url.port !== "") return false;
    if (url.username !== "" || url.password !== "") return false;
    return GMAIL_VERIFY_FORWARD_PATH.test(url.pathname);
  } catch {
    return false;
  }
}

// Split message text into plain runs and link runs. Trailing punctuation
// stays outside the link, matching the previous appendLinked behavior.
export function linkifySegments(text) {
  const source = String(text);
  const segments = [];
  let last = 0;
  for (const match of source.matchAll(new RegExp(URL_RE.source, "gi"))) {
    const index = match.index ?? 0;
    if (index > last) segments.push({ type: "text", text: source.slice(last, index) });
    let href = match[0];
    let trailing = "";
    while (TRAILING_PUNCTUATION.test(href)) {
      trailing = href.slice(-1) + trailing;
      href = href.slice(0, -1);
    }
    if (href) segments.push({ type: "link", href, host: linkDestinationHost(href) });
    if (trailing) segments.push({ type: "text", text: trailing });
    last = index + match[0].length;
  }
  if (last < source.length) segments.push({ type: "text", text: source.slice(last) });
  return segments;
}
