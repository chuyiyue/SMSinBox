// Google Voice email classification + body parsing.
//
// The parser is sample-driven in spirit: the rules below mirror the public
// Google Voice notification format (sender `voice-noreply@google.com`, a header
// table with From/To, then the message body). It is deliberately strict and
// returns `unparsed` rather than guessing when the shape is unfamiliar, so the
// ingest path never stores a non-SMS business email as an SMS.
import { stripHtml } from "./mime";

// Accept both `voice-noreply@google.com` and a display-name form
// `Google Voice <voice-noreply@google.com>`.
export const GV_SENDER_RE = /(?:^|[<\s])(?:voice-noreply)@(?:google\.com|googlemail\.com)>?\s*$/i;

export type Classification =
  | { kind: "gmail_confirmation" }
  | { kind: "voice_sms"; sms: ParsedVoiceSms }
  | { kind: "irrelevant"; reason: string }
  | { kind: "unsupported"; reason: "mms" | "voicemail" }
  | { kind: "unparsed"; reason: string };

export interface ParsedVoiceSms {
  from: string;
  /** Body text without the header table / quoted history. */
  content: string;
  /** Best-effort sender time from the message body (ISO or epoch), if present. */
  sentAt: string | null;
  /** External id, if the mail exposes a stable one (message-id is transport). */
  externalId: string | null;
}

// Gmail forward confirmation subjects across the localisations Gmail sends:
// English ("Gmail Forwarding Confirmation"), Chinese (「Gmail 转发确认」/
// 「转发验证」), Japanese (「転送の確認」), French, Spanish, German, Russian
// and Portuguese. A Chinese confirmation used to fall through to the
// non-Voice reject and die with the content (2026-12-09 incident); it must
// be recognised before anything else runs.
const GMAIL_CONFIRM_RE = new RegExp(
  [
    "(?:gmail|google)\\s*(?:mail)?\\s*(?:forwarding|forward)\\b[^]*?(?:confirmation|verify|verification)",
    "confirm(?:ation)?\\s+(?:to\\s+)?forward",
    "(?:gmail|google)[^\\n]{0,24}转发(?:邮件)?(?:确认|验证|通知)",
    "(?:确认|验证)\\s*转发到",
    "(?:gmail|google)[^\\n]{0,24}転送[^\\n]{0,8}(?:確認|承認)",
    "confirmation\\s+de\\s+transfert",
    "confirmaci[oó]n\\s+de\\s+reenv[ií]o",
    "best[aä]tigung\\s+(?:der\\s+)?weiterleitung",
    "подтверждение\\s+переадресации",
    "confirma[çc][ãa]o\\s+de\\s+encaminhamento",
  ].join("|"),
  "i",
);
// Widened: modern Gmail confirmation links live under /mail/u/<n>/ with the
// target either in the path (mail-forward, settings) or in the fragment
// (#settings/fwdandpop). isGoogleConfirmationLink() still validates each
// candidate against the mail.google.com host before anything is surfaced.
const GMAIL_CONFIRM_LINK_RE = /https?:\/\/mail\.google\.com\/mail\/u\/\d+\/[^\s"'<>]*(?:mail[-_]?forward|settings|fwd)[^\s"'<>]*/i;

/**
 * Classify a message. `subject` and `text` are already decoded plain text.
 * `sender` is the decoded From header (NOT trusted for routing).
 */
export function classify(input: {
  sender: string;
  subject: string;
  text: string;
  headers: Map<string, string>;
}): Classification {
  const subject = input.subject.trim();
  const text = input.text.trim();
  const fromHeader = input.sender.trim();

  // Gmail forwarding confirmation: never a real SMS, never stored.
  if (GMAIL_CONFIRM_RE.test(subject) || GMAIL_CONFIRM_LINK_RE.test(text)) {
    return { kind: "gmail_confirmation" };
  }

  const looksVoice = GV_SENDER_RE.test(fromHeader) || /\bvoice\.google\.com\b/i.test(text) ||
    /\bgoogle voice\b/i.test(subject) || /^SMS from/i.test(subject);
  if (!looksVoice) return { kind: "irrelevant", reason: "not_voice" };

  // Explicitly unsupported message types: never mistaken for an SMS.
  if (/\b(?:picture message|MMS|multimedia message)\b/i.test(subject) || /\bMMS\b/.test(text.slice(0, 200))) {
    return { kind: "unsupported", reason: "mms" };
  }
  if (/\bvoicemail\b|\bvoice message\b|\btranscript(?:ion)?\b/i.test(subject)) {
    return { kind: "unsupported", reason: "voicemail" };
  }

  const parsed = parseVoiceBody(text);
  if (!parsed) return { kind: "unparsed", reason: "shape" };
  return { kind: "voice_sms", sms: parsed };
}

// The public Voice notification shape (English and common localisations):
//
//   Google Voice
//   From: +1 555 010 0000
//   To:   +1 555 010 1111
//   <body>
//   Sent from my iPhone / ... footer
//
// The header values are read only to fill display fields; device ownership is
// decided by the envelope recipient, never by these To/From header lines.
const FROM_RE = /^\s*(?:From|Von|De|От|発信元|发件人)\s*[:：]\s*(.+)$/im;
const TO_RE = /^\s*(?:To|An|À|Para|Кому|宛先|收件人)\s*[:：]\s*(.+)$/im;
const SENT_RE = /^\s*(?:Sent|Gesendet|Envoyé|Enviado|Отправлено|送信日時|发送时间)\s*[:：]\s*(.+)$/im;

export function parseVoiceBody(text: string): ParsedVoiceSms | null {
  const normalized = stripHtml(text).replace(/\r\n/g, "\n").trim();
  // Strip a leading "Google Voice" masthead.
  const withoutMasthead = normalized.replace(/^Google\s+Voice\s*\n+/i, "");

  const fromMatch = FROM_RE.exec(withoutMasthead);
  if (!fromMatch?.[1]) return null;
  const from = sanitizeNumber(fromMatch[1]);
  if (!from) return null;

  const toMatch = TO_RE.exec(withoutMasthead);
  void toMatch;
  const sentMatch = SENT_RE.exec(withoutMasthead);
  const sentAt = sentMatch?.[1] ? normalizeSentAt(sentMatch[1]) : null;

  // The body is everything after the header lines. Remove the header block,
  // footer boilerplate and quoted history; refuse if nothing reliable remains.
  let body = withoutMasthead
    .replace(FROM_RE, "")
    .replace(TO_RE, "")
    .replace(SENT_RE, "")
    .replace(/^(?:Google\s+Voice|New text message|SMS)\s*$/gim, "")
    .replace(/^-{2,}\s*$/gm, "")
    .replace(/^Sent from[^\n]*$/gim, "")
    .replace(/^You received this message because[^\n]*$/gim, "")
    .replace(/^Reply(?: STOP)? to[^\n]*$/gim, "")
    .trim();

  const quoteIndex = quotedHistoryIndex(body);
  if (quoteIndex >= 0) body = body.slice(0, quoteIndex).trim();

  if (body.length === 0) return null;
  // A body that is only a header table with no content is not an SMS.
  if (body.length > 8000) body = body.slice(0, 8000);

  return { from, content: body, sentAt, externalId: null };
}

function sanitizeNumber(raw: string): string | null {
  const value = raw.trim().replace(/\s+/g, " ");
  // Keep digits, leading +, spaces, hyphens, parens; reject obvious prose.
  if (!/^[+()\-\d\s.]{3,40}$/.test(value)) return null;
  if (!/\d{3,}/.test(value)) return null;
  return value;
}

function normalizeSentAt(raw: string): string | null {
  const value = raw.trim();
  const millis = Date.parse(value);
  return Number.isNaN(millis) ? null : new Date(millis).toISOString();
}

/** Index where quoted reply history begins (Gmail `On ... wrote:` etc.). */
export function quotedHistoryIndex(body: string): number {
  const patterns = [
    /^On .+wrote:\s*$/im,
    /^-{2,}\s*Original Message\s*-{2,}/im,
    /^From:\s.+\nSent:\s.+$/im,
    /^>{1,}/m,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(body);
    if (match && match.index > 0) return match.index;
  }
  return -1;
}
