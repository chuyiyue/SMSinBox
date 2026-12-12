import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { handleApi } from "../src/routes/api";
import {
  channelFromRow,
  defaultDeps,
  deliverChannels,
  deliverOutboxChannel,
  isSecretHeaderName,
  NotifyDeliveryError,
  type NotifyDeps,
  type NotifyResult,
  mergeChannelConfig,
  parseChannelInput,
  recordPushResults,
  redactConfig,
  renderNotification,
  scheduleNotify,
  scrub,
  signDingtalk,
  signFeishu,
  webhookTemplateWarnings,
  type StoredChannel,
  type WebhookConfig,
  type BarkConfig,
} from "../src/notify";
import { listNotifyChannels } from "../src/db";
import { dotStuff, renderData, sendSmtp, type LineSocket } from "../src/smtp";
import type { NotifyChannelRow } from "../src/types";

const TOKEN = "123456789:AAHabcdefghijklmnopqrstuvwxyz0123456789";
const WEBHOOK = "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abcDEF123456";
const FEISHU_WEBHOOK = "https://open.feishu.cn/open-apis/bot/v2/hook/abcd1234-efgh-5678";
const FEISHU_SECRET = "feishu-secret";
const DINGTALK_WEBHOOK = "https://oapi.dingtalk.com/robot/send?access_token=abcDEF1234567890";
const DINGTALK_SECRET = "SECtestsecret";

class ScriptedSocket implements LineSocket {
  written: string[] = [];
  closed = false;
  private index = 0;

  constructor(private readonly replies: string[]) {}

  async readLine(): Promise<string> {
    const line = this.replies[this.index];
    this.index += 1;
    if (line === undefined) throw new Error("SMTP 没有更多响应");
    return line;
  }

  async write(data: string): Promise<void> {
    this.written.push(data);
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

function channel(partial: Partial<StoredChannel> & Pick<StoredChannel, "kind" | "config">): StoredChannel {
  return {
    id: partial.id ?? "11111111-1111-4111-8111-111111111111",
    userId: "user-1",
    enabled: partial.enabled ?? true,
    createdAt: partial.createdAt ?? 1,
    note: partial.note ?? "",
    kind: partial.kind,
    config: partial.config,
  };
}

function fakeDb(options: { first?: unknown; all?: unknown[]; changes?: number } = {}): D1Database {
  return {
    prepare() {
      const statement = {
        bind() {
          return statement;
        },
        async first() {
          return options.first ?? null;
        },
        async all() {
          return { results: options.all ?? [] };
        },
        async run() {
          return { meta: { changes: options.changes ?? 1 } };
        },
      };
      return statement;
    },
  } as unknown as D1Database;
}

function authedEnv(db: D1Database): Env {
  return {
    DB: db,
    ASSETS: { fetch: async () => new Response(null) },
    RETENTION_DAYS: "90",
    ADMIN_USERNAME: "admin",
    ADMIN_PASSWORD: "secret",
  } as unknown as Env;
}

function sessionUser(extra: Record<string, unknown> = {}) {
  return { id: "user-1", username: "admin", role: "admin", expires_at: Date.now() + 60_000, ...extra };
}

describe("notification text and config", () => {
  it("renders a short title with the code and truncates the body", () => {
    const note = renderNotification({
      from: "10086",
      content: "验".repeat(600),
      code: "654321",
      deviceName: "pixel",
      receivedAt: Date.UTC(2026, 0, 2, 3, 4, 5),
      translatedContent: null,
      sourceLang: null,
    });
    expect(note.title).toBe("来自pixel的新短信 · 验证码 654321");
    expect(note.text).toContain("pixel · 10086");
    expect(note.text).toContain("2026-01-02T03:04:05.000Z");
    expect([...note.text].length).toBe(501);
    expect(note.text.endsWith("…")).toBe(true);
  });

  it("keeps the current body when there is no translation", () => {
    const receivedAt = Date.UTC(2026, 0, 2, 3, 4, 5);
    const note = renderNotification({
      from: "10086",
      content: "您的验证码是 123456",
      code: "123456",
      deviceName: "pixel",
      receivedAt,
      translatedContent: null,
      sourceLang: null,
    });
    expect(note).toEqual({
      title: "来自pixel的新短信 · 验证码 123456",
      text: "pixel · 10086\n2026-01-02T03:04:05.000Z\n您的验证码是 123456",
      code: "123456",
    });
    const blank = renderNotification({
      from: "10086",
      content: "您的验证码是 123456",
      code: "123456",
      deviceName: "pixel",
      receivedAt,
      translatedContent: "   ",
      sourceLang: "en",
    });
    expect(blank).toEqual(note);
  });

  it("leads the title with the device name in the system language", () => {
    const base = {
      from: "10086",
      content: "您的验证码是 654321",
      receivedAt: Date.UTC(2026, 0, 2, 3, 4, 5),
      translatedContent: null,
      sourceLang: null,
    };
    // zh-CN, with and without a code.
    expect(renderNotification({ ...base, code: "654321", deviceName: "OnePlus 15T" }).title).toBe("来自OnePlus 15T的新短信 · 验证码 654321");
    expect(renderNotification({ ...base, code: null, deviceName: "OnePlus 15T" }).title).toBe("来自OnePlus 15T的新短信");
    // en, with and without a code.
    expect(renderNotification({ ...base, code: "654321", deviceName: "OnePlus 15T", locale: "en" }).title).toBe("New SMS from OnePlus 15T · Code 654321");
    expect(renderNotification({ ...base, code: null, deviceName: "OnePlus 15T", locale: "en" }).title).toBe("New SMS from OnePlus 15T");
    // A blank sender falls back per language in the title.
    expect(renderNotification({ ...base, from: " ", code: null, deviceName: "OnePlus 15T", locale: "en" }).title).toBe(
      "New SMS from OnePlus 15T",
    );
    expect(renderNotification({ ...base, from: " ", code: null, deviceName: "OnePlus 15T" }).title).toBe("来自OnePlus 15T的新短信");
    // A missing device name falls back per language.
    expect(renderNotification({ ...base, code: "654321", deviceName: "" }).title).toBe("来自设备的新短信 · 验证码 654321");
    expect(renderNotification({ ...base, code: "654321", deviceName: "", locale: "en" }).title).toBe("New SMS from Device · Code 654321");
    // An over-long device name is cut to 24 characters plus an ellipsis
    // before it joins the title.
    expect(renderNotification({ ...base, code: "654321", deviceName: "D".repeat(30) }).title).toBe(`来自${"D".repeat(24)}…的新短信 · 验证码 654321`);
    // The body keeps its pre-change format byte for byte, in en too.
    const enNote = renderNotification({ ...base, code: "654321", deviceName: "OnePlus 15T", locale: "en" });
    expect(enNote.text).toBe("OnePlus 15T · 10086\n2026-01-02T03:04:05.000Z\n您的验证码是 654321");
  });

  it("puts the translation above the original and names the source language", () => {
    const note = renderNotification({
      from: "10086",
      content: "Your verification code is 482913. Do not share it.",
      code: "482913",
      deviceName: "pixel",
      receivedAt: Date.UTC(2026, 0, 2, 3, 4, 5),
      translatedContent: "您的验证码是 482913，请勿泄露。",
      sourceLang: "en",
    });
    expect(note.title).toBe("来自pixel的新短信 · 验证码 482913");
    expect(note.text).toBe(
      [
        "pixel · 10086",
        "2026-01-02T03:04:05.000Z",
        "（原文为英语）",
        "您的验证码是 482913，请勿泄露。",
        "",
        "（原文）",
        "Your verification code is 482913. Do not share it.",
      ].join("\n"),
    );
    const translatedAt = note.text.indexOf("您的验证码是 482913，请勿泄露。");
    const originalAt = note.text.indexOf("Your verification code is 482913. Do not share it.");
    expect(translatedAt).toBeGreaterThanOrEqual(0);
    expect(originalAt).toBeGreaterThan(translatedAt);

    const traditional = renderNotification({
      from: "  ",
      content: "您的驗證碼是 482913",
      code: null,
      deviceName: "",
      receivedAt: Date.UTC(2026, 0, 2, 3, 4, 5),
      translatedContent: "您的验证码是 482913",
      sourceLang: "zh-Hant",
    });
    expect(traditional.title).toBe("来自设备的新短信");
    expect(traditional.text).toContain("（原文为繁体中文）\n您的验证码是 482913\n\n（原文）\n您的驗證碼是 482913");

    const unknown = renderNotification({
      from: "10086",
      content: "original",
      code: null,
      deviceName: "pixel",
      receivedAt: Date.UTC(2026, 0, 2, 3, 4, 5),
      translatedContent: "译文",
      sourceLang: "pt-BR",
    });
    expect(unknown.text).toContain("（原文为pt-BR）\n译文\n\n（原文）\noriginal");
  });

  it("frames the translation in English when the system language is en", () => {
    const note = renderNotification({
      from: "10086",
      content: "您的包裹今天早上已到达大堂。",
      code: null,
      deviceName: "pixel",
      receivedAt: Date.UTC(2026, 0, 2, 3, 4, 5),
      translatedContent: "Your package arrived at the lobby this morning.",
      sourceLang: "zh-Hans",
      locale: "en",
    });
    expect(note.text).toBe(
      [
        "pixel · 10086",
        "2026-01-02T03:04:05.000Z",
        "(Originally in Simplified Chinese)",
        "Your package arrived at the lobby this morning.",
        "",
        "(Original)",
        "您的包裹今天早上已到达大堂。",
      ].join("\n"),
    );

    const japanese = renderNotification({
      from: "10086",
      content: "お客様の確認コードは 482913 です。",
      code: "482913",
      deviceName: "pixel",
      receivedAt: Date.UTC(2026, 0, 2, 3, 4, 5),
      translatedContent: "Your confirmation code is 482913.",
      sourceLang: "ja",
      locale: "en",
    });
    expect(japanese.text).toContain(
      "(Originally in Japanese)\nYour confirmation code is 482913.\n\n(Original)\nお客様の確認コードは 482913 です。",
    );

    const unknown = renderNotification({
      from: "10086",
      content: "original",
      code: null,
      deviceName: "pixel",
      receivedAt: Date.UTC(2026, 0, 2, 3, 4, 5),
      translatedContent: "translation",
      sourceLang: null,
      locale: "en",
    });
    expect(unknown.text).toContain("(Originally in Unknown)\ntranslation\n\n(Original)\noriginal");
  });

  it("accepts the supported channels and rejects unsafe endpoints", () => {
    expect(parseChannelInput({ kind: "telegram", bot_token: TOKEN, chat_id: "-100123" }).ok).toBe(true);
    expect(parseChannelInput({ kind: "telegram", bot_token: TOKEN, chat_id: "@alerts" }).ok).toBe(true);
    expect(parseChannelInput({ kind: "telegram", bot_token: "nope", chat_id: "1" }).ok).toBe(false);
    expect(parseChannelInput({ kind: "wecom", webhook_url: WEBHOOK }).ok).toBe(true);
    expect(parseChannelInput({ kind: "wecom", webhook_url: "http://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abcDEF123456" }).ok).toBe(false);
    expect(parseChannelInput({ kind: "wecom", webhook_url: "https://evil.example/cgi-bin/webhook/send?key=abcDEF123456" }).ok).toBe(false);
    expect(parseChannelInput({ kind: "bark", device_key: "abcd1234" }).ok).toBe(true);
    expect(parseChannelInput({ kind: "bark", device_key: "abcd1234", server: "https://127.0.0.1" }).ok).toBe(false);
    expect(parseChannelInput({ kind: "bark", device_key: "abcd1234", server: "https://10.1.2.3" }).ok).toBe(false);
    expect(parseChannelInput({ kind: "bark", device_key: "abcd1234", server: "http://api.day.app" }).ok).toBe(false);
    expect(parseChannelInput({ kind: "bark", device_key: "abcd1234", server: "https://[::1]" }).ok).toBe(false);
    const email = parseChannelInput({
      kind: "email",
      to: "you@example.com",
      from: "sms@example.com",
      smtp_host: "smtp.example.com",
      smtp_username: "sms@example.com",
      smtp_password: "secret",
    });
    expect(email.ok).toBe(true);
    if (email.ok) expect(email.config).toMatchObject({ smtp_port: 465 });
    expect(parseChannelInput({
      kind: "email",
      to: "you@example.com",
      from: "sms@example.com",
      smtp_host: "smtp.example.com",
      smtp_port: 587,
      smtp_username: "sms",
      smtp_password: "secret",
    }).ok).toBe(false);
    expect(parseChannelInput({
      kind: "email",
      to: "you@example.com",
      from: "sms@example.com",
      webhook_url: "https://mail.example.com/hook",
      smtp_host: "smtp.example.com",
    }).ok).toBe(false);
    expect(parseChannelInput({
      kind: "email",
      to: "you@example.com",
      from: "sms@example.com",
      webhook_url: "https://169.254.169.254/mail",
    }).ok).toBe(false);
    const resend = parseChannelInput({
      kind: "email",
      to: "you@example.com",
      from: "sms@resend.dev",
      resend_api_key: "re_1234567890",
    });
    expect(resend.ok).toBe(true);
    if (resend.ok) expect(resend.config).toMatchObject({ resend_api_key: "re_1234567890" });
    expect(parseChannelInput({
      kind: "email",
      to: "you@example.com",
      from: "sms@resend.dev",
      resend_api_key: "",
    }).ok).toBe(false);
    const webhook = parseChannelInput({ kind: "webhook", url: "https://example.com/hook?token=abc123" });
    expect(webhook.ok).toBe(true);
    if (webhook.ok) expect(webhook.config).toEqual({ url: "https://example.com/hook?token=abc123" });
    expect(parseChannelInput({ kind: "webhook", url: "ftp://example.com/hook" }).ok).toBe(false);
  });

  it("keeps the hostname denylist and rejects the names IP checks cannot see", () => {
    const blocked = [
      "https://localhost/hook",
      "https://foo.localhost/hook",
      "https://printer.local/hook",
      "https://metadata.google.internal./computeMetadata/v1/",
      "https://METADATA.GOOGLE.COM/",
      "https://metadata.tencentyun.com/latest/meta-data/",
      "https://instance-data.ec2.internal/latest/meta-data/",
      "http://instance-data/latest/meta-data/",
      "https://kubernetes.default.svc.cluster.local/",
      // A05: plain http is no longer accepted for new/edited webhook channels.
      "http://example.com/hook",
    ];
    for (const url of blocked) {
      expect(parseChannelInput({ kind: "webhook", url }).ok, url).toBe(false);
    }
    for (const url of [
      "https://example.com/hook",
      "https://metadata.example.com/hook",
      "https://hooks.slack.com/services/T/B/x",
    ]) {
      expect(parseChannelInput({ kind: "webhook", url }).ok, url).toBe(true);
    }
    expect(parseChannelInput({
      kind: "email",
      to: "you@example.com",
      from: "sms@example.com",
      smtp_host: "instance-data.ec2.internal",
      smtp_username: "sms",
      smtp_password: "secret",
    }).ok).toBe(false);

    const names = [
      "localhost",
      "metadata.google.internal",
      "metadata.google.com",
      "metadata.tencentyun.com",
      "instance-data",
      "instance-data.ec2.internal",
    ];
    const server = readFileSync("src/notify.ts", "utf8");
    const client = readFileSync("public/notify.js", "utf8");
    for (const name of names) {
      expect(server, name).toContain(`"${name}"`);
      expect(client, name).toContain(`"${name}"`);
    }
    expect(server).toContain('.endsWith(".local")');
    expect(client).toContain('.endsWith(".local")');
  });

  it("masks secrets but keeps the address that the user needs to recognize", () => {
    const parsed = parseChannelInput({ kind: "telegram", bot_token: TOKEN, chat_id: "42" });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const redacted = redactConfig(parsed.kind, parsed.config);
    expect(redacted.bot_token).toBe("****6789");
    expect(redacted.chat_id).toBe("42");
    expect(JSON.stringify(redacted)).not.toContain("AAHabc");
    const wecom = parseChannelInput({ kind: "wecom", webhook_url: WEBHOOK });
    expect(wecom.ok).toBe(true);
    if (!wecom.ok) return;
    expect(JSON.stringify(redactConfig(wecom.kind, wecom.config))).not.toContain("abcDEF123456");
    const webhook = parseChannelInput({ kind: "webhook", url: "https://example.com/hook?token=abc123" });
    expect(webhook.ok).toBe(true);
    if (webhook.ok) expect(JSON.stringify(redactConfig(webhook.kind, webhook.config))).not.toContain("abc123");
    expect(scrub(`failed bot${TOKEN} key=abcDEF123456`)).toBe("failed bot*** key=***");
    expect(scrub(`failed bot${TOKEN} key=abcDEF123456`)).not.toContain("AAHabc");
    expect(scrub(`failed https://oapi.dingtalk.com/robot/send?access_token=abcDEF&timestamp=1&sign=xyz`))
      .toBe("failed https://oapi.dingtalk.com/robot/send?access_token=***&timestamp=1&sign=***");
    // Generic credential query params on custom webhook URLs, and push
    // secrets (legacy psh_ and current 32-hex) must not reach a log either.
    expect(scrub("failed https://example.com/hook?token=abc123&x=1")).toBe(
      "failed https://example.com/hook?token=***&x=1",
    );
    expect(scrub("failed https://example.com/hook?api_key=SECRETKEY&secret=s3cret&auth=bearer1"))
      .toBe("failed https://example.com/hook?api_key=***&secret=***&auth=***");
    expect(scrub("push psh_abcdef0123456789 failed")).not.toContain("psh_abcdef");
    expect(scrub("push a1b2c3d4e5f60718293a4b5c6d7e8f90 failed")).not.toContain("a1b2c3d4");
  });

  it("sends Resend email requests and scrubs invalid API key errors", async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const results = await deliverChannels(
      [channel({ kind: "email", config: { to: "you@example.com", from: "sms@resend.dev", resend_api_key: "re_1234567890" } })],
      { title: "验证码 123456", text: "pixel · 10086\n2026-01-02T03:04:05.000Z\n您的验证码是 123456" },
      {
        fetch: async (input, init) => {
          const headers = Object.fromEntries(new Headers(init?.headers ?? {}).entries());
          calls.push({ url: String(input), headers, body: String(init?.body ?? "") });
          return Response.json({ id: "mail_123" }, { status: 200 });
        },
        openSmtp: async () => {
          throw new Error("unused");
        },
      },
    );
    expect(results[0]?.ok).toBe(true);
    expect(calls[0]?.url).toBe("https://api.resend.com/emails");
    expect(calls[0]?.headers.authorization).toBe("Bearer re_1234567890");
    expect(JSON.parse(calls[0]?.body ?? "{}")).toMatchObject({
      from: "sms@resend.dev",
      to: "you@example.com",
      subject: "验证码 123456",
      text: "pixel · 10086\n2026-01-02T03:04:05.000Z\n您的验证码是 123456",
    });

    const failed = await deliverChannels(
      [channel({ kind: "email", config: { to: "you@example.com", from: "sms@resend.dev", resend_api_key: "re_bad" } })],
      { title: "验证码 123456", text: "正文" },
      {
        fetch: async () => Response.json({ message: "invalid API key" }, { status: 401 }),
        openSmtp: async () => {
          throw new Error("unused");
        },
      },
    );
    expect(failed[0]?.ok).toBe(false);
    expect(failed[0]?.error).toBe("invalid API key");
    expect(JSON.stringify(failed)).not.toContain("re_bad");
  });

  it("parses, masks and delivers NotifyX channels without leaking the key", async () => {
    const parsed = parseChannelInput({ kind: "notifyx", api_key: "nxkey1234567890" });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.config).toEqual({ api_key: "nxkey1234567890" });
      expect(redactConfig(parsed.kind, parsed.config)).toEqual({ api_key: "****7890" });
    }
    expect(parseChannelInput({ kind: "notifyx", api_key: "" }).ok).toBe(false);
    expect(parseChannelInput({ kind: "notifyx", api_key: "has space" }).ok).toBe(false);

    const withTeam = parseChannelInput({ kind: "notifyx", api_key: "nxkey1234567890", team: "1234567890" });
    expect(withTeam.ok).toBe(true);
    if (withTeam.ok) {
      expect(withTeam.config).toEqual({ api_key: "nxkey1234567890", team: "1234567890" });
      expect(redactConfig(withTeam.kind, withTeam.config)).toEqual({ api_key: "****7890", team: "1234567890" });
    }
    expect(parseChannelInput({ kind: "notifyx", api_key: "nxkey1234567890", team: "bad team!" }).ok).toBe(false);
    const teamCalls: Array<{ url: string; body: string }> = [];
    const teamResults = await deliverChannels(
      [channel({ kind: "notifyx", config: { api_key: "nxkey1234567890", team: "1234567890" } })],
      { title: "标题", text: "正文内容" },
      {
        fetch: async (input, init) => {
          teamCalls.push({ url: String(input), body: String(init?.body ?? "") });
          // NotifyX's real queued response has no `success` field.
          return Response.json({ id: 1743064120638044200, message: "消息已加入队列", status: "queued" });
        },
        openSmtp: async () => {
          throw new Error("unused");
        },
      },
    );
    expect(teamResults[0]?.ok).toBe(true);
    expect(teamCalls[0]?.url).toBe("https://www.notifyx.cn/api/v1/send/nxkey1234567890");
    expect(JSON.parse(teamCalls[0]?.body ?? "{}")).toEqual({ title: "标题", content: "正文内容", team: "1234567890" });

    const explicitFailure = await deliverChannels(
      [channel({ kind: "notifyx", config: { api_key: "nxkey1234567890" } })],
      { title: "标题", text: "正文内容" },
      {
        fetch: async () => Response.json({ success: false, error: "Invalid API key" }),
        openSmtp: async () => {
          throw new Error("unused");
        },
      },
    );
    expect(explicitFailure[0]?.ok).toBe(false);
    expect(explicitFailure[0]?.error).toBe("Invalid API key");

    const calls: Array<{ url: string; body: string }> = [];
    const results = await deliverChannels(
      [channel({ kind: "notifyx", config: { api_key: "nxkey1234567890" } })],
      { title: "验证码 123456", text: "正文内容" },
      {
        fetch: async (input, init) => {
          calls.push({ url: String(input), body: String(init?.body ?? "") });
          return Response.json({ success: true, message: "发送成功", data: { messageId: "msg_1", channels: ["wecom"] } });
        },
        openSmtp: async () => {
          throw new Error("unused");
        },
      },
    );
    expect(results[0]?.ok).toBe(true);
    expect(calls[0]?.url).toBe("https://www.notifyx.cn/api/v1/send/nxkey1234567890");
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({ title: "验证码 123456", content: "正文内容" });

    const failed = await deliverChannels(
      [channel({ kind: "notifyx", config: { api_key: "nxkey1234567890" } })],
      { title: "t", text: "x" },
      {
        fetch: async () => Response.json({ success: false, error: "Invalid API key" }, { status: 401 }),
        openSmtp: async () => {
          throw new Error("unused");
        },
      },
    );
    expect(failed[0]?.ok).toBe(false);
    expect(failed[0]?.error).toBe("Invalid API key");
    expect(JSON.stringify(failed)).not.toContain("nxkey1234567890");

    // A transport error that quotes the request URL must not leak the
    // key, which travels in the URL path and matches no query pattern.
    const errors: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((line) => {
      errors.push(String(line));
    });
    try {
      const transportFailed = await deliverChannels(
        [channel({ kind: "notifyx", config: { api_key: "nxkey1234567890" } })],
        { title: "t", text: "x" },
        {
          fetch: async () => {
            throw new Error("fetch failed https://www.notifyx.cn/api/v1/send/nxkey1234567890");
          },
          openSmtp: async () => {
            throw new Error("unused");
          },
        },
      );
      expect(transportFailed[0]?.ok).toBe(false);
      expect(transportFailed[0]?.error).not.toContain("nxkey1234567890");
      expect(JSON.stringify(transportFailed)).not.toContain("nxkey1234567890");
      expect(errors.join("")).not.toContain("nxkey1234567890");
    } finally {
      spy.mockRestore();
    }
  });

  it("records webhook delivery results in push logs using the webhook kind", async () => {
    const calls: unknown[][] = [];
    const db = {
      prepare(_sql: string) {
        let args: unknown[] = [];
        const statement = {
          bind(...values: unknown[]) {
            args = values;
            return statement;
          },
          async run() {
            calls.push(args);
            return { meta: { changes: 1 } };
          },
        };
        return statement;
      },
    } as unknown as D1Database;
    await recordPushResults(
      authedEnv(db),
      "user-1",
      "sms",
      { title: "Webhook 测试", text: "正文" },
      [channel({ id: "webhook-result", kind: "webhook", config: { url: "https://example.com/hook?token=abc123" } })],
      [{ id: "webhook-result", kind: "webhook", ok: true }],
      "sms-1",
      "10086",
    );
    expect(calls[0]?.[4]).toBe("webhook");
    expect(String(calls[0]?.[8])).toContain("正文");
    expect(JSON.stringify(calls[0])).not.toContain("abc123");
  });
});

describe("meowpush", () => {
  const PUSH_KEY = "mpdvSecretKey12345";
  const noSmtp: NotifyDeps["openSmtp"] = async () => {
    throw new Error("unused");
  };

  it("parses and masks push keys, rejecting invalid ones", () => {
    const parsed = parseChannelInput({ kind: "meowpush", push_key: PUSH_KEY });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.config).toEqual({ push_key: PUSH_KEY });
      expect(redactConfig(parsed.kind, parsed.config)).toEqual({ push_key: "****2345" });
    }
    expect(parseChannelInput({ kind: "meowpush", push_key: "" }).ok).toBe(false);
    expect(parseChannelInput({ kind: "meowpush", push_key: "dvSecretKey12345" }).ok).toBe(false);
    expect(parseChannelInput({ kind: "meowpush", push_key: "mp has space" }).ok).toBe(false);
    expect(parseChannelInput({ kind: "meowpush", push_key: `mp${"a".repeat(256)}` }).ok).toBe(false);
    expect(parseChannelInput({ kind: "meowpush", push_key: "mpab12" }).ok).toBe(true);
  });

  it("sends key in the JSON body to the fixed endpoint with no auth header", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const results = await deliverChannels(
      [channel({ kind: "meowpush", config: { push_key: PUSH_KEY } })],
      { title: "标".repeat(300), text: "正".repeat(5000) },
      {
        fetch: async (input, init) => {
          calls.push({ url: String(input), init });
          return Response.json({
            notification_id: "n-1",
            accepted: 1,
            failed: 0,
            results: [{ key: PUSH_KEY, source_keys: [PUSH_KEY], status: "accepted", transport: "apns", message_id: "m-1" }],
          });
        },
        openSmtp: noSmtp,
      },
    );
    expect(results[0]?.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://send.meowpush.com/");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.init?.redirect).toBe("manual");
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers["content-type"]).toBe("application/json");
    expect(Object.keys(headers)).toEqual(["content-type"]);
    const body = JSON.parse(String(calls[0]?.init?.body ?? "{}"));
    expect(body.key).toBe(PUSH_KEY);
    expect(body.title).toHaveLength(256);
    expect(body.body).toHaveLength(4000);
  });

  it("treats HTTP 200 with failed > 0 as a failure carrying the reason code", async () => {
    const deps: NotifyDeps = {
      fetch: async () => Response.json({
        notification_id: "n-2",
        accepted: 0,
        failed: 1,
        results: [{ key: PUSH_KEY, status: "failed", transport: null, reason: "quota_exceeded", retry_at: Date.now() + 60_000 }],
      }),
      openSmtp: noSmtp,
    };
    const results = await deliverChannels(
      [channel({ kind: "meowpush", config: { push_key: PUSH_KEY } })],
      { title: "t", text: "x" },
      deps,
    );
    expect(results[0]?.ok).toBe(false);
    expect(results[0]?.error).toContain("quota_exceeded");
    await expect(deliverOutboxChannel(
      channel({ kind: "meowpush", config: { push_key: PUSH_KEY } }),
      { title: "t", text: "x" },
      "task-1",
      deps,
    )).rejects.toMatchObject({ code: "quota_exceeded", retryable: true });
  });

  it("classifies 429 as retryable with the Retry-After delay and 401 as final", async () => {
    const rateLimited: NotifyDeps = {
      fetch: async () => Response.json(
        { error: { code: "rate_limited", message: "rate limited" } },
        { status: 429, headers: { "Retry-After": "7" } },
      ),
      openSmtp: noSmtp,
    };
    const rateLimitedError = await deliverOutboxChannel(
      channel({ kind: "meowpush", config: { push_key: PUSH_KEY } }),
      { title: "t", text: "x" },
      "task-2",
      rateLimited,
    ).catch((error: unknown) => error);
    expect(rateLimitedError).toBeInstanceOf(NotifyDeliveryError);
    expect(rateLimitedError).toMatchObject({ code: "http_429", retryable: true, retryAfterMs: 7000 });
    // Direct path (test-send) surfaces the server's error.code.
    const direct = await deliverChannels(
      [channel({ kind: "meowpush", config: { push_key: PUSH_KEY } })],
      { title: "t", text: "x" },
      rateLimited,
    );
    expect(direct[0]?.ok).toBe(false);
    expect(direct[0]?.error).toContain("rate_limited");

    const unauthorized: NotifyDeps = {
      fetch: async () => Response.json(
        { error: { code: "invalid_key", message: "invalid push key" } },
        { status: 401 },
      ),
      openSmtp: noSmtp,
    };
    await expect(deliverOutboxChannel(
      channel({ kind: "meowpush", config: { push_key: PUSH_KEY } }),
      { title: "t", text: "x" },
      "task-3",
      unauthorized,
    )).rejects.toMatchObject({ code: "http_401", retryable: false });
    const directAuth = await deliverChannels(
      [channel({ kind: "meowpush", config: { push_key: PUSH_KEY } })],
      { title: "t", text: "x" },
      unauthorized,
    );
    expect(directAuth[0]?.ok).toBe(false);
    expect(directAuth[0]?.error).toContain("invalid_key");
  });

  it("never leaks the push key into results or logs on failure", async () => {
    const errors: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((line) => {
      errors.push(String(line));
    });
    try {
      const transportFailed = await deliverChannels(
        [channel({ kind: "meowpush", config: { push_key: PUSH_KEY } })],
        { title: "t", text: "x" },
        {
          fetch: async () => {
            throw new Error(`request body {"key":"${PUSH_KEY}","title":"t"} could not be sent`);
          },
          openSmtp: noSmtp,
        },
      );
      expect(transportFailed[0]?.ok).toBe(false);
      expect(transportFailed[0]?.error).not.toContain(PUSH_KEY);
      expect(JSON.stringify(transportFailed)).not.toContain(PUSH_KEY);
      expect(errors.join("")).not.toContain(PUSH_KEY);

      const rejected = await deliverChannels(
        [channel({ kind: "meowpush", config: { push_key: PUSH_KEY } })],
        { title: "t", text: "x" },
        {
          fetch: async () => Response.json({
            accepted: 0,
            failed: 1,
            results: [{ key: PUSH_KEY, status: "failed", reason: "key_revoked" }],
          }),
          openSmtp: noSmtp,
        },
      );
      expect(rejected[0]?.ok).toBe(false);
      expect(rejected[0]?.error).toBe("key_revoked");
      expect(JSON.stringify(rejected)).not.toContain(PUSH_KEY);
      expect(errors.join("")).not.toContain(PUSH_KEY);
    } finally {
      spy.mockRestore();
    }
  });

  it("creates a MeowPush channel enabled by default and returns only the masked key", async () => {
    const inserts: unknown[][] = [];
    const db = {
      prepare(sql: string) {
        const statement = {
          args: [] as unknown[],
          bind(...args: unknown[]) { statement.args = args; return statement; },
          async first() { return sessionUser(); },
          async all() { return { results: [] }; },
          async run() {
            if (sql.includes("INSERT INTO notify_channels")) inserts.push(statement.args);
            return { meta: { changes: 1 } };
          },
        };
        return statement;
      },
    } as unknown as D1Database;
    const created = await handleApi(
      new Request("https://sms.example/api/v1/notifications", {
        method: "POST",
        headers: { cookie: "smsinbox_session=sms_session_token_value", "content-type": "application/json" },
        body: JSON.stringify({ kind: "meowpush", push_key: PUSH_KEY }),
      }),
      authedEnv(db),
    );
    expect(created.status).toBe(200);
    const body = await created.json() as { channel: { enabled: boolean; config: { push_key: string } } };
    expect(body.channel.enabled).toBe(true);
    expect(body.channel.config.push_key).toBe("****2345");
    expect(inserts).toHaveLength(1);
    // INSERT INTO notify_channels (id, user_id, kind, config, enabled, created_at, note)
    expect(inserts[0]?.[2]).toBe("meowpush");
    expect(inserts[0]?.[4]).toBe(1);
    expect(JSON.stringify(body)).not.toContain(PUSH_KEY);
  });

  it("test-sends a disabled channel without changing its enabled state", async () => {
    const pushKey = "mpdvSecretKey12345";
    const stored = row({ kind: "meowpush", config: JSON.stringify({ push_key: pushKey }), enabled: 0 });
    const inserts: unknown[][] = [];
    const updates: unknown[][] = [];
    const db = {
      prepare(sql: string) {
        let args: unknown[] = [];
        const statement = {
          bind(...values: unknown[]) { args = values; return statement; },
          async first() {
            if (sql.includes("FROM sessions s")) return sessionUser();
            if (sql.includes("FROM notify_channels")) return stored;
            return null;
          },
          async all() { return { results: [] }; },
          async run() {
            if (sql.includes("INSERT INTO push_logs")) inserts.push(args);
            if (sql.includes("UPDATE notify_channels")) updates.push(args);
            return { meta: { changes: 1 } };
          },
        };
        return statement;
      },
    } as unknown as D1Database;
    let fetches = 0;
    vi.stubGlobal("fetch", async () => {
      fetches += 1;
      return Response.json({ accepted: 1, failed: 0, results: [{ key: pushKey, status: "accepted" }] });
    });
    try {
      const response = await handleApi(
        new Request("https://sms.example/api/v1/notifications/11111111-1111-4111-8111-111111111111/test", {
          method: "POST",
          headers: { cookie: "smsinbox_session=sms_session_token_value", "content-type": "application/json" },
          body: "{}",
        }),
        authedEnv(db),
      );
      expect(response.status).toBe(200);
      const body = await response.json() as { ok: boolean };
      expect(body.ok).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
    // The disabled channel really received the test push...
    expect(fetches).toBe(1);
    // ...a source=test push log was recorded...
    expect(inserts).toHaveLength(1);
    expect(inserts[0]?.[5]).toBe("test");
    // ...and the channel's enabled flag was left untouched.
    expect(updates).toHaveLength(0);
  });

  it("deliverChannels skips disabled channels unless the test bypass is passed", async () => {
    const disabled = channel({
      kind: "webhook",
      config: { url: "https://gateway.example.com/push" },
      enabled: false,
    });
    const enabled = channel({
      id: "22222222-2222-4222-8222-222222222222",
      kind: "webhook",
      config: { url: "https://gateway.example.com/push" },
      enabled: true,
    });
    const payload = { title: "t", text: "x" };
    const makeDeps = (calls: string[]): NotifyDeps => ({
      fetch: async (input) => {
        calls.push(String(input));
        return Response.json({ ok: true });
      },
      openSmtp: async () => {
        throw new Error("unused");
      },
    });

    // Default (real SMS) path: the disabled channel is skipped entirely.
    const realCalls: string[] = [];
    const realResults = await deliverChannels([disabled, enabled], payload, makeDeps(realCalls));
    expect(realCalls).toHaveLength(1);
    expect(realResults).toEqual([{ id: enabled.id, kind: "webhook", ok: true }]);

    // Test-only bypass: the disabled channel is delivered to as well.
    const testCalls: string[] = [];
    const testResults = await deliverChannels([disabled, enabled], payload, makeDeps(testCalls), { includeDisabled: true });
    expect(testCalls).toHaveLength(2);
    expect(testResults).toEqual([
      { id: disabled.id, kind: "webhook", ok: true },
      { id: enabled.id, kind: "webhook", ok: true },
    ]);
  });
});

describe("feishu and dingtalk", () => {
  it("parses official webhook hosts and validates optional secrets", () => {
    const feishu = parseChannelInput({ kind: "feishu", webhook_url: FEISHU_WEBHOOK, secret: FEISHU_SECRET });
    expect(feishu.ok).toBe(true);
    if (feishu.ok) expect(feishu.config).toEqual({ webhook_url: FEISHU_WEBHOOK, secret: FEISHU_SECRET });
    expect(parseChannelInput({
      kind: "feishu",
      webhook_url: "https://open.larksuite.com/open-apis/bot/v2/hook/abcd1234",
    }).ok).toBe(true);
    expect(parseChannelInput({
      kind: "feishu",
      webhook_url: "http://open.feishu.cn/open-apis/bot/v2/hook/abcd1234",
    }).ok).toBe(false);
    expect(parseChannelInput({
      kind: "feishu",
      webhook_url: "https://evil.example/open-apis/bot/v2/hook/abcd1234",
    }).ok).toBe(false);
    expect(parseChannelInput({
      kind: "feishu",
      webhook_url: "https://open.feishu.cn/other/abcd1234",
    }).ok).toBe(false);
    expect(parseChannelInput({
      kind: "feishu",
      webhook_url: `${FEISHU_WEBHOOK}?from=1`,
    }).ok).toBe(false);
    expect(parseChannelInput({
      kind: "feishu",
      webhook_url: FEISHU_WEBHOOK,
      secret: "short",
    }).ok).toBe(false);

    const dingtalk = parseChannelInput({ kind: "dingtalk", webhook_url: DINGTALK_WEBHOOK, secret: DINGTALK_SECRET });
    expect(dingtalk.ok).toBe(true);
    if (dingtalk.ok) expect(dingtalk.config).toEqual({ webhook_url: DINGTALK_WEBHOOK, secret: DINGTALK_SECRET });
    expect(parseChannelInput({
      kind: "dingtalk",
      webhook_url: "https://oapi.dingtalk.com/robot/send",
    }).ok).toBe(false);
    expect(parseChannelInput({
      kind: "dingtalk",
      webhook_url: "http://oapi.dingtalk.com/robot/send?access_token=abcDEF1234567890",
    }).ok).toBe(false);
    expect(parseChannelInput({
      kind: "dingtalk",
      webhook_url: "https://evil.example/robot/send?access_token=abcDEF1234567890",
    }).ok).toBe(false);
    expect(parseChannelInput({
      kind: "dingtalk",
      webhook_url: DINGTALK_WEBHOOK,
      secret: "short",
    }).ok).toBe(false);
    const legacy = parseChannelInput({
      kind: "dingtalk",
      webhook_url: `${DINGTALK_WEBHOOK}&timestamp=1&sign=old`,
    });
    expect(legacy.ok).toBe(true);
    if (legacy.ok) expect((legacy.config as { webhook_url: string }).webhook_url).toBe(DINGTALK_WEBHOOK);
  });

  it("masks Feishu path tokens and DingTalk access tokens", () => {
    const feishu = parseChannelInput({ kind: "feishu", webhook_url: FEISHU_WEBHOOK, secret: FEISHU_SECRET });
    expect(feishu.ok).toBe(true);
    if (feishu.ok) {
      const redacted = redactConfig(feishu.kind, feishu.config);
      expect(JSON.stringify(redacted)).not.toContain("abcd1234-efgh");
      expect(redacted.secret).toBe("****cret");
    }
    const dingtalk = parseChannelInput({ kind: "dingtalk", webhook_url: DINGTALK_WEBHOOK, secret: DINGTALK_SECRET });
    expect(dingtalk.ok).toBe(true);
    if (dingtalk.ok) {
      const redacted = redactConfig(dingtalk.kind, dingtalk.config);
      expect(JSON.stringify(redacted)).not.toContain("abcDEF1234567890");
      expect(JSON.stringify(redacted)).not.toContain(DINGTALK_SECRET);
      expect(redacted.secret).toBe("****cret");
    }
  });

  it("computes Feishu and DingTalk signatures with the official rules", async () => {
    expect(await signFeishu("feishu-secret", 1_700_000_000)).toBe("OrBzY1Y01Gq+HgJsl+7OfWcMVwc7YocohQm5iiZwjhU=");
    expect(await signDingtalk("SECtestsecret", 1_700_000_000_000)).toBe("7LVwF0dAF3/+MRRulbpE4y72Ogzykc6bS2nG4I99T4s=");
  });

  it("builds and signs Feishu interactive card requests", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const results = await deliverChannels(
      [channel({ kind: "feishu", config: { webhook_url: FEISHU_WEBHOOK, secret: FEISHU_SECRET } })],
      { title: "验证码 123456", text: "pixel · 10086\n2026-01-02T03:04:05.000Z\n您的验证码是 123456" },
      {
        fetch: async (input, init) => {
          calls.push({ url: String(input), init: init ?? {} });
          return Response.json({ code: 0 });
        },
        openSmtp: async () => {
          throw new Error("unused");
        },
      },
    );
    expect(results[0]?.ok).toBe(true);
    expect(calls[0]?.url).toBe(FEISHU_WEBHOOK);
    expect(calls[0]?.init.method).toBe("POST");
    expect((calls[0]?.init.headers as Record<string, string>)["content-type"]).toBe("application/json");
    const body = JSON.parse(String(calls[0]?.init.body)) as {
      msg_type: string;
      timestamp: string;
      sign: string;
      card: { header: { title: { content: string } }; elements: Array<{ text?: { content: string } }> };
    };
    expect(body.msg_type).toBe("interactive");
    expect(body.card.header.title.content).toBe("验证码 123456");
    expect(body.card.elements[0]?.text?.content).toContain("10086");
    expect(body.timestamp).toBe("1700000000");
    expect(body.sign).toBe("OrBzY1Y01Gq+HgJsl+7OfWcMVwc7YocohQm5iiZwjhU=");
    now.mockRestore();
  });

  it("builds and signs DingTalk ActionCard requests", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const results = await deliverChannels(
      [channel({ kind: "dingtalk", config: { webhook_url: DINGTALK_WEBHOOK, secret: DINGTALK_SECRET } })],
      { title: "验证码 123456", text: "pixel · 10086\n2026-01-02T03:04:05.000Z\n您的验证码是 123456" },
      {
        fetch: async (input, init) => {
          calls.push({ url: String(input), init: init ?? {} });
          return Response.json({ errcode: 0, errmsg: "ok" });
        },
        openSmtp: async () => {
          throw new Error("unused");
        },
      },
    );
    expect(results[0]?.ok).toBe(true);
    const url = new URL(calls[0]?.url ?? "");
    expect(url.origin + url.pathname).toBe("https://oapi.dingtalk.com/robot/send");
    expect(url.searchParams.get("access_token")).toBe("abcDEF1234567890");
    expect(url.searchParams.get("timestamp")).toBe("1700000000000");
    expect(url.searchParams.get("sign")).toBe("7LVwF0dAF3/+MRRulbpE4y72Ogzykc6bS2nG4I99T4s=");
    const body = JSON.parse(String(calls[0]?.init.body)) as {
      msgtype: string;
      actionCard: { title: string; text: string };
    };
    expect(body.msgtype).toBe("actionCard");
    expect(body.actionCard.title).toBe("验证码 123456");
    expect(body.actionCard.text).toContain("10086");
    expect(body.actionCard.text).toContain("您的验证码是 123456");
    now.mockRestore();
  });

  it("treats provider error codes as failures without leaking webhook secrets", async () => {
    const results = await deliverChannels(
      [
        channel({ kind: "feishu", config: { webhook_url: FEISHU_WEBHOOK, secret: FEISHU_SECRET } }),
        channel({
          id: "22222222-2222-4222-8222-222222222222",
          kind: "dingtalk",
          config: { webhook_url: DINGTALK_WEBHOOK, secret: DINGTALK_SECRET },
        }),
      ],
      { title: "测试", text: "不含短信" },
      {
        fetch: async (input) => {
          if (String(input).includes("open.feishu.cn")) {
            return Response.json({ code: 19001, msg: "bad request" });
          }
          return Response.json({ errcode: 310000, errmsg: "bad request" });
        },
        openSmtp: async () => {
          throw new Error("unused");
        },
      },
    );
    expect(results.map((result) => result.ok)).toEqual([false, false]);
    expect(results[0]?.error).toBe("飞书拒绝了这条通知");
    expect(results[1]?.error).toBe("钉钉拒绝了这条通知");
    expect(JSON.stringify(results)).not.toContain(FEISHU_SECRET);
    expect(JSON.stringify(results)).not.toContain(DINGTALK_SECRET);
    expect(JSON.stringify(results)).not.toContain("abcDEF1234567890");
  });
});

describe("bark custom headers", () => {
  const GATEWAY = "https://gateway.example";
  const BEARER = "Bearer test-token-placeholder-123456";
  const API_KEY = "test-api-key-placeholder-9876543210";

  it("keeps old configs working: no headers means the exact same request", async () => {
    const parsed = parseChannelInput({ kind: "bark", device_key: "abcd1234" });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.config).toEqual({ device_key: "abcd1234", server: "https://api.day.app" });
    const seen: Array<{ url: string; init: RequestInit | undefined }> = [];
    const results = await deliverChannels(
      [channel({ kind: "bark", config: { device_key: "abcd1234", server: "https://api.day.app" } })],
      { title: "验证码 123456", text: "正文" },
      {
        fetch: async (input, init) => {
          seen.push({ url: String(input), init });
          return Response.json({ code: 200 });
        },
        openSmtp: async () => {
          throw new Error("unused");
        },
      },
    );
    expect(results[0]?.ok).toBe(true);
    expect(seen[0]?.url).toBe("https://api.day.app/push");
    const headers = new Headers(seen[0]?.init?.headers);
    expect(headers.get("content-type")).toBe("application/json");
    expect([...headers.keys()]).toEqual(["content-type"]);
    expect(JSON.parse(String(seen[0]?.init?.body))).toEqual({
      device_key: "abcd1234",
      title: "验证码 123456",
      body: "正文",
      group: "SMSinBox",
    });
  });

  it("sends custom headers along and lets a user content-type win", async () => {
    const seen: Array<{ url: string; init: RequestInit | undefined }> = [];
    const parsed = parseChannelInput({
      kind: "bark",
      device_key: "abcd1234",
      server: GATEWAY,
      headers: {
        "Authorization": BEARER,
        "x-api-key": API_KEY,
        "content-type": "text/plain",
      },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const results = await deliverChannels(
      [channel({ kind: "bark", config: parsed.config })],
      { title: "验证码 123456", text: "正文" },
      {
        fetch: async (input, init) => {
          seen.push({ url: String(input), init });
          return Response.json({ code: 200 });
        },
        openSmtp: async () => {
          throw new Error("unused");
        },
      },
    );
    expect(results[0]?.ok).toBe(true);
    // The gateway path is still {server}/push with the Bark body shape.
    expect(seen[0]?.url).toBe(`${GATEWAY}/push`);
    const headers = new Headers(seen[0]?.init?.headers);
    expect(headers.get("authorization")).toBe(BEARER);
    expect(headers.get("x-api-key")).toBe(API_KEY);
    expect(headers.get("content-type")).toBe("text/plain");
    expect(JSON.parse(String(seen[0]?.init?.body))).toEqual({
      device_key: "abcd1234",
      title: "验证码 123456",
      body: "正文",
      group: "SMSinBox",
    });
  });

  it("rejects invalid header names, newlines in values and oversized input", () => {
    const base = { kind: "bark", device_key: "abcd1234", server: GATEWAY } as const;
    expect(parseChannelInput({ ...base, headers: { "Bad Name": "v" } }).ok).toBe(false);
    expect(parseChannelInput({ ...base, headers: { "": "v" } }).ok).toBe(false);
    expect(parseChannelInput({ ...base, headers: { host: "evil.example" } }).ok).toBe(false);
    expect(parseChannelInput({ ...base, headers: { "content-length": "1" } }).ok).toBe(false);
    expect(parseChannelInput({ ...base, headers: { connection: "close" } }).ok).toBe(false);
    expect(parseChannelInput({ ...base, headers: { "proxy-a": "1" } }).ok).toBe(false);
    expect(parseChannelInput({ ...base, headers: { Authorization: "Bearer x\r\nInjected: 1" } }).ok).toBe(false);
    expect(parseChannelInput({ ...base, headers: { Authorization: "Bearer x\nInjected: 1" } }).ok).toBe(false);
    expect(parseChannelInput({ ...base, headers: { Authorization: "" } }).ok).toBe(false);
    expect(parseChannelInput({ ...base, headers: { Authorization: "x".repeat(2_049) } }).ok).toBe(false);
    const tooMany: Record<string, string> = {};
    for (let i = 0; i < 11; i += 1) tooMany[`x-extra-${i}`] = String(i);
    expect(parseChannelInput({ ...base, headers: tooMany }).ok).toBe(false);
    expect(parseChannelInput({ ...base, headers: "not an object" }).ok).toBe(false);
    const ok = parseChannelInput({
      ...base,
      headers: { Authorization: BEARER, "x-tag": "smsinbox" },
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect((ok.config as BarkConfig).headers).toEqual({ Authorization: BEARER, "x-tag": "smsinbox" });
  });

  it("masks credential-looking headers in redactConfig but keeps plain ones", () => {
    const parsed = parseChannelInput({
      kind: "bark",
      device_key: "abcd1234",
      server: GATEWAY,
      headers: {
        "Authorization": BEARER,
        "x-api-key": API_KEY,
        "x-tag": "smsinbox",
      },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const redacted = redactConfig(parsed.kind, parsed.config);
    const headers = redacted.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`****${BEARER.slice(-4)}`);
    expect(headers["x-api-key"]).toBe(`****${API_KEY.slice(-4)}`);
    expect(headers["x-tag"]).toBe("smsinbox");
    expect(redacted.device_key).toBe("****1234");
    expect(JSON.stringify(redacted)).not.toContain("placeholder");
    expect(JSON.stringify(redacted)).not.toContain("abcd1234");
    // A channel without headers stays exactly as redacted before.
    const plain = parseChannelInput({ kind: "bark", device_key: "abcd1234" });
    if (!plain.ok) return;
    expect(redactConfig(plain.kind, plain.config)).toEqual({
      server: "https://api.day.app",
      device_key: "****1234",
    });
  });

  it("keeps stored headers on edit: blank, masked or absent keep; null deletes", () => {
    const stored = channelFromRow(row({
      kind: "bark",
      config: JSON.stringify({
        device_key: "abcd1234",
        server: GATEWAY,
        headers: { Authorization: BEARER, "x-tag": "smsinbox" },
      }),
    })) as StoredChannel;
    // A partial submission keeps the stored headers wholesale (server is
    // included the way the edit form always sends it).
    expect(mergeChannelConfig(stored, { device_key: "", server: GATEWAY })).toEqual({
      ok: true,
      config: { device_key: "abcd1234", server: GATEWAY, headers: { Authorization: BEARER, "x-tag": "smsinbox" } },
    });
    // A masked placeholder round-trip keeps the stored secret.
    expect(mergeChannelConfig(stored, { device_key: "", server: GATEWAY, headers: { Authorization: `****${BEARER.slice(-4)}` } })).toEqual({
      ok: true,
      config: { device_key: "abcd1234", server: GATEWAY, headers: { Authorization: BEARER, "x-tag": "smsinbox" } },
    });
    // A blank value also keeps the stored one.
    expect(mergeChannelConfig(stored, { device_key: "", server: GATEWAY, headers: { Authorization: "" } })).toEqual({
      ok: true,
      config: { device_key: "abcd1234", server: GATEWAY, headers: { Authorization: BEARER, "x-tag": "smsinbox" } },
    });
    // null deletes a header; the others survive.
    expect(mergeChannelConfig(stored, { device_key: "", server: GATEWAY, headers: { Authorization: null } })).toEqual({
      ok: true,
      config: { device_key: "abcd1234", server: GATEWAY, headers: { "x-tag": "smsinbox" } },
    });
    // Deleting the last header drops the field entirely.
    const one = channelFromRow(row({
      kind: "bark",
      config: JSON.stringify({ device_key: "abcd1234", server: GATEWAY, headers: { Authorization: BEARER } }),
    })) as StoredChannel;
    expect(mergeChannelConfig(one, { device_key: "", server: GATEWAY, headers: { Authorization: null } })).toEqual({
      ok: true,
      config: { device_key: "abcd1234", server: GATEWAY },
    });
    // A new value replaces the stored one, case-insensitively.
    const replaced = mergeChannelConfig(stored, {
      device_key: "",
      server: GATEWAY,
      headers: { authorization: "Bearer replaced-placeholder-42" },
    });
    expect(replaced.ok).toBe(true);
    if (replaced.ok) {
      expect((replaced.config as BarkConfig).headers).toEqual({ authorization: "Bearer replaced-placeholder-42", "x-tag": "smsinbox" });
    }
  });

  it("never leaks the device key or header values into errors or logs", async () => {
    const results = await deliverChannels(
      [channel({ kind: "bark", config: { device_key: "abcd1234", server: GATEWAY, headers: { Authorization: BEARER } } })],
      { title: "测试", text: "正文" },
      {
        fetch: async () => {
          throw new Error(`connect ${GATEWAY}/push failed with Authorization: ${BEARER} and key abcd1234`);
        },
        openSmtp: async () => {
          throw new Error("unused");
        },
      },
    );
    expect(results[0]?.ok).toBe(false);
    expect(results[0]?.error).not.toContain(BEARER);
    expect(results[0]?.error).not.toContain("abcd1234");
    expect(results[0]?.error).toContain("***");
  });
});

describe("delivery", () => {
  it("default deps invoke fetch through a wrapper, never as a bare global", async () => {
    // workerd rejects deps.fetch(...) when deps.fetch IS the global
    // fetch ("Illegal invocation"); defaultDeps must hand out a
    // wrapper that is safe to call as another object's method.
    const seen: string[] = [];
    vi.stubGlobal("fetch", async (input: unknown) => {
      seen.push(String(input));
      return new Response("{}", { status: 200 });
    });
    try {
      const deps = defaultDeps();
      const holder: { f: typeof deps.fetch } = { f: deps.fetch };
      await holder.f("https://example.com/hook");
      expect(seen).toEqual(["https://example.com/hook"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps going when one channel fails", async () => {
    const calls: string[] = [];
    const results = await deliverChannels(
      [
        channel({ kind: "telegram", config: { bot_token: TOKEN, chat_id: "1" } }),
        channel({
          id: "22222222-2222-4222-8222-222222222222",
          kind: "wecom",
          config: { webhook_url: WEBHOOK },
        }),
        channel({
          id: "33333333-3333-4333-8333-333333333333",
          kind: "bark",
          config: { device_key: "abcd1234", server: "https://api.day.app" },
        }),
        channel({
          id: "44444444-4444-4444-8444-444444444444",
          kind: "email",
          config: {
            to: "you@example.com",
            from: "sms@example.com",
            smtp_host: "smtp.example.com",
            smtp_port: 465,
            smtp_username: "user",
            smtp_password: "secret",
          },
        }),
      ],
      { title: "验证码 123456", text: "正文" },
      {
        fetch: async (input) => {
          const url = String(input);
          calls.push(url);
          if (url.includes("api.telegram.org")) return new Response("no", { status: 500 });
          if (url.includes("qyapi.weixin.qq.com")) return Response.json({ errcode: 0 });
          return Response.json({ code: 200 });
        },
        openSmtp: async () => {
          throw new Error(`connect bot${TOKEN}`);
        },
      },
    );
    expect(results.map((result) => result.ok)).toEqual([false, true, true, false]);
    expect(results[0]?.error).toBe("Telegram 返回 500");
    expect(results[3]?.error).toContain("bot***");
    expect(results[3]?.error).not.toContain("AAHabc");
    expect(calls.some((url) => url.startsWith(`https://api.telegram.org/bot${encodeURIComponent(TOKEN)}/sendMessage`))).toBe(true);
    expect(calls.some((url) => url === "https://api.day.app/push")).toBe(true);
  });

  it("adds a copy_text button for the verification code on Telegram", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const results = await deliverChannels(
      [channel({ kind: "telegram", config: { bot_token: TOKEN, chat_id: "1" } })],
      { title: "验证码 123456", text: "正文", code: "123456" },
      {
        fetch: async (_input, init) => {
          bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          return Response.json({ ok: true });
        },
        openSmtp: async () => {
          throw new Error("unused");
        },
      },
    );
    expect(results[0]?.ok).toBe(true);
    expect(bodies[0]).toMatchObject({
      reply_markup: { inline_keyboard: [[{ text: "📋 123456", copy_text: { text: "123456" } }]] },
    });
    expect(
      (bodies[0]?.reply_markup as { inline_keyboard: Array<Array<{ copy_text: { text: string } }>> })
        .inline_keyboard[0]?.[0]?.copy_text.text,
    ).toBe("123456");
  });

  it("omits the copy button when the payload has no code", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    await deliverChannels(
      [channel({ kind: "telegram", config: { bot_token: TOKEN, chat_id: "1" } })],
      { title: "来自pixel的新短信", text: "正文", code: null },
      {
        fetch: async (_input, init) => {
          bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          return Response.json({ ok: true });
        },
        openSmtp: async () => {
          throw new Error("unused");
        },
      },
    );
    expect(bodies[0]).not.toHaveProperty("reply_markup");
  });

  it("treats provider redirects and wecom error codes as failures", async () => {
    const results = await deliverChannels(
      [
        channel({ kind: "wecom", config: { webhook_url: WEBHOOK } }),
        channel({
          id: "22222222-2222-4222-8222-222222222222",
          kind: "email",
          config: { to: "you@example.com", from: "sms@example.com", webhook_url: "https://mail.example.com/hook" },
        }),
      ],
      { title: "测试", text: "不含短信" },
      {
        fetch: async (input, init) => {
          const url = String(input);
          expect(init?.redirect).toBe("manual");
          if (url.includes("qyapi")) return Response.json({ errcode: 93000, errmsg: WEBHOOK });
          return new Response(null, { status: 302, headers: { location: "https://evil.example/bot-secret" } });
        },
        openSmtp: async () => {
          throw new Error("should not send smtp");
        },
      },
    );
    expect(results[0]?.ok).toBe(false);
    expect(results[0]?.error).toBe("企业微信拒绝了这条通知");
    expect(results[0]?.error).not.toContain("abcDEF");
    expect(results[1]?.ok).toBe(false);
    expect(results[1]?.error).toBe("邮件 返回 302");
    expect(results[1]?.error).not.toContain("evil.example");
  });

  it("skips disabled and unreadable channels", async () => {
    let fetches = 0;
    const env = authedEnv(fakeDb({
      all: [
        row({ enabled: 0, config: JSON.stringify({ bot_token: TOKEN, chat_id: "1" }) }),
        row({ id: "22222222-2222-4222-8222-222222222222", kind: "telegram", config: "{", enabled: 1 }),
        row({
          id: "33333333-3333-4333-8333-333333333333",
          kind: "bark",
          config: JSON.stringify({ device_key: "abcd1234", server: "https://api.day.app" }),
          enabled: 1,
        }),
      ],
    }));
    const results = await notifyStoredSms(env, "user-1", {
      messageId: "sms-123",
      from: "10086",
      content: "验证码 123456",
      code: "123456",
      deviceName: "pixel",
      receivedAt: 1_700_000_000_000,
      translatedContent: null,
      sourceLang: null,
    }, {
      fetch: async () => {
        fetches += 1;
        return Response.json({ code: 200 });
      },
      openSmtp: async () => {
        throw new Error("unused");
      },
    });
    expect(fetches).toBe(1);
    expect(results).toEqual([
      { id: "33333333-3333-4333-8333-333333333333", kind: "bark", ok: true },
    ]);
  });
});

describe("SMTP", () => {
  it("dot-stuffs the body and speaks AUTH LOGIN", async () => {
    const socket = new ScriptedSocket([
      "220 ready",
      "250-hello",
      "250 AUTH LOGIN",
      "334 VXNlcm5hbWU6",
      "334 UGFzc3dvcmQ6",
      "235 ok",
      "250 ok",
      "250 ok",
      "354 go",
      "250 queued",
      "221 bye",
    ]);
    await sendSmtp(socket, {
      username: "user",
      password: "secret",
      from: "sms@example.com",
      to: "you@example.com",
      subject: "验证码 123456",
      text: ".\nhello",
    });
    const transcript = socket.written.join("");
    expect(transcript).toContain("EHLO smsinbox\r\n");
    expect(transcript).toContain("AUTH LOGIN\r\n");
    expect(transcript).toContain("dXNlcg==\r\n");
    expect(transcript).toContain("MAIL FROM:<sms@example.com>\r\n");
    expect(transcript).toContain("\r\n..");
    expect(transcript).toContain("\r\n.\r\n");
    expect(socket.closed).toBe(true);
    expect(dotStuff(".\n.hidden")).toBe("..\r\n..hidden");
    expect(renderData({
      username: "user",
      password: "secret",
      from: "sms@example.com",
      to: "you@example.com",
      subject: "验证码",
      text: "hi",
    })).toContain("Subject: =?UTF-8?B?");
    expect(renderData({
      username: "user",
      password: "secret",
      from: "sms@example.com",
      to: "you@example.com",
      subject: "验证码",
      text: "hi",
    })).not.toContain("secret");
  });

  it("does not include the password when the server rejects the message", async () => {
    const socket = new ScriptedSocket(["550 no"]);
    await expect(sendSmtp(socket, {
      username: "user",
      password: "super-secret-password",
      from: "sms@example.com",
      to: "you@example.com",
      subject: "hi",
      text: "body",
    })).rejects.toThrow("SMTP 返回 550");
  });
});

describe("failure isolation", () => {
  it("resolves after a notify task throws and scrubs secrets from the log", async () => {
    const errors: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((line) => {
      errors.push(String(line));
    });
    const jobs: Promise<unknown>[] = [];
    let stored = true;
    scheduleNotify(
      { waitUntil: (job) => jobs.push(job) },
      async () => {
        throw new Error(`provider down bot${TOKEN}`);
      },
    );
    expect(stored).toBe(true);
    await Promise.all(jobs);
    expect(errors.join("")).toContain("bot***");
    expect(errors.join("")).not.toContain("AAHabc");
    expect(() => scheduleNotify({ waitUntil: () => { throw new Error("no waitUntil"); } }, async () => undefined)).not.toThrow();
    spy.mockRestore();
  });
});

describe("notification API", () => {
  it("requires a session", async () => {
    const response = await handleApi(
      new Request("https://sms.example/api/v1/notifications"),
      authedEnv(fakeDb()),
    );
    expect(response.status).toBe(401);
  });

  it("returns a redacted channel and refuses the eleventh one", async () => {
    const request = new Request("https://sms.example/api/v1/notifications", {
      method: "POST",
      headers: { cookie: "smsinbox_session=sms_session_token_value", "content-type": "application/json" },
      body: JSON.stringify({ kind: "telegram", bot_token: TOKEN, chat_id: "42" }),
    });
    const created = await handleApi(request, authedEnv(fakeDb({ first: sessionUser() })));
    expect(created.status).toBe(200);
    const body = await created.json() as { channel: { config: { bot_token: string } } };
    expect(body.channel.config.bot_token).toBe("****6789");
    expect(JSON.stringify(body)).not.toContain("AAHabc");

    const limited = await handleApi(
      new Request("https://sms.example/api/v1/notifications", {
        method: "POST",
        headers: { cookie: "smsinbox_session=sms_session_token_value", "content-type": "application/json" },
        body: JSON.stringify({ kind: "telegram", bot_token: TOKEN, chat_id: "42" }),
      }),
      authedEnv(fakeDb({ first: sessionUser({ total: 10 }) })),
    );
    expect(limited.status).toBe(400);
  });

  it("stores an optional remark on create and updates it via PATCH", async () => {
    const headers = { cookie: "smsinbox_session=sms_session_token_value", "content-type": "application/json" };
    const created = await handleApi(
      new Request("https://sms.example/api/v1/notifications", {
        method: "POST",
        headers,
        body: JSON.stringify({ kind: "telegram", bot_token: TOKEN, chat_id: "42", note: "  主力 TG  " }),
      }),
      authedEnv(fakeDb({ first: sessionUser() })),
    );
    expect(created.status).toBe(200);
    expect((await created.json() as { channel: { note: string } }).channel.note).toBe("主力 TG");

    const id = "11111111-1111-4111-8111-111111111111";
    const patched = await handleApi(
      new Request(`https://sms.example/api/v1/notifications/${id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ note: "备用" }),
      }),
      authedEnv(fakeDb({ first: sessionUser() })),
    );
    expect(patched.status).toBe(200);
    expect((await patched.json() as { note: string }).note).toBe("备用");

    const tooLong = await handleApi(
      new Request(`https://sms.example/api/v1/notifications/${id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ note: "长".repeat(81) }),
      }),
      authedEnv(fakeDb({ first: sessionUser() })),
    );
    expect(tooLong.status).toBe(400);

    expect(channelFromRow(row({ note: "备注" }))?.note).toBe("备注");
    expect(channelFromRow(row())?.note).toBe("");
  });

  it("updates channel config via PATCH, keeping secrets left blank", async () => {
    const headers = { cookie: "smsinbox_session=sms_session_token_value", "content-type": "application/json" };
    const id = "11111111-1111-4111-8111-111111111111";
    const stored = row({ id, config: JSON.stringify({ bot_token: TOKEN, chat_id: "42" }) });
    const configWrites: unknown[][] = [];
    const db = {
      prepare(sql: string) {
        const statement = {
          args: [] as unknown[],
          bind(...args: unknown[]) { statement.args = args; return statement; },
          async first() { return sql.includes("notify_channels") ? stored : sessionUser(); },
          async all() { return { results: [] }; },
          async run() {
            if (sql.includes("SET config")) configWrites.push(statement.args);
            return { meta: { changes: 1 } };
          },
        };
        return statement;
      },
    } as unknown as D1Database;
    const patched = await handleApi(
      new Request(`https://sms.example/api/v1/notifications/${id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ config: { bot_token: "", chat_id: "99" } }),
      }),
      authedEnv(db),
    );
    expect(patched.status).toBe(200);
    const body = await patched.json() as { channel: { config: { bot_token: string; chat_id: string } } };
    expect(body.channel.config.chat_id).toBe("99");
    expect(body.channel.config.bot_token).toBe("****6789");
    expect(configWrites).toHaveLength(1);
    expect(JSON.parse(String(configWrites[0]?.[0]))).toEqual({ bot_token: TOKEN, chat_id: "99" });
  });

  it("mergeChannelConfig keeps blank secrets, replaces plain fields and prunes stale email modes", () => {
    const telegram = channelFromRow(row({ config: JSON.stringify({ bot_token: TOKEN, chat_id: "42" }) })) as StoredChannel;
    expect(mergeChannelConfig(telegram, { bot_token: "", chat_id: "99" })).toEqual({
      ok: true,
      config: { bot_token: TOKEN, chat_id: "99" },
    });
    const smtp = channelFromRow(row({
      kind: "email",
      config: JSON.stringify({ to: "you@example.com", from: "sms@example.com", smtp_host: "smtp.example.com", smtp_port: 465, smtp_username: "sms@example.com", smtp_password: "pw" }),
    })) as StoredChannel;
    expect(mergeChannelConfig(smtp, { to: "you@example.com", from: "sms@example.com", resend_api_key: "re_AbC123456789" })).toEqual({
      ok: true,
      config: { to: "you@example.com", from: "sms@example.com", resend_api_key: "re_AbC123456789" },
    });
    const hook = channelFromRow(row({ kind: "webhook", config: JSON.stringify({ url: "https://example.com/hook" }) })) as StoredChannel;
    expect(mergeChannelConfig(hook, { url: "not a url" }).ok).toBe(false);
  });

  it("lists stored channels without the bot token", async () => {
    const stored = row({ config: JSON.stringify({ bot_token: TOKEN, chat_id: "42" }) });
    expect(channelFromRow(stored)?.kind).toBe("telegram");
    const response = await handleApi(
      new Request("https://sms.example/api/v1/notifications", {
        headers: { cookie: "smsinbox_session=sms_session_token_value" },
      }),
      authedEnv(fakeDb({ first: sessionUser(), all: [stored] })),
    );
    const body = await response.json() as { channels: Array<{ config: { bot_token: string } }> };
    expect(body.channels[0]?.config.bot_token).toBe("****6789");
    expect(JSON.stringify(body)).not.toContain(TOKEN);
  });

  it("lists push history newest first with pagination and boolean outcomes", async () => {
    const calls: Array<{ sql: string; args: unknown[] }> = [];
    const entries = [
      { id: "new", created_at: 20, channel_name: "主力", channel_kind: "bark", source: "sms", message_id: "sms-2", sender: "10086", preview: "new", ok: 1, error: null },
      { id: "old", created_at: 10, channel_name: "备用", channel_kind: "email", source: "test", message_id: null, sender: null, preview: "old", ok: 0, error: "failed" },
    ];
    const db = {
      prepare(sql: string) {
        let args: unknown[] = [];
        const statement = {
          bind(...values: unknown[]) {
            args = values;
            return statement;
          },
          async first() {
            if (sql.includes("FROM sessions s")) return sessionUser();
            if (sql.includes("COUNT(*) AS total FROM push_logs")) return { total: 7 };
            return null;
          },
          async all() {
            calls.push({ sql, args });
            return { results: entries };
          },
          async run() {
            return { meta: { changes: 1 } };
          },
        };
        return statement;
      },
    } as unknown as D1Database;
    const response = await handleApi(
      new Request("https://sms.example/api/v1/notify/history?limit=2&offset=1", {
        headers: { cookie: "smsinbox_session=sms_session_token_value" },
      }),
      authedEnv(db),
    );
    expect(response.status).toBe(200);
    const body = await response.json() as { ok: boolean; total: number; items: Array<{ id: string; ok: boolean }> };
    expect(body).toMatchObject({
      ok: true,
      total: 7,
      items: [{ id: "new", ok: true }, { id: "old", ok: false }],
    });
    expect(calls[0]?.sql).toContain("ORDER BY created_at DESC");
    expect(calls[0]?.args).toEqual(["user-1", 2, 1]);
  });

  it("records test-send outcomes with channel snapshots", async () => {
    const stored: unknown[][] = [];
    const bark = row({
      kind: "bark",
      note: "备用 Bark",
      config: JSON.stringify({ device_key: "abcd1234", server: "https://api.day.app" }),
    });
    const db = {
      prepare(sql: string) {
        let args: unknown[] = [];
        const statement = {
          bind(...values: unknown[]) {
            args = values;
            return statement;
          },
          async first() {
            if (sql.includes("FROM sessions s")) return sessionUser();
            if (sql.includes("FROM notify_channels")) return bark;
            return null;
          },
          async all() {
            return { results: [] };
          },
          async run() {
            stored.push(args);
            return { meta: { changes: 1 } };
          },
        };
        return statement;
      },
    } as unknown as D1Database;
    vi.stubGlobal("fetch", async () => Response.json({ code: 200 }));
    try {
      const response = await handleApi(
        new Request("https://sms.example/api/v1/notifications/11111111-1111-4111-8111-111111111111/test", {
          method: "POST",
          headers: {
            cookie: "smsinbox_session=sms_session_token_value",
            "content-type": "application/json",
          },
          body: "{}",
        }),
        authedEnv(db),
      );
      expect(response.status).toBe(200);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(stored).toHaveLength(1);
    expect(stored[0]?.slice(1, 8)).toEqual([
      "user-1",
      bark.id,
      "备用 Bark",
      "bark",
      "test",
      null,
      null,
    ]);
    expect(stored[0]?.[8]).toBe("这是一条测试通知，不包含短信内容");
    expect(stored[0]?.[9]).toBe(1);
    expect(stored[0]?.[10]).toBeNull();
  });
});

describe("push history recording", () => {
  it("stores successful and failed SMS results with safe snapshot fields", async () => {
    const stored: unknown[][] = [];
    const rows = [
      row({
        kind: "bark",
        note: "主要渠道",
        config: JSON.stringify({ device_key: "abcd1234", server: "https://api.day.app" }),
      }),
      row({
        id: "22222222-2222-4222-8222-222222222222",
        kind: "bark",
        note: "备用渠道",
        config: JSON.stringify({ device_key: "efgh5678", server: "https://api.day.app" }),
      }),
    ];
    const db = {
      prepare() {
        let args: unknown[] = [];
        const statement = {
          bind(...values: unknown[]) {
            args = values;
            return statement;
          },
          async first() {
            return null;
          },
          async all() {
            return { results: rows };
          },
          async run() {
            stored.push(args);
            return { meta: { changes: 1 } };
          },
        };
        return statement;
      },
    } as unknown as D1Database;
    let attempts = 0;
    const results = await notifyStoredSms(authedEnv(db), "user-1", {
      messageId: "sms-123",
      from: "10086",
      content: "验证码 123456",
      code: "123456",
      deviceName: "pixel",
      receivedAt: 1_700_000_000_000,
      translatedContent: null,
      sourceLang: null,
    }, {
      fetch: async () => {
        attempts += 1;
        if (attempts === 1) return Response.json({ code: 200 });
        throw new Error("provider key=private");
      },
      openSmtp: async () => {
        throw new Error("unused");
      },
    });
    expect(results.map((result) => result.ok)).toEqual([true, false]);
    expect(stored).toHaveLength(2);
    expect(stored[0]?.slice(1, 8)).toEqual([
      "user-1",
      rows[0]?.id,
      "主要渠道",
      "bark",
      "sms",
      "sms-123",
      "10086",
    ]);
    expect(stored[0]?.[8]).toContain("验证码 123456");
    expect(stored[0]?.[9]).toBe(1);
    expect(stored[0]?.[10]).toBeNull();
    expect(stored[1]?.[3]).toBe("备用渠道");
    expect(stored[1]?.[9]).toBe(0);
    expect(stored[1]?.[10]).toBe("provider key=***");
  });

  it("logs history-write failures without changing delivery results", async () => {
    const channelRow = row({
      kind: "bark",
      config: JSON.stringify({ device_key: "abcd1234", server: "https://api.day.app" }),
    });
    const db = {
      prepare() {
        const statement = {
          bind() {
            return statement;
          },
          async first() {
            return null;
          },
          async all() {
            return { results: [channelRow] };
          },
          async run() {
            throw new Error("database unavailable");
          },
        };
        return statement;
      },
    } as unknown as D1Database;
    const errors: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((line) => errors.push(String(line)));
    try {
      const results = await notifyStoredSms(authedEnv(db), "user-1", {
        messageId: "sms-123",
        from: "10086",
        content: "短信正文",
        code: null,
        deviceName: "pixel",
        receivedAt: 1_700_000_000_000,
        translatedContent: null,
        sourceLang: null,
      }, {
        fetch: async () => Response.json({ code: 200 }),
        openSmtp: async () => {
          throw new Error("unused");
        },
      });
      expect(results).toEqual([{ id: channelRow.id, kind: "bark", ok: true }]);
    } finally {
      spy.mockRestore();
    }
    expect(errors.join("")).toContain("push_log_insert_failed");
    expect(errors.join("")).toContain("database unavailable");
  });
});

function row(overrides: Partial<NotifyChannelRow> = {}): NotifyChannelRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    user_id: "user-1",
    kind: "telegram",
    config: JSON.stringify({ bot_token: TOKEN, chat_id: "1" }),
    enabled: 1,
    created_at: 1,
    ...overrides,
  };
}

async function notifyStoredSms(
  env: Env,
  userId: string,
  input: {
    messageId: string;
    from: string;
    content: string;
    code: string | null;
    deviceName: string;
    receivedAt: number;
    translatedContent: string | null;
    sourceLang: string | null;
    locale?: "zh-CN" | "en";
  },
  deps: NotifyDeps = defaultDeps(),
): Promise<NotifyResult[]> {
  const rows = await listNotifyChannels(env.DB, userId);
  const channels: StoredChannel[] = [];
  for (const row of rows) {
    const channel = channelFromRow(row);
    if (channel) channels.push(channel);
  }
  const payload = renderNotification(input);
  const results = await deliverChannels(channels, payload, deps);
  await recordPushResults(env, userId, "sms", payload, channels, results, input.messageId, input.from);
  return results;
}

describe("webhook upgrade", () => {
  const HOOK_URL = "https://gateway.example.com/push";
  const PAYLOAD = { title: "来自pixel的新短信 · 验证码 123456", text: "设备 · 10086\n正文", code: "123456" };

  function fetchRecorder(handler?: (url: string, init?: RequestInit) => Response) {
    const calls: Array<{ url: string; init?: RequestInit; headers: Record<string, string>; body: string }> = [];
    const fetch = async (input: unknown, init?: RequestInit) => {
      const headers = Object.fromEntries(new Headers(init?.headers ?? {}).entries());
      calls.push({ url: String(input), init, headers, body: String(init?.body ?? "") });
      return handler ? handler(String(input), init) : Response.json({ ok: true });
    };
    return { calls, fetch, openSmtp: async () => { throw new Error("unused"); } };
  }

  it("keeps url-only configs on the legacy POST JSON path", async () => {
    const parsed = parseChannelInput({ kind: "webhook", url: "https://example.com/hook?token=abc123" });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.config).toEqual({ url: "https://example.com/hook?token=abc123" });

    const deps = fetchRecorder();
    const results = await deliverChannels([channel({ kind: "webhook", config: { url: HOOK_URL } })], PAYLOAD, deps);
    expect(results[0]?.ok).toBe(true);
    expect(deps.calls).toHaveLength(1);
    expect(deps.calls[0]?.init?.method).toBe("POST");
    expect(deps.calls[0]?.init?.redirect).toBe("manual");
    expect(deps.calls[0]?.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(deps.calls[0]?.body ?? "{}")).toEqual({ title: PAYLOAD.title, text: PAYLOAD.text });
    expect(deps.calls[0]?.url).toBe(HOOK_URL);
  });

  it("treats ok:false, redirects and non-2xx as failures on the default rule", async () => {
    for (const [status, body] of [[200, { ok: false }], [302, {}], [500, {}]] as const) {
      const deps = fetchRecorder(() => new Response(JSON.stringify(body), { status, headers: { location: "https://evil.example/x" } }));
      const results = await deliverChannels([channel({ kind: "webhook", config: { url: HOOK_URL } })], PAYLOAD, deps);
      expect(results[0]?.ok).toBe(false);
      expect(results[0]?.error).toBe(status === 200 ? "Webhook拒绝了这条通知" : `Webhook 返回 ${status}`);
      expect(results[0]?.error).not.toContain("evil.example");
    }
  });

  it("sends a custom method, headers and content type, and omits the body on GET", async () => {
    const config: WebhookConfig = {
      url: HOOK_URL,
      method: "GET",
      headers: { "x-api-key": "TEST_KEY_123", "x-note": "hello" },
    };
    const deps = fetchRecorder();
    const results = await deliverChannels([channel({ kind: "webhook", config })], PAYLOAD, deps);
    expect(results[0]?.ok).toBe(true);
    expect(deps.calls[0]?.init?.method).toBe("GET");
    expect(deps.calls[0]?.init?.body).toBeUndefined();
    expect(deps.calls[0]?.headers["x-api-key"]).toBe("TEST_KEY_123");
    expect(deps.calls[0]?.headers["x-note"]).toBe("hello");
    expect(deps.calls[0]?.headers["content-type"]).toBe("application/json");

    const put: WebhookConfig = {
      url: HOOK_URL,
      method: "PUT",
      content_type: "text/plain",
      body_template: "{{title}}|{{text}}",
      headers: { "content-type": "text/custom" },
    };
    const deps2 = fetchRecorder();
    await deliverChannels([channel({ kind: "webhook", config: put })], PAYLOAD, deps2);
    expect(deps2.calls[0]?.init?.method).toBe("PUT");
    // A user-set content-type header wins over the content_type field.
    expect(deps2.calls[0]?.headers["content-type"]).toBe("text/custom");
    expect(deps2.calls[0]?.body).toBe(`${PAYLOAD.title}|${PAYLOAD.text}`);
  });

  it("keeps JSON bodies valid when the text contains quotes, backslashes and newlines", async () => {
    const nasty = '含 "引号" \\反斜杠\n换行\t制表符';
    const config: WebhookConfig = {
      url: HOOK_URL,
      body_template: '{"title":"{{title}}","body":"{{text}}","code":"{{code}}"}',
    };
    const deps = fetchRecorder();
    const results = await deliverChannels(
      [channel({ kind: "webhook", config })],
      { title: '标题"带引号', text: nasty, code: "123456" },
      deps,
    );
    expect(results[0]?.ok).toBe(true);
    const sent = JSON.parse(deps.calls[0]?.body ?? "null");
    expect(sent).toEqual({ title: '标题"带引号', body: nasty, code: "123456" });
  });

  it("encodes template variables in the URL and strips CR/LF from header values", async () => {
    const config: WebhookConfig = {
      url: "https://example.com/hook?q={{title}}&from={{code}}",
      headers: { "x-body": "{{text}}" },
    };
    const deps = fetchRecorder();
    await deliverChannels(
      [channel({ kind: "webhook", config })],
      { title: "a b&c=", text: "line1\r\nX-Evil: 1", code: "42" },
      deps,
    );
    expect(deps.calls[0]?.url).toBe(`https://example.com/hook?q=${encodeURIComponent("a b&c=")}&from=42`);
    expect(deps.calls[0]?.headers["x-body"]).toBe("line1X-Evil: 1");
    expect(deps.calls[0]?.headers["x-body"]).not.toContain("\r");
    expect(deps.calls[0]?.headers["x-body"]).not.toContain("\n");
  });

  it("form-encodes variables for urlencoded bodies and substitutes raw for other types", async () => {
    const formConfig: WebhookConfig = {
      url: HOOK_URL,
      content_type: "application/x-www-form-urlencoded",
      body_template: "text={{text}}&title={{title}}",
    };
    const deps = fetchRecorder();
    await deliverChannels([channel({ kind: "webhook", config: formConfig })], { title: "a b", text: "x&y=1", code: null }, deps);
    expect(deps.calls[0]?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(deps.calls[0]?.body).toBe(`text=${encodeURIComponent("x&y=1")}&title=${encodeURIComponent("a b")}`);

    const plainConfig: WebhookConfig = { url: HOOK_URL, content_type: "text/plain", body_template: "{{text}}" };
    const deps2 = fetchRecorder();
    await deliverChannels([channel({ kind: "webhook", config: plainConfig })], { title: "t", text: "raw \" text", code: null }, deps2);
    expect(deps2.calls[0]?.body).toBe('raw " text');
  });

  it("applies a configured success rule (status list and json_path equals)", async () => {
    const ruleConfig: WebhookConfig = {
      url: HOOK_URL,
      body_template: '{"title":"{{title}}","body":"{{text}}"}',
      headers: { Authorization: "Bearer TEST_TOKEN" },
      success_rule: { status: [200], json_path: "data.status", equals: "ws_written" },
    };
    // Gateway-style success: HTTP 200 with data.status = ws_written.
    const deps = fetchRecorder(() => Response.json({ code: 200, data: { status: "ws_written" } }, { status: 200 }));
    const okResult = await deliverChannels([channel({ kind: "webhook", config: ruleConfig })], PAYLOAD, deps);
    expect(okResult[0]?.ok).toBe(true);
    expect(deps.calls[0]?.headers.authorization).toBe("Bearer TEST_TOKEN");
    expect(JSON.parse(deps.calls[0]?.body ?? "{}")).toEqual({ title: PAYLOAD.title, body: PAYLOAD.text });

    // Same HTTP 200 but the rule value does not match.
    const deps2 = fetchRecorder(() => Response.json({ code: 200, data: { status: "queued" } }, { status: 200 }));
    const badResult = await deliverChannels([channel({ kind: "webhook", config: ruleConfig })], PAYLOAD, deps2);
    expect(badResult[0]?.ok).toBe(false);
    expect(badResult[0]?.error).toBe("Webhook拒绝了这条通知");

    // A status outside the configured list fails even with HTTP 200 rule absent.
    const statusOnly: WebhookConfig = { url: HOOK_URL, success_rule: { status: [200, 201] } };
    const deps3 = fetchRecorder(() => new Response(null, { status: 204 }));
    const noContent = await deliverChannels([channel({ kind: "webhook", config: statusOnly })], PAYLOAD, deps3);
    expect(noContent[0]?.ok).toBe(false);
    expect(noContent[0]?.error).toBe("Webhook 返回 204");

    // json_path + numeric equals, e.g. {"code":200}.
    const codeRule: WebhookConfig = { url: HOOK_URL, success_rule: { json_path: "code", equals: 200 } };
    const deps4 = fetchRecorder(() => Response.json({ code: 200 }));
    expect((await deliverChannels([channel({ kind: "webhook", config: codeRule })], PAYLOAD, deps4))[0]?.ok).toBe(true);
    const deps5 = fetchRecorder(() => Response.json({ code: 500 }));
    expect((await deliverChannels([channel({ kind: "webhook", config: codeRule })], PAYLOAD, deps5))[0]?.ok).toBe(false);
  });

  it("never leaks header values or URL tokens in errors and logs", async () => {
    const config: WebhookConfig = {
      url: "https://example.com/push?token=SECRET_TOKEN_9",
      headers: { Authorization: "Bearer SECRET_HEADER_7" },
    };
    const errors: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((line) => { errors.push(String(line)); });
    try {
      const deps = fetchRecorder(() => {
        throw new Error("fetch failed https://example.com/push?token=SECRET_TOKEN_9 with Authorization: Bearer SECRET_HEADER_7");
      });
      const results = await deliverChannels([channel({ kind: "webhook", config })], PAYLOAD, deps);
      expect(results[0]?.ok).toBe(false);
      expect(results[0]?.error).not.toContain("SECRET_TOKEN_9");
      expect(results[0]?.error).not.toContain("SECRET_HEADER_7");
      expect(JSON.stringify(results)).not.toContain("SECRET_TOKEN_9");
      expect(JSON.stringify(results)).not.toContain("SECRET_HEADER_7");
      expect(errors.join("")).not.toContain("SECRET_TOKEN_9");
      expect(errors.join("")).not.toContain("SECRET_HEADER_7");
    } finally {
      spy.mockRestore();
    }
  });

  it("masks secret header names in redactConfig and keeps the URL token masked", () => {
    expect(isSecretHeaderName("Authorization")).toBe(true);
    expect(isSecretHeaderName("X-API-Key")).toBe(true);
    expect(isSecretHeaderName("cookie")).toBe(true);
    expect(isSecretHeaderName("x-note")).toBe(false);
    const parsed = parseChannelInput({
      kind: "webhook",
      url: "https://example.com/hook?token=abc123",
      method: "PUT",
      headers: { Authorization: "Bearer abcdef123456", "x-note": "visible", Cookie: "session=xyz" },
      body_template: '{"a":"{{text}}"}',
      content_type: "application/json",
      success_rule: { json_path: "code", equals: 200 },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const redacted = redactConfig(parsed.kind, parsed.config);
    expect(JSON.stringify(redacted)).not.toContain("abcdef123456");
    expect(JSON.stringify(redacted)).not.toContain("session=xyz");
    expect(JSON.stringify(redacted)).not.toContain("abc123");
    const headers = redacted.headers as Record<string, string>;
    expect(headers.Authorization).toBe("****3456");
    expect(headers.Cookie).toBe("****=xyz");
    expect(headers["x-note"]).toBe("visible");
    expect(redacted.method).toBe("PUT");
    expect(redacted.body_template).toBe('{"a":"{{text}}"}');
    expect(redacted.success_rule).toEqual({ json_path: "code", equals: 200 });
  });

  it("mergeChannelConfig keeps masked or blank header values, deletes on null, adds new ones", () => {
    const stored = channelFromRow(row({
      kind: "webhook",
      config: JSON.stringify({ url: "https://example.com/hook", headers: { Authorization: "Bearer abcdef123456", "x-note": "old" } }),
    })) as StoredChannel;
    // Masked placeholder and blank both keep the stored secret (url is
    // submitted blank so the stored URL survives, like the edit form does).
    const kept = mergeChannelConfig(stored, { url: "", headers: { Authorization: "****3456", "x-note": "" } });
    expect(kept).toEqual({
      ok: true,
      config: { url: "https://example.com/hook", headers: { Authorization: "Bearer abcdef123456", "x-note": "old" } },
    });
    // null deletes, a new header is added, an untouched stored header survives.
    const edited = mergeChannelConfig(stored, { url: "", headers: { "x-note": null, "x-extra": "new" } });
    expect(edited).toEqual({
      ok: true,
      config: { url: "https://example.com/hook", headers: { Authorization: "Bearer abcdef123456", "x-extra": "new" } },
    });
    // A real replacement wins over the stored value.
    const replaced = mergeChannelConfig(stored, { url: "", headers: { Authorization: "Bearer zzz999" } });
    expect(replaced.ok).toBe(true);
    if (replaced.ok) {
      expect((replaced.config as WebhookConfig).headers?.Authorization).toBe("Bearer zzz999");
      expect((replaced.config as WebhookConfig).headers?.["x-note"]).toBe("old");
    }
    // Deleting every header prunes the field.
    const cleared = mergeChannelConfig(stored, { url: "", headers: { Authorization: null, "x-note": null } });
    expect(cleared.ok).toBe(true);
    if (cleared.ok) expect((cleared.config as WebhookConfig).headers).toBeUndefined();
  });

  it("rejects invalid webhook options: method, header limits, forbidden names, bad rule", () => {
    const base = { kind: "webhook", url: HOOK_URL };
    expect(parseChannelInput({ ...base, method: "DELETE" }).ok).toBe(false);
    expect(parseChannelInput({ ...base, headers: { Host: "evil.example" } }).ok).toBe(false);
    expect(parseChannelInput({ ...base, headers: { "Content-Length": "5" } }).ok).toBe(false);
    expect(parseChannelInput({ ...base, headers: { "Proxy-Authorization": "x" } }).ok).toBe(false);
    expect(parseChannelInput({ ...base, headers: { "bad name": "x" } }).ok).toBe(false);
    expect(parseChannelInput({ ...base, headers: { "x-a": "v\r\nX-Evil: 1" } }).ok).toBe(true);
    if (parseChannelInput({ ...base, headers: { "x-a": "v\r\nX-Evil: 1" } }).ok) {
      const parsed = parseChannelInput({ ...base, headers: { "x-a": "v\r\nX-Evil: 1" } });
      if (parsed.ok) expect((parsed.config as WebhookConfig).headers?.["x-a"]).toBe("vX-Evil: 1");
    }
    const manyHeaders = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`x-h-${i}`, "v"]));
    expect(parseChannelInput({ ...base, headers: manyHeaders }).ok).toBe(false);
    expect(parseChannelInput({ ...base, headers: { "x-long": "v".repeat(2049) } }).ok).toBe(false);
    expect(parseChannelInput({ ...base, headers: { "x-ok": "v".repeat(2048) } }).ok).toBe(true);
    expect(parseChannelInput({ ...base, content_type: "not a type\r\nX: y" }).ok).toBe(false);
    expect(parseChannelInput({ ...base, content_type: "application/json; charset=utf-8" }).ok).toBe(true);
    expect(parseChannelInput({ ...base, success_rule: { status: [99] } }).ok).toBe(false);
    expect(parseChannelInput({ ...base, success_rule: { equals: 1 } }).ok).toBe(false);
    expect(parseChannelInput({ ...base, success_rule: { json_path: "a..b", equals: 1 } }).ok).toBe(false);
    expect(parseChannelInput({ ...base, success_rule: { status: [200], json_path: "code", equals: 200 } }).ok).toBe(true);
    // Template variables in the URL are accepted and stored verbatim.
    const templated = parseChannelInput({ kind: "webhook", url: "https://example.com/hook?token={{token}}" });
    expect(templated.ok).toBe(true);
    if (templated.ok) expect((templated.config as WebhookConfig).url).toBe("https://example.com/hook?token={{token}}");
  });

  it("keeps unknown template variables verbatim and reports them as warnings", async () => {
    const config: WebhookConfig = {
      url: HOOK_URL,
      body_template: '{"body":"{{text}}","extra":"{{mystery}}"}',
    };
    expect(webhookTemplateWarnings(config)).toEqual(["{{mystery}}"]);
    expect(webhookTemplateWarnings({ url: "https://example.com/{{Title}}" })).toEqual(["{{Title}}"]);
    expect(webhookTemplateWarnings({ url: HOOK_URL, headers: { "x-a": "{{title}}" } })).toEqual([]);
    const deps = fetchRecorder();
    const results = await deliverChannels([channel({ kind: "webhook", config })], { title: "t", text: "x", code: null }, deps);
    expect(results[0]?.ok).toBe(true);
    const sent = JSON.parse(deps.calls[0]?.body ?? "{}");
    expect(sent).toEqual({ body: "x", extra: "{{mystery}}" });
  });

  it("returns save-time warnings from the create API for unknown variables", async () => {
    const headers = { cookie: "smsinbox_session=sms_session_token_value", "content-type": "application/json" };
    const created = await handleApi(
      new Request("https://sms.example/api/v1/notifications", {
        method: "POST",
        headers,
        body: JSON.stringify({ kind: "webhook", url: "https://example.com/hook", body_template: '{"a":"{{nope}}"}' }),
      }),
      authedEnv(fakeDb({ first: sessionUser() })),
    );
    expect(created.status).toBe(200);
    const body = await created.json() as { warnings?: string[]; channel: { config: Record<string, unknown> } };
    expect(body.warnings).toEqual(["{{nope}}"]);
    expect(body.channel.config.url).toBe("https://example.com/hook");
    expect(body.channel.config.body_template).toBe('{"a":"{{nope}}"}');
  });

  it("keeps a webhook secret header through an API PATCH that leaves it masked", async () => {
    const headers = { cookie: "smsinbox_session=sms_session_token_value", "content-type": "application/json" };
    const id = "11111111-1111-4111-8111-111111111111";
    const stored = row({ id, kind: "webhook", config: JSON.stringify({ url: "https://example.com/hook", headers: { Authorization: "Bearer abcdef123456" } }) });
    const configWrites: unknown[][] = [];
    const db = {
      prepare(sql: string) {
        const statement = {
          args: [] as unknown[],
          bind(...args: unknown[]) { statement.args = args; return statement; },
          async first() { return sql.includes("notify_channels") ? stored : sessionUser(); },
          async all() { return { results: [] }; },
          async run() {
            if (sql.includes("SET config")) configWrites.push(statement.args);
            return { meta: { changes: 1 } };
          },
        };
        return statement;
      },
    } as unknown as D1Database;
    const patched = await handleApi(
      new Request(`https://sms.example/api/v1/notifications/${id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ config: { url: "", headers: { Authorization: "****3456" } } }),
      }),
      authedEnv(db),
    );
    expect(patched.status).toBe(200);
    expect(configWrites).toHaveLength(1);
    const written = JSON.parse(String(configWrites[0]?.[0]));
    expect(written).toEqual({ url: "https://example.com/hook", headers: { Authorization: "Bearer abcdef123456" } });
    const body = await patched.json() as { channel: { config: { headers: Record<string, string> } } };
    expect(body.channel.config.headers.Authorization).toBe("****3456");
    expect(JSON.stringify(body)).not.toContain("abcdef123456");
  });
});
