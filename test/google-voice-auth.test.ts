import { describe, expect, it } from "vitest";
import {
  authenticateSource,
  DEFAULT_TRUSTED_SIGNERS,
  domainAligns,
  extractAddressDomain,
} from "../src/sources/email/auth";
import type { EmailHeader } from "../src/sources/email/mime";

// Build a real DKIM signature with WebCrypto so the verifier is exercised
// against actual RSA-SHA256 math rather than a stub. DKIM signing here mirrors
// RFC 6376 relaxed/simple canonicalization.

const encoder = new TextEncoder();

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function sha256Base64(value: string): Promise<string> {
  return base64(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
}

function canonHeader(header: string, mode: "simple" | "relaxed"): string {
  if (mode === "simple") return `${header}\r\n`;
  const colon = header.indexOf(":");
  const name = header.slice(0, colon).trim().toLowerCase();
  const value = header.slice(colon + 1).replace(/\r\n(?=[ \t])/g, "").replace(/[\t ]+/g, " ").trim();
  return `${name}:${value}\r\n`;
}

function canonBody(body: string, mode: "simple" | "relaxed"): string {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    if (mode === "relaxed") lines[i] = lines[i]!.replace(/[ \t]+/g, " ").replace(/[ \t]+$/, "");
  }
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const joined = lines.join("\r\n");
  return joined.length === 0 ? "\r\n" : `${joined}\r\n`;
}

async function buildSignedMessage(options: {
  from: string;
  domain: string;
  selector: string;
  body: string;
  signerDomain?: string;
  algorithm?: "rsa-sha256" | "ed25519-sha256";
}): Promise<{ raw: Uint8Array; headers: EmailHeader[]; publicKeyBase64: string; record: string }> {
  const signerDomain = options.signerDomain ?? options.domain;
  const algorithm = options.algorithm ?? "rsa-sha256";
  const pair = algorithm === "ed25519-sha256"
    ? (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair
    : (await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true, ["sign", "verify"],
    )) as CryptoKeyPair;
  const spki = new Uint8Array((await crypto.subtle.exportKey("spki", pair.publicKey)) as ArrayBuffer);
  const publicKeyBase64 = base64(spki);

  const body = options.body.replace(/\r?\n/g, "\r\n");
  const bodyHash = await sha256Base64(canonBody(body, "relaxed"));
  const signedHeaders = ["from", "subject", "date"];
  const headerLines = [
    `From: ${options.from}`,
    `Subject: New text message from +14155550100`,
    `Date: Mon, 01 Jun 2026 10:00:00 +0000`,
  ];
  const tagList = `v=1; a=${algorithm}; c=relaxed/simple; d=${signerDomain}; s=${options.selector}; ` +
    `h=${signedHeaders.join(":")}; bh=${bodyHash}; b=`;

  let toSign = "";
  for (let i = 0; i < signedHeaders.length; i += 1) {
    toSign += canonHeader(headerLines[i]!, "relaxed");
  }
  toSign += canonHeader(`DKIM-Signature: ${tagList}`, "relaxed");
  const signatureBytes = new Uint8Array(await crypto.subtle.sign(
    algorithm === "ed25519-sha256" ? { name: "Ed25519" } : { name: "RSASSA-PKCS1-v1_5" },
    pair.privateKey,
    encoder.encode(toSign),
  ));
  const dkimHeader = `DKIM-Signature: ${tagList}${base64(signatureBytes)}`;
  const rawText = [dkimHeader, ...headerLines, "", body.replace(/\r\n$/, "")].join("\r\n");
  const raw = encoder.encode(rawText);
  const headers: EmailHeader[] = [
    { name: "DKIM-Signature", value: `${tagList}${base64(signatureBytes)}` },
    { name: "From", value: options.from },
    { name: "Subject", value: "New text message from +14155550100" },
    { name: "Date", value: "Mon, 01 Jun 2026 10:00:00 +0000" },
  ];
  const record = `v=DKIM1; k=${algorithm === "ed25519-sha256" ? "ed25519" : "rsa"}; p=${publicKeyBase64}`;
  return { raw, headers, publicKeyBase64, record };
}

function resolverFor(record: string) {
  return async () => [record];
}

describe("source authentication (DKIM gate)", () => {
  it("accepts a valid, aligned, trusted RSA signature", async () => {
    const built = await buildSignedMessage({
      from: "Google Voice <voice-noreply@google.com>",
      domain: "google.com",
      selector: "s1",
      body: "hello\r\n",
    });
    const result = await authenticateSource(built.headers, built.raw, built.headers[1]!.value, {
      resolver: resolverFor(built.record),
      trustedSignerDomains: DEFAULT_TRUSTED_SIGNERS,
    });
    expect(result).toMatchObject({ ok: true, reason: "verified", signer: "google.com" });
  });

  it("accepts a valid aligned ed25519 signature", async () => {
    const built = await buildSignedMessage({
      from: "Google Voice <voice-noreply@google.com>",
      domain: "google.com",
      selector: "e1",
      body: "hello\r\n",
      algorithm: "ed25519-sha256",
    });
    const result = await authenticateSource(built.headers, built.raw, built.headers[1]!.value, {
      resolver: resolverFor(built.record),
      trustedSignerDomains: DEFAULT_TRUSTED_SIGNERS,
    });
    expect(result.ok).toBe(true);
  });

  it("refuses when no DKIM signature is present (no header trust)", async () => {
    const headers: EmailHeader[] = [
      { name: "From", value: "Google Voice <voice-noreply@google.com>" },
      { name: "Authentication-Results", value: "mx.google.com; dkim=pass header.d=google.com" },
    ];
    const result = await authenticateSource(headers, encoder.encode("From: x\r\n\r\nbody"), headers[0]!.value);
    expect(result).toMatchObject({ ok: false, reason: "no_dkim_signature" });
  });

  it("refuses when the body is tampered after signing", async () => {
    const built = await buildSignedMessage({
      from: "Google Voice <voice-noreply@google.com>",
      domain: "google.com",
      selector: "s1",
      body: "hello\r\n",
    });
    const tampered = encoder.encode(new TextDecoder().decode(built.raw).replace("hello", "evil!"));
    const result = await authenticateSource(built.headers, tampered, built.headers[1]!.value, {
      resolver: resolverFor(built.record),
    });
    expect(result).toMatchObject({ ok: false, reason: "dkim_invalid" });
  });

  it("refuses a signature that does not align with the From domain", async () => {
    const built = await buildSignedMessage({
      from: "someone <someone@evil.example>",
      domain: "evil.example",
      selector: "s1",
      body: "hello\r\n",
      signerDomain: "evil.example",
    });
    // From claims google.com, but the signature is for evil.example.
    const result = await authenticateSource(
      built.headers,
      built.raw,
      "Google Voice <voice-noreply@google.com>",
      { resolver: resolverFor(built.record) },
    );
    expect(result).toMatchObject({ ok: false, reason: "dkim_unaligned" });
  });

  it("refuses a verified signer that is not on the trusted Google list", async () => {
    // An aligned, valid signature over a non-Google domain must still be
    // refused: trust is by signer domain, not merely by "a valid signature".
    const aligned = await buildSignedMessage({
      from: "x <x@notgoogle.example>",
      domain: "notgoogle.example",
      selector: "s1",
      body: "hello\r\n",
    });
    const result = await authenticateSource(aligned.headers, aligned.raw, aligned.headers[1]!.value, {
      resolver: resolverFor(aligned.record),
      trustedSignerDomains: DEFAULT_TRUSTED_SIGNERS,
    });
    expect(result).toMatchObject({ ok: false, reason: "dkim_untrusted_signer" });
  });

  it("refuses when the public key cannot be fetched", async () => {
    const built = await buildSignedMessage({
      from: "Google Voice <voice-noreply@google.com>",
      domain: "google.com",
      selector: "s1",
      body: "hello\r\n",
    });
    const result = await authenticateSource(built.headers, built.raw, built.headers[1]!.value, {
      resolver: async () => [],
    });
    expect(result).toMatchObject({ ok: false, reason: "key_unavailable" });
  });
});

describe("alignment helpers", () => {
  it("extracts the domain from display-name From headers", () => {
    expect(extractAddressDomain('"Google Voice" <voice-noreply@google.com>')).toBe("google.com");
    expect(extractAddressDomain("plain@gmail.com")).toBe("gmail.com");
    expect(extractAddressDomain("no-at-sign")).toBeNull();
  });

  it("treats subdomains as aligned in both directions", () => {
    expect(domainAligns("google.com", "mail.google.com")).toBe(true);
    expect(domainAligns("mail.google.com", "google.com")).toBe(true);
    expect(domainAligns("google.com", "evil.com")).toBe(false);
  });
});
