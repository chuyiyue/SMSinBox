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
