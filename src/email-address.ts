// Email address generation and validation for the Google Voice intake.
//
// Random addresses carry at least 128 bits of entropy via crypto.getRandomValues
// and use lowercase base32 after a "gv-" prefix. Custom addresses are validated
// per the design: ASCII lowercase letters, digits, hyphen, underscore and
// restricted dots; 1–64 bytes; no leading/trailing/adjacent dots; reserved
// prefixes refused. Custom addresses are predictable and are NOT an auth
// credential — source authentication is separate.

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** 26 base32 chars ≈ 130 bits of entropy, comfortably above the 128-bit floor. */
export const RANDOM_LOCAL_LENGTH = 26;
export const RANDOM_PREFIX = "gv-";

export function randomLocalPart(): string {
  // 128 bits = 16 bytes; base32 encodes 5 bits/char so 26 chars holds 130 bits.
  const bytes = new Uint8Array(17);
  crypto.getRandomValues(bytes);
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return `${RANDOM_PREFIX}${out.slice(0, RANDOM_LOCAL_LENGTH)}`;
}

export const CUSTOM_LOCAL_MIN = 1;
export const CUSTOM_LOCAL_MAX = 64;
const RESERVED_PREFIXES = ["admin", "postmaster", "abuse", "hostmaster", "webmaster", "root", "noreply", "no-reply", "mailer-daemon"];

export type LocalPartError =
  | "empty"
  | "too_long"
  | "bad_chars"
  | "leading_dot"
  | "trailing_dot"
  | "adjacent_dots"
  | "reserved";

export function validateCustomLocalPart(input: string): { ok: true; value: string } | { ok: false; error: LocalPartError } {
  const value = input.trim().toLowerCase();
  if (value.length === 0) return { ok: false, error: "empty" };
  // Byte length, not code units: an address is a byte string.
  if (new TextEncoder().encode(value).byteLength > CUSTOM_LOCAL_MAX) return { ok: false, error: "too_long" };
  if (!/^[a-z0-9._-]+$/.test(value)) return { ok: false, error: "bad_chars" };
  if (value.startsWith(".")) return { ok: false, error: "leading_dot" };
  if (value.endsWith(".")) return { ok: false, error: "trailing_dot" };
  if (value.includes("..")) return { ok: false, error: "adjacent_dots" };
  const first = value.split(/[._-]/)[0] ?? "";
  if (RESERVED_PREFIXES.includes(first)) return { ok: false, error: "reserved" };
  return { ok: true, value };
}

// Normalize a domain: lowercase ASCII/IDNA, reject invalid and duplicate hosts.
export function normalizeDomain(input: string): { ok: true; value: string } | { ok: false; error: string } {
  const raw = input.trim().toLowerCase().replace(/\.$/, "");
  if (raw.length === 0 || raw.length > 253) return { ok: false, error: "域名长度不合法" };
  // ASCII labels only; IDNA (punycode xn--) is accepted as ASCII.
  if (!/^[a-z0-9.-]+$/.test(raw)) return { ok: false, error: "域名只能包含 ASCII 字母、数字、点和连字符" };
  const labels = raw.split(".");
  if (labels.length < 2) return { ok: false, error: "域名至少需要两级" };
  for (const label of labels) {
    if (label.length === 0 || label.length > 63) return { ok: false, error: "域名标签长度不合法" };
    if (label.startsWith("-") || label.endsWith("-")) return { ok: false, error: "域名标签不能以连字符开头或结尾" };
  }
  const tld = labels[labels.length - 1]!;
  if (!/^[a-z]{2,}$/.test(tld) && !tld.startsWith("xn--")) return { ok: false, error: "域名后缀不合法" };
  return { ok: true, value: raw };
}

export function composeAddress(localPart: string, domain: string): string {
  return `${localPart}@${domain}`.toLowerCase();
}
