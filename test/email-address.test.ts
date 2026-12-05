import { describe, expect, it } from "vitest";
import {
  composeAddress,
  normalizeDomain,
  RANDOM_LOCAL_LENGTH,
  randomLocalPart,
  validateCustomLocalPart,
} from "../src/email-address";

describe("random address generation", () => {
  it("uses a gv- prefix and at least 128 bits of entropy (26 base32 chars)", () => {
    const local = randomLocalPart();
    expect(local.startsWith("gv-")).toBe(true);
    const body = local.slice(3);
    expect(body).toHaveLength(RANDOM_LOCAL_LENGTH);
    expect(body).toMatch(/^[a-z2-7]+$/);
    // 26 base32 chars = 130 bits, above the 128-bit floor.
    expect(body.length * 5).toBeGreaterThanOrEqual(128);
  });

  it("generates distinct values across many draws", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i += 1) seen.add(randomLocalPart());
    expect(seen.size).toBe(2000);
  });
});

describe("custom address validation", () => {
  it("accepts valid local parts and lowercases them", () => {
    expect(validateCustomLocalPart("My-Box_01")).toEqual({ ok: true, value: "my-box_01" });
    expect(validateCustomLocalPart("a.b.c")).toEqual({ ok: true, value: "a.b.c" });
  });

  it("rejects empty, too long, and bad characters", () => {
    expect(validateCustomLocalPart("")).toMatchObject({ ok: false, error: "empty" });
    expect(validateCustomLocalPart("a".repeat(65))).toMatchObject({ ok: false, error: "too_long" });
    expect(validateCustomLocalPart("bad space")).toMatchObject({ ok: false, error: "bad_chars" });
    expect(validateCustomLocalPart("plus+alias")).toMatchObject({ ok: false, error: "bad_chars" });
  });

  it("rejects leading/trailing/adjacent dots and reserved prefixes", () => {
    expect(validateCustomLocalPart(".lead")).toMatchObject({ ok: false, error: "leading_dot" });
    expect(validateCustomLocalPart("trail.")).toMatchObject({ ok: false, error: "trailing_dot" });
    expect(validateCustomLocalPart("a..b")).toMatchObject({ ok: false, error: "adjacent_dots" });
    expect(validateCustomLocalPart("admin")).toMatchObject({ ok: false, error: "reserved" });
    expect(validateCustomLocalPart("postmaster-1")).toMatchObject({ ok: false, error: "reserved" });
  });
});

describe("domain normalization", () => {
  it("lowercases and trims a trailing dot", () => {
    expect(normalizeDomain("Mail.Example.COM.")).toEqual({ ok: true, value: "mail.example.com" });
  });

  it("rejects invalid hosts", () => {
    expect(normalizeDomain("localhost")).toMatchObject({ ok: false });
    expect(normalizeDomain("bad domain.com")).toMatchObject({ ok: false });
    expect(normalizeDomain("-bad.com")).toMatchObject({ ok: false });
    expect(normalizeDomain("a..com")).toMatchObject({ ok: false });
  });

  it("accepts punycode and multi-label domains", () => {
    expect(normalizeDomain("xn--fiqs8s.example")).toEqual({ ok: true, value: "xn--fiqs8s.example" });
    expect(normalizeDomain("inbox.example.test")).toEqual({ ok: true, value: "inbox.example.test" });
  });
});

describe("composeAddress", () => {
  it("joins local and domain in lowercase", () => {
    expect(composeAddress("GV-ABC", "Example.COM")).toBe("gv-abc@example.com");
  });
});
