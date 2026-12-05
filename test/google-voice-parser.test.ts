import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { htmlToText, parseEmail, MimeError, MAX_EMAIL_BYTES } from "../src/sources/email/mime";
import { parseVoiceEmail } from "../src/sources/google-voice/parser";

function fixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(`test/fixtures/google-voice/${name}`));
}

describe("MIME parser (redacted fixtures, not real Voice samples)", () => {
  it("parses a plain-text message and reads headers", () => {
    const email = parseEmail(fixture("plain.eml"));
    expect(email.subject).toBe("New text message from +14155550100");
    expect(email.messageId).toBe("<sample-plain-1@mail.gmail.com>");
    expect(email.text).toContain("Your verification code is 482913");
  });

  it("prefers the text/plain part of multipart/alternative and decodes UTF-8 + quoted-printable", () => {
    const email = parseEmail(fixture("multipart-zh.eml"));
    expect(email.text).toContain("您的验证码是 135791");
    expect(email.text).not.toContain("<p>");
    expect(email.partCount).toBeGreaterThanOrEqual(2);
  });

  it("flattens HTML to text without script/style", () => {
    expect(htmlToText("<style>p{}</style><p>Hello <b>there</b></p><script>x()</script>"))
      .toBe("Hello there");
  });

  it("rejects an oversized message before parsing", () => {
    const big = new Uint8Array(MAX_EMAIL_BYTES + 1);
    expect(() => parseEmail(big)).toThrow(MimeError);
  });

  it("accepts an empty body without throwing", () => {
    const email = parseEmail(new TextEncoder().encode("Subject: hi\r\n\r\n"));
    expect(email.subject).toBe("hi");
    expect(email.text).toBe("");
  });
});

describe("Google Voice parser (provisional rules, unverified against real samples)", () => {
  it("extracts sender and body from a plain Voice SMS", () => {
    const email = parseEmail(fixture("plain.eml"));
    const result = parseVoiceEmail({ subject: email.subject, text: email.text, fromHeader: email.from, now: 0 });
    expect(result.kind).toBe("sms");
    if (result.kind !== "sms") return;
    expect(result.sms.from).toBe("+14155550100");
    expect(result.sms.body).toContain("482913");
  });

  it("parses the Chinese multipart body", () => {
    const email = parseEmail(fixture("multipart-zh.eml"));
    const result = parseVoiceEmail({ subject: email.subject, text: email.text, fromHeader: email.from, now: 0 });
    expect(result.kind).toBe("sms");
    if (result.kind !== "sms") return;
    expect(result.sms.from).toBe("+8613800000000");
    expect(result.sms.body).toContain("135791");
  });

  it("flags MMS as unsupported, never as a text SMS", () => {
    const email = parseEmail(fixture("mms.eml"));
    expect(parseVoiceEmail({ subject: email.subject, text: email.text, fromHeader: email.from, now: 0 }).kind)
      .toBe("mms_unsupported");
  });

  it("flags voicemail as unsupported", () => {
    const email = parseEmail(fixture("voicemail.eml"));
    expect(parseVoiceEmail({ subject: email.subject, text: email.text, fromHeader: email.from, now: 0 }).kind)
      .toBe("voicemail_unsupported");
  });

  it("refuses quoted history instead of guessing the current message", () => {
    const result = parseVoiceEmail({
      subject: "New text message from +14155550100",
      text: "New text message from +14155550100:\n\nhi\n\nOn Mon, Jun 1, 2026 someone wrote:\nold",
      fromHeader: "",
      now: 0,
    });
    expect(result.kind).toBe("unrecognized");
  });

  it("returns unrecognized for an empty body", () => {
    expect(parseVoiceEmail({ subject: "", text: "", fromHeader: "", now: 0 }).kind).toBe("unrecognized");
  });
});
