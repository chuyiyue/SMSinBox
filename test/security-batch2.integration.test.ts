// Security batch 2 (audit 2026-12-12): A02 unverified GV mail must not enter
// the automation pipeline (push / OTP-AI / translation) while staying stored
// and visible (receive-first untouched), and A08 raw confirmation-card URLs
// must stay plain text with only strict Gmail vf- routes getting a button.
// End-to-end against the real email handler + local D1 with real migrations.
import { readdirSync, readFileSync } from "node:fs";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bytesToBase64Url } from "../src/auth";
import { buildPluginContext } from "../src/plugins/core/context";
import type { EmailEvent, PluginContext, PluginStatus } from "../src/plugins/core/types";
import { handleEmail } from "../src/plugins/google-voice/email";
import type { IngestStoreInput } from "../src/ingest-service";
import { addressOfHeader, domainOf } from "../src/plugins/google-voice/auth";
import { extractConfirmationLink, isGoogleConfirmationLink } from "../src/plugins/google-voice/confirmations";
import { isGmailVerifyForwardUrl } from "../public/link-host.js";

const CONTENT_KEY = bytesToBase64Url(new Uint8Array(32).fill(11));
const DOMAIN = "gv-b2.example.test";
const ADDRESS = "gv-b2test1@gv-b2.example.test";
const ADDRESS_ID = "addr-b2-test";
const DEVICE_ID = "device-b2-test";
const USER_ID = "user-b2-test";

const AUTH_OK_GOOGLE = "Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass header.from=google.com";
const AUTH_OK_GMAIL = "Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass header.from=gmail.com";
const AUTH_BAD = "Authentication-Results: mx.cloudflare.net; spf=pass; dkim=fail; dmarc=fail header.from=google.com";

const SMS_BODY = "Google Voice\r\nFrom: +1 555 010 0000\r\nTo: +1 555 010 1111\r\n\r\nYour verification code is 458297\r\n";

function smsMail(id: string, authLine: string, fromHeader = "Google Voice <voice-noreply@google.com>"): Uint8Array {
  const headers = [
    `From: ${fromHeader}`,
    `To: ${ADDRESS}`,
    "Subject: SMS from +15550100000",
    `Message-ID: <${id}@mail.example>`,
    authLine,
    "Content-Type: text/plain; charset=utf-8",
  ];
  return new TextEncoder().encode(`${headers.join("\r\n")}\r\n\r\n${SMS_BODY}`);
}

function emailEvent(raw: Uint8Array): EmailEvent {
  return {
    to: ADDRESS,
    from: "forwarder@gmail.com",
    headers: new Headers(),
    rawSize: raw.byteLength,
    raw,
    setReject: () => undefined,
  };
}

let mf: Miniflare;
let db: D1Database;

interface CapturedIngest {
  translate?: boolean;
  recognize?: boolean;
  gv?: { filterState: "hidden" | null; filterReason: string | null; sourceState: string; automation?: boolean };
}

async function makePlugin(): Promise<{ plugin: PluginContext; calls: CapturedIngest[] }> {
  const status: PluginStatus = {
    id: "google-voice",
    compiled: true,
    enabled: true,
    visible: true,
    ready: true,
    draining: false,
    phase: "ready",
    version: "0.2.48",
    configVersion: 0,
    updatedAt: null,
  };
  const plugin = await buildPluginContext({
    id: "google-voice",
    env: { DB: db, CONTENT_KEY: CONTENT_KEY } as Env,
    status,
    ctx: { waitUntil: () => undefined },
    now: Date.now(),
  });
  const calls: CapturedIngest[] = [];
  const original = plugin.ingest;
  plugin.ingest = ((env: Env, ctx: { waitUntil(p: Promise<unknown>): void }, input: IngestStoreInput) => {
    calls.push({ translate: input.translate, recognize: input.recognize, gv: input.gv });
    return original(env, ctx, input);
  }) as unknown as PluginContext["ingest"];
  return { plugin, calls };
}

async function storedMessage(messageId?: string) {
  const row = await db
    .prepare(
      "SELECT id, gv_filter_state, gv_filter_reason, gv_source_state, code_source FROM messages WHERE source_type = 'google-voice' ORDER BY created_at DESC, id DESC LIMIT 1",
    )
    .first<{ id: string; gv_filter_state: string | null; gv_filter_reason: string | null; gv_source_state: string | null; code_source: string | null }>();
  void messageId;
  return row ?? null;
}

async function outboxCount(messageId: string): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS total FROM notify_outbox WHERE message_id = ?")
    .bind(messageId)
    .first<{ total: number }>();
  return row?.total ?? 0;
}

beforeAll(async () => {
  mf = new Miniflare({
    logRequests: false,
    verbose: false,
    workers: [{
      config: {
        name: "gv-batch2-test",
        compatibilityDate: "2026-10-30",
        compatibilityFlags: ["nodejs_compat"],
        env: { DB: { type: "d1", id: "gv-batch2-test" } },
        manifest: {
          mainModule: "index.mjs", modulesRoot: "/tmp",
          modules: { "index.mjs": { type: "esm", contents: "export default { async fetch() { return new Response('ok') } }" } },
        },
      },
    }],
  });
  db = (await mf.getD1Database("DB")) as unknown as D1Database;
  for (const name of readdirSync("migrations").filter((file) => file.endsWith(".sql")).sort()) {
    const statements = readFileSync(`migrations/${name}`, "utf8")
      .replace(/^\s*--.*$/gm, "").split(";").map((statement) => statement.trim()).filter(Boolean);
    for (const statement of statements) await db.prepare(statement).run();
  }
  const now = Date.now();
  await db.prepare("INSERT INTO users (id, username, password_hash, created_at) VALUES (?, 'batch2', 'x', ?)")
    .bind(USER_ID, now).run();
  await db.prepare("INSERT INTO gv_email_domains (id, domain, enabled, created_at, updated_at) VALUES ('dom-b2', ?, 1, ?, ?)")
    .bind(DOMAIN, now, now).run();
  await db.prepare(
    `INSERT INTO gv_device_addresses (id, device_id, domain_id, address, is_primary, enabled, revoked_at, created_at, updated_at, last_received_at, name, revision, user_id)
     VALUES (?, ?, 'dom-b2', ?, 1, 1, NULL, ?, ?, NULL, 'b2', 1, ?)`,
  ).bind(ADDRESS_ID, DEVICE_ID, ADDRESS, now, now, USER_ID).run();
  // One enabled channel so the push path (notify_outbox rows) is observable.
  await db.prepare(
    "INSERT INTO notify_channels (id, user_id, kind, config, enabled, created_at) VALUES ('chan-b2', ?, 'webhook', ?, 1, ?)",
  ).bind(USER_ID, JSON.stringify({ url: "https://notify-b2.example.test/hook" }), now).run();
});

afterAll(async () => {
  await mf.dispose();
});

describe("A02: trusted bound forwarder still enters automation (push/OTP/translate)", () => {
  it("stores the SMS, arms the notification outbox and allows AI paths", async () => {
    const { plugin, calls } = await makePlugin();
    const disposition = await handleEmail(emailEvent(smsMail("b2-trusted-1", AUTH_OK_GOOGLE)), plugin);
    expect(disposition).toEqual({ action: "accept", detail: "stored" });

    expect(calls).toHaveLength(1);
    expect(calls[0].gv).toMatchObject({ filterState: null, sourceState: "trusted", automation: true });
    expect(calls[0].recognize).not.toBe(false);
    expect(calls[0].translate).not.toBe(false);

    const message = await storedMessage();
    expect(message).toBeTruthy();
    // Receive-first untouched: visible in the inbox (not hidden).
    expect(message!.gv_filter_state).toBeNull();
    expect(message!.gv_source_state).toBe("trusted");
    // Regex OTP recognition still ran; no AI needed for this body.
    expect(message!.code_source).toBe("regex");
    // The push pipeline was armed for this message.
    expect(await outboxCount(message!.id)).toBeGreaterThan(0);
  });
});

describe("A02: unverified mail is stored and visible but triggers no automation", () => {
  it("fails DMARC -> no outbox row, automation paused, message still visible", async () => {
    const { plugin, calls } = await makePlugin();
    const disposition = await handleEmail(emailEvent(smsMail("b2-unverified-1", AUTH_BAD)), plugin);
    expect(disposition).toEqual({ action: "accept", detail: "stored" });

    expect(calls).toHaveLength(1);
    expect(calls[0].gv).toMatchObject({ filterState: null, sourceState: "uncertain", automation: false });
    // Not into OTP-AI / translation.
    expect(calls[0].recognize).toBe(false);
    expect(calls[0].translate).toBe(false);

    const message = await storedMessage();
    expect(message!.gv_source_state).toBe("uncertain");
    // Receive-first untouched: stored and visible, never hidden at the door.
    expect(message!.gv_filter_state).toBeNull();
    // No push: the notification outbox was never armed.
    expect(await outboxCount(message!.id)).toBe(0);
  });

  it("a DMARC pass with a visible From outside the accepted forwarding identities never automates (bound identity)", async () => {
    const { plugin, calls } = await makePlugin();
    // header.from=gmail.com passes DMARC, but the visible From is evil.example:
    // the domain-level pass must not unlock automation for a non-Google sender.
    const disposition = await handleEmail(
      emailEvent(smsMail("b2-mismatch-1", AUTH_OK_GMAIL, "Google Voice <voice-noreply@evil.example>")),
      plugin,
    );
    expect(disposition).toEqual({ action: "accept", detail: "stored" });

    // The stored verdict stays verdict-only metadata; the automation flag is
    // what gates push/OTP/AI.
    expect(calls[0].gv).toMatchObject({ automation: false });
    expect(calls[0].recognize).toBe(false);
    expect(calls[0].translate).toBe(false);
    const message = await storedMessage();
    expect(message!.gv_filter_state).toBeNull();
    expect(await outboxCount(message!.id)).toBe(0);
  });

  it("fail-closed: a filter-config read failure keeps the mail but pauses automation", async () => {
    // Simulate the config read failing by removing the settings table.
    const schema = await db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'gv_filter_settings'")
      .first<{ sql: string }>();
    expect(schema?.sql).toBeTruthy();
    await db.prepare("DROP TABLE gv_filter_settings").run();
    try {
      const { plugin, calls } = await makePlugin();
      // Even a fully trusted mail must not automate while config is unreadable.
      const disposition = await handleEmail(emailEvent(smsMail("b2-failclosed-1", AUTH_OK_GOOGLE)), plugin);
      expect(disposition).toEqual({ action: "accept", detail: "stored" });

      expect(calls[0].gv).toMatchObject({ sourceState: "trusted", automation: false });
      expect(calls[0].recognize).toBe(false);
      expect(calls[0].translate).toBe(false);

      const message = await storedMessage();
      expect(message).toBeTruthy();
      expect(message!.gv_source_state).toBe("trusted");
      expect(message!.gv_filter_state).toBeNull();
      expect(await outboxCount(message!.id)).toBe(0);
    } finally {
      await db.prepare(schema!.sql).run();
    }
  });
});

describe("A02: sender-binding helper", () => {
  it("extracts the addr-spec from display-name and bare forms", () => {
    expect(addressOfHeader("Google Voice <voice-noreply@google.com>")).toBe("voice-noreply@google.com");
    expect(addressOfHeader("mail-noreply@google.com")).toBe("mail-noreply@google.com");
    expect(addressOfHeader("No Address Here")).toBeNull();
    expect(domainOf(addressOfHeader("X <a@GMAIL.com>")!)).toBe("gmail.com");
  });
});

describe("A08: strict Gmail verify-forward route validator", () => {
  it("accepts only the explicit vf- routes on the two Gmail hosts", () => {
    expect(isGmailVerifyForwardUrl("https://mail-settings.google.com/mail/vf-ABCdef123456ghiJ")).toBe(true);
    expect(isGmailVerifyForwardUrl("https://mail.google.com/mail/vf-XYZ789tokenHere")).toBe(true);
    expect(isGmailVerifyForwardUrl("https://mail-settings.google.com/mail/vf-abc?lang=zh#x")).toBe(true);
  });

  it("refuses the uf- cancel form, other hosts, plain http, ports, userinfo and path tricks", () => {
    expect(isGmailVerifyForwardUrl("https://mail-settings.google.com/mail/uf-ABCdef123456ghiJ")).toBe(false);
    expect(isGmailVerifyForwardUrl("https://mail.google.com/mail/uf-XYZ789tokenHere")).toBe(false);
    expect(isGmailVerifyForwardUrl("https://evil.example/mail/vf-ABCdef123456ghiJ")).toBe(false);
    expect(isGmailVerifyForwardUrl("https://mail.google.com.evil.example/mail/vf-abc")).toBe(false);
    expect(isGmailVerifyForwardUrl("http://mail-settings.google.com/mail/vf-ABCdef123456ghiJ")).toBe(false);
    expect(isGmailVerifyForwardUrl("https://mail.google.com:8443/mail/vf-abc")).toBe(false);
    expect(isGmailVerifyForwardUrl("https://user:pass@mail.google.com/mail/vf-abc")).toBe(false);
    expect(isGmailVerifyForwardUrl("https://mail.google.com/mail/vf-")).toBe(false);
    expect(isGmailVerifyForwardUrl("https://mail.google.com/mail/vf-abc/extra")).toBe(false);
    expect(isGmailVerifyForwardUrl("https://mail.google.com/mail/vf-abc/")).toBe(false);
    // Legacy settings shapes are not the vf- route either.
    expect(isGmailVerifyForwardUrl("https://mail.google.com/mail/u/0/#settings/fwdandpop")).toBe(false);
    expect(isGmailVerifyForwardUrl("not a url")).toBe(false);
  });
});

describe("A08: confirmation card raw view stays non-clickable", () => {
  const panel = readFileSync("public/plugin-config-panels-gv.js", "utf8");

  it("renders the raw plain-text body as text, not linkified anchors", () => {
    expect(panel).not.toContain("gvLinkifiedText");
    expect(panel).toContain("pre.textContent = text");
  });

  it("gates every raw-view link behind the strict vf- validator", () => {
    expect(panel).toContain('import { isGmailVerifyForwardUrl } from "./link-host.js"');
    expect(panel).toContain("if (isGmailVerifyForwardUrl(href))");
    // No anchor is created from a raw mail URL outside that gate: the raw
    // linkify append is gone and the only gvMailAnchor call sits after the
    // validator gate.
    expect(panel).not.toContain("pre.append(gvMailAnchor");
    const gateIndex = panel.indexOf("if (isGmailVerifyForwardUrl(href))");
    const anchorIndex = panel.indexOf("= gvMailAnchor(href)");
    expect(gateIndex).toBeGreaterThan(-1);
    expect(anchorIndex).toBeGreaterThan(gateIndex);
  });

  it("keeps the main confirm button and code display on the card (server-validated link)", () => {
    // The card-level button still uses item.link (extractConfirmationLink output).
    expect(panel).toContain('open.href = item.link');
    expect(panel).toContain("gv-confirm-code");
    // Server-side extraction still accepts the real vf- links and the legacy
    // settings shapes for the main button, and still refuses uf-.
    expect(isGoogleConfirmationLink("https://mail-settings.google.com/mail/vf-ABCdef123456ghiJ")).toBe(true);
    expect(isGoogleConfirmationLink("https://mail.google.com/mail/u/0/#settings/fwdandpop")).toBe(true);
    expect(isGoogleConfirmationLink("https://mail-settings.google.com/mail/uf-ABCdef123456ghiJ")).toBe(false);
    const text = "确认转发：https://mail-settings.google.com/mail/vf-ABCdef123456ghiJ\r\n取消：https://mail-settings.google.com/mail/uf-ABCdef123456ghiJ\r\n";
    expect(extractConfirmationLink(text, null)).toBe("https://mail-settings.google.com/mail/vf-ABCdef123456ghiJ");
  });
});
