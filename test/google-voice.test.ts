import { describe, expect, it } from "vitest";
import { classify, parseVoiceBody, quotedHistoryIndex } from "../src/plugins/google-voice/parser";
import { parseAuthenticationResults, verifySource, headerBlockOf, domainOf } from "../src/plugins/google-voice/auth";
import { parseMime, primaryTextPart, stripHtml } from "../src/plugins/google-voice/mime";
import { decodeQuotedPrintable } from "../src/plugins/core/email-limits";
import { normalizeDomain, randomLocalPart, validateCustomLocalPart } from "../src/plugins/google-voice/address-book";
import { configuredMaxRawBytes, DEFAULT_MAX_RAW_BYTES } from "../src/plugins/google-voice/email";
import { validateTransition } from "../src/plugins/google-voice/accounts";

const AUTH_OK = "Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass header.from=gmail.com";
const AUTH_BAD = "Authentication-Results: mx.cloudflare.net; spf=pass; dkim=fail; dmarc=fail header.from=gmail.com";
const AUTH_FORGED = "Authentication-Results: attacker.example; dmarc=pass header.from=gmail.com";

function mime(body: string, headerLines: string[] = []): string {
  // Header lines only; the single blank line before the body is explicit, so a
  // stray empty entry can never terminate the header block early.
  const headers = [
    "From: Google Voice <voice-noreply@google.com>",
    "To: gv-x@example.test",
    "Subject: SMS from +15550100000",
    "Message-ID: <fixture-1@mail.example>",
    AUTH_OK,
    ...headerLines,
    "Content-Type: text/plain; charset=utf-8",
  ];
  return `${headers.join("\r\n")}\r\n\r\n${body}`;
}

const PLAIN_BODY = "Google Voice\r\nFrom: +1 555 010 0000\r\nTo: +1 555 010 1111\r\n\r\nYour code is 458297\r\n";

describe("source authentication (first Authentication-Results only)", () => {
  it("accepts a Cloudflare, DMARC-passing Gmail forward", () => {
    const verdict = verifySource(headerBlockOf(new TextEncoder().encode(mime(PLAIN_BODY))), "forwarder@gmail.com");
    expect(verdict.ok).toBe(true);
  });

  it("treats a failed DMARC as uncertain, not as proof of forgery (v4 §10)", () => {
    const raw = mime(PLAIN_BODY).replace(AUTH_OK, AUTH_BAD);
    // A Gmail forward can break the original message's authentication; that
    // must quarantine for admin review instead of a flat reject.
    expect(verifySource(headerBlockOf(new TextEncoder().encode(raw)), "forwarder@gmail.com"))
      .toMatchObject({ ok: false, reason: "auth_uncertain" });
  });

  it("accepts the original Voice notification sender domain on a DMARC pass", () => {
    const raw = mime(PLAIN_BODY).replace("header.from=gmail.com", "header.from=txt.voice.google.com");
    expect(verifySource(headerBlockOf(new TextEncoder().encode(raw)), "forwarder@gmail.com")).toMatchObject({ ok: true });
  });

  it("rejects a forged authserv-id and a missing field", () => {
    const forged = mime(PLAIN_BODY).replace(AUTH_OK, AUTH_FORGED);
    expect(verifySource(headerBlockOf(new TextEncoder().encode(forged)), "a@gmail.com"))
      .toMatchObject({ ok: false, reason: "not_cloudflare_mx" });
    const none = mime(PLAIN_BODY).replace(`${AUTH_OK}\r\n`, "");
    expect(verifySource(headerBlockOf(new TextEncoder().encode(none)), "a@gmail.com"))
      .toMatchObject({ ok: false, reason: "auth_unavailable" });
  });

  it("treats an untrusted authenticated domain as uncertain (v4 §10)", () => {
    const raw = mime(PLAIN_BODY).replace("header.from=gmail.com", "header.from=evil.example");
    expect(verifySource(headerBlockOf(new TextEncoder().encode(raw)), "a@evil.example"))
      .toMatchObject({ ok: false, reason: "auth_uncertain" });
  });

  it("parses method results and the aligned header.from", () => {
    expect(parseAuthenticationResults("Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass header.from=gmail.com"))
      .toEqual({ authservId: "mx.cloudflare.net", spf: "pass", dkim: "pass", dmarc: "pass", headerFromDomain: "gmail.com" });
    expect(domainOf("a@b.example")).toBe("b.example");
    expect(domainOf("nope")).toBeNull();
  });
});

describe("classification", () => {
  function classifyRaw(raw: string) {
    const parsed = parseMime(new TextEncoder().encode(raw));
    const body = primaryTextPart(parsed.parts);
    return classify({
      sender: parsed.headers.get("from") ?? "",
      subject: parsed.headers.get("subject") ?? "",
      text: body?.text ?? "",
      headers: parsed.headers,
    });
  }

  it("recognises a real Voice SMS and extracts the body", () => {
    const result = classifyRaw(mime(PLAIN_BODY));
    expect(result.kind).toBe("voice_sms");
    if (result.kind === "voice_sms") {
      expect(result.sms.from).toContain("555");
      expect(result.sms.content).toContain("458297");
    }
  });

  it("classifies a Gmail forwarding confirmation separately", () => {
    const raw = mime(
      "Hello,\n\nGmail forwarding confirmation https://mail.google.com/mail/u/0/#settings/fwdandpop\n",
    ).replace("Subject: SMS from +15550100000", "Subject: Gmail Forwarding Confirmation - Receive Mail from me");
    expect(classifyRaw(raw).kind).toBe("gmail_confirmation");
  });

  it("rejects unrelated, MMS and voicemail messages", () => {
    // A non-Voice sender is unrelated no matter the body.
    const unrelated = mime("Your invoice is attached.")
      .replace("From: Google Voice <voice-noreply@google.com>", "From: billing@shop.example")
      .replace("Subject: SMS from +15550100000", "Subject: Your invoice");
    expect(classifyRaw(unrelated)).toMatchObject({ kind: "irrelevant" });
    const mms = mime("A picture message arrived.").replace(
      "Subject: SMS from +15550100000",
      "Subject: Picture message from +15550100000",
    );
    expect(classifyRaw(mms)).toMatchObject({ kind: "unsupported", reason: "mms" });
    const voicemail = mime("Hello, you have a voicemail.").replace(
      "Subject: SMS from +15550100000",
      "Subject: New voicemail from +15550100000",
    );
    expect(classifyRaw(voicemail)).toMatchObject({ kind: "unsupported", reason: "voicemail" });
  });

  it("drops quoted reply history from the body", () => {
    const body = "Google Voice\r\nFrom: +1 555 010 0000\r\n\r\nYour code is 458297\r\nOn Mon, Jan 1, 2026 at 10:00 AM Someone <x@y.com> wrote:\r\nold text";
    expect(quotedHistoryIndex(body)).toBeGreaterThan(0);
    const parsed = parseVoiceBody(body);
    expect(parsed?.content).toContain("458297");
    expect(parsed?.content).not.toContain("old text");
  });
});

describe("MIME parsing is bounded", () => {
  it("rejects deep multipart nesting", () => {
    const names = "abcdefghijkl".split("");
    const deep = ["Content-Type: multipart/mixed; boundary=a", ""];
    for (let index = 0; index < names.length; index += 1) {
      deep.push(`--${names[index]}`, `Content-Type: multipart/mixed; boundary=${names[index + 1] ?? "z"}`, "");
    }
    const raw = deep.join("\r\n");
    expect(() => parseMime(new TextEncoder().encode(raw))).toThrow();
  });

  it("strips HTML without executing anything", () => {
    const html = "<p>Your code <b>458297</b></p><script>alert(1)</script>";
    expect(stripHtml(html)).toContain("458297");
    expect(stripHtml(html)).not.toContain("alert");
    expect(stripHtml(html)).not.toContain("<");
  });

  it("decodes quoted-printable bodies", () => {
    expect(decodeQuotedPrintable("caf=C3=A9 =3D ok")).toContain("ok");
  });
});

describe("address rules", () => {
  it("generates >=128 bit random local parts", () => {
    const value = randomLocalPart();
    expect(value).toMatch(/^gv-[a-z2-7]{26}$/);
    expect(new Set(Array.from({ length: 64 }, () => randomLocalPart())).size).toBe(64);
  });

  it("validates custom local parts and rejects reserved/odd shapes", () => {
    expect(validateCustomLocalPart("my-phone_1")).toBe("my-phone_1");
    expect(() => validateCustomLocalPart(".lead")).toThrow();
    expect(() => validateCustomLocalPart("trail.")).toThrow();
    expect(() => validateCustomLocalPart("a..b")).toThrow();
    expect(() => validateCustomLocalPart("a+b")).toThrow();
    expect(() => validateCustomLocalPart("admin")).toThrow();
    expect(() => validateCustomLocalPart("ADMIN.x")).toThrow();
    expect(() => validateCustomLocalPart("UPPER")).not.toThrow();
  });

  it("normalizes domains and rejects malformed ones", () => {
    expect(normalizeDomain(" GV.Example.TEST ")).toBe("gv.example.test");
    expect(() => normalizeDomain("no-dot")).toThrow();
    expect(() => normalizeDomain("bad domain.test")).toThrow();
  });
});

describe("v4 §3 domain rules (IDNA, URL/path rejection)", () => {
  it("IDNA-normalizes unicode domains to punycode", () => {
    expect(normalizeDomain("Bücher.Example")).toBe("xn--bcher-kva.example");
    expect(normalizeDomain("  例え.テスト ")).toBe("xn--r8jz45g.xn--zckzah");
  });

  it("rejects URL, path and malformed input", () => {
    expect(() => normalizeDomain("https://sms.example.com")).toThrow();
    expect(() => normalizeDomain("sms.example.com/path")).toThrow();
    expect(() => normalizeDomain("a b.example")).toThrow();
    expect(() => normalizeDomain("")).toThrow();
  });
});

describe("v4 §10 configurable size cap", () => {
  it("defaults to 256 KiB and clamps configured values into the schema bounds", () => {
    expect(DEFAULT_MAX_RAW_BYTES).toBe(256 * 1024);
    expect(configuredMaxRawBytes({ values: {}, version: 0, updatedAt: 0 })).toBe(256 * 1024);
    expect(configuredMaxRawBytes({ values: { maxRawBytes: 1024 * 1024 }, version: 0, updatedAt: 0 })).toBe(512 * 1024);
    expect(configuredMaxRawBytes({ values: { maxRawBytes: 1 * 1024 }, version: 0, updatedAt: 0 })).toBe(16 * 1024);
    expect(configuredMaxRawBytes({ values: { maxRawBytes: "big" }, version: 0, updatedAt: 0 })).toBe(256 * 1024);
  });
});

describe("v4 §9 account state machine", () => {
  it("allows the wizard and lifecycle transitions and refuses the rest", () => {
    expect(validateTransition("draft", "setting_up")).toBe("setting_up");
    expect(validateTransition("setting_up", "active")).toBe("active");
    expect(validateTransition("active", "paused")).toBe("paused");
    expect(validateTransition("paused", "active")).toBe("active");
    expect(validateTransition("active", "archived")).toBe("archived");
    expect(() => validateTransition("draft", "active")).toThrow();
    expect(() => validateTransition("paused", "setting_up")).toThrow();
    expect(() => validateTransition("archived", "active")).toThrow();
  });
});
