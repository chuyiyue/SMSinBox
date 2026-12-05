// Minimal, dependency-free MIME parser for the text/plain body of a forwarded
// Google Voice email. Bounded and defensive: it never fetches remote parts,
// never executes HTML, and returns plain text only.
import { decodeQuotedPrintable } from "../core/email-limits";
import { decodeMimeHeader } from "../core/email-limits";

export const MAX_MIME_DEPTH = 8;
export const MAX_PARTS = 50;
export const MAX_DECODED_BYTES = 64 * 1024;

export interface MimePart {
  headers: Map<string, string>;
  contentType: string;
  body: string;
}

export class MimeError extends Error {}

/** Split "Header: value" lines from a body at the first blank line. */
function splitHeadersAndBody(raw: string): { headers: Map<string, string>; body: string } {
  const separator = raw.indexOf("\r\n\r\n") >= 0 ? "\r\n\r\n" : "\n\n";
  const index = raw.indexOf(separator);
  if (index === -1) return { headers: parseHeaders(raw), body: "" };
  return { headers: parseHeaders(raw.slice(0, index)), body: raw.slice(index + separator.length) };
}

function parseHeaders(block: string): Map<string, string> {
  const headers = new Map<string, string>();
  // Unfold continuation lines before splitting.
  const unfolded = block.replace(/\r?\n[ \t]+/g, " ");
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    if (!name || headers.has(name)) continue;
    headers.set(name, line.slice(colon + 1).trim());
  }
  return headers;
}

function boundaryOf(contentType: string): string | null {
  const match = /boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  return match ? (match[1] ?? match[2] ?? null) : null;
}

function charsetOf(contentType: string): string {
  const match = /charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType);
  const label = match?.[1]?.toLowerCase() ?? "utf-8";
  // Only allow labels TextDecoder knows; anything else is treated as utf-8.
  try {
    new TextDecoder(label);
    return label;
  } catch {
    return "utf-8";
  }
}

function decodeBody(part: MimePart, raw: string): string {
  const transfer = (part.headers.get("content-transfer-encoding") ?? "").toLowerCase();
  if (transfer === "base64") {
    try {
      const clean = raw.replace(/[\r\n]+/g, "");
      const binary = atob(clean);
      const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
      return new TextDecoder(charsetOf(part.contentType)).decode(bytes);
    } catch {
      throw new MimeError("invalid_base64");
    }
  }
  if (transfer === "quoted-printable") return decodeQuotedPrintable(raw);
  return raw;
}

interface ParsedMultipart {
  parts: MimePart[];
  depth: number;
}

function parseMultipart(contentType: string, body: string, depth: number, budget: { parts: number }): ParsedMultipart {
  if (depth > MAX_MIME_DEPTH) throw new MimeError("too_deep");
  const boundary = boundaryOf(contentType);
  if (!boundary) throw new MimeError("missing_boundary");
  const segments = body.split(`--${boundary}`);
  const parts: MimePart[] = [];
  for (const segment of segments) {
    const trimmed = segment.replace(/^\r?\n/, "");
    if (!trimmed || trimmed.startsWith("--")) continue;
    budget.parts += 1;
    if (budget.parts > MAX_PARTS) throw new MimeError("too_many_parts");
    const { headers, body: inner } = splitHeadersAndBody(trimmed);
    const partType = headers.get("content-type") ?? "text/plain";
    if (partType.toLowerCase().startsWith("multipart/")) {
      parts.push(...parseMultipart(partType, inner, depth + 1, budget).parts);
      continue;
    }
    parts.push({ headers, contentType: partType, body: inner });
  }
  return { parts, depth };
}

/**
 * Parse raw MIME bytes into a bounded list of leaf parts. Throws MimeError on
 * structural abuse (depth/parts) rather than guessing.
 */
export function parseMime(bytes: Uint8Array): { headers: Map<string, string>; parts: MimePart[] } {
  const raw = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(bytes);
  const { headers, body } = splitHeadersAndBody(raw);
  const contentType = headers.get("content-type") ?? "text/plain";
  if (contentType.toLowerCase().startsWith("multipart/")) {
    const { parts } = parseMultipart(contentType, body, 0, { parts: 0 });
    return { headers, parts };
  }
  return { headers, parts: [{ headers, contentType, body }] };
}

/** Decode a part's body with its transfer encoding + charset, capped. */
export function decodedPartText(part: MimePart): string {
  const decoded = decodeBody(part, part.body);
  if (decoded.length > MAX_DECODED_BYTES * 2) throw new MimeError("decoded_too_large");
  return decoded.slice(0, MAX_DECODED_BYTES);
}

/** The first text/plain (or text/html stripped to text) body, for the parser. */
export function primaryTextPart(parts: MimePart[]): { text: string; html: boolean } | null {
  let html: string | null = null;
  for (const part of parts) {
    const type = part.contentType.split(";")[0].trim().toLowerCase();
    if (type === "text/plain") return { text: decodedPartText(part), html: false };
    if (type === "text/html" && html === null) html = decodedPartText(part);
  }
  if (html !== null) return { text: stripHtml(html), html: true };
  return null;
}

/** Conservative HTML-to-text: drop tags/scripts, keep entities sparse. */
export function stripHtml(input: string): string {
  return input
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Decode a header value once (subject has encoded-words). */
export function decodedHeader(headers: Map<string, string>, name: string): string {
  const value = headers.get(name.toLowerCase()) ?? "";
  return value ? decodeMimeHeader(value) : "";
}
