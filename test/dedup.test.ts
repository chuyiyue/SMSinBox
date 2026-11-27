import { describe, expect, it } from "vitest";
import { dedupHashV2, deriveDedupKey, importDedupKey } from "../src/dedup";
import { dedupBucket, dedupHash, normalizeContent } from "../src/dedup";

const BASE = {
  deviceId: "device-1",
  from: "10086",
  content: "验证码 123456",
  receivedAt: 1_700_000_040_000,
};

describe("dedup", () => {
  it("normalizes whitespace before hashing", () => {
    expect(normalizeContent("  验证码\u3000 123456 \n")).toBe("验证码 123456");
    expect(normalizeContent("a\tb\n\nc")).toBe("a b c");
  });

  it("is stable for the same device, sender, content, and minute", async () => {
    const first = await dedupHash(BASE);
    const spaced = await dedupHash({ ...BASE, content: "  验证码\t123456\n" });
    const laterInMinute = await dedupHash({ ...BASE, receivedAt: BASE.receivedAt + 59_999 });
    expect(spaced).toBe(first);
    expect(laterInMinute).toBe(first);
    expect(dedupBucket(BASE.receivedAt)).toBe(dedupBucket(BASE.receivedAt + 59_999));
  });

  it("changes when the device, sender, content, or minute changes", async () => {
    const first = await dedupHash(BASE);
    expect(await dedupHash({ ...BASE, deviceId: "device-2" })).not.toBe(first);
    expect(await dedupHash({ ...BASE, from: "10010" })).not.toBe(first);
    expect(await dedupHash({ ...BASE, content: "验证码 654321" })).not.toBe(first);
    expect(await dedupHash({ ...BASE, receivedAt: BASE.receivedAt + 60_000 })).not.toBe(first);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("keyed fingerprint", () => {
  it("is deterministic, normalizes content, and changes under a different key", async () => {
    const key = await importDedupKey(new Uint8Array(32).fill(16));
    const otherKey = await importDedupKey(new Uint8Array(32).fill(17));
    const input = { deviceId: "device", from: "sender", content: "one　 two", receivedAt: 123_000 };
    const hash = await dedupHashV2(key, input);
    expect(await dedupHashV2(key, { ...input, content: " one\n two " })).toBe(hash);
    expect(await dedupHashV2(otherKey, input)).not.toBe(hash);
    const derived = await deriveDedupKey(new Uint8Array(32).fill(16));
    expect(await dedupHashV2(derived, input)).not.toBe(hash);
  });

  it("keeps sender delimiters from changing field boundaries", async () => {
    const key = await importDedupKey(new Uint8Array(32).fill(18));
    const input = { deviceId: "a", from: "b\nc", content: "test", receivedAt: 123_000 };
    const shifted = { ...input, deviceId: "a\nb", from: "c" };
    expect(await dedupHash(input)).toBe(await dedupHash(shifted));
    expect(await dedupHashV2(key, input)).not.toBe(await dedupHashV2(key, shifted));
  });
});
