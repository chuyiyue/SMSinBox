import { describe, expect, it } from "vitest";
import { classify, parseVoiceBody, quotedHistoryIndex } from "../src/plugins/google-voice/parser";
import { parseAuthenticationResults, verifySource, headerBlockOf, domainOf } from "../src/plugins/google-voice/auth";
import { parseMime, primaryTextPart, stripHtml } from "../src/plugins/google-voice/mime";
import { decodeHtmlEntities, extractConfirmationCode, extractConfirmationLink, isGoogleConfirmationLink } from "../src/plugins/google-voice/confirmations";
import { decodeQuotedPrintable } from "../src/plugins/core/email-limits";
import {
  normalizeDomain,
  randomLocalPart,
  validateCustomLocalPart,
  validateAddressName,
  isAutoLocalPart,
} from "../src/plugins/google-voice/address-book";
import { configuredMaxRawBytes, DEFAULT_MAX_RAW_BYTES } from "../src/plugins/google-voice/email";
import {
  CONCEPTS,
  dictionaryExpansionsFor,
  evaluateFilter,
  matchesKeyword,
  normalizeForMatch,
  sanitizeExpansionTerms,
  BROAD_TERMS,
} from "../src/plugins/google-voice/filter";
import { parseKeywordTexts } from "../src/plugins/google-voice/keywords";

const AUTH_OK = "Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass header.from=gmail.com";
const AUTH_BAD = "Authentication-Results: mx.cloudflare.net; spf=pass; dkim=fail; dmarc=fail header.from=gmail.com";
const AUTH_FORGED = "Authentication-Results: attacker.example; dmarc=pass header.from=gmail.com";

function mime(body: string, headerLines: string[] = []): string {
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

  it("treats a failed DMARC as uncertain, not as proof of forgery", () => {
    const raw = mime(PLAIN_BODY).replace(AUTH_OK, AUTH_BAD);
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

  it("treats an untrusted authenticated domain as uncertain", () => {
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

  it("recognises Gmail forwarding confirmations in Chinese and other languages", () => {
    // Chinese (the 2026-12-09 incident shape) with the fragment-style link.
    const zh = mime("您的确认码是 458297。请打开以下链接确认转发：https://mail.google.com/mail/u/0/#settings/fwdandpop")
      .replace("Subject: SMS from +15550100000", "Subject: Gmail 转发确认 - 接收来自我的邮件");
    expect(classifyRaw(zh).kind).toBe("gmail_confirmation");
    // Chinese subject alone, without a link in the body.
    const zhSubjectOnly = mime("请确认转发设置")
      .replace("Subject: SMS from +15550100000", "Subject: Gmail 转发验证 - 接收来自我的邮件");
    expect(classifyRaw(zhSubjectOnly).kind).toBe("gmail_confirmation");
    // Japanese, French, Spanish, German, Russian and Portuguese subjects.
    const ja = mime("Hello")
      .replace("Subject: SMS from +15550100000", "Subject: Gmail 転送の確認");
    expect(classifyRaw(ja).kind).toBe("gmail_confirmation");
    const fr = mime("Hello")
      .replace("Subject: SMS from +15550100000", "Subject: Confirmation de transfert Gmail");
    expect(classifyRaw(fr).kind).toBe("gmail_confirmation");
    const es = mime("Hello")
      .replace("Subject: SMS from +15550100000", "Subject: Confirmación de reenvío de Gmail");
    expect(classifyRaw(es).kind).toBe("gmail_confirmation");
    const de = mime("Hello")
      .replace("Subject: SMS from +15550100000", "Subject: Bestätigung der Weiterleitung");
    expect(classifyRaw(de).kind).toBe("gmail_confirmation");
    const ru = mime("Hello")
      .replace("Subject: SMS from +15550100000", "Subject: Подтверждение переадресации Gmail");
    expect(classifyRaw(ru).kind).toBe("gmail_confirmation");
    const pt = mime("Hello")
      .replace("Subject: SMS from +15550100000", "Subject: Confirmação de encaminhamento do Gmail");
    expect(classifyRaw(pt).kind).toBe("gmail_confirmation");
  });

  it("does not mistake an ordinary Voice SMS for a confirmation", () => {
    const ordinary = mime("Google Voice\r\nFrom: +1 555 010 0000\r\nTo: +1 555 010 1111\r\n\r\nCheck https://mail.google.com/mail/u/0/#inbox when you can\r\n");
    expect(classifyRaw(ordinary).kind).toBe("voice_sms");
  });

  it("accepts fragment-style Gmail confirmation links and refuses lookalikes", () => {
    expect(isGoogleConfirmationLink("https://mail.google.com/mail/u/0/#settings/fwdandpop")).toBe(true);
    expect(isGoogleConfirmationLink("https://mail.google.com/mail/u/0/mail-forward?verify=abc123")).toBe(true);
    expect(isGoogleConfirmationLink("https://mail.google.com/mail/u/0/#inbox")).toBe(false);
    expect(isGoogleConfirmationLink("https://evil.example/mail/u/0/#settings/fwdandpop")).toBe(false);
    expect(isGoogleConfirmationLink("http://mail.google.com/mail/u/0/mail-forward")).toBe(false);
  });

  it("accepts the real vf- verify-forward links on both Google hosts and never the uf- cancel form (2026-12-10)", () => {
    expect(isGoogleConfirmationLink("https://mail-settings.google.com/mail/vf-ABCdef123456ghiJ")).toBe(true);
    expect(isGoogleConfirmationLink("https://mail.google.com/mail/vf-XYZ789tokenHere")).toBe(true);
    // The cancel (unforward) shape is never a confirmation link.
    expect(isGoogleConfirmationLink("https://mail-settings.google.com/mail/uf-ABCdef123456ghiJ")).toBe(false);
    expect(isGoogleConfirmationLink("https://mail.google.com/mail/uf-XYZ789tokenHere")).toBe(false);
    // Other hosts, plain http and empty tokens stay refused.
    expect(isGoogleConfirmationLink("https://evil.example/mail/vf-ABCdef123456ghiJ")).toBe(false);
    expect(isGoogleConfirmationLink("https://mail-settings.google.com/mail/vf-")).toBe(false);
    expect(isGoogleConfirmationLink("http://mail-settings.google.com/mail/vf-ABCdef123456ghiJ")).toBe(false);
    // mail-settings.google.com only carries the vf- form, not the legacy /mail/u/ shapes.
    expect(isGoogleConfirmationLink("https://mail-settings.google.com/mail/u/0/#settings/fwdandpop")).toBe(false);
  });

  it("extracts vf- confirmation links from a real-format body", () => {
    const text = "Gmail 转发确认\r\n\r\nsmsinbox@1791147.xyz\r\n\r\n确认转发：https://mail-settings.google.com/mail/vf-ABCdef123456ghiJ\r\n取消：https://mail-settings.google.com/mail/uf-ABCdef123456ghiJ\r\n";
    expect(extractConfirmationLink(text, null)).toBe("https://mail-settings.google.com/mail/vf-ABCdef123456ghiJ");
    const htmlText = "Your confirmation code is 458297.";
    const html = '<a href="https://mail.google.com/mail/vf-XYZ789tokenHere">confirm</a> <a href="https://mail.google.com/mail/uf-XYZ789tokenHere">cancel</a>';
    expect(extractConfirmationLink(htmlText, html)).toBe("https://mail.google.com/mail/vf-XYZ789tokenHere");
    // The uf- cancel link alone must never surface as a confirmation link.
    expect(extractConfirmationLink(htmlText, '<a href="https://mail-settings.google.com/mail/uf-ABCdef123456ghiJ">cancel</a>')).toBeNull();
  });

  it("does not take domain digits from an email address as the confirmation code (2026-12-10)", () => {
    // The production fake code: the address smsinbox@1791147.xyz leaked its
    // domain digits through the old \b(\d{6,9})\b match.
    expect(extractConfirmationCode("Gmail 转发确认\r\n\r\nsmsinbox@1791147.xyz\r\n\r\nhttps://mail-settings.google.com/mail/vf-ABCdef123456ghiJ")).toBeNull();
    expect(extractConfirmationCode("转发到 test.1791147.xyz 后 48 小时内有效")).toBeNull();
    // A real code still comes through, including in sentence-final position.
    expect(extractConfirmationCode("您的确认码是 458297。")).toBe("458297");
    expect(extractConfirmationCode("Hello,\r\n\r\nYour confirmation code is 458297.\r\n")).toBe("458297");
    // No code at all -> null, never a fabricated one.
    expect(extractConfirmationCode("Hello, please confirm your forwarding address.")).toBeNull();
  });

  it("decodes the HTML entities that appear inside an href", () => {
    expect(decodeHtmlEntities("https://mail.google.com/mail/u/0/?a=1&amp;b=2")).toBe("https://mail.google.com/mail/u/0/?a=1&b=2");
    expect(decodeHtmlEntities("https://x.test/&#63;a&#61;1&#x26;b&#x3D;2")).toBe("https://x.test/?a=1&b=2");
    expect(decodeHtmlEntities("&lt;&gt;&quot;&apos;&nbsp;")).toBe("<>\"' ");
    expect(decodeHtmlEntities("&unknown; &amp")).toBe("&unknown; &amp");
  });

  it("extracts the confirmation link from plain text exactly as before", () => {
    const text = "您的确认码是 458297。链接：https://mail.google.com/mail/u/0/#settings/fwdandpop";
    expect(extractConfirmationLink(text, null)).toBe("https://mail.google.com/mail/u/0/#settings/fwdandpop");
    expect(extractConfirmationLink(text, "<p>no link here</p>")).toBe("https://mail.google.com/mail/u/0/#settings/fwdandpop");
  });

  it("extracts the confirmation link from the HTML part when the text has none (2026-12-10 bug)", () => {
    const text = "Hello, your confirmation code is 458297.";
    const html = '<html><body><p>Click <a href="https://mail.google.com/mail/u/0/mail-forward?verify=abc123&amp;token=xyz#settings/fwdandpop">here</a> to confirm</p></body></html>';
    expect(extractConfirmationLink(text, html)).toBe("https://mail.google.com/mail/u/0/mail-forward?verify=abc123&token=xyz#settings/fwdandpop");
    // Fragment-style link in an href, entities decoded.
    const htmlFragment = '<a href="https://mail.google.com/mail/u/1/#settings/fwdandpop">confirm</a>';
    expect(extractConfirmationLink(text, htmlFragment)).toBe("https://mail.google.com/mail/u/1/#settings/fwdandpop");
  });

  it("still refuses non-Google links found only in HTML and returns null when nothing validates", () => {
    const text = "Your code is 458297.";
    const evil = '<a href="https://evil.example/mail/u/0/#settings/fwdandpop">confirm</a>';
    expect(extractConfirmationLink(text, evil)).toBeNull();
    const inboxOnly = '<a href="https://mail.google.com/mail/u/0/#inbox">inbox</a>';
    expect(extractConfirmationLink(text, inboxOnly)).toBeNull();
    expect(extractConfirmationLink(text, null)).toBeNull();
    expect(extractConfirmationLink(text, "<p>nothing</p>")).toBeNull();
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

describe("address rules (v5 §2.1/§2.2)", () => {
  it("generates the deployed auto shape: gv + 8 base32 chars, no symbols", () => {
    const value = randomLocalPart();
    expect(value).toMatch(/^gv[a-z2-7]{8}$/);
    expect(isAutoLocalPart(value)).toBe(true);
    expect(isAutoLocalPart("gvab2cd3")).toBe(false);
    expect(isAutoLocalPart("gv-ab2cd3e")).toBe(false);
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

  it("treats an optional display name as free text", () => {
    expect(validateAddressName(undefined)).toBeNull();
    expect(validateAddressName("  ")).toBeNull();
    expect(validateAddressName("主力号")).toBe("主力号");
    expect(() => validateAddressName("x".repeat(65))).toThrow();
  });

  it("normalizes domains and rejects malformed ones", () => {
    expect(normalizeDomain(" GV.Example.TEST ")).toBe("gv.example.test");
    expect(normalizeDomain("Bücher.Example")).toBe("xn--bcher-kva.example");
    expect(() => normalizeDomain("no-dot")).toThrow();
    expect(() => normalizeDomain("bad domain.test")).toThrow();
    expect(() => normalizeDomain("https://sms.example.com")).toThrow();
    expect(() => normalizeDomain("")).toThrow();
  });
});

describe("size cap from the GV_MAX_RAW_BYTES var", () => {
  it("defaults to 256 KiB when the var is unset or unusable", () => {
    expect(DEFAULT_MAX_RAW_BYTES).toBe(256 * 1024);
    expect(configuredMaxRawBytes({} as Env)).toBe(256 * 1024);
    expect(configuredMaxRawBytes({ GV_MAX_RAW_BYTES: "" } as unknown as Env)).toBe(256 * 1024);
    expect(configuredMaxRawBytes({ GV_MAX_RAW_BYTES: "big" } as unknown as Env)).toBe(256 * 1024);
  });

  it("falls back to 256 KiB outside the schema bounds instead of clamping", () => {
    expect(configuredMaxRawBytes({ GV_MAX_RAW_BYTES: String(1 * 1024) } as unknown as Env)).toBe(256 * 1024);
    expect(configuredMaxRawBytes({ GV_MAX_RAW_BYTES: String(1024 * 1024) } as unknown as Env)).toBe(256 * 1024);
  });

  it("honors an in-range var and ignores legacy panel config in plugin_config", () => {
    expect(configuredMaxRawBytes({ GV_MAX_RAW_BYTES: String(64 * 1024) } as unknown as Env)).toBe(64 * 1024);
    expect(configuredMaxRawBytes({ GV_MAX_RAW_BYTES: String(512 * 1024) } as unknown as Env)).toBe(512 * 1024);
    expect(configuredMaxRawBytes({ GV_MAX_RAW_BYTES: String(16 * 1024) } as unknown as Env)).toBe(16 * 1024);
  });
});

describe("filter normalization (v5 §5.1)", () => {
  it("NFKC-folds, case-folds and collapses whitespace", () => {
    expect(normalizeForMatch("  Ｙｏｕｒ　ＣＯＤＥ  ")).toBe("your code");
    expect(normalizeForMatch("Ｖｅｒｉｆｉｃａｔｉｏｎ\u00a0code")).toBe("verification code");
  });

  it("keeps word boundaries for Latin keywords so code never matches postcode", () => {
    const text = normalizeForMatch("Your postcode is 12345");
    expect(matchesKeyword(text, "code")).toBe(false);
    expect(matchesKeyword(text, "postcode")).toBe(true);
    expect(matchesKeyword(normalizeForMatch("Your code is 458297"), "code")).toBe(true);
    expect(matchesKeyword(normalizeForMatch("codex and codec"), "code")).toBe(false);
  });

  it("matches CJK keywords as phrases without boundaries", () => {
    expect(matchesKeyword(normalizeForMatch("您的验证码是 458297"), "验证码")).toBe(true);
    expect(matchesKeyword(normalizeForMatch("ログインコード"), "ログイン")).toBe(true);
    expect(matchesKeyword(normalizeForMatch("没有相关内容"), "验证码")).toBe(false);
  });

  it("never treats user input as a regular expression", () => {
    const tricky = "a.c*";
    const text = normalizeForMatch("xaycz other");
    expect(matchesKeyword(text, normalizeForMatch(tricky))).toBe(false);
    expect(matchesKeyword(normalizeForMatch("a.c* literal"), normalizeForMatch(tricky))).toBe(true);
  });
});

describe("concept dictionary (v5 §5.1)", () => {
  it("expands a concept keyword into its multilingual terms", () => {
    const terms = dictionaryExpansionsFor(normalizeForMatch("验证码"));
    expect(terms).toContain("verification code");
    expect(terms).toContain("one-time password");
    expect(terms).toContain("otp");
    expect(terms).toContain("code de vérification");
    expect(terms).toContain("認証コード");
    expect(terms).toContain("인증 코드");
    expect(terms.map(normalizeForMatch)).not.toContain(normalizeForMatch("验证码"));
  });

  it("expands login and security alerts in several languages", () => {
    expect(dictionaryExpansionsFor(normalizeForMatch("登录"))).toContain("sign in");
    expect(dictionaryExpansionsFor(normalizeForMatch("login"))).toContain("ログイン");
    expect(dictionaryExpansionsFor(normalizeForMatch("安全提醒"))).toContain("security alert");
    expect(dictionaryExpansionsFor(normalizeForMatch("安全提醒"))).toContain("alerte de sécurité");
  });

  it("adds nothing for brand names, order numbers or unknown words", () => {
    expect(dictionaryExpansionsFor(normalizeForMatch("amazon"))).toEqual([]);
    expect(dictionaryExpansionsFor(normalizeForMatch("order 12345"))).toEqual([]);
    expect(dictionaryExpansionsFor(normalizeForMatch("meeting"))).toEqual([]);
  });

  it("never auto-adds broad words to any concept", () => {
    for (const concept of CONCEPTS) {
      for (const term of concept.terms) {
        expect(BROAD_TERMS.has(normalizeForMatch(term))).toBe(false);
      }
    }
  });

  it("sanitizes AI output: dedupes, caps at 20, drops broad and oversized terms", () => {
    const raw = ["OTP", "otp", "code", "password", "x".repeat(200), 42, "  one-time passcode  ", "認証コード"];
    const cleaned = sanitizeExpansionTerms(raw, "验证码");
    expect(cleaned).toContain("otp");
    expect(cleaned).toContain("one-time passcode");
    expect(cleaned).toContain("認証コード");
    expect(cleaned.filter((term) => term === "otp")).toHaveLength(1);
    expect(cleaned).not.toContain("code");
    expect(cleaned).not.toContain("password");
    expect(cleaned.length).toBeLessThanOrEqual(20);
  });
});

describe("rule evaluation (v5 §4)", () => {
  const keywords = [{ text: "验证码", normalized: "验证码" }, { text: "login", normalized: "login" }];
  const expansions = [{ keywordNormalized: "验证码", normalized: "verification code" }];

  it("is deterministic and mode handling lives in the store layer", () => {
    // matchSmsKeywords answers mode "all" with matched before consulting the
    // list; the pure evaluator only ever sees allowlist work.
    const result = evaluateFilter(normalizeForMatch("hello world"), keywords, [], true);
    expect(result.matched).toBe(false);
  });

  it("allowlist stores on a literal hit (OR logic)", () => {
    expect(evaluateFilter(normalizeForMatch("please LOGIN now"), keywords, [], false))
      .toMatchObject({ matched: true, keyword: "login" });
  });

  it("smart matching adds dictionary/AI expansions when enabled", () => {
    const body = normalizeForMatch("Your verification code is 458297");
    expect(evaluateFilter(body, keywords, expansions, false).matched).toBe(false);
    expect(evaluateFilter(body, keywords, expansions, true))
      .toMatchObject({ matched: true, keyword: "验证码", term: "verification code" });
  });

  it("keeps an unmatched ordinary body out of the inbox", () => {
    expect(evaluateFilter(normalizeForMatch("lunch at noon?"), keywords, expansions, true).matched).toBe(false);
  });
});

describe("keyword list parsing (v5 §4/§5.1)", () => {
  it("trims, dedupes after normalization and enforces limits", () => {
    expect(parseKeywordTexts([" 验证码 ", "ＬＯＧＩＮ", "login", ""])).toEqual(["验证码", "ＬＯＧＩＮ"]);
    expect(() => parseKeywordTexts(["x".repeat(129)])).toThrow();
    expect(() => parseKeywordTexts(Array.from({ length: 101 }, (_, i) => `k${i}`))).toThrow();
    expect(parseKeywordTexts(Array.from({ length: 100 }, (_, i) => `k${i}`))).toHaveLength(100);
  });
});
