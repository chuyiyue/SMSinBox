// Google Voice email → SMS parser.
//
// IMPORTANT: no real forwarded Voice samples were available while writing this
// (see REPORT-GV.md). The rules below are built from the documented Voice email
// shape plus hand-made redacted fixtures under test/fixtures/google-voice. They
// have NOT been validated against real mail from Roye's account. Treat every
// pattern here as provisional until real samples confirm it.

export type VoiceMessageKind =
  | "sms"
  | "mms_unsupported"
  | "voicemail_unsupported"
  | "unrecognized";

export interface VoiceSms {
  from: string;
  body: string;
  receivedAt: number | null;
}

export type VoiceParseResult =
  | { kind: "sms"; sms: VoiceSms }
  | { kind: "mms_unsupported" }
  | { kind: "voicemail_unsupported" }
  | { kind: "unrecognized"; reason: string };

// Subject hints. Google Voice uses a localized subject; both the English and
// Chinese variants are covered, but this list is provisional.
const MMS_HINTS = [/\bmms\b/i, /\bmultimedia message\b/i, /\b彩信\b/];
const VOICEMAIL_HINTS = [/\bvoicemail\b/i, /\bvoice message\b/i, /\b语音留言\b/, /\b语音邮件\b/];

// Header blocks that frequently prefix the quoted SMS body ("New text message
// from +1...:\n\n..."). They are stripped so only the message text remains.
const FROM_LINE = /^(?:new (?:text )?message from|new sms from|text message from|来自|收到.*短信)\s*[:：]?\s*(.+)$/im;

// The quoted "On <date> ... wrote:" separator marks forwarded history; if it
// appears with a different number we refuse rather than guess where the current
// SMS ends.
const QUOTE_SEPARATOR = /^(?:On .+wrote:|-----original message-----|发自我的|在 .+写道[:：]?$)/im;

export function parseVoiceEmail(input: {
  subject: string;
  text: string;
  fromHeader: string;
  now: number;
}): VoiceParseResult {
  const subject = input.subject.trim();
  const text = normalizeText(input.text);

  if (VOICEMAIL_HINTS.some((pattern) => pattern.test(subject))) return { kind: "voicemail_unsupported" };
  if (MMS_HINTS.some((pattern) => pattern.test(subject))) return { kind: "mms_unsupported" };

  if (text.length === 0) return { kind: "unrecognized", reason: "empty_body" };

  const { sender, body } = extractSender(text);
  if (!sender) return { kind: "unrecognized", reason: "no_sender" };
  if (!body) return { kind: "unrecognized", reason: "empty_body" };

  // Refuse when the body still carries quoted history we cannot cleanly cut:
  // attaching another conversation's text as one SMS would be wrong.
  if (QUOTE_SEPARATOR.test(body)) return { kind: "unrecognized", reason: "quoted_history" };

  return { kind: "sms", sms: { from: sender, body, receivedAt: null } };
}

function extractSender(text: string): { sender: string | null; body: string } {
  const explicit = FROM_LINE.exec(text);
  if (explicit?.[1]) {
    const sender = normalizePhone(explicit[1]);
    if (sender) {
      const after = text.slice((explicit.index ?? 0) + explicit[0].length);
      return { sender, body: stripLeadingSeparators(after) };
    }
  }
  // Fallback: a single leading phone-number line.
  const lines = text.split("\n");
  const first = lines[0]?.trim() ?? "";
  const sender = normalizePhone(first);
  if (sender && /\d/.test(first) && first.length <= 40) {
    return { sender, body: stripLeadingSeparators(lines.slice(1).join("\n")) };
  }
  return { sender: null, body: text };
}

function normalizePhone(value: string): string | null {
  const cleaned = value
    .replace(/^["'<]|["'>]$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  // A phone number may be international (+44...), local, or an alphanumeric
  // short code. Keep it readable but bounded; do not invent digits.
  const candidate = cleaned.replace(/[.,;:]+$/, "");
  if (candidate.length === 0 || candidate.length > 40) return null;
  const hasDigit = /\d/.test(candidate);
  const plausible = /^\+?[\d()\-.\s]{4,}$/.test(candidate) || /^[A-Za-z0-9 .+\-]{2,40}$/.test(candidate);
  if (!hasDigit || !plausible) return null;
  return candidate;
}

function stripLeadingSeparators(text: string): string {
  return text.replace(/^\s*[:\-–—]?\s*\n/, "").replace(/^\s+/, "").trim();
}

function normalizeText(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\u00a0/g, " ").replace(/[ \t]+\n/g, "\n").trim();
}
