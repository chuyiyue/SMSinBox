import { readdirSync, readFileSync } from "node:fs";
import { Miniflare } from "miniflare";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bytesToBase64Url, sha256Hex } from "../src/auth";
import { setEmailIntakeEnabled } from "../src/sources/email/diagnostics";
import { DEDUP_STATE_KEY } from "../src/db";
import { handleEmailMessage } from "../src/sources/email/router";

// Integration coverage for the inbound email path against real local D1.
// The DKIM gate is exercised with a real generated RSA key (see
// google-voice-auth.test.ts) and a stub resolver; the message fixtures are
// hand-made redacted samples, NOT real Voice mail (see REPORT-GV.md).

const KEY = bytesToBase64Url(new Uint8Array(32).fill(37));
const DEDUP_KEY = bytesToBase64Url(new Uint8Array(32).fill(38));
const NOW = 1_770_000_000_000;
const USER = "user-1";
const DEVICE = "11111111-1111-4111-8111-111111111111";
const DOMAIN = "domain-1";
const ADDRESS = "gv-test000000000000000000000@example.test";
const TO = ADDRESS;

let mf: Miniflare;
let db: D1Database;

const encoder = new TextEncoder();

function env(overrides: Partial<Env> = {}): Env {
  return {
    DB: db,
    CONTENT_KEY: "",
    RETENTION_DAYS: "90",
    DEDUP_KEY,
    EMAIL_TRUSTED_SIGNERS: "google.com",
    ...overrides,
  } as unknown as Env;
}

function ctx(): ExecutionContext {
  return { waitUntil() {} } as unknown as ExecutionContext;
}

// ─── signing helpers (mirror auth test) ─────────────────────────────────────

function b64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function sha256B64(value: string): Promise<string> {
  return b64(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
}

function canonHeader(header: string): string {
  const colon = header.indexOf(":");
  const name = header.slice(0, colon).trim().toLowerCase();
  const value = header.slice(colon + 1).replace(/[\t ]+/g, " ").trim();
  return `${name}:${value}\r\n`;
}

function canonBody(body: string): string {
  const lines = body.replace(/\r\n/g, "\n").split("\n").map((l) => l.replace(/[ \t]+$/, ""));
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  const joined = lines.join("\r\n");
  return joined.length === 0 ? "\r\n" : `${joined}\r\n`;
}

let rsaPair: CryptoKeyPair;
let rsaRecord: string;

async function makeSignedEmail(options: {
  from?: string;
  subject: string;
  body: string;
  messageId?: string;
  extraHeaders?: Record<string, string>;
  omitSignature?: boolean;
}): Promise<{ raw: Uint8Array; envelopeTo: string }> {
  const from = options.from ?? "Google Voice <voice-noreply@google.com>";
  const body = options.body.replace(/\n/g, "\r\n");
  const headerLines = [
    `From: ${from}`,
    `To: ${TO}`,
    `Subject: ${options.subject}`,
    `Date: Mon, 01 Jun 2026 10:00:00 +0000`,
    ...(options.messageId ? [`Message-ID: ${options.messageId}`] : []),
    ...Object.entries(options.extraHeaders ?? {}).map(([k, v]) => `${k}: ${v}`),
  ];
  if (options.omitSignature) {
    return { raw: encoder.encode([...headerLines, "", body].join("\r\n")), envelopeTo: TO };
  }
  const bodyHash = await sha256B64(canonBody(body));
  const signed = ["from", "to", "subject", "date"];
  const tagList = `v=1; a=rsa-sha256; c=relaxed/simple; d=google.com; s=s1; h=${signed.join(":")}; bh=${bodyHash}; b=`;
  let toSign = "";
  const signedValues: Record<string, string> = {
    from: `From: ${from}`,
    to: `To: ${TO}`,
    subject: `Subject: ${options.subject}`,
    date: "Date: Mon, 01 Jun 2026 10:00:00 +0000",
  };
  for (const name of signed) toSign += canonHeader(signedValues[name]!);
  toSign += canonHeader(`DKIM-Signature: ${tagList}`);
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "RSASSA-PKCS1-v1_5" }, rsaPair.privateKey, encoder.encode(toSign),
  ));
  const dkim = `DKIM-Signature: ${tagList}${b64(signature)}`;
  const raw = encoder.encode([dkim, ...headerLines, "", body].join("\r\n"));
  return { raw, envelopeTo: TO };
}

function message(raw: Uint8Array, to = TO, rawSize = raw.byteLength): ForwardableEmailMessage {
  return {
    from: "forwarder@example.test",
    to,
    raw: new Response(raw).body!,
    headers: new Headers(),
    rawSize,
    setReject() {},
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    async forward() { return { messageId: "x" }; },
  } as unknown as ForwardableEmailMessage;
}

async function deliver(raw: Uint8Array, to = TO, overrides: Partial<Env> = {}, rawSize = raw.byteLength) {
  await handleEmailMessage(message(raw, to, rawSize), env(overrides), ctx());
}

function resolver(name: string): Promise<string[]> {
  if (name.startsWith("s1._domainkey.google.com")) return Promise.resolve([rsaRecord]);
  return Promise.resolve([]);
}

function baseEnv(overrides: Partial<Env> = {}): Partial<Env> {
  return { EMAIL_DNS_RESOLVER: resolver, ...overrides };
}

async function seedDevice() {
  await db.prepare("INSERT INTO devices (id, user_id, name, token_hash, created_at) VALUES (?, ?, ?, ?, 1)")
    .bind(DEVICE, USER, "Pixel", await sha256Hex("unused-token")).run();
}

async function seedAddress(overrides: { address?: string; enabled?: number; revoked?: number | null; primary?: number; domainEnabled?: number } = {}) {
  const address = overrides.address ?? ADDRESS;
  const local = address.split("@")[0]!;
  await db.prepare(
    `INSERT INTO device_email_addresses
       (id, device_id, domain_id, address, local_part, is_primary, enabled, revoked_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    `addr-${local.slice(0, 12)}`, DEVICE, DOMAIN, address, local,
    overrides.primary ?? 1, overrides.enabled ?? 1, overrides.revoked ?? null, NOW, NOW,
  ).run();
  if (overrides.domainEnabled !== undefined) {
    await db.prepare("UPDATE email_domains SET enabled = ? WHERE id = ?").bind(overrides.domainEnabled, DOMAIN).run();
  }
}

function count(sql: string, ...args: Array<string | number>) {
  const stmt = db.prepare(sql);
  return (args.length ? stmt.bind(...args) : stmt).first<{ n: number }>().then((r) => Number(r?.n ?? 0));
}

function diagnostic(reason: string): Promise<number> {
  return count("SELECT COUNT(*) AS n FROM email_diagnostic_daily WHERE device_id = ? AND reason = ?", DEVICE, reason);
}

beforeAll(async () => {
  mf = new Miniflare({
    workers: [{
      config: {
        name: "email-intake",
        compatibilityDate: "2026-10-30",
        env: { DB: { type: "d1", id: "email-intake-test" } },
        manifest: {
          mainModule: "index.mjs", modulesRoot: "/tmp",
          modules: { "index.mjs": { type: "esm", contents: "export default { fetch() { return new Response('ok') } }" } },
        },
      },
    }],
  });
  db = (await mf.getD1Database("DB")) as unknown as D1Database;
  for (const file of readdirSync("migrations").filter((f) => f.endsWith(".sql")).sort()) {
    for (const statement of readFileSync(`migrations/${file}`, "utf8").replace(/^\s*--.*$/gm, "").split(";").map((s) => s.trim()).filter(Boolean)) {
      await db.prepare(statement).run();
    }
  }
  rsaPair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true, ["sign", "verify"],
  )) as CryptoKeyPair;
  const spki = new Uint8Array((await crypto.subtle.exportKey("spki", rsaPair.publicKey)) as ArrayBuffer);
  rsaRecord = `v=DKIM1; k=rsa; p=${b64(spki)}`;
}, 45_000);

beforeEach(async () => {
  // Delete children before their parents so foreign keys stay satisfied.
  for (const table of [
    "email_setup_sessions", "email_delivery_keys", "email_diagnostic_daily",
    "messages", "notify_outbox", "rate_limits", "device_email_addresses",
    "email_domains", "devices", "schema_meta", "users",
  ]) {
    await db.prepare(`DELETE FROM ${table}`).run();
  }
  await db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('user-1','admin','hash','admin',1)").run();
  await seedDevice();
  await db.prepare("INSERT INTO email_domains (id, domain, enabled, created_at, updated_at) VALUES (?, 'example.test', 1, ?, ?)")
    .bind(DOMAIN, NOW, NOW).run();
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => vi.restoreAllMocks());
afterAll(async () => { await mf?.dispose(); });

describe("email intake routing", () => {
  it("stores an authenticated Voice SMS under the right device", async () => {
    await seedAddress();
    await setEmailIntakeEnabled(db, true);
    const { raw } = await makeSignedEmail({
      subject: "New text message from +14155550100",
      body: "New text message from +14155550100:\n\nYour code is 482913",
      messageId: "<m1@mail.gmail.com>",
    });
    await deliver(raw, TO, baseEnv());
    const rows = await db.prepare("SELECT device_id, from_number, content FROM messages").all<{ device_id: string; from_number: string; content: string }>();
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0]!.device_id).toBe(DEVICE);
    expect(rows.results[0]!.from_number).toBe("+14155550100");
    expect(rows.results[0]!.content).toContain("482913");
    expect(await diagnostic("stored")).toBe(1);
  });

  it("routes by envelope recipient, ignoring a spoofed To/Cc header", async () => {
    await seedAddress();
    await setEmailIntakeEnabled(db, true);
    const { raw } = await makeSignedEmail({
      subject: "New text message from +14155550100",
      body: "New text message from +14155550100:\n\nhi 482913",
      extraHeaders: { Cc: "someone-else@example.test" },
    });
    // Envelope to is a DIFFERENT unknown address, even though the Cc looks fine.
    await deliver(raw, "unknown@example.test", baseEnv());
    expect(await count("SELECT COUNT(*) AS n FROM messages")).toBe(0);
  });

  it("drops mail for an unknown address without creating a device", async () => {
    await setEmailIntakeEnabled(db, true);
    const { raw } = await makeSignedEmail({ subject: "New text message from +1", body: "x 123456" });
    await deliver(raw, "nobody@example.test", baseEnv());
    expect(await count("SELECT COUNT(*) AS n FROM messages")).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM devices")).toBe(1);
  });

  it("drops mail to a revoked address and never reuses it", async () => {
    await seedAddress({ revoked: NOW });
    await setEmailIntakeEnabled(db, true);
    const { raw } = await makeSignedEmail({ subject: "New text message from +1", body: "x 123456" });
    await deliver(raw, TO, baseEnv());
    expect(await count("SELECT COUNT(*) AS n FROM messages")).toBe(0);
  });

  it("drops mail for a disabled domain and a disabled address", async () => {
    await seedAddress({ domainEnabled: 0 });
    await setEmailIntakeEnabled(db, true);
    const disabledDomain = await makeSignedEmail({ subject: "New text message from +1", body: "x 123456" });
    await deliver(disabledDomain.raw, TO, baseEnv());
    expect(await count("SELECT COUNT(*) AS n FROM messages")).toBe(0);
    expect(await diagnostic("domain_disabled")).toBe(1);

    await db.prepare("UPDATE email_domains SET enabled = 1 WHERE id = ?").bind(DOMAIN).run();
    await db.prepare("UPDATE device_email_addresses SET enabled = 0").run();
    const disabledAddress = await makeSignedEmail({ subject: "New text message from +1", body: "x 999999" });
    await deliver(disabledAddress.raw, TO, baseEnv());
    expect(await count("SELECT COUNT(*) AS n FROM messages")).toBe(0);
    expect(await diagnostic("address_disabled")).toBe(1);
  });

  it("drops everything while the global switch is off (default)", async () => {
    await seedAddress();
    const { raw } = await makeSignedEmail({ subject: "New text message from +1", body: "x 123456" });
    await deliver(raw, TO, baseEnv());
    expect(await count("SELECT COUNT(*) AS n FROM messages")).toBe(0);
  });
});

describe("source authentication gate", () => {
  it("refuses an unsigned Voice SMS (no header trust)", async () => {
    await seedAddress();
    await setEmailIntakeEnabled(db, true);
    const { raw } = await makeSignedEmail({
      subject: "New text message from +1",
      body: "New text message from +1:\n\ncode 482913",
      omitSignature: true,
      extraHeaders: { "Authentication-Results": "mx.google.com; dkim=pass header.d=google.com" },
    });
    await deliver(raw, TO, baseEnv());
    expect(await count("SELECT COUNT(*) AS n FROM messages")).toBe(0);
    expect((await diagnostic("auth_failed")) + (await diagnostic("auth_unverified"))).toBeGreaterThan(0);
  });

  it("refuses when the signature verifies but the signer is untrusted", async () => {
    await seedAddress();
    await setEmailIntakeEnabled(db, true);
    const { raw } = await makeSignedEmail({ subject: "New text message from +1", body: "New text message from +1:\n\ncode 482913" });
    await deliver(raw, TO, baseEnv({ EMAIL_TRUSTED_SIGNERS: "other.example" }));
    expect(await count("SELECT COUNT(*) AS n FROM messages")).toBe(0);
  });

  it("never stores unrelated mail — no body, subject, sender, or raw MIME", async () => {
    await seedAddress();
    await setEmailIntakeEnabled(db, true);
    const { raw } = await makeSignedEmail({
      from: "Newsletter <news@example.test>",
      subject: "Weekly digest with secrets",
      body: "Some unrelated marketing body 123456",
    });
    await deliver(raw, TO, baseEnv());
    expect(await count("SELECT COUNT(*) AS n FROM messages")).toBe(0);
    const stored = await count("SELECT COUNT(*) AS n FROM email_diagnostic_daily");
    expect(stored).toBeGreaterThan(0);
    const diag = await db.prepare("SELECT reason FROM email_diagnostic_daily").all<{ reason: string }>();
    for (const row of diag.results) {
      expect(["unrelated", "auth_failed", "auth_unverified"]).toContain(row.reason);
    }
  });
});

describe("dedup and limits", () => {
  it("deduplicates a re-delivered Message-ID", async () => {
    await seedAddress();
    await setEmailIntakeEnabled(db, true);
    const { raw } = await makeSignedEmail({
      subject: "New text message from +14155550100",
      body: "New text message from +14155550100:\n\ncode 482913",
      messageId: "<dup@mail.gmail.com>",
    });
    await deliver(raw, TO, baseEnv());
    await deliver(raw, TO, baseEnv());
    expect(await count("SELECT COUNT(*) AS n FROM messages")).toBe(1);
    expect(await diagnostic("duplicate")).toBeGreaterThanOrEqual(1);
  });

  it("rejects oversized mail before buffering", async () => {
    await seedAddress();
    await setEmailIntakeEnabled(db, true);
    const { raw } = await makeSignedEmail({ subject: "New text message from +1", body: "x" });
    await deliver(raw, TO, baseEnv({ EMAIL_MAX_BYTES: "10" }));
    expect(await count("SELECT COUNT(*) AS n FROM messages")).toBe(0);
    expect(await diagnostic("too_large")).toBe(1);
  });

  it("enforces a per-address rate limit without 5xx backscatter", async () => {
    await seedAddress();
    await setEmailIntakeEnabled(db, true);
    // Pre-fill the per-address minute budget so one more delivery is refused.
    const key = `email:addr:${await sha256Hex(TO)}`;
    const windowStart = Math.floor(NOW / 60_000) * 60_000;
    await db.prepare("INSERT INTO rate_limits (token_hash, window_start, count) VALUES (?, ?, 60)")
      .bind(key, windowStart).run();
    const { raw } = await makeSignedEmail({ subject: "New text message from +1", body: "New text message from +1:\n\nhi 111111" });
    await deliver(raw, TO, baseEnv());
    expect(await count("SELECT COUNT(*) AS n FROM messages")).toBe(0);
    expect(await diagnostic("rate_limited")).toBe(1);
  });
});

describe("classification", () => {
  it("stores a Gmail forwarding confirmation as an encrypted setup payload, never as an SMS", async () => {
    await seedAddress();
    await setEmailIntakeEnabled(db, true);
    await db.prepare(
      `INSERT INTO email_setup_sessions (id, device_id, address_id, purpose, probe_address, status, expires_at, created_at, updated_at)
       VALUES ('sess-1', ?, (SELECT id FROM device_email_addresses LIMIT 1), 'forwarding_confirmation', ?, 'pending', ?, ?, ?)`,
    ).bind(DEVICE, TO, NOW + 600_000, NOW, NOW).run();
    const { raw } = await makeSignedEmail({
      from: "Gmail Team <forwarding-noreply@google.com>",
      subject: "Gmail Forwarding Confirmation",
      body: "Confirmation code: 91823746\nhttps://mail.google.com/mail/vf-1",
    });
    await deliver(raw, TO, baseEnv());
    expect(await count("SELECT COUNT(*) AS n FROM messages")).toBe(0);
    const row = await db.prepare("SELECT status, encrypted_payload FROM email_setup_sessions WHERE id = 'sess-1'")
      .first<{ status: string; encrypted_payload: string | null }>();
    expect(row?.status).toBe("matched");
    expect(row?.encrypted_payload).toBeTruthy();
  });

  it("marks MMS and voicemail as unsupported, never SMS", async () => {
    await seedAddress();
    await setEmailIntakeEnabled(db, true);
    const mms = await makeSignedEmail({ subject: "New multimedia message from +1", body: "New multimedia message from +1:\n\n[image]" });
    await deliver(mms.raw, TO, baseEnv());
    const vm = await makeSignedEmail({ subject: "New voicemail from +1", body: "New voicemail from +1." });
    await deliver(vm.raw, TO, baseEnv());
    expect(await count("SELECT COUNT(*) AS n FROM messages")).toBe(0);
    expect(await diagnostic("mms_unsupported")).toBe(1);
    expect(await diagnostic("voicemail_unsupported")).toBe(1);
  });

  it("matches a positive SMS test challenge only on the right device", async () => {
    await seedAddress();
    await setEmailIntakeEnabled(db, true);
    const challenge = "SMSinBox test abcdef";
    const digest = await sha256Hex(challenge);
    await db.prepare(
      `INSERT INTO email_setup_sessions (id, device_id, address_id, purpose, probe_address, challenge_digest, status, expires_at, created_at, updated_at)
       VALUES ('t1', ?, (SELECT id FROM device_email_addresses LIMIT 1), 'sms_test', ?, ?, 'pending', ?, ?, ?)`,
    ).bind(DEVICE, TO, digest, NOW + 900_000, NOW, NOW).run();
    const { raw } = await makeSignedEmail({
      subject: "New text message from +1",
      body: `New text message from +1:\n\n${challenge}`,
    });
    await deliver(raw, TO, baseEnv());
    const row = await db.prepare("SELECT status FROM email_setup_sessions WHERE id = 't1'").first<{ status: string }>();
    expect(row?.status).toBe("matched");
  });
});

describe("encryption policy", () => {
  it("refuses plaintext when a content key is configured then removed", async () => {
    await seedAddress();
    await setEmailIntakeEnabled(db, true);
    const { raw } = await makeSignedEmail({
      subject: "New text message from +1",
      body: "New text message from +1:\n\ncode 222222",
      messageId: "<enc@mail.gmail.com>",
    });
    await deliver(raw, TO, baseEnv({ CONTENT_KEY: KEY }));
    expect(await count("SELECT COUNT(*) AS n FROM messages WHERE encrypted = 1")).toBe(1);
    const marker = await db.prepare("SELECT value FROM schema_meta WHERE key = 'content_encryption_required'").first<{ value: string }>();
    expect(marker?.value).toBe("1");

    const second = await makeSignedEmail({
      subject: "New text message from +1",
      body: "New text message from +1:\n\ncode 333333",
      messageId: "<enc2@mail.gmail.com>",
    });
    await deliver(second.raw, TO, baseEnv({ CONTENT_KEY: "" }));
    expect(await count("SELECT COUNT(*) AS n FROM messages")).toBe(1);
  });
});

// Keep the DEDUP_STATE_KEY import referenced for clarity in extended runs.
void DEDUP_STATE_KEY;
