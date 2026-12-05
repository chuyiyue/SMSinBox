// Bounded email body reader. The MIME body is attacker-influenced, so the core
// enforces a hard byte cap in one place (and plugins must still validate).

export async function readStreamLimited(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error("email_body_too_large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock?.();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Source authentication is a launch gate (§GV §6). Cloudflare does not expose a
 * trustworthy per-message authentication result to Email Workers, so a message
 * from a forwarded Gmail will not carry trustworthy DKIM/ARC. We therefore do
 * NOT accept bare `From`/`Return-Path`/`Authentication-Results` as proof.
 *
 * This parser only extracts headers the plugin may use to disambiguate the two
 * Gmail-specific emails (forwarding confirmation vs. a real Voice SMS). It
 * never returns the From header as an authenticated identity.
 */
export interface TrustedHeaders {
  from: string;
  subject: string;
  messageId: string;
  to: string;
  contentType: string;
  date: string;
}

export function readHeaders(headers: Headers): TrustedHeaders {
  const take = (name: string) => (headers.get(name) ?? "").slice(0, 512);
  return {
    from: take("from"),
    subject: decodeMimeHeader(take("subject")),
    messageId: take("message-id"),
    to: take("to"),
    contentType: take("content-type"),
    date: take("date"),
  };
}

// RFC 2047 encoded-word, enough for `=?UTF-8?B?...?=` and `=?UTF-8?Q?...?=`.
export function decodeMimeHeader(value: string): string {
  return value.replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (whole, charset, encoding, text) => {
    if (!/^utf-?8$/i.test(String(charset).trim())) return whole;
    try {
      if (String(encoding).toLowerCase() === "b") return decodeBase64Text(text);
      return decodeQuotedPrintable(text.replace(/_/g, " "));
    } catch {
      return whole;
    }
  });
}

function decodeBase64Text(text: string): string {
  const binary = atob(text);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/** Decode a quoted-printable body/segment to text (used by the GV parser). */
export function decodeQuotedPrintable(text: string): string {
  const withoutSoftBreaks = text.replace(/=\r?\n/g, "");
  const bytes: number[] = [];
  for (let index = 0; index < withoutSoftBreaks.length; index += 1) {
    const char = withoutSoftBreaks[index];
    if (char === "=" && /^[0-9A-Fa-f]{2}$/.test(withoutSoftBreaks.slice(index + 1, index + 3))) {
      bytes.push(parseInt(withoutSoftBreaks.slice(index + 1, index + 3), 16));
      index += 2;
      continue;
    }
    bytes.push(char.charCodeAt(0) & 0xff);
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}
