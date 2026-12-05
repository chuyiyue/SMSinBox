// Source authentication for inbound mail.
//
// This is the launch gate from the design: a message may only become an SMS
// when a cryptographic signature proves the From domain, verified against the
// key published in DNS. We deliberately do NOT trust From, Return-Path,
// Subject, Message-ID, or any Authentication-Results / Received-SPF header the
// sender could forge. There is no "allow anyway" switch: when a signature
// cannot be verified the message is refused and the reason is recorded.
//
// Covered: DKIM (RFC 6376) with rsa-sha256 and ed25519-sha256, simple/relaxed
// canonicalization, header alignment to the From domain. Not covered: ARC
// chain validation. Gmail's forwarding hop can break the original Voice DKIM;
// in that case this module refuses until ARC support (or a different intake
// architecture) is added. That limitation is documented in REPORT-GV.md and is
// why the feature stays off by default.

import { headerValues, type EmailHeader } from "./mime";

export type SourceAuthReason =
  | "verified"
  | "no_dkim_signature"
  | "dkim_invalid"
  | "dkim_unaligned"
  | "dkim_untrusted_signer"
  | "key_unavailable"
  | "unsupported_algorithm"
  | "verification_error";

export interface SourceAuthResult {
  ok: boolean;
  reason: SourceAuthReason;
  /** Verified signing domain (the d= tag), only when ok. */
  signer?: string;
  /** Detail for logs; never contains mail content. */
  detail?: string;
}

export type DnsTxtResolver = (name: string) => Promise<string[]>;

export interface SourceAuthOptions {
  resolver?: DnsTxtResolver;
  /**
   * Signer domains accepted as a Google source. Defaults to the provisional
   * Google set. This is a trust configuration, not a bypass: an unlisted
   * signer is refused even when the signature verifies.
   */
  trustedSignerDomains?: string[];
  now?: number;
}

// Provisional: the Voice/Gmail DKIM signing domains to expect. Must be
// confirmed against real forwarded samples before enabling in production.
export const DEFAULT_TRUSTED_SIGNERS = ["google.com", "gmail.com", "googlemail.com"];

const MAX_SIGNATURES = 5;
const DNS_TIMEOUT_MS = 4000;

export async function authenticateSource(
  headers: EmailHeader[],
  raw: Uint8Array,
  fromHeader: string,
  options: SourceAuthOptions = {},
): Promise<SourceAuthResult> {
  const trusted = (options.trustedSignerDomains ?? DEFAULT_TRUSTED_SIGNERS).map((d) => d.trim().toLowerCase());
  const fromDomain = extractAddressDomain(fromHeader);
  if (!fromDomain) return { ok: false, reason: "dkim_unaligned", detail: "unparsable_from" };

  const signatures = headerValues(headers, "dkim-signature").slice(0, MAX_SIGNATURES);
  if (signatures.length === 0) return { ok: false, reason: "no_dkim_signature" };

  const resolver = options.resolver ?? dnsOverHttpsResolver;
  let sawUnaligned = false;
  let sawUntrusted = false;

  for (const signature of signatures) {
    const parsed = parseSignature(signature);
    if (!parsed) continue;
    if (parsed.algorithm !== "rsa-sha256" && parsed.algorithm !== "ed25519-sha256") {
      continue;
    }
    let verified: boolean;
    try {
      verified = await verifySignature(parsed, signature, headers, raw, resolver, options.now ?? Date.now());
    } catch (error) {
      if (error instanceof KeyUnavailableError) return { ok: false, reason: "key_unavailable", detail: parsed.domain };
      if (error instanceof UnsupportedAlgorithmError) continue;
      return { ok: false, reason: "verification_error", detail: parsed.domain };
    }
    if (!verified) continue;

    // The signature covers a claimed domain. It only authenticates the sender
    // when that domain aligns with the visible From.
    if (!domainAligns(parsed.domain, fromDomain)) {
      sawUnaligned = true;
      continue;
    }
    if (!signerTrusted(parsed.domain, trusted)) {
      sawUntrusted = true;
      continue;
    }
    return { ok: true, reason: "verified", signer: parsed.domain };
  }

  if (sawUntrusted) return { ok: false, reason: "dkim_untrusted_signer" };
  if (sawUnaligned) return { ok: false, reason: "dkim_unaligned" };
  return { ok: false, reason: "dkim_invalid" };
}

/** Turn a raw From header ("Name <a@b.com>") into its domain. */
export function extractAddressDomain(from: string): string | null {
  const angle = /<([^<>]+)>/.exec(from);
  const address = (angle ? angle[1] : from).trim();
  const at = address.lastIndexOf("@");
  if (at <= 0 || at === address.length - 1) return null;
  const domain = address.slice(at + 1).trim().toLowerCase().replace(/[>;,\s]+$/, "");
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain) ? domain : null;
}

// Relaxed alignment: signing domain equals or is a parent of the From domain,
// or the From domain is a subdomain of the signer.
export function domainAligns(signer: string, fromDomain: string): boolean {
  const s = signer.toLowerCase();
  const f = fromDomain.toLowerCase();
  return s === f || f.endsWith(`.${s}`) || s.endsWith(`.${f}`);
}

function signerTrusted(signer: string, trusted: string[]): boolean {
  const s = signer.toLowerCase();
  return trusted.some((domain) => s === domain || s.endsWith(`.${domain}`));
}

interface ParsedSignature {
  domain: string;
  selector: string;
  algorithm: "rsa-sha256" | "ed25519-sha256";
  headers: string[];
  bodyHash: string;
  signature: string;
  canonicalizationHeader: "simple" | "relaxed";
  canonicalizationBody: "simple" | "relaxed";
  timestamp: number | null;
  expires: number | null;
  rawTags: Record<string, string>;
}

function parseSignature(value: string): ParsedSignature | null {
  const tags: Record<string, string> = {};
  for (const part of value.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    const val = part.slice(eq + 1).trim();
    if (key && !(key in tags)) tags[key] = val;
  }
  if (!tags.v || tags.v !== "1") return null;
  if (!tags.d || !tags.s || !tags.h || !tags.bh || !tags.b) return null;
  if (!tags.a) return null;
  const algorithm = tags.a.trim().toLowerCase();
  if (algorithm !== "rsa-sha256" && algorithm !== "ed25519-sha256") return null;
  const canon = (tags.c ?? "simple/simple").split("/");
  const headerC = canon[0] === "relaxed" ? "relaxed" : "simple";
  const bodyC = canon[1] === "relaxed" ? "relaxed" : "simple";
  const headers = tags.h.split(":").map((h) => h.trim().toLowerCase()).filter(Boolean);
  if (!headers.includes("from")) return null;
  return {
    domain: tags.d.trim().toLowerCase(),
    selector: tags.s.trim(),
    algorithm,
    headers,
    bodyHash: tags.bh.trim(),
    signature: tags.b.trim(),
    canonicalizationHeader: headerC,
    canonicalizationBody: bodyC,
    timestamp: tags.t ? Number(tags.t) : null,
    expires: tags.x ? Number(tags.x) : null,
    rawTags: tags,
  };
}

class KeyUnavailableError extends Error {}
class UnsupportedAlgorithmError extends Error {}

async function verifySignature(
  parsed: ParsedSignature,
  signatureHeader: string,
  headers: EmailHeader[],
  raw: Uint8Array,
  resolver: DnsTxtResolver,
  now: number,
): Promise<boolean> {
  if (parsed.timestamp !== null && Number.isFinite(parsed.timestamp) && parsed.timestamp > now + 300_000) return false;
  if (parsed.expires !== null && Number.isFinite(parsed.expires) && parsed.expires < now) return false;

  // 1. Body hash over the canonicalized body.
  const body = bodyOf(raw);
  const canonicalBody = canonicalizeBody(body, parsed.canonicalizationBody);
  const computedBodyHash = await sha256Base64(canonicalBody);
  if (computedBodyHash !== parsed.bodyHash) return false;

  // 2. Rebuild the signed header block with b= emptied.
  const headerBlock = buildSignedHeaders(parsed, headers, signatureHeader);
  if (headerBlock === null) return false;

  // 3. Fetch the public key from DNS and verify.
  const key = await fetchPublicKey(parsed, resolver);
  if (!key) throw new KeyUnavailableError("no_key");
  const data = new TextEncoder().encode(headerBlock);
  const signature = base64ToBytes(parsed.signature);
  if (!signature) return false;
  if (parsed.algorithm === "rsa-sha256") {
    if (key.kind !== "rsa") return false;
    return crypto.subtle.verify({ name: "RSASSA-PKCS1-v1_5" }, key.key, copyToArrayBuffer(signature), copyToArrayBuffer(data));
  }
  if (key.kind !== "ed25519") return false;
  return crypto.subtle.verify({ name: "Ed25519" }, key.key, copyToArrayBuffer(signature), copyToArrayBuffer(data));
}

interface PublicKey {
  kind: "rsa" | "ed25519";
  key: CryptoKey;
}

async function fetchPublicKey(parsed: ParsedSignature, resolver: DnsTxtResolver): Promise<PublicKey | null> {
  const name = `${parsed.selector}._domainkey.${parsed.domain}`;
  const records = await resolver(name);
  for (const record of records) {
    const tags = parseKeyRecord(record);
    if (!tags.p) continue;
    const keyType = (tags.k ?? (parsed.algorithm === "ed25519-sha256" ? "ed25519" : "rsa")).toLowerCase();
    const der = base64ToBytes(tags.p.replace(/\s+/g, ""));
    if (!der) continue;
    try {
      if (keyType === "rsa") {
        const key = await crypto.subtle.importKey(
          "spki", copyToArrayBuffer(der), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"],
        );
        return { kind: "rsa", key };
      }
      if (keyType === "ed25519") {
        const key = await crypto.subtle.importKey("spki", copyToArrayBuffer(der), { name: "Ed25519" }, false, ["verify"]);
        return { kind: "ed25519", key };
      }
      throw new UnsupportedAlgorithmError("key_type");
    } catch (error) {
      if (error instanceof UnsupportedAlgorithmError) throw error;
      continue;
    }
  }
  return null;
}

function parseKeyRecord(record: string): Record<string, string> {
  const tags: Record<string, string> = {};
  for (const part of record.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    tags[part.slice(0, eq).trim().toLowerCase()] = part.slice(eq + 1).trim();
  }
  return tags;
}

function bodyOf(raw: Uint8Array): string {
  for (let i = 0; i + 3 < raw.byteLength; i += 1) {
    if (raw[i] === 0x0d && raw[i + 1] === 0x0a && raw[i + 2] === 0x0d && raw[i + 3] === 0x0a) {
      return latin1(raw.subarray(i + 4));
    }
  }
  for (let i = 0; i + 1 < raw.byteLength; i += 1) {
    if (raw[i] === 0x0a && raw[i + 1] === 0x0a) return latin1(raw.subarray(i + 2));
  }
  return "";
}

function buildSignedHeaders(
  parsed: ParsedSignature,
  headers: EmailHeader[],
  signatureHeader: string,
): string | null {
  // Index header values by lowercase name, preserving order (last = most
  // recent). A name repeated in h= consumes successive values from the end.
  const byName = new Map<string, string[]>();
  for (const header of headers) {
    const key = header.name.toLowerCase();
    const list = byName.get(key) ?? [];
    list.push(`${header.name}: ${header.value}`);
    byName.set(key, list);
  }
  // The DKIM-Signature being verified must be the last of its name.
  const dkimValues = byName.get("dkim-signature") ?? [];
  const dkimIndex = dkimValues.findIndex((h) => h.endsWith(signatureHeader));
  if (dkimIndex >= 0) dkimValues.splice(dkimIndex, 1);

  const parts: string[] = [];
  for (const name of parsed.headers) {
    const values = byName.get(name);
    if (!values || values.length === 0) {
      if (name === "from") return null;
      // A missing signed header is treated as an empty value per RFC 6376.
      parts.push(canonicalizeHeader(`${name}:`, parsed.canonicalizationHeader));
      continue;
    }
    const value = values.pop()!;
    parts.push(canonicalizeHeader(value, parsed.canonicalizationHeader));
  }
  // The dividing DKIM-Signature header, with its b= value stripped.
  const stripped = signatureHeader.replace(/(\bb\s*=\s*)[^;]*/i, "$1");
  parts.push(canonicalizeHeader(`DKIM-Signature: ${stripped}`, parsed.canonicalizationHeader));
  return parts.join("");
}

function canonicalizeHeader(header: string, mode: "simple" | "relaxed"): string {
  if (mode === "simple") return `${header}\r\n`;
  const colon = header.indexOf(":");
  const name = header.slice(0, colon).trim().toLowerCase();
  let value = header.slice(colon + 1).replace(/\r\n(?=[ \t])/g, "").replace(/[\t ]+/g, " ").trim();
  return `${name}:${value}\r\n`;
}

function canonicalizeBody(body: string, mode: "simple" | "relaxed"): string {
  const normalized = body.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    if (mode === "relaxed") lines[i] = lines[i]!.replace(/[ \t]+/g, " ").replace(/[ \t]+$/, "");
    else lines[i] = lines[i]!;
  }
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const joined = lines.join("\r\n");
  return joined.length === 0 ? "\r\n" : `${joined}\r\n`;
}

async function sha256Base64(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return bytesToBase64(new Uint8Array(digest));
}

function base64ToBytes(value: string): Uint8Array | null {
  try {
    const binary = atob(value.replace(/\s+/g, ""));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function copyToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function latin1(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    out += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return out;
}

/** Default resolver: DNS-over-HTTPS TXT lookups to Cloudflare's resolver. */
export const dnsOverHttpsResolver: DnsTxtResolver = async (name: string) => {
  const url = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=TXT`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DNS_TIMEOUT_MS);
  try {
    const response = await fetch(url, { headers: { accept: "application/dns-json" }, signal: controller.signal });
    if (!response.ok) throw new KeyUnavailableError("dns_http");
    const body = (await response.json()) as { Answer?: Array<{ type: number; data: string }> };
    const answers = Array.isArray(body.Answer) ? body.Answer : [];
    return answers
      .filter((answer) => answer.type === 16)
      .map((answer) => answer.data.replace(/^"|"$/g, "").replace(/"\s*"/g, ""));
  } catch (error) {
    if (error instanceof KeyUnavailableError) throw error;
    throw new KeyUnavailableError("dns_failed");
  } finally {
    clearTimeout(timer);
  }
};
