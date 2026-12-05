// Hand-written MIME reader for the inbound email path.
//
// Deliberately dependency-free: the design suggested postal-mime, but adding a
// runtime dependency is a shared-node_modules decision that this branch must
// not make unilaterally. This parser covers the shapes the fixtures exercise
// (plain text, HTML, multipart/alternative, multipart/mixed, base64 and
// quoted-printable, UTF-8 / Latin-1). It is NOT verified against real forwarded
// Google Voice mail — see REPORT-GV.md. It never executes scripts, never loads
// remote resources, and never returns raw HTML to a caller for rendering: HTML
// is flattened to text here.

export const MAX_EMAIL_BYTES = 512 * 1024;
export const MAX_DECODED_BODY_BYTES = 64 * 1024;
export const MAX_MIME_DEPTH = 12;
export const MAX_MIME_PARTS = 60;

export interface EmailHeader {
  name: string;
  value: string;
}

export interface ParsedEmail {
  headers: EmailHeader[];
  subject: string;
  from: string;
  messageId: string | null;
  date: number | null;
  /** Flattened body text (text/plain preferred, HTML converted to text). */
  text: string;
  partCount: number;
  truncated: boolean;
}

export class MimeError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

interface Leaf {
  type: string;
  text: string;
}

interface WalkState {
  partCount: number;
  truncated: boolean;
}

/**
 * Parse a raw RFC 822 message. Throws MimeError for structurally broken input
 * so the caller can record a parse failure without touching any content.
 */
export function parseEmail(raw: Uint8Array): ParsedEmail {
  if (raw.byteLength > MAX_EMAIL_BYTES) throw new MimeError("too_large");
  const { headerBytes } = splitHeaderBody(raw);
  const headers = parseHeaders(decodeLatin1(headerBytes));
  const state: WalkState = { partCount: 0, truncated: false };
  const leaves: Leaf[] = [];
  // Walk the whole message so every entity (top-level and multipart children)
  // is split into its own headers + body exactly once.
  walkEntity(raw, 0, state, leaves);

  const plain = leaves.filter((leaf) => leaf.type === "text/plain");
  const html = leaves.filter((leaf) => leaf.type === "text/html");
  let text = plain.map((leaf) => leaf.text).join("\n").trim();
  if (!text) {
    const fromHtml = html.map((leaf) => htmlToText(leaf.text)).join("\n").trim();
    text = fromHtml;
  }
  if (text.length > MAX_DECODED_BODY_BYTES) {
    text = text.slice(0, MAX_DECODED_BODY_BYTES);
    state.truncated = true;
  }

  return {
    headers,
    subject: decodeHeaderWords(headerValue(headers, "subject") ?? ""),
    from: decodeHeaderWords(headerValue(headers, "from") ?? ""),
    messageId: normalizeMessageId(headerValue(headers, "message-id")),
    date: parseDate(headerValue(headers, "date")),
    text,
    partCount: state.partCount,
    truncated: state.truncated,
  };
}

export function headerValues(headers: EmailHeader[], name: string): string[] {
  const lower = name.toLowerCase();
  return headers.filter((header) => header.name.toLowerCase() === lower).map((header) => header.value);
}

export function headerValue(headers: EmailHeader[], name: string): string | undefined {
  return headerValues(headers, name)[0];
}

/** Read a byte stream up to a hard cap without buffering more than allowed. */
export async function readStreamCapped(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<{ bytes: Uint8Array | null; size: number }> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return { bytes: null, size: total };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, size: total };
}

function splitHeaderBody(raw: Uint8Array): { headerBytes: Uint8Array; body: Uint8Array } {
  for (let i = 0; i + 3 < raw.byteLength; i += 1) {
    if (raw[i] === 0x0d && raw[i + 1] === 0x0a && raw[i + 2] === 0x0d && raw[i + 3] === 0x0a) {
      return { headerBytes: raw.subarray(0, i), body: raw.subarray(i + 4) };
    }
  }
  for (let i = 0; i + 1 < raw.byteLength; i += 1) {
    if (raw[i] === 0x0a && raw[i + 1] === 0x0a) {
      return { headerBytes: raw.subarray(0, i), body: raw.subarray(i + 2) };
    }
  }
  return { headerBytes: raw, body: new Uint8Array() };
}

function parseHeaders(block: string): EmailHeader[] {
  const headers: EmailHeader[] = [];
  let current: EmailHeader | null = null;
  for (const line of block.split(/\r?\n/)) {
    if (line.length === 0) continue;
    if (/^[ \t]/.test(line) && current) {
      current.value += ` ${line.trim()}`;
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    current = { name: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim() };
    headers.push(current);
  }
  return headers;
}

function walkEntity(bytes: Uint8Array, depth: number, state: WalkState, out: Leaf[]): void {
  if (depth > MAX_MIME_DEPTH) throw new MimeError("too_deep");
  const { headerBytes, body } = splitHeaderBody(bytes);
  const headers = parseHeaders(decodeLatin1(headerBytes));
  const contentType = parseContentType(headerValue(headers, "content-type") ?? "text/plain");
  const encoding = (headerValue(headers, "content-transfer-encoding") ?? "7bit").trim().toLowerCase();
  const disposition = (headerValue(headers, "content-disposition") ?? "").toLowerCase();

  if (contentType.type.startsWith("multipart/")) {
    const boundary = contentType.params.boundary;
    if (!boundary) throw new MimeError("multipart_no_boundary");
    for (const child of splitMultipart(body, boundary)) {
      walkEntity(child, depth + 1, state, out);
    }
    return;
  }

  state.partCount += 1;
  if (state.partCount > MAX_MIME_PARTS) throw new MimeError("too_many_parts");
  if (disposition.startsWith("attachment")) return;
  if (contentType.type !== "text/plain" && contentType.type !== "text/html") return;

  const decoded = decodeTransfer(body, encoding);
  const charset = contentType.params.charset ?? "utf-8";
  out.push({ type: contentType.type, text: decodeCharset(decoded, charset) });
}

function splitMultipart(body: Uint8Array, boundary: string): Uint8Array[] {
  const text = decodeLatin1(body);
  const marker = `--${boundary}`;
  const parts: Uint8Array[] = [];
  const segments = text.split(marker);
  // Drop the preamble (segment 0). Every later segment starts with CRLF.
  for (let index = 1; index < segments.length; index += 1) {
    let segment = segments[index];
    if (segment.startsWith("--")) break;
    segment = segment.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
    parts.push(encodeLatin1(segment));
  }
  return parts;
}

function parseContentType(value: string): { type: string; params: Record<string, string> } {
  const [rawType, ...rest] = value.split(";");
  const params: Record<string, string> = {};
  for (const part of rest) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    let val = part.slice(eq + 1).trim();
    if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
    if (key) params[key] = val;
  }
  return { type: (rawType ?? "text/plain").trim().toLowerCase(), params };
}

function decodeTransfer(body: Uint8Array, encoding: string): Uint8Array {
  if (encoding === "base64") return decodeBase64(decodeLatin1(body));
  if (encoding === "quoted-printable") return decodeQuotedPrintable(body);
  return body;
}

function decodeBase64(text: string): Uint8Array {
  const clean = text.replace(/[^A-Za-z0-9+/=]/g, "");
  if (!clean) return new Uint8Array();
  try {
    const binary = atob(clean);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return new Uint8Array();
  }
}

function decodeQuotedPrintable(body: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < body.length; i += 1) {
    const byte = body[i]!;
    if (byte !== 0x3d) {
      out.push(byte);
      continue;
    }
    const next = body[i + 1];
    if (next === 0x0d && body[i + 2] === 0x0a) {
      i += 2;
      continue;
    }
    if (next === 0x0a) {
      i += 1;
      continue;
    }
    const hex = String.fromCharCode(body[i + 1] ?? 0, body[i + 2] ?? 0);
    if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
      out.push(parseInt(hex, 16));
      i += 2;
    } else {
      out.push(byte);
    }
  }
  return Uint8Array.from(out);
}

function decodeCharset(bytes: Uint8Array, charset: string): string {
  const normalized = charset.trim().toLowerCase();
  // Only utf-8 is decoded with TextDecoder (universally supported). The
  // single-byte Latin-1 family is decoded by hand so workerd and node agree.
  if (normalized === "" || normalized === "utf-8" || normalized === "utf8") {
    try {
      return new TextDecoder("utf-8").decode(bytes);
    } catch {
      return decodeLatin1(bytes);
    }
  }
  if (normalized === "us-ascii" || normalized === "ascii" ||
      normalized === "iso-8859-1" || normalized === "latin1" ||
      normalized === "windows-1252") {
    return decodeLatin1(bytes);
  }
  try {
    return new TextDecoder("utf-8").decode(bytes);
  } catch {
    return decodeLatin1(bytes);
  }
}

/** RFC 2047 encoded words, used for Subject and From display names. */
function decodeHeaderWords(value: string): string {
  return value.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_match, charset: string, enc: string, data: string) => {
    try {
      if (enc.toUpperCase() === "B") return decodeCharset(decodeBase64(data), charset);
      return decodeCharset(decodeQuotedPrintable(encodeLatin1(data.replace(/_/g, " "))), charset);
    } catch {
      return "";
    }
  });
}

/** Convert HTML to readable text without rendering or fetching anything. */
export function htmlToText(html: string): string {
  let text = html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ");
  text = text
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  text = text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
  return text
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function normalizeMessageId(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 320) return null;
  return trimmed;
}

function parseDate(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function decodeLatin1(bytes: Uint8Array): string {
  let result = "";
  const chunk = 8192;
  for (let i = 0; i < bytes.length; i += chunk) {
    result += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return result;
}

function encodeLatin1(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i) & 0xff;
  return bytes;
}
