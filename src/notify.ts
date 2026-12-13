import { bytesToBase64 } from "./auth";
import { insertPushLogs, type PushLogInput } from "./db";
import { logError, logInfo } from "./log";
import { cancelBody, readBodyCapped } from "./stream-read";
import { openSmtpSocket, sendSmtp, SmtpError, type LineSocket } from "./smtp";
import { sourceLangLabel, sourceLangLabelEn } from "./translate";
import type { NotifyChannelRow } from "./types";

export const MAX_NOTIFY_CHANNELS = 10;
export const NOTIFY_KINDS = ["telegram", "wecom", "bark", "email", "feishu", "dingtalk", "webhook", "notifyx", "meowpush"] as const;
export type NotifyKind = (typeof NOTIFY_KINDS)[number];

export interface TelegramConfig {
  bot_token: string;
  chat_id: string;
}

export interface WecomConfig {
  webhook_url: string;
}

export interface BarkConfig {
  device_key: string;
  server: string;
  /** Optional custom headers (e.g. Authorization) for Bark-compatible gateways. */
  headers?: Record<string, string>;
}

export interface EmailConfig {
  to: string;
  from: string;
  webhook_url?: string;
  resend_api_key?: string;
  smtp_host?: string;
  smtp_port?: number;
  smtp_username?: string;
  smtp_password?: string;
}

export interface WebhookSuccessRule {
  status?: number[];
  json_path?: string;
  equals?: string | number | boolean;
}

export interface WebhookConfig {
  url: string;
  method?: "GET" | "POST" | "PUT" | "PATCH";
  headers?: Record<string, string>;
  body_template?: string;
  content_type?: string;
  success_rule?: WebhookSuccessRule;
  /**
   * Internal marker for legacy channels that were stored while plain http was
   * still accepted (A05). Set only by the storage reload path — never by
   * create/edit validation, which is https-only — so an existing http channel
   * keeps working instead of being silently cut off. Never user-writable.
   */
  legacy_http?: boolean;
}

export interface NotifyxConfig {
  api_key: string;
  /** Optional NotifyX group id (the API's `team` field) for group delivery. */
  team?: string;
}

export interface MeowpushConfig {
  push_key: string;
}

export interface FeishuConfig {
  webhook_url: string;
  secret?: string;
}

export interface DingtalkConfig {
  webhook_url: string;
  secret?: string;
}

export type ChannelConfig =
  | TelegramConfig
  | WecomConfig
  | BarkConfig
  | EmailConfig
  | WebhookConfig
  | NotifyxConfig
  | MeowpushConfig
  | FeishuConfig
  | DingtalkConfig;

export interface StoredChannel {
  id: string;
  userId: string;
  kind: NotifyKind;
  config: ChannelConfig;
  enabled: boolean;
  createdAt: number;
  note: string;
}

export interface NotifyText {
  title: string;
  text: string;
  code?: string | null;
}

export interface NotifyResult {
  id: string;
  kind: NotifyKind;
  ok: boolean;
  error?: string;
}

export interface NotifyDeps {
  fetch: typeof fetch;
  openSmtp: (host: string, port: number, signal?: AbortSignal) => Promise<LineSocket>;
}

const DEFAULT_BARK_SERVER = "https://api.day.app";
const TELEGRAM_TOKEN = /^\d{6,12}:[A-Za-z0-9_-]{30,}$/;
const CHAT_ID = /^(?:-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{3,31})$/;
const BARK_KEY = /^[A-Za-z0-9]{8,64}$/;
const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const HOSTNAME = /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;
const FEISHU_HOSTS = ["open.feishu.cn", "open.larksuite.com"];
const FEISHU_HOOK_PATH = "/open-apis/bot/v2/hook/";
const HOOK_SECRET = /^[A-Za-z0-9+/=_-]{8,256}$/;
const ACCESS_TOKEN = /^[A-Za-z0-9_-]{8,128}$/;
// MeowPush §1 only: the send endpoint is fixed (no user-supplied URL), and
// the token is a push key from the user's own device/app (mpdv…/mpap…).
const MEOWPUSH_ENDPOINT = "https://send.meowpush.com/";
const MEOWPUSH_KEY = /^mp[A-Za-z0-9_-]+$/;
// Custom header limits for channels that let the user add headers (bark).
const MAX_BARK_HEADERS = 10;
const MAX_BARK_HEADER_NAME = 128;
const MAX_BARK_HEADER_VALUE = 2_048;
// Header names a channel config may never set: the runtime owns them.
const FORBIDDEN_HEADER_NAMES = new Set([
  "host", "content-length", "connection", "transfer-encoding", "upgrade",
  "keep-alive", "te", "trailer", "expect",
]);
const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
// Header names whose values are credentials: masked on the way out.
const SECRET_HEADER_RE = /authorization|x-api-key|token|key|secret|cookie/i;
const CONTENT_TYPE_RE = /^[A-Za-z0-9!#$&+.^_`|~-]+\/[A-Za-z0-9!#$&+.^_`|~-]+([ \t]*;[ \t]*[A-Za-z0-9!#$&+.^_`|~-]+=(?:"[^"\r\n]*"|[^\r\n;]*))?$/;

export function isSecretHeaderName(name: string): boolean {
  return SECRET_HEADER_RE.test(name);
}

// Webhook template variables (§3.1). Names are case-sensitive; unknown
// variables are preserved verbatim and reported at save time.
const TEMPLATE_RE = /\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}/g;
// Non-global twin for stateful-safe .test() checks (A05 host-part validation).
const TEMPLATE_RE_STATIC = /\{\{[A-Za-z_][A-Za-z0-9_]*\}\}/;
const KNOWN_TEMPLATE_VARS = new Set(["title", "text", "code", "timestamp", "timestamp_unix", "channel_note"]);

const WEBHOOK_METHODS = ["GET", "POST", "PUT", "PATCH"] as const;
const MAX_WEBHOOK_HEADERS = 20;
const MAX_WEBHOOK_HEADER_NAME = 128;
const MAX_WEBHOOK_HEADER_VALUE = 2_048;
const MAX_WEBHOOK_BODY_TEMPLATE = 16_384;
function buildTemplateVars(payload: NotifyText, channelNote: string, now: number): Record<string, string> {
  return {
    title: payload.title,
    text: payload.text,
    code: payload.code ?? "",
    timestamp: new Date(now).toISOString(),
    timestamp_unix: String(Math.floor(now / 1000)),
    channel_note: channelNote,
  };
}

// Replaces {{name}} variables; unknown names are left as-is. The escape
// function is context-specific (JSON string, URL, header, form, plain).
function renderTemplate(raw: string, vars: Record<string, string>, escape: (value: string) => string): string {
  return raw.replace(TEMPLATE_RE, (match, name: string) => (name in vars ? escape(vars[name]) : match));
}

const escapeJsonString = (value: string): string => JSON.stringify(value).slice(1, -1);
const escapeUrlComponent = (value: string): string => encodeURIComponent(value);
const escapeHeaderValue = (value: string): string => value.replace(/[\r\n]/g, "");
const escapePlain = (value: string): string => value;

// Renders a request body template for the given content type. JSON bodies
// are parsed first and variables are substituted inside the parsed string
// values (re-serialization escapes them); a template that is not valid
// JSON falls back to replacing each variable with its JSON-escaped form.
function renderBodyTemplate(template: string, vars: Record<string, string>, contentType: string): string {
  const ct = contentType.toLowerCase();
  if (ct.includes("json")) {
    try {
      return JSON.stringify(replaceInJsonValue(JSON.parse(template), vars));
    } catch {
      return renderTemplate(template, vars, escapeJsonString);
    }
  }
  if (ct.includes("x-www-form-urlencoded")) return renderTemplate(template, vars, escapeUrlComponent);
  return renderTemplate(template, vars, escapePlain);
}

function replaceInJsonValue(value: unknown, vars: Record<string, string>): unknown {
  if (typeof value === "string") return renderTemplate(value, vars, escapePlain);
  if (Array.isArray(value)) return value.map((item) => replaceInJsonValue(item, vars));
  const record = asRecord(value);
  if (record) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(record)) out[key] = replaceInJsonValue(item, vars);
    return out;
  }
  return value;
}

// Unknown {{variables}} found in the webhook templates, for the save-time
// hint. Known names are case-sensitive.
export function webhookTemplateWarnings(config: WebhookConfig): string[] {
  const unknown = new Set<string>();
  const templates = [config.url, config.body_template, ...Object.values(config.headers ?? {})];
  for (const template of templates) {
    if (!template) continue;
    for (const match of template.matchAll(TEMPLATE_RE)) {
      if (!KNOWN_TEMPLATE_VARS.has(match[1])) unknown.add(`{{${match[1]}}}`);
    }
  }
  return [...unknown];
}

function digJsonPath(parsed: unknown, path: string): { found: boolean; value: unknown } {
  let current: unknown = parsed;
  for (const key of path.split(".")) {
    const record = asRecord(current);
    if (!record || !(key in record)) return { found: false, value: undefined };
    current = record[key];
  }
  return { found: true, value: current };
}

// Default rule (no success_rule configured): HTTP 2xx — the pre-upgrade
// behavior. With a rule, the configured status list decides (2xx default).
function webhookStatusOk(response: Response, rule?: WebhookSuccessRule): boolean {
  return rule?.status ? rule.status.includes(response.status) : response.ok;
}

// Body judgment: default rejects an explicit `ok: false`; with a rule the
// configured json_path / equals decides.
function webhookBodyOk(parsed: unknown, rule?: WebhookSuccessRule): boolean {
  if (!rule) {
    const record = asRecord(parsed);
    return !(record && record.ok === false);
  }
  if (rule.json_path) {
    const { found, value } = digJsonPath(parsed, rule.json_path);
    if ("equals" in rule) return found && value === rule.equals;
    return found;
  }
  return true;
}

// Transport errors may quote the request URL or header values; strip the
// configured URL and every header value before the shared scrub runs.
function redactWebhookSecrets(message: string, config: WebhookConfig): string {
  let out = message;
  if (config.url) out = redactLiteral(out, config.url);
  for (const value of Object.values(config.headers ?? {})) {
    if (value) out = redactLiteral(out, value);
  }
  return scrub(out);
}

export function renderNotification(input: {
  from: string;
  content: string;
  code: string | null;
  deviceName: string;
  receivedAt: number;
  translatedContent: string | null;
  sourceLang: string | null;
  locale?: "zh-CN" | "en";
}): NotifyText {
  const who = input.from.trim() || "未知号码";
  // Title template (Roye): the first line names the receiving device —
  // "来自{device}的新短信" — with the verification code appended when
  // there is one. It follows the system language like the body's
  // framing lines do. The body text below keeps its existing format.
  const en = input.locale === "en";
  const device = truncate(input.deviceName || (en ? "Device" : "设备"), 24);
  let title: string;
  if (en) {
    title = input.code ? `New SMS from ${device} · Code ${input.code}` : `New SMS from ${device}`;
  } else {
    title = input.code ? `来自${device}的新短信 · 验证码 ${input.code}` : `来自${device}的新短信`;
  }
  const text = truncate(
    `${input.deviceName || "设备"} · ${who}\n${new Date(input.receivedAt).toISOString()}\n${notificationBody(input)}`,
    500,
  );
  return { title: truncate(title, 80), text, code: input.code };
}

// Translation on top, original underneath, one blank line between them.
// No translation keeps the body as the original content alone. The framing
// lines follow the system language (the owner's UI locale).
function notificationBody(input: {
  content: string;
  translatedContent: string | null;
  sourceLang: string | null;
  locale?: "zh-CN" | "en";
}): string {
  const translated = input.translatedContent;
  if (translated == null || translated.trim() === "") return input.content;
  if (input.locale === "en") {
    const label = `(Originally in ${sourceLangLabelEn(input.sourceLang)})`;
    return `${label}\n${translated}\n\n(Original)\n${input.content}`;
  }
  const label = `（原文为${sourceLangLabel(input.sourceLang)}）`;
  return `${label}\n${translated}\n\n（原文）\n${input.content}`;
}

export interface ParseChannelOptions {
  /**
   * A05: storage reload passes true so a legacy http webhook channel keeps
   * loading (and sending) instead of being silently cut off. Create/edit
   * paths leave it false: new or edited webhook channels must be https.
   */
  allowLegacyWebhookHttp?: boolean;
}

export function parseChannelInput(
  value: unknown,
  options: ParseChannelOptions = {},
): { ok: true; kind: NotifyKind; config: ChannelConfig } | { ok: false; error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, error: "请求体无效" };
  const record = value as Record<string, unknown>;
  if (record.kind === "telegram") return parseTelegram(record);
  if (record.kind === "wecom") return parseWecom(record);
  if (record.kind === "bark") return parseBark(record);
  if (record.kind === "email") return parseEmail(record);
  if (record.kind === "webhook") return parseWebhook(record, options);
  if (record.kind === "notifyx") return parseNotifyx(record);
  if (record.kind === "meowpush") return parseMeowpush(record);
  if (record.kind === "feishu") return parseFeishu(record);
  if (record.kind === "dingtalk") return parseDingtalk(record);
  return { ok: false, error: "不支持的推送渠道" };
}

export function channelFromRow(row: NotifyChannelRow): StoredChannel | null {
  if (!isKind(row.kind)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.config);
  } catch {
    return null;
  }
  // A05: stored rows were validated under the rules of their save time, so a
  // legacy plain-http webhook still loads (marked legacy_http) and keeps
  // sending; new/edited channels are validated https-only.
  const checked = parseChannelInput({ kind: row.kind, ...(asRecord(parsed) ?? {}) }, { allowLegacyWebhookHttp: true });
  if (!checked.ok) return null;
  return {
    id: row.id,
    userId: row.user_id,
    kind: checked.kind,
    config: checked.config,
    enabled: row.enabled !== 0,
    createdAt: row.created_at,
    note: row.note ?? "",
  };
}

export function redactConfig(kind: NotifyKind, config: ChannelConfig): Record<string, unknown> {
  if (kind === "telegram") {
    const telegram = config as TelegramConfig;
    return { bot_token: mask(telegram.bot_token), chat_id: telegram.chat_id };
  }
  if (kind === "wecom") {
    const wecom = config as WecomConfig;
    return { webhook_url: redactUrl(wecom.webhook_url) };
  }
  if (kind === "bark") {
    const bark = config as BarkConfig;
    const redacted: Record<string, unknown> = { server: bark.server, device_key: mask(bark.device_key) };
    if (bark.headers) {
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(bark.headers)) {
        headers[name] = isSecretHeaderName(name) ? mask(value) : value;
      }
      redacted.headers = headers;
    }
    return redacted;
  }
  if (kind === "feishu" || kind === "dingtalk") {
    const hook = config as FeishuConfig | DingtalkConfig;
    const redacted: Record<string, unknown> = { webhook_url: redactHookUrl(kind, hook.webhook_url) };
    if (hook.secret) redacted.secret = mask(hook.secret);
    return redacted;
  }
  if (kind === "webhook") {
    const hook = config as WebhookConfig;
    const redacted: Record<string, unknown> = { url: redactHookUrl(kind, hook.url) };
    if (hook.method) redacted.method = hook.method;
    if (hook.headers) {
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(hook.headers)) {
        headers[name] = isSecretHeaderName(name) ? mask(value) : value;
      }
      redacted.headers = headers;
    }
    if (hook.body_template) redacted.body_template = hook.body_template;
    if (hook.content_type) redacted.content_type = hook.content_type;
    if (hook.success_rule) redacted.success_rule = hook.success_rule;
    return redacted;
  }
  if (kind === "notifyx") {
    const notifyx = config as NotifyxConfig;
    return notifyx.team
      ? { api_key: mask(notifyx.api_key), team: notifyx.team }
      : { api_key: mask(notifyx.api_key) };
  }
  if (kind === "meowpush") {
    const meowpush = config as MeowpushConfig;
    return { push_key: mask(meowpush.push_key) };
  }
  const email = config as EmailConfig;
  const redacted: Record<string, string | number> = { to: email.to, from: email.from };
  if (email.webhook_url) redacted.webhook_url = redactUrl(email.webhook_url);
  if (email.resend_api_key) redacted.resend_api_key = mask(email.resend_api_key);
  if (email.smtp_host) redacted.smtp_host = email.smtp_host;
  if (email.smtp_port) redacted.smtp_port = email.smtp_port;
  if (email.smtp_username) redacted.smtp_username = email.smtp_username;
  if (email.smtp_password) redacted.smtp_password = mask(email.smtp_password);
  return redacted;
}

export async function deliverChannels(
  channels: StoredChannel[],
  payload: NotifyText,
  deps: NotifyDeps,
  options: { includeDisabled?: boolean } = {},
): Promise<NotifyResult[]> {
  const results: NotifyResult[] = [];
  // B07: one whole-process deadline for this delivery run, so every SMTP
  // connection opened here — including the admin test-send path that calls
  // deliverChannels directly — gets the same timeout signal. Callers that
  // already manage a signal (the outbox) pass theirs through unchanged.
  const signal = AbortSignal.timeout(NOTIFY_TIMEOUT_MS);
  const smtpDeps: NotifyDeps = {
    ...deps,
    openSmtp: (host, port, existing) => deps.openSmtp(host, port, existing ?? signal),
  };
  for (const channel of channels) {
    // Real SMS notifications only reach enabled channels; the test-send
    // path opts in explicitly via includeDisabled.
    if (!channel.enabled && !options.includeDisabled) continue;
    try {
      await deliverOne(channel, payload, smtpDeps);
      results.push({ id: channel.id, kind: channel.kind, ok: true });
      logInfo({ message: "notify_result", channel_id: channel.id, kind: channel.kind, ok: true });
    } catch (error) {
      const safe = scrub(error instanceof Error ? error.message : "发送失败");
      results.push({ id: channel.id, kind: channel.kind, ok: false, error: safe || "发送失败" });
      logError({
        message: "notify_result",
        channel_id: channel.id,
        kind: channel.kind,
        ok: false,
        error: safe || "发送失败",
      });
    }
  }
  return results;
}

export async function recordPushResults(
  env: Env,
  userId: string,
  source: "sms" | "test",
  payload: NotifyText,
  channels: StoredChannel[],
  results: NotifyResult[],
  messageId: string | null,
  sender: string | null,
): Promise<void> {
  try {
    const channelsById = new Map(channels.map((channel) => [channel.id, channel]));
    const now = Date.now();
    const logs: PushLogInput[] = [];
    for (const result of results) {
      const channel = channelsById.get(result.id);
      if (!channel) continue;
      logs.push({
        id: crypto.randomUUID(),
        userId,
        channelId: channel.id,
        channelName: channel.note || channel.kind,
        channelKind: result.kind,
        source,
        messageId,
        sender,
        preview: boundedText(payload.text, 500),
        ok: result.ok,
        error: result.ok ? null : boundedText(scrub(result.error || "发送失败"), 300),
        createdAt: now,
      });
    }
    if (logs.length === 0) return;
    await insertPushLogs(env.DB, logs);
  } catch (error) {
    logError({
      message: "push_log_insert_failed",
      user_id: userId,
      error: scrub(error instanceof Error ? error.message : "unknown"),
    });
  }
}

export function scheduleNotify(
  ctx: { waitUntil(promise: Promise<unknown>): void },
  task: () => Promise<unknown>,
): void {
  const job = Promise.resolve()
    .then(task)
    .catch((error: unknown) => {
      logError({
        message: "notify_failed",
        error: scrub(error instanceof Error ? error.message : "unknown"),
      });
    });
  try {
    ctx.waitUntil(job);
  } catch (error) {
    logError({
      message: "notify_schedule_failed",
      error: scrub(error instanceof Error ? error.message : "unknown"),
    });
  }
}

export function scrub(message: string): string {
  return message
    .replace(/bot\d{6,}:[A-Za-z0-9_-]+/gi, "bot***")
    .replace(/key=[^&\s]+/gi, "key=***")
    .replace(/access_token=[^&\s]+/gi, "access_token=***")
    .replace(/sign=[^&\s]+/gi, "sign=***")
    // Generic credential query params: custom webhooks may carry ?token=,
    // ?api_key=, ?secret= or ?auth=, and none of them may reach a log.
    .replace(/token=[^&\s]+/gi, "token=***")
    .replace(/api_key=[^&\s]+/gi, "api_key=***")
    .replace(/secret=[^&\s]+/gi, "secret=***")
    .replace(/auth=[^&\s]+/gi, "auth=***")
    // Push secrets: legacy psh_ tokens and current 32-hex ingest secrets.
    .replace(/psh_[A-Za-z0-9_-]+/g, "psh_***")
    .replace(/\b[0-9a-f]{32}\b/gi, "***")
    .replace(/[\r\n]/g, " ")
    .slice(0, 180);
}

// Redacts one known credential value wherever it appears verbatim, e.g. a
// key that travels in a URL path and therefore matches no query-param
// pattern above. Used for the NotifyX key before an error reaches scrub.
function redactLiteral(message: string, secret: string): string {
  if (!secret) return message;
  return message.split(secret).join("***");
}

export function defaultDeps(): NotifyDeps {
  // The fetch wrapper matters: workerd throws "Illegal invocation" when
  // the global fetch is passed around bare and later invoked as another
  // object's method (deps.fetch(...)). An arrow keeps the global this.
  return { fetch: (input, init) => fetch(input, init), openSmtp: openSmtpSocket };
}

export const NOTIFY_TIMEOUT_MS = 8_000;
/** B05: Retry-After hints are honored only up to this bound (outbound discipline). */
export const NOTIFY_RETRY_AFTER_CAP_MS = 5 * 60 * 1000;

export class NotifyDeliveryError extends Error {
  constructor(readonly code: string, readonly retryable: boolean, readonly retryAfterMs = 0) {
    super(code);
  }
}

export async function deliverOutboxChannel(
  channel: StoredChannel,
  payload: NotifyText,
  taskId: string,
  deps: NotifyDeps,
): Promise<void> {
  const signal = AbortSignal.timeout(NOTIFY_TIMEOUT_MS);
  const email = channel.kind === "email" ? channel.config as EmailConfig : null;
  const useIdempotencyKey = channel.kind === "webhook" || Boolean(email?.resend_api_key || email?.webhook_url);
  try {
    await deliverOne(channel, payload, {
      fetch: async (url, init) => {
        const headers = new Headers(init?.headers);
        if (useIdempotencyKey) headers.set("Idempotency-Key", taskId);
        let response: Response;
        try {
          response = await deps.fetch(url, { ...init, headers, signal });
        } catch {
          throw new NotifyDeliveryError(signal.aborted ? "network_timeout" : "network_error", true);
        }
        if (!response.ok) {
          const { status } = response;
          const retryAfter = response.headers.get("retry-after")?.trim();
          const delay = retryAfter && /^\d+$/.test(retryAfter)
            ? Number(retryAfter) * 1000
            : Date.parse(retryAfter ?? "") - Date.now();
          void response.body?.cancel().catch(() => undefined);
          throw new NotifyDeliveryError(
            `http_${status}`,
            [408, 429, 500, 502, 503, 504].includes(status),
            // B05: a capped Retry-After, shared per destination by the caller.
            Number.isFinite(delay) ? Math.min(Math.max(0, delay), NOTIFY_RETRY_AFTER_CAP_MS) : 0,
          );
        }
        return response;
      },
      openSmtp: async (host, port) => {
        try {
          return await deps.openSmtp(host, port, signal);
        } catch {
          throw new NotifyDeliveryError(signal.aborted ? "network_timeout" : "network_error", true);
        }
      },
    });
  } catch (error) {
    if (error instanceof NotifyDeliveryError) throw error;
    if (signal.aborted) throw new NotifyDeliveryError("network_timeout", true);
    if (error instanceof SmtpError) {
      throw new NotifyDeliveryError(error.code ? `smtp_${error.code}` : "network_error",
        error.code === null || (error.code >= 400 && error.code < 500));
    }
    // A successful HTTP status can still contain a provider rejection.
    throw new NotifyDeliveryError("provider_rejected", false);
  }
}

async function deliverOne(channel: StoredChannel, payload: NotifyText, deps: NotifyDeps): Promise<void> {
  if (channel.kind === "telegram") {
    const config = channel.config as TelegramConfig;
    const url = `https://api.telegram.org/bot${encodeURIComponent(config.bot_token)}/sendMessage`;
    const body: Record<string, unknown> = {
      chat_id: config.chat_id,
      text: `${payload.title}\n\n${payload.text}`,
      disable_web_page_preview: true,
    };
    const code = payload.code;
    if (typeof code === "string" && code !== "" && code.length <= 256) {
      body.reply_markup = {
        inline_keyboard: [[{ text: `📋 ${code}`, copy_text: { text: code } }]],
      };
    }
    await postJson(deps, url, "Telegram", body);
    return;
  }
  if (channel.kind === "wecom") {
    const config = channel.config as WecomConfig;
    await postJson(deps, config.webhook_url, "企业微信", {
      msgtype: "text",
      text: { content: `${payload.title}\n\n${payload.text}` },
    }, (body) => {
      const record = asRecord(body);
      if (record && typeof record.errcode === "number" && record.errcode !== 0) {
        throw new Error("企业微信拒绝了这条通知");
      }
    });
    return;
  }
  if (channel.kind === "bark") {
    const config = channel.config as BarkConfig;
    const server = config.server.replace(/\/+$/, "");
    // Transport errors may quote the request URL; the device key and any
    // custom header value (Authorization et al.) must never reach a log,
    // so they are redacted before the shared scrub runs.
    try {
      await postJson(deps, `${server}/push`, "Bark", {
        device_key: config.device_key,
        title: payload.title,
        body: payload.text,
        group: "SMSinBox",
      }, undefined, config.headers);
    } catch (error) {
      if (error instanceof NotifyDeliveryError) throw error;
      let safe = error instanceof Error ? error.message : "Bark 请求失败";
      safe = redactLiteral(safe, config.device_key);
      for (const value of Object.values(config.headers ?? {})) {
        if (value) safe = redactLiteral(safe, value);
      }
      throw new Error(scrub(safe));
    }
    return;
  }
  if (channel.kind === "feishu") {
    const config = channel.config as FeishuConfig;
    const body: Record<string, unknown> = {
      msg_type: "interactive",
      card: {
        header: {
          title: { tag: "plain_text", content: payload.title },
          template: "blue",
        },
        elements: [
          {
            tag: "div",
            text: { tag: "lark_md", content: escapeLark(payload.text) },
          },
          {
            tag: "note",
            elements: [{ tag: "plain_text", content: "来自 SMSinBox" }],
          },
        ],
      },
    };
    if (config.secret) {
      const timestamp = String(Math.floor(Date.now() / 1000));
      body.timestamp = timestamp;
      body.sign = await signFeishu(config.secret, timestamp);
    }
    await postJson(deps, config.webhook_url, "飞书", body, (parsed) => {
      const record = asRecord(parsed);
      if (record && typeof record.code === "number" && record.code !== 0) {
        throw new Error("飞书拒绝了这条通知");
      }
    });
    return;
  }
  if (channel.kind === "dingtalk") {
    const config = channel.config as DingtalkConfig;
    const url = new URL(config.webhook_url);
    if (config.secret) {
      const timestamp = String(Date.now());
      url.searchParams.set("timestamp", timestamp);
      url.searchParams.set("sign", await signDingtalk(config.secret, timestamp));
    }
    await postJson(deps, url.toString(), "钉钉", {
      msgtype: "actionCard",
      actionCard: {
        title: payload.title,
        text: `### ${escapeDingtalkMarkdown(payload.title)}\n\n${escapeDingtalkMarkdown(payload.text)}`,
        hideAvatar: "0",
        btnOrientation: "0",
        singleTitle: "查看详情",
        singleURL: "dingtalk://dingtalkclient/action/openapp",
      },
    }, (parsed) => {
      const record = asRecord(parsed);
      if (record && typeof record.errcode === "number" && record.errcode !== 0) {
        throw new Error("钉钉拒绝了这条通知");
      }
    });
    return;
  }
  if (channel.kind === "webhook") {
    await deliverWebhook(deps, channel.config as WebhookConfig, payload, channel.note);
    return;
  }
  if (channel.kind === "notifyx") {
    // The API key travels in the URL path, so errors must never quote
    // the URL — only NotifyX's own error text or the bare status.
    const config = channel.config as NotifyxConfig;
    let response: Response;
    try {
      response = await deps.fetch(`https://www.notifyx.cn/api/v1/send/${encodeURIComponent(config.api_key)}`, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: payload.title.slice(0, 100),
          content: payload.text.slice(0, 2000),
          ...(config.team ? { team: config.team } : {}),
        }),
        signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
      });
    } catch (error) {
      if (error instanceof NotifyDeliveryError) throw error;
      // A transport error may quote the request URL, which carries the
      // key in its path — redact the configured key (raw and encoded)
      // before the error reaches the shared scrub/log path.
      const thrown = error instanceof Error ? error.message : "NotifyX 请求失败";
      throw new Error(scrub(redactLiteral(redactLiteral(thrown, config.api_key), encodeURIComponent(config.api_key))));
    }
    const parsed = await readJsonLimited(response);
    const record = asRecord(parsed);
    // NotifyX answers a queued message with { id, message, status: "queued" }
    // (no success flag at all), so success = HTTP ok with no explicit
    // failure marker — never require a `success` field NotifyX doesn't send.
    const failed = !response.ok || record?.success === false || typeof record?.error === "string";
    if (failed) {
      const message = typeof record?.error === "string" ? record.error : `NotifyX 返回 ${response.status}`;
      throw new Error(scrub(message));
    }
    return;
  }
  if (channel.kind === "meowpush") {
    // The push key travels in the JSON body, never in the URL or headers,
    // so transport errors cannot quote it — and any text that might carry
    // the request body is dropped, keeping only the stable error code.
    const config = channel.config as MeowpushConfig;
    const signal = AbortSignal.timeout(NOTIFY_TIMEOUT_MS);
    let response: Response;
    try {
      response = await deps.fetch(MEOWPUSH_ENDPOINT, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          key: config.push_key,
          title: payload.title.slice(0, 256),
          body: payload.text.slice(0, 4000),
        }),
        signal,
      });
    } catch (error) {
      if (error instanceof NotifyDeliveryError) throw error;
      throw new NotifyDeliveryError(signal.aborted ? "network_timeout" : "network_error", true);
    }
    const parsed = await readJsonLimited(response);
    const record = asRecord(parsed);
    if (!response.ok) {
      // Non-2xx is always {"error":{"code","message"}}; judge by error.code
      // and never echo the request body into the error text.
      const errorRecord = asRecord(record?.error);
      const code = typeof errorRecord?.code === "string" && errorRecord.code !== ""
        ? errorRecord.code
        : `http_${response.status}`;
      const retryAfterMs = retryAfterMsFrom(response, record);
      const retryable = response.status === 408 || response.status === 429 ||
        (response.status >= 500 && response.status < 600);
      throw new NotifyDeliveryError(code, retryable, retryAfterMs);
    }
    // `accepted` only means the upstream push platform took the message,
    // not that a device displayed it. Success = HTTP ok, failed === 0 and
    // every per-key result accepted; anything else is a failure whose
    // stable reason code travels in the error and the push log.
    const results = Array.isArray(record?.results) ? record.results.map(asRecord) : [];
    const failedResults = results.filter((item) => item && item.status !== "accepted");
    const failedCount = typeof record?.failed === "number" ? record.failed : failedResults.length;
    if (failedCount > 0 || failedResults.length > 0) {
      const first = failedResults[0];
      const reason = first && typeof first.reason === "string" && first.reason !== ""
        ? first.reason
        : "delivery_failed";
      const retryAfterMs = retryAfterMsFrom(response, record);
      const retryable = retryAfterMs > 0 ||
        failedResults.some((item) => typeof item?.reason === "string" && /rate|quota/i.test(item.reason));
      throw new NotifyDeliveryError(reason, retryable, retryAfterMs);
    }
    return;
  }
  const email = channel.config as EmailConfig;
  if (email.webhook_url) {
    await postJson(deps, email.webhook_url, "邮件", {
      to: email.to,
      from: email.from,
      subject: payload.title,
      text: payload.text,
    });
    return;
  }
  if (email.resend_api_key) {
    const response = await deps.fetch("https://api.resend.com/emails", {
      method: "POST",
      redirect: "manual",
      headers: {
        Authorization: `Bearer ${email.resend_api_key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        from: email.from,
        to: email.to,
        subject: payload.title,
        text: payload.text,
      }),
      signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
    });
    if (!response.ok) {
      const parsed = await readJsonLimited(response);
      const record = asRecord(parsed);
      const message = typeof record?.message === "string" ? record.message : "Resend 返回 " + response.status;
      throw new Error(scrub(message));
    }
    return;
  }
  const socket = await deps.openSmtp(email.smtp_host ?? "", email.smtp_port ?? 465);
  try {
    await sendSmtp(socket, {
      username: email.smtp_username ?? "",
      password: email.smtp_password ?? "",
      from: email.from,
      to: email.to,
      subject: payload.title,
      text: payload.text,
    });
  } catch (error) {
    await socket.close().catch(() => undefined);
    throw error;
  }
}

// Webhook delivery with the upgraded config: method, headers, body
// template and success rule all come from the channel config; a config
// that only carries `url` behaves exactly like the old postJson path.
async function deliverWebhook(
  deps: NotifyDeps,
  config: WebhookConfig,
  payload: NotifyText,
  channelNote: string,
): Promise<void> {
  const vars = buildTemplateVars(payload, channelNote, Date.now());
  const url = renderTemplate(config.url, vars, escapeUrlComponent);
  // A05: re-validate the PARSED, RENDERED target at send time (the save-time
  // check alone cannot see what the template produced). https-only unless this
  // is a legacy stored http channel; the blocked-host semantics are unchanged.
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    throw new Error("Webhook 目标地址无效");
  }
  if (target.protocol !== "https:" && config.legacy_http !== true) {
    throw new Error("Webhook 目标必须是 https 地址");
  }
  if (target.username || target.password) throw new Error("Webhook 目标地址无效");
  if (isBlockedHost(target.hostname)) throw new Error("Webhook 目标主机被拒绝");
  const method = config.method ?? "POST";
  const contentType = (config.content_type ?? "").trim() || "application/json";
  const headers = new Headers();
  headers.set("content-type", contentType);
  for (const [name, value] of Object.entries(config.headers ?? {})) {
    // A user-supplied content-type wins over the content_type field.
    headers.set(name, renderTemplate(value, vars, escapeHeaderValue));
  }
  let body: string | undefined;
  if (method !== "GET") {
    const template = config.body_template ?? "";
    body = template.trim() === ""
      ? JSON.stringify({ title: payload.title, text: payload.text })
      : renderBodyTemplate(template, vars, contentType);
  }
  let response: Response;
  try {
    response = await deps.fetch(url, {
      method,
      redirect: "manual",
      headers,
      body,
      signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof NotifyDeliveryError) throw error;
    const thrown = error instanceof Error ? error.message : "Webhook 请求失败";
    throw new Error(redactWebhookSecrets(thrown, config));
  }
  if (!webhookStatusOk(response, config.success_rule)) {
    // A06: a failed status needs no body — cancel it instead of buffering.
    await cancelBody(response);
    throw new Error(`Webhook 返回 ${response.status}`);
  }
  const rule = config.success_rule;
  if (rule && !rule.json_path && !("equals" in rule)) {
    // Status-only success rule: the body is never parsed, cancel it directly.
    await cancelBody(response);
    return;
  }
  const parsed = await readJsonLimited(response);
  if (!webhookBodyOk(parsed, rule)) {
    throw new Error("Webhook拒绝了这条通知");
  }
}

async function postJson(
  deps: NotifyDeps,
  url: string,
  label: string,
  body: unknown,
  check?: (parsed: unknown) => void,
  extraHeaders?: Record<string, string>,
): Promise<void> {
  // A channel's custom headers ride along; a user-supplied content-type
  // wins over the default (only bark passes extra headers today).
  const headers: Record<string, string> = { "content-type": "application/json" };
  for (const [name, value] of Object.entries(extraHeaders ?? {})) {
    headers[name] = value;
  }
  const response = await deps.fetch(url, {
    method: "POST",
    redirect: "manual",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
  });
  if (response.status >= 300 && response.status < 400) {
    throw new Error(`${label} 返回 ${response.status}`);
  }
  const parsed = await readJsonLimited(response);
  if (!response.ok) throw new Error(`${label} 返回 ${response.status}`);
  const record = asRecord(parsed);
  if (record && record.ok === false) throw new Error(`${label}拒绝了这条通知`);
  check?.(parsed);
}

// A06: notification JSON parsing keeps its 4_000 truncation semantic, but the
// body is now read through the shared capped reader — declared Content-Length
// is checked first and the reader is cancelled the moment the cap is exceeded.
const NOTIFY_JSON_MAX_BYTES = 4_000;

async function readJsonLimited(response: Response): Promise<unknown> {
  let text: string;
  try {
    text = (await readBodyCapped(response, NOTIFY_JSON_MAX_BYTES)).text;
  } catch {
    throw new NotifyDeliveryError("response_read_error", true);
  }
  if (!text) return null;
  try {
    return JSON.parse(text.slice(0, 4_000));
  } catch {
    return null;
  }
}

function parseTelegram(record: Record<string, unknown>): { ok: true; kind: "telegram"; config: TelegramConfig } | { ok: false; error: string } {
  const botToken = stringField(record, "bot_token");
  const chatId = stringField(record, "chat_id");
  if (!botToken || !TELEGRAM_TOKEN.test(botToken)) return { ok: false, error: "Telegram bot token 无效" };
  if (!chatId || !CHAT_ID.test(chatId)) return { ok: false, error: "Telegram chat id 无效" };
  return { ok: true, kind: "telegram", config: { bot_token: botToken, chat_id: chatId } };
}

function parseWecom(record: Record<string, unknown>): { ok: true; kind: "wecom"; config: WecomConfig } | { ok: false; error: string } {
  const webhook = stringField(record, "webhook_url");
  const url = webhook ? publicHttpsUrl(webhook) : null;
  if (!url || url.hostname !== "qyapi.weixin.qq.com" || url.pathname !== "/cgi-bin/webhook/send") {
    return { ok: false, error: "企业微信 Webhook 必须是 qyapi.weixin.qq.com 的 https 地址" };
  }
  const key = url.searchParams.get("key") ?? "";
  if (key.length < 8 || key.length > 128 || !/^[A-Za-z0-9_-]+$/.test(key)) {
    return { ok: false, error: "企业微信 Webhook 缺少 key" };
  }
  return { ok: true, kind: "wecom", config: { webhook_url: url.toString() } };
}

function parseBark(record: Record<string, unknown>): { ok: true; kind: "bark"; config: BarkConfig } | { ok: false; error: string } {
  const deviceKey = stringField(record, "device_key");
  if (!deviceKey || !BARK_KEY.test(deviceKey)) return { ok: false, error: "Bark device key 无效" };
  const serverRaw = stringField(record, "server") || DEFAULT_BARK_SERVER;
  const server = publicHttpsUrl(serverRaw);
  if (!server || server.pathname !== "/" || server.search || server.hash) {
    return { ok: false, error: "Bark 服务器必须是公网 https 地址" };
  }
  const config: BarkConfig = { device_key: deviceKey, server: server.origin };
  const headersRaw = record.headers;
  if (headersRaw !== undefined && headersRaw !== null && headersRaw !== "") {
    const parsed = parseBarkHeaders(headersRaw);
    if (!parsed.ok) return parsed;
    if (Object.keys(parsed.headers).length > 0) config.headers = parsed.headers;
  }
  return { ok: true, kind: "bark", config };
}

// Validates a bark channel's custom headers: names must be legal HTTP
// tokens the runtime does not own, values may not contain CR/LF (a stored
// header must never be able to inject another one) and stay within limits.
// A user-supplied content-type is allowed and wins at send time.
function parseBarkHeaders(raw: unknown): { ok: true; headers: Record<string, string> } | { ok: false; error: string } {
  const record = asRecord(raw);
  if (!record) return { ok: false, error: "Bark 自定义请求头无效" };
  const entries = Object.entries(record);
  if (entries.length > MAX_BARK_HEADERS) return { ok: false, error: "Bark 自定义请求头最多 10 个" };
  const headers: Record<string, string> = {};
  for (const [name, value] of entries) {
    if (name.length > MAX_BARK_HEADER_NAME || !HEADER_NAME_RE.test(name)) {
      return { ok: false, error: "Bark 自定义请求头名称无效" };
    }
    const lower = name.toLowerCase();
    if (FORBIDDEN_HEADER_NAMES.has(lower) || lower.startsWith("proxy-")) {
      return { ok: false, error: "Bark 自定义请求头名称无效" };
    }
    if (typeof value !== "string" || value.trim() === "") return { ok: false, error: "Bark 自定义请求头值无效" };
    if (/[\r\n]/.test(value)) return { ok: false, error: "Bark 自定义请求头值不能包含换行" };
    if (value.length > MAX_BARK_HEADER_VALUE) return { ok: false, error: "Bark 自定义请求头值过长" };
    headers[name] = value;
  }
  return { ok: true, headers };
}

function parseEmail(record: Record<string, unknown>): { ok: true; kind: "email"; config: EmailConfig } | { ok: false; error: string } {
  const to = stringField(record, "to");
  const from = stringField(record, "from");
  if (!to || !EMAIL.test(to)) return { ok: false, error: "收件邮箱无效" };
  if (!from || !EMAIL.test(from)) return { ok: false, error: "发件邮箱无效" };
  const webhookRaw = stringField(record, "webhook_url");
  const smtpHost = stringField(record, "smtp_host");
  const resendKey = stringField(record, "resend_api_key");
  const selected = [Boolean(webhookRaw), Boolean(smtpHost), Boolean(resendKey)].filter(Boolean).length;
  if (selected > 1) return { ok: false, error: "邮件请只选择 Webhook / SMTP / Resend 一种" };
  if (webhookRaw) {
    const webhook = publicHttpsUrl(webhookRaw);
    if (!webhook) return { ok: false, error: "邮件 Webhook 必须是公网 https 地址" };
    return { ok: true, kind: "email", config: { to, from, webhook_url: webhook.toString() } };
  }
  if (resendKey) {
    if (!resendKey || resendKey.length < 8) return { ok: false, error: "Resend API Key 无效" };
    return { ok: true, kind: "email", config: { to, from, resend_api_key: resendKey } };
  }
  if (!smtpHost || !HOSTNAME.test(smtpHost) || isBlockedHost(smtpHost)) {
    return { ok: false, error: "SMTP 主机无效" };
  }
  const portValue = record.smtp_port === undefined || record.smtp_port === "" ? 465 : Number(record.smtp_port);
  if (portValue !== 465) return { ok: false, error: "SMTP 只支持 465 端口（隐式 TLS）" };
  const username = stringField(record, "smtp_username");
  const password = stringField(record, "smtp_password");
  if (!username || username.length > 128) return { ok: false, error: "SMTP 用户名无效" };
  if (!password || password.length > 256) return { ok: false, error: "SMTP 密码无效" };
  return {
    ok: true,
    kind: "email",
    config: { to, from, smtp_host: smtpHost, smtp_port: 465, smtp_username: username, smtp_password: password },
  };
}

function parseWebhook(
  record: Record<string, unknown>,
  options: ParseChannelOptions = {},
): { ok: true; kind: "webhook"; config: WebhookConfig } | { ok: false; error: string } {
  const raw = stringField(record, "url");
  if (!raw) return { ok: false, error: "Webhook URL 不能为空" };
  // A05: template variables may sit in the path / query / request body, but
  // never in the authority (userinfo@host:port) — otherwise the SMS content
  // could steer the outbound target host. Reject before URL parsing.
  const authority = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)/.exec(raw)?.[1] ?? "";
  if (TEMPLATE_RE_STATIC.test(authority)) {
    return { ok: false, error: "Webhook URL 的主机部分不能包含模板变量" };
  }
  // Template variables may sit in the URL; validate a probe with them
  // replaced so {{...}} cannot break URL parsing or the host check.
  const probe = raw.replace(TEMPLATE_RE, "0");
  let url: URL;
  try {
    url = new URL(probe);
  } catch {
    return { ok: false, error: "Webhook URL 必须是 https 地址" };
  }
  // A05: new/edited webhook channels are https-only. A legacy stored http
  // channel is accepted only on the storage reload path and marked, so it is
  // not silently cut off (see channelFromRow).
  const allowHttp = options.allowLegacyWebhookHttp === true && url.protocol === "http:";
  if (url.protocol !== "https:" && !allowHttp) {
    return { ok: false, error: "Webhook URL 必须是 https 地址" };
  }
  if (url.username || url.password) return { ok: false, error: "Webhook URL 必须是 https 地址" };
  if (isBlockedHost(url.hostname)) return { ok: false, error: "Webhook URL 必须是 https 地址" };
  // Keep the raw string when it carries variables (URL normalization would
  // percent-encode the braces); otherwise store the normalized form.
  const config: WebhookConfig = { url: raw.includes("{{") ? raw : url.toString() };
  if (allowHttp) config.legacy_http = true;

  const method = stringField(record, "method").toUpperCase();
  if (method) {
    if (!(WEBHOOK_METHODS as readonly string[]).includes(method)) {
      return { ok: false, error: "Webhook 请求方法无效" };
    }
    config.method = method as WebhookConfig["method"];
  }

  const headersRaw = record.headers;
  if (headersRaw !== undefined && headersRaw !== null && headersRaw !== "") {
    const headerRecord = asRecord(headersRaw);
    if (!headerRecord) return { ok: false, error: "Webhook 请求头无效" };
    const entries = Object.entries(headerRecord);
    if (entries.length > MAX_WEBHOOK_HEADERS) return { ok: false, error: "Webhook 请求头最多 20 个" };
    const headers: Record<string, string> = {};
    for (const [name, value] of entries) {
      if (name.length > MAX_WEBHOOK_HEADER_NAME || !HEADER_NAME_RE.test(name)) {
        return { ok: false, error: "Webhook 请求头名称无效" };
      }
      const lower = name.toLowerCase();
      if (FORBIDDEN_HEADER_NAMES.has(lower) || lower.startsWith("proxy-")) {
        return { ok: false, error: "Webhook 请求头名称无效" };
      }
      if (typeof value !== "string") return { ok: false, error: "Webhook 请求头值无效" };
      // Strip CR/LF so a stored header value can never inject another header.
      const cleaned = value.replace(/[\r\n]/g, "");
      if (cleaned.length > MAX_WEBHOOK_HEADER_VALUE) return { ok: false, error: "Webhook 请求头值过长" };
      headers[name] = cleaned;
    }
    config.headers = headers;
  }

  const bodyTemplate = record.body_template;
  if (bodyTemplate !== undefined && bodyTemplate !== null && bodyTemplate !== "") {
    if (typeof bodyTemplate !== "string" || bodyTemplate.length > MAX_WEBHOOK_BODY_TEMPLATE) {
      return { ok: false, error: "Webhook 请求体模板无效" };
    }
    if (bodyTemplate.trim() !== "") config.body_template = bodyTemplate;
  }

  const contentType = stringField(record, "content_type");
  if (contentType) {
    if (contentType.length > 128 || /[\r\n]/.test(contentType) || !CONTENT_TYPE_RE.test(contentType)) {
      return { ok: false, error: "Webhook Content-Type 无效" };
    }
    config.content_type = contentType;
  }

  const ruleRaw = record.success_rule;
  if (ruleRaw !== undefined && ruleRaw !== null && ruleRaw !== "") {
    const ruleRecord = asRecord(ruleRaw);
    if (!ruleRecord) return { ok: false, error: "Webhook 成功判定无效" };
    const rule: WebhookSuccessRule = {};
    if (ruleRecord.status !== undefined) {
      const list = ruleRecord.status;
      if (
        !Array.isArray(list) || list.length === 0 ||
        list.some((code) => typeof code !== "number" || !Number.isInteger(code) || code < 100 || code > 599)
      ) {
        return { ok: false, error: "Webhook 成功判定状态码无效" };
      }
      rule.status = list.map(Number);
    }
    if (typeof ruleRecord.json_path === "string" && ruleRecord.json_path !== "") {
      if (ruleRecord.json_path.length > 128 || !/^[\w$]+(\.[\w$]+)*$/.test(ruleRecord.json_path)) {
        return { ok: false, error: "Webhook 成功判定路径无效" };
      }
      rule.json_path = ruleRecord.json_path;
    }
    if ("equals" in ruleRecord) {
      const equals = ruleRecord.equals;
      if (typeof equals !== "string" && typeof equals !== "number" && typeof equals !== "boolean") {
        return { ok: false, error: "Webhook 成功判定期望值无效" };
      }
      if (typeof equals === "string" && equals.length > 256) {
        return { ok: false, error: "Webhook 成功判定期望值无效" };
      }
      rule.equals = equals;
    }
    if (!rule.status && !rule.json_path) return { ok: false, error: "Webhook 成功判定无效" };
    if ("equals" in rule && !rule.json_path) return { ok: false, error: "Webhook 成功判定需要配合 JSON 路径" };
    config.success_rule = rule;
  }

  return { ok: true, kind: "webhook", config };
}

function parseNotifyx(record: Record<string, unknown>): { ok: true; kind: "notifyx"; config: NotifyxConfig } | { ok: false; error: string } {
  const key = stringField(record, "api_key");
  if (!key || key.length > 256 || /\s/.test(key)) return { ok: false, error: "NotifyX API 密钥无效" };
  const team = stringField(record, "team");
  if (team && (team.length > 32 || !/^[A-Za-z0-9_-]+$/.test(team))) {
    return { ok: false, error: "NotifyX 群组 ID 只能包含字母、数字、下划线和连字符" };
  }
  const config: NotifyxConfig = team ? { api_key: key, team } : { api_key: key };
  return { ok: true, kind: "notifyx", config };
}

function parseMeowpush(record: Record<string, unknown>): { ok: true; kind: "meowpush"; config: MeowpushConfig } | { ok: false; error: string } {
  const key = stringField(record, "push_key");
  if (!key || key.length > 256 || !MEOWPUSH_KEY.test(key)) {
    return { ok: false, error: "MeowPush 推送密钥无效（需以 mp 开头、不含空白字符）" };
  }
  return { ok: true, kind: "meowpush", config: { push_key: key } };
}

// Retry hint for a MeowPush response: the Retry-After header wins, then any
// results[].retry_at the server sent (quota failures). Returns milliseconds
// from now, 0 when nothing usable is present (outbox falls back to backoff).
function retryAfterMsFrom(response: Response, record: Record<string, unknown> | null): number {
  const header = response.headers.get("retry-after")?.trim();
  if (header && /^\d+$/.test(header)) return Number(header) * 1000;
  if (header) {
    const parsed = Date.parse(header) - Date.now();
    if (Number.isFinite(parsed)) return Math.max(0, parsed);
  }
  if (record && Array.isArray(record.results)) {
    for (const item of record.results) {
      const entry = asRecord(item);
      if (!entry) continue;
      const value = entry.retry_at;
      if (typeof value === "number" && Number.isFinite(value)) {
        return Math.max(0, (value > 1e12 ? value : value * 1000) - Date.now());
      }
      if (typeof value === "string" && value !== "") {
        const parsed = Date.parse(value) - Date.now();
        if (Number.isFinite(parsed)) return Math.max(0, parsed);
        if (/^\d+$/.test(value.trim())) {
          const numeric = Number(value);
          return Math.max(0, (numeric > 1e12 ? numeric : numeric * 1000) - Date.now());
        }
      }
    }
  }
  return 0;
}

function parseFeishu(record: Record<string, unknown>): { ok: true; kind: "feishu"; config: FeishuConfig } | { ok: false; error: string } {
  const webhook = stringField(record, "webhook_url");
  const url = webhook ? publicHttpsUrl(webhook) : null;
  if (!url || !FEISHU_HOSTS.includes(url.hostname) || !url.pathname.startsWith(FEISHU_HOOK_PATH) || url.search || url.hash) {
    return { ok: false, error: "飞书 Webhook 必须是 open.feishu.cn 的 https 地址" };
  }
  const token = url.pathname.slice(FEISHU_HOOK_PATH.length);
  if (!ACCESS_TOKEN.test(token)) return { ok: false, error: "飞书 Webhook 缺少 token" };
  const secret = stringField(record, "secret");
  if (secret && !HOOK_SECRET.test(secret)) return { ok: false, error: "飞书签名密钥无效" };
  return {
    ok: true,
    kind: "feishu",
    config: secret ? { webhook_url: url.toString(), secret } : { webhook_url: url.toString() },
  };
}

function parseDingtalk(record: Record<string, unknown>): { ok: true; kind: "dingtalk"; config: DingtalkConfig } | { ok: false; error: string } {
  const webhook = stringField(record, "webhook_url");
  const url = webhook ? publicHttpsUrl(webhook) : null;
  if (!url || url.hostname !== "oapi.dingtalk.com" || url.pathname !== "/robot/send" || url.hash) {
    return { ok: false, error: "钉钉 Webhook 必须是 oapi.dingtalk.com 的 https 地址" };
  }
  const accessToken = url.searchParams.get("access_token") ?? "";
  if (!ACCESS_TOKEN.test(accessToken)) return { ok: false, error: "钉钉 Webhook 缺少 access_token" };
  const secret = stringField(record, "secret");
  if (secret && !HOOK_SECRET.test(secret)) return { ok: false, error: "钉钉签名密钥无效" };
  // 签名在发送时按当前时间生成；粘贴来的旧 timestamp/sign 不保存。
  const normalized = new URL("https://oapi.dingtalk.com/robot/send");
  normalized.searchParams.set("access_token", accessToken);
  return {
    ok: true,
    kind: "dingtalk",
    config: secret
      ? { webhook_url: normalized.toString(), secret }
      : { webhook_url: normalized.toString() },
  };
}

export async function signFeishu(secret: string, timestamp: string | number): Promise<string> {
  // 飞书官方规则：HMAC-SHA256 的 key 为 "{timestamp}\n{secret}"，待签名内容为空。
  const key = new TextEncoder().encode(`${timestamp}\n${secret}`);
  const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, new Uint8Array(0));
  return bytesToBase64(new Uint8Array(signature));
}

export async function signDingtalk(secret: string, timestamp: string | number): Promise<string> {
  const stringToSign = `${timestamp}\n${secret}`;
  const key = new TextEncoder().encode(secret);
  const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(stringToSign));
  return bytesToBase64(new Uint8Array(signature));
}

function publicHttpsUrl(value: string): URL | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  if (isBlockedHost(url.hostname)) return null;
  return url;
}

// Hostnames the IP-literal checks cannot see. Loopback and mDNS names are not
// public webhook targets. The cloud names are instance-metadata services;
// their link-local or carrier-grade addresses are rejected by isPublicIpv4 /
// isPublicIpv6. Azure, Alibaba, Huawei, and Oracle metadata endpoints are
// IP-only, so they are not listed here. Trailing dots are stripped because
// the URL parser keeps them and an exact match would miss.
const BLOCKED_HOST_NAMES = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata.google.com",
  "metadata.tencentyun.com",
  "instance-data",
  "instance-data.ec2.internal",
]);

function isBlockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (BLOCKED_HOST_NAMES.has(host) || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  if (/^\d+$/.test(host)) return true;
  if (host.includes(":")) return !isPublicIpv6(host);
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return !isPublicIpv4(host);
  return false;
}

function isPublicIpv4(host: string): boolean {
  const parts = host.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 192 && b === 0 && parts[2] === 2) return false;
  if (a === 198 && b === 51 && parts[2] === 100) return false;
  if (a === 203 && b === 0 && parts[2] === 113) return false;
  if (a >= 224) return false;
  return true;
}

function isPublicIpv6(host: string): boolean {
  const normalized = host.toLowerCase();
  if (normalized === "::" || normalized === "::1") return false;
  if (normalized.startsWith("::ffff:")) {
    const mapped = normalized.slice("::ffff:".length);
    return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(mapped) && isPublicIpv4(mapped);
  }
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) return false;
  if (/^fe[89ab]/.test(normalized)) return false;
  if (normalized.startsWith("ff")) return false;
  return true;
}

/**
 * Edit-merge: the submitted object defines the editable field set for the
 * channel's kind. A non-empty submitted value wins; an empty string means
 * "keep the stored value" (how secret fields stay unchanged when the edit
 * form leaves them blank). Keys absent from the submission are dropped, so
 * switching an email channel's mode discards the other modes' fields.
 */
export function mergeChannelConfig(
  stored: StoredChannel,
  submitted: Record<string, unknown>,
): { ok: true; config: ChannelConfig } | { ok: false; error: string } {
  const storedRecord = stored.config as unknown as Record<string, unknown>;
  const candidate: Record<string, unknown> = { kind: stored.kind };
  for (const [key, value] of Object.entries(submitted)) {
    if (key === "kind") continue;
    if (typeof value === "string" && value.trim() === "") {
      if (key in storedRecord) candidate[key] = storedRecord[key];
      continue;
    }
    candidate[key] = value;
  }
  // Custom headers merge per header (bark and webhook): a blank value or
  // the masked placeholder keeps the stored value, null deletes the
  // header, and a header absent from the submission is kept — so an edit
  // round-trip never drops a stored secret.
  if ((stored.kind === "webhook" || stored.kind === "bark") && asRecord(candidate.headers)) {
    const merged = mergeHeaderEdits(asRecord(storedRecord.headers) ?? {}, candidate.headers as Record<string, unknown>);
    if (merged) candidate.headers = merged;
    else delete candidate.headers;
  } else if (stored.kind === "bark") {
    const storedHeaders = asRecord(storedRecord.headers);
    if (storedHeaders && Object.keys(storedHeaders).length > 0) {
      candidate.headers = storedHeaders;
    }
  }
  const parsed = parseChannelInput(candidate);
  if (!parsed.ok) return parsed;
  return { ok: true, config: parsed.config };
}

// Per-header edit merge for channels with custom headers: a blank value or
// the masked placeholder keeps the stored value, null deletes the header,
// and a header absent from the submission is kept. Returns null when
// nothing remains.
function mergeHeaderEdits(
  storedHeaders: Record<string, unknown>,
  submittedHeaders: Record<string, unknown>,
): Record<string, string> | null {
  const merged: Record<string, string> = {};
  for (const [name, value] of Object.entries(storedHeaders)) {
    if (typeof value === "string") merged[name] = value;
  }
  const existingKey = (name: string) => Object.keys(merged).find((key) => key.toLowerCase() === name.toLowerCase());
  for (const [name, value] of Object.entries(submittedHeaders)) {
    const existing = existingKey(name);
    if (value === null) {
      if (existing) delete merged[existing];
      continue;
    }
    if (typeof value !== "string" || value.trim() === "") continue;
    const storedValue = existing ? merged[existing] : undefined;
    if (storedValue !== undefined && value === mask(storedValue)) continue;
    if (existing) delete merged[existing];
    merged[name] = value;
  }
  return Object.keys(merged).length > 0 ? merged : null;
}

function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string") return "";
  return value.trim();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function isKind(value: string): value is NotifyKind {
  return (NOTIFY_KINDS as readonly string[]).includes(value);
}

function redactHookUrl(kind: NotifyKind, value: string): string {
  try {
    const url = new URL(value);
    if (kind === "dingtalk") {
      if (url.searchParams.has("access_token")) url.searchParams.set("access_token", "****");
      if (url.searchParams.has("sign")) url.searchParams.set("sign", "****");
    } else if (url.pathname.startsWith(FEISHU_HOOK_PATH)) {
      url.pathname = `${FEISHU_HOOK_PATH}${mask(url.pathname.slice(FEISHU_HOOK_PATH.length))}`;
    }
    for (const key of ["key", "token", "access_token", "api_key", "secret", "sign"]) {
      if (url.searchParams.has(key)) url.searchParams.set(key, "****");
    }
    if (url.username || url.password) {
      url.username = "";
      url.password = "";
    }
    return url.toString();
  } catch {
    return mask(value);
  }
}

function escapeLark(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\*/g, "\\*").replace(/`/g, "\\`");
}

function escapeDingtalkMarkdown(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\*/g, "\\*").replace(/_/g, "\\_");
}

function redactUrl(value: string): string {
  try {
    const url = new URL(value);
    if (url.searchParams.has("key")) url.searchParams.set("key", "****");
    if (url.username || url.password) {
      url.username = "";
      url.password = "";
    }
    return url.toString();
  } catch {
    return mask(value);
  }
}

function mask(value: string): string {
  if (value.length <= 4) return "****";
  return `****${value.slice(-4)}`;
}

function truncate(value: string, maxChars: number): string {
  const chars = [...value];
  if (chars.length <= maxChars) return value;
  return `${chars.slice(0, maxChars).join("")}…`;
}

function boundedText(value: string, maxChars: number): string {
  const chars = [...value];
  if (chars.length <= maxChars) return value;
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}
