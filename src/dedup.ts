import { sha256Hex } from "./auth";

export const DEDUP_BUCKET_MS = 60_000;

export function normalizeContent(content: string): string {
  return content.replaceAll("\u3000", " ").replace(/\s+/g, " ").trim();
}

export function dedupBucket(receivedAt: number): number {
  return Math.floor(receivedAt / DEDUP_BUCKET_MS);
}

export async function dedupHash(input: {
  deviceId: string;
  from: string;
  content: string;
  receivedAt: number;
}): Promise<string> {
  const material = [
    input.deviceId,
    input.from.trim(),
    normalizeContent(input.content),
    String(dedupBucket(input.receivedAt)),
  ].join("\n");
  return sha256Hex(material);
}

const encoder = new TextEncoder();

export async function importDedupKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", new Uint8Array(raw), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

export async function deriveDedupKey(raw: Uint8Array): Promise<CryptoKey> {
  const root = await crypto.subtle.importKey("raw", new Uint8Array(raw), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32),
      info: encoder.encode("SMSinBox/dedup/HMAC-SHA256/v2"),
    },
    root, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"],
  );
}

export async function dedupMac(key: CryptoKey, material: readonly unknown[]): Promise<string> {
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(JSON.stringify(material)));
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function dedupHashV2(key: CryptoKey, input: Parameters<typeof dedupHash>[0]): Promise<string> {
  return dedupMac(key, [
    "sms-bucket-v2", input.deviceId, input.from.trim(), normalizeContent(input.content), dedupBucket(input.receivedAt),
  ]);
}
