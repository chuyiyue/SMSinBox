// Regression test for 0.2.22: a Gmail forward-confirmation mail must land in
// gv_verifications (and be readable by the admin confirmations endpoint) even
// on deployments WITHOUT CONTENT_KEY, where ctx.sealSecret returns null.
// Deployments WITH CONTENT_KEY must keep the sealed (enc1:) storage shape.
import { readdirSync, readFileSync } from "node:fs";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bytesToBase64Url } from "../src/auth";
import { ENCRYPTED_PREFIX } from "../src/crypto";
import { buildPluginContext } from "../src/plugins/core/context";
import type { EmailEvent, PluginContext, PluginStatus } from "../src/plugins/core/types";
import { handleEmail } from "../src/plugins/google-voice/email";
import {
  CONFIRMATION_TTL_MS,
  listConfirmations,
  plainConfirmationPayload,
  PLAIN_CONFIRMATION_PREFIX,
  pruneConfirmations,
  recordConfirmation,
} from "../src/plugins/google-voice/confirmations";

const CONTENT_KEY = bytesToBase64Url(new Uint8Array(32).fill(7));
const DOMAIN = "gv.example.test";
const ADDRESS = "gv-test12345@gv.example.test";
const ADDRESS_ID = "addr-confirmation-test";
const DEVICE_ID = "device-confirmation-test";

const AUTH_OK = "Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass header.from=gmail.com";

// The 2026-12-09 production shape: a Chinese Gmail forwarding confirmation
// with a 6-digit code and a fragment-style settings link.
const ZH_CONFIRMATION_BODY =
  "您好，\r\n\r\n您的确认码是 458297。请打开以下链接确认转发：https://mail.google.com/mail/u/0/#settings/fwdandpop\r\n";

function confirmationMail(): Uint8Array {
  const headers = [
    "From: Gmail <mail-noreply@google.com>",
    `To: ${ADDRESS}`,
    "Subject: Gmail 转发确认 - 接收来自我的邮件",
    "Message-ID: <zh-confirmation-1@mail.example>",
    AUTH_OK,
    "Content-Type: text/plain; charset=utf-8",
  ];
  return new TextEncoder().encode(`${headers.join("\r\n")}\r\n\r\n${ZH_CONFIRMATION_BODY}`);
}

// A plain-text confirmation mail with a custom body (the real-format samples
// below need bodies that carry no code, only the forwarding address and links).
function plainConfirmationMail(body: string, subject: string, id: string): Uint8Array {
  const headers = [
    "From: Gmail <mail-noreply@google.com>",
    `To: ${ADDRESS}`,
    `Subject: ${subject}`,
    `Message-ID: <${id}@mail.example>`,
    AUTH_OK,
    "Content-Type: text/plain; charset=utf-8",
  ];
  return new TextEncoder().encode(`${headers.join("\r\n")}\r\n\r\n${body}`);
}

// The 2026-12-10 production shape: a multipart/alternative confirmation
// whose plain-text part carries only the code and whose text/html part carries
// the clickable link (with &amp; entities, possibly quoted-printable encoded).
function multipartConfirmationMail(input: { html: string; htmlTransfer?: string; plain?: string }): Uint8Array {
  const boundary = "=_smsinbox-test-boundary";
  const plain = input.plain ?? "Hello,\r\n\r\nYour confirmation code is 458297.\r\n";
  const htmlTransfer = input.htmlTransfer ?? "";
  const htmlHeaders = ["Content-Type: text/html; charset=utf-8", ...(htmlTransfer ? [`Content-Transfer-Encoding: ${htmlTransfer}`] : [])];
  const headers = [
    "From: Gmail <mail-noreply@google.com>",
    `To: ${ADDRESS}`,
    "Subject: Gmail Forwarding Confirmation - Receive Mail from me",
    `Message-ID: <${crypto.randomUUID()}@mail.example>`,
    AUTH_OK,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  const body = [
    `--${boundary}`,
    "Content-Type: text/plain; charset=utf-8",
    "",
    plain,
    `--${boundary}`,
    ...htmlHeaders,
    "",
    input.html,
    `--${boundary}--`,
    "",
  ].join("\r\n");
  return new TextEncoder().encode(`${headers.join("\r\n")}\r\n\r\n${body}`);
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

async function makePlugin(contentKey?: string): Promise<PluginContext> {
  const status: PluginStatus = {
    id: "google-voice",
    compiled: true,
    enabled: true,
    visible: true,
    ready: true,
    draining: false,
    phase: "ready",
    version: "0.2.22",
    configVersion: 0,
    updatedAt: null,
  };
  return buildPluginContext({
    id: "google-voice",
    env: { DB: db, CONTENT_KEY: contentKey } as Env,
    status,
    ctx: { waitUntil: () => undefined },
    now: Date.now(),
  });
}

beforeAll(async () => {
  mf = new Miniflare({
    logRequests: false,
    verbose: false,
    workers: [{
      config: {
        name: "gv-confirm-test",
        compatibilityDate: "2026-10-30",
        compatibilityFlags: ["nodejs_compat"],
        env: { DB: { type: "d1", id: "gv-confirm-test" } },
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
  await db.prepare("INSERT INTO gv_email_domains (id, domain, enabled, created_at, updated_at) VALUES ('dom-1', ?, 1, ?, ?)")
    .bind(DOMAIN, now, now).run();
  await db.prepare(
    `INSERT INTO gv_device_addresses (id, device_id, domain_id, address, is_primary, enabled, revoked_at, created_at, updated_at, last_received_at, name, revision, user_id)
     VALUES (?, ?, 'dom-1', ?, 1, 1, NULL, ?, ?, NULL, 'test', 1, NULL)`,
  ).bind(ADDRESS_ID, DEVICE_ID, ADDRESS, now, now).run();
});

afterAll(async () => {
  await mf.dispose();
});

describe("Gmail forward confirmation storage", () => {
  it("stores and reveals code/link on a deployment WITHOUT CONTENT_KEY", async () => {
    const plugin = await makePlugin(undefined);
    // sealSecret must be null without CONTENT_KEY (the production condition).
    expect(await plugin.sealSecret("probe")).toBeNull();

    const raw = confirmationMail();
    const disposition = await handleEmail(emailEvent(raw), plugin);
    expect(disposition).toEqual({ action: "accept", detail: "gmail_confirmation" });

    const row = await db
      .prepare("SELECT encrypted_payload, source_state, expires_at FROM gv_verifications WHERE address_id = ?")
      .bind(ADDRESS_ID)
      .first<{ encrypted_payload: string; source_state: string; expires_at: number }>();
    expect(row).toBeTruthy();
    // Plaintext deployment: stored behind the plain marker, never sealed.
    expect(row!.encrypted_payload.startsWith(PLAIN_CONFIRMATION_PREFIX)).toBe(true);
    expect(row!.encrypted_payload.startsWith(ENCRYPTED_PREFIX)).toBe(false);
    expect(row!.source_state).toBe("trusted");
    expect(row!.expires_at).toBeGreaterThan(Date.now());

    // The admin read path (same call the /forward-confirmations route makes)
    // must return the code and the validated link.
    const views = await listConfirmations(db, (stored) => plugin.openSecret(stored), ADDRESS_ID);
    expect(views).toHaveLength(1);
    expect(views[0].code).toBe("458297");
    expect(views[0].link).toBe("https://mail.google.com/mail/u/0/#settings/fwdandpop");
  });

  it("keeps the sealed enc1: storage when CONTENT_KEY is configured", async () => {
    await db.prepare("DELETE FROM gv_verifications").run();
    const plugin = await makePlugin(CONTENT_KEY);
    expect(await plugin.sealSecret("probe")).not.toBeNull();

    const raw = confirmationMail();
    const disposition = await handleEmail(emailEvent(raw), plugin);
    expect(disposition).toEqual({ action: "accept", detail: "gmail_confirmation" });

    const row = await db
      .prepare("SELECT encrypted_payload FROM gv_verifications WHERE address_id = ?")
      .bind(ADDRESS_ID)
      .first<{ encrypted_payload: string }>();
    expect(row).toBeTruthy();
    // Unchanged old behavior: sealed with CONTENT_KEY.
    expect(row!.encrypted_payload.startsWith(ENCRYPTED_PREFIX)).toBe(true);
    expect(row!.encrypted_payload.startsWith(PLAIN_CONFIRMATION_PREFIX)).toBe(false);

    const views = await listConfirmations(db, (stored) => plugin.openSecret(stored), ADDRESS_ID);
    expect(views).toHaveLength(1);
    expect(views[0].code).toBe("458297");
    expect(views[0].link).toBe("https://mail.google.com/mail/u/0/#settings/fwdandpop");
  });
});

describe("Gmail forward confirmation with the link only in the HTML part", () => {
  it("stores the link extracted from text/html (entities decoded) alongside the code", async () => {
    await db.prepare("DELETE FROM gv_verifications").run();
    const plugin = await makePlugin(undefined);
    const raw = multipartConfirmationMail({
      html: '<html><body><p>Click <a href="https://mail.google.com/mail/u/0/mail-forward?verify=abc123&amp;token=xyz#settings/fwdandpop">Confirm forwarding</a></p></body></html>',
    });
    const disposition = await handleEmail(emailEvent(raw), plugin);
    expect(disposition).toEqual({ action: "accept", detail: "gmail_confirmation" });

    const views = await listConfirmations(db, (stored) => plugin.openSecret(stored), ADDRESS_ID);
    expect(views).toHaveLength(1);
    expect(views[0].code).toBe("458297");
    expect(views[0].link).toBe("https://mail.google.com/mail/u/0/mail-forward?verify=abc123&token=xyz#settings/fwdandpop");
  });

  it("extracts the link from a quoted-printable HTML part with soft line breaks", async () => {
    await db.prepare("DELETE FROM gv_verifications").run();
    const plugin = await makePlugin(undefined);
    const html = '<a href="https://mail.google.com/mail/u/2/mail-for=\r\nward?verify=3Dabc&amp;tok=3Dx#settings/fwdandpop">confirm</a>';
    const raw = multipartConfirmationMail({ html, htmlTransfer: "quoted-printable" });
    const disposition = await handleEmail(emailEvent(raw), plugin);
    expect(disposition).toEqual({ action: "accept", detail: "gmail_confirmation" });

    const views = await listConfirmations(db, (stored) => plugin.openSecret(stored), ADDRESS_ID);
    expect(views).toHaveLength(1);
    expect(views[0].code).toBe("458297");
    expect(views[0].link).toBe("https://mail.google.com/mail/u/2/mail-forward?verify=abc&tok=x#settings/fwdandpop");
  });

  it("keeps the plain-text link behavior unchanged when both parts carry a link", async () => {
    await db.prepare("DELETE FROM gv_verifications").run();
    const plugin = await makePlugin(undefined);
    const raw = multipartConfirmationMail({
      plain: "Hello,\r\n\r\nYour confirmation code is 458297. Link: https://mail.google.com/mail/u/0/#settings/fwdandpop\r\n",
      html: '<a href="https://mail.google.com/mail/u/0/mail-forward?verify=other">other</a>',
    });
    const disposition = await handleEmail(emailEvent(raw), plugin);
    expect(disposition).toEqual({ action: "accept", detail: "gmail_confirmation" });

    const views = await listConfirmations(db, (stored) => plugin.openSecret(stored), ADDRESS_ID);
    expect(views).toHaveLength(1);
    expect(views[0].code).toBe("458297");
    expect(views[0].link).toBe("https://mail.google.com/mail/u/0/#settings/fwdandpop");
  });

  it("still stores the code when no HTML link passes validation (non-Google link rejected)", async () => {
    await db.prepare("DELETE FROM gv_verifications").run();
    const plugin = await makePlugin(undefined);
    const raw = multipartConfirmationMail({
      html: '<a href="https://evil.example/mail/u/0/#settings/fwdandpop">confirm</a> <a href="https://mail.google.com/mail/u/0/#inbox">inbox</a>',
    });
    const disposition = await handleEmail(emailEvent(raw), plugin);
    expect(disposition).toEqual({ action: "accept", detail: "gmail_confirmation" });

    const views = await listConfirmations(db, (stored) => plugin.openSecret(stored), ADDRESS_ID);
    expect(views).toHaveLength(1);
    expect(views[0].code).toBe("458297");
    expect(views[0].link).toBeNull();
  });
});

// The 2026-12-10 production shape Roye reported: the confirmation mail carries
// NO code, only the forwarding address and a /mail/vf-<token> link (the old
// validator rejected it and the old \b(\d{6,9})\b match stored the domain
// digits of smsinbox@1791147.xyz as a fake code 1791147).
describe("Gmail forward confirmation with the real vf- link format", () => {
  it("stores the mail-settings.google.com/mail/vf- link and null code when the body has no code", async () => {
    await db.prepare("DELETE FROM gv_verifications").run();
    const plugin = await makePlugin(undefined);
    const raw = plainConfirmationMail(
      "Gmail 转发确认\r\n\r\nsmsinbox@1791147.xyz 希望转发邮件到此地址。\r\n\r\n确认转发：https://mail-settings.google.com/mail/vf-ABCdef123456ghiJ\r\n取消转发：https://mail-settings.google.com/mail/uf-ABCdef123456ghiJ\r\n",
      "Gmail 转发确认 - 接收来自我的邮件",
      "vf-confirm-1",
    );
    const disposition = await handleEmail(emailEvent(raw), plugin);
    expect(disposition).toEqual({ action: "accept", detail: "gmail_confirmation" });

    const views = await listConfirmations(db, (stored) => plugin.openSecret(stored), ADDRESS_ID);
    expect(views).toHaveLength(1);
    expect(views[0].code).toBeNull();
    expect(views[0].link).toBe("https://mail-settings.google.com/mail/vf-ABCdef123456ghiJ");
  });

  it("stores the mail.google.com/mail/vf- link found in the HTML part", async () => {
    await db.prepare("DELETE FROM gv_verifications").run();
    const plugin = await makePlugin(undefined);
    const raw = multipartConfirmationMail({
      plain: "Gmail Forwarding Confirmation\r\n\r\nsmsinbox@1791147.xyz\r\n",
      html: '<html><body><p>Confirm forwarding to smsinbox@1791147.xyz</p><p><a href="https://mail.google.com/mail/vf-XYZ789tokenHere">Confirm</a></p></body></html>',
    });
    const disposition = await handleEmail(emailEvent(raw), plugin);
    expect(disposition).toEqual({ action: "accept", detail: "gmail_confirmation" });

    const views = await listConfirmations(db, (stored) => plugin.openSecret(stored), ADDRESS_ID);
    expect(views).toHaveLength(1);
    expect(views[0].code).toBeNull();
    expect(views[0].link).toBe("https://mail.google.com/mail/vf-XYZ789tokenHere");
  });

  it("never stores the uf- cancel link as a confirmation link", async () => {
    await db.prepare("DELETE FROM gv_verifications").run();
    const plugin = await makePlugin(undefined);
    const raw = plainConfirmationMail(
      "Gmail 转发确认\r\n\r\nsmsinbox@1791147.xyz\r\n\r\n取消转发：https://mail-settings.google.com/mail/uf-ABCdef123456ghiJ\r\n",
      "Gmail 转发确认 - 接收来自我的邮件",
      "uf-cancel-1",
    );
    const disposition = await handleEmail(emailEvent(raw), plugin);
    expect(disposition).toEqual({ action: "accept", detail: "gmail_confirmation" });

    const views = await listConfirmations(db, (stored) => plugin.openSecret(stored), ADDRESS_ID);
    expect(views).toHaveLength(1);
    expect(views[0].code).toBeNull();
    expect(views[0].link).toBeNull();
  });

  it("keeps the plain-text code-only behavior unchanged (no link, no address)", async () => {
    await db.prepare("DELETE FROM gv_verifications").run();
    const plugin = await makePlugin(undefined);
    const raw = plainConfirmationMail(
      "Hello,\r\n\r\nYour confirmation code is 458297.\r\n",
      "Gmail Forwarding Confirmation - Receive Mail from me",
      "code-only-1",
    );
    const disposition = await handleEmail(emailEvent(raw), plugin);
    expect(disposition).toEqual({ action: "accept", detail: "gmail_confirmation" });

    const views = await listConfirmations(db, (stored) => plugin.openSecret(stored), ADDRESS_ID);
    expect(views).toHaveLength(1);
    expect(views[0].code).toBe("458297");
    expect(views[0].link).toBeNull();
  });
});

// 0.2.29 (Roye): the confirmation mail itself must be persisted with the
// record — extracting code/link alone loses the mail, and once the link is
// missed it is gone forever. The stored mail (plain-text body + HTML part)
// rides in the same sealed/plain payload, the same 24 h TTL and the same
// prune as the confirmation record, and never enters the SMS inbox.
describe("Gmail forward confirmation stores the full mail (0.2.29)", () => {
  // The real-format body Roye reported: no code, the forwarding address and
  // the vf- link (here only in the HTML part, so the stored mail is the only
  // place the link survives if extraction regresses).
  const VF_PLAIN = "Gmail 转发确认\r\n\r\nsmsinbox@1791147.xyz 希望转发邮件到此地址。\r\n";
  // The MIME decoder keeps the CRLF that precedes the next boundary, so the
  // stored plain-text part is the sample plus one trailing CRLF.
  const VF_PLAIN_DECODED = `${VF_PLAIN}\r\n`;
  const VF_HTML = '<html><body><p>确认转发到 smsinbox@1791147.xyz</p><p><a href="https://mail-settings.google.com/mail/vf-ABCdef123456ghiJ&amp;lang=zh">确认转发</a></p></body></html>';
  const VF_HTML_DECODED = `${VF_HTML}\r\n`;

  it("stores the plain-text body and the HTML part alongside code/link (plaintext deployment)", async () => {
    await db.prepare("DELETE FROM gv_verifications").run();
    const plugin = await makePlugin(undefined);
    const raw = multipartConfirmationMail({ plain: VF_PLAIN, html: VF_HTML });
    const disposition = await handleEmail(emailEvent(raw), plugin);
    expect(disposition).toEqual({ action: "accept", detail: "gmail_confirmation" });

    // The panel read path (the same call GET /forward-confirmations makes)
    // returns the stored mail, not just the extraction result.
    const views = await listConfirmations(db, (stored) => plugin.openSecret(stored), ADDRESS_ID);
    expect(views).toHaveLength(1);
    expect(views[0].code).toBeNull();
    expect(views[0].link).toBe("https://mail-settings.google.com/mail/vf-ABCdef123456ghiJ&lang=zh");
    expect(views[0].text).toBe(VF_PLAIN_DECODED);
    expect(views[0].html).toBe(VF_HTML_DECODED);
  });

  it("stores the full mail sealed when CONTENT_KEY is configured", async () => {
    await db.prepare("DELETE FROM gv_verifications").run();
    const plugin = await makePlugin(CONTENT_KEY);
    const raw = multipartConfirmationMail({ plain: VF_PLAIN, html: VF_HTML });
    const disposition = await handleEmail(emailEvent(raw), plugin);
    expect(disposition).toEqual({ action: "accept", detail: "gmail_confirmation" });

    const row = await db
      .prepare("SELECT encrypted_payload FROM gv_verifications WHERE address_id = ?")
      .bind(ADDRESS_ID)
      .first<{ encrypted_payload: string }>();
    expect(row!.encrypted_payload.startsWith(ENCRYPTED_PREFIX)).toBe(true);

    const views = await listConfirmations(db, (stored) => plugin.openSecret(stored), ADDRESS_ID);
    expect(views).toHaveLength(1);
    expect(views[0].text).toBe(VF_PLAIN_DECODED);
    expect(views[0].html).toBe(VF_HTML_DECODED);
    expect(views[0].code).toBeNull();
    expect(views[0].link).toBe("https://mail-settings.google.com/mail/vf-ABCdef123456ghiJ&lang=zh");
  });

  it("keeps reading pre-0.2.29 records that carry no stored mail", async () => {
    await db.prepare("DELETE FROM gv_verifications").run();
    const now = Date.now();
    await recordConfirmation(db, {
      addressId: ADDRESS_ID,
      encrypted: plainConfirmationPayload(JSON.stringify({ code: "458297", link: null })),
      trusted: true,
    }, now);

    const views = await listConfirmations(db, () => Promise.resolve(null), ADDRESS_ID);
    expect(views).toHaveLength(1);
    expect(views[0].code).toBe("458297");
    expect(views[0].link).toBeNull();
    expect(views[0].text).toBeNull();
    expect(views[0].html).toBeNull();
  });

  it("prunes the stored mail together with the expired confirmation", async () => {
    await db.prepare("DELETE FROM gv_verifications").run();
    const plugin = await makePlugin(undefined);
    const raw = multipartConfirmationMail({ plain: VF_PLAIN, html: VF_HTML });
    await handleEmail(emailEvent(raw), plugin);

    let total = await db.prepare("SELECT COUNT(*) AS total FROM gv_verifications").first<{ total: number }>();
    expect(total!.total).toBe(1);

    // One hour past the 24 h TTL: the prune takes the record and the mail.
    await pruneConfirmations(db, Date.now() + CONFIRMATION_TTL_MS + 2 * 60 * 60 * 1000);
    total = await db.prepare("SELECT COUNT(*) AS total FROM gv_verifications").first<{ total: number }>();
    expect(total!.total).toBe(0);
  });
});
