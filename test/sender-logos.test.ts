import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  flagCountryForNumber,
  isNumericSenderId,
  senderInitials,
  senderLogoSlug,
  senderTone,
} from "../public/inbox-avatars.js";

const BRAND_SENDERS: Array<[string, string]> = [
  ["VodafoneUK", "vodafone"],
  ["SKRILL", "skrill"],
  ["Vodafone", "vodafone"],
  ["Experian", "experian"],
  ["iFASTGB", "ifast"],
  ["RoamingInfo", "roaminginfo"],
  ["GLOBE", "globe"],
  ["Chase", "chase"],
  ["bunq", "bunq"],
  ["Yonder", "yonder"],
  ["WorldRemit", "worldremit"],
  ["VOXI", "voxi"],
  ["Telegram", "telegram"],
  ["NALA", "nala"],
  ["GoTyme Bank", "gotyme"],
  ["CreditKarma", "creditkarma"],
  ["CSCORE", "clearscore"],
];

const NUMBER_SENDERS: Array<[string, string | null]> = [
  ["10010", "chinaunicom"],
  ["40209", null],
  ["10655888", null],
  ["49503", null],
  ["1065547701", null],
  ["+15106915127", null],
  ["106948812627331", null],
  ["106941260074578", null],
  ["10692670110234", null],
  ["10655166", null],
  ["+886912345678", null],
  ["+442922541951", null],
  ["+442922541823", null],
  ["+441280485044", null],
  ["urn:biz:example", null],
];

describe("sender logo matching", () => {
  it("covers every brand sender in the inbox inventory", () => {
    for (const [from, slug] of BRAND_SENDERS) {
      expect(senderLogoSlug(from), from).toBe(slug);
    }
  });

  it("identifies 10010 as China Unicom and leaves other numbers to fallback", () => {
    expect(senderLogoSlug("10010")).toBe("chinaunicom");
    for (const [from, slug] of NUMBER_SENDERS) {
      expect(senderLogoSlug(from), from).toBe(slug);
    }
  });

  it("normalizes case, punctuation and brand aliases", () => {
    expect(senderLogoSlug("vodafoneuk")).toBe("vodafone");
    expect(senderLogoSlug("Vodafone UK")).toBe("vodafone");
    expect(senderLogoSlug("cscore")).toBe("clearscore");
    expect(senderLogoSlug("CSCORE")).toBe("clearscore");
    expect(senderLogoSlug("GoTyme-Bank")).toBe("gotyme");
    expect(senderLogoSlug("iFAST GB")).toBe("ifast");
    expect(senderLogoSlug("   ")).toBeNull();
    expect(senderLogoSlug("")).toBeNull();
    expect(senderLogoSlug(null)).toBeNull();
  });

  it("ships a self-contained local logo for every matched brand", () => {
    const avatars = readFileSync("public/inbox-avatars.js", "utf8");
    const tableStart = avatars.indexOf("SENDER_LOGOS");
    const table = avatars.slice(tableStart, avatars.indexOf("];", tableStart));
    const slugs = [...table.matchAll(/\["([a-z0-9]+)", \[/g)].map((match) => match[1]);
    expect(new Set(slugs).size).toBe(slugs.length);
    const pngSlugs = new Set(["gotyme", "ifast", "nala", "skrill", "voxi", "yonder"]);
    for (const slug of slugs) {
      const ext = pngSlugs.has(slug) ? "png" : "svg";
      const path = `public/logos/${slug}.${ext}`;
      expect(existsSync(path), path).toBe(true);
      const asset = readFileSync(path);
      if (ext === "svg") {
        const svg = asset.toString("utf8");
        expect(svg, path).toMatch(/^<svg[\s\S]*<\/svg>\s*$/);
        expect(svg, path).toContain('xmlns="http://www.w3.org/2000/svg"');
        const markup = svg.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, "");
        expect(markup, path).not.toMatch(/https?:\/\//i);
        expect(svg, path).not.toContain("<image");
      } else {
        expect(asset.subarray(0, 8).toString("hex"), path).toBe("89504e470d0a1a0a");
      }
    }
    for (const slug of ["chinaunicom", "experian", "roaminginfo", "globe", "bunq", "worldremit", "creditkarma", "clearscore"]) {
      expect(existsSync(`public/logos/${slug}.svg`), slug).toBe(true);
    }
    for (const slug of pngSlugs) {
      expect(existsSync(`public/logos/${slug}.png`), slug).toBe(true);
      expect(existsSync(`public/logos/${slug}.svg`), `${slug}.svg removed`).toBe(false);
    }
  });

  it("lazy-loads sender logos with fixed square dimensions to avoid layout shift", () => {
    const avatars = readFileSync("public/inbox-avatars.js", "utf8");
    expect(avatars).toContain('img.loading = "lazy"');
    expect(avatars).toContain('img.decoding = "async"');
    expect(avatars).toContain("img.width = 22");
    expect(avatars).toContain("img.height = 22");
    const components = readFileSync("public/css/components.css", "utf8");
    expect(components).toMatch(/\.avatar\s*\{[^}]*aspect-ratio:\s*1 \/ 1/);
    const pages = readFileSync("public/css/pages.css", "utf8");
    expect(pages).toMatch(/\.avatar \.avatar-logo\s*\{[^}]*aspect-ratio:\s*1 \/ 1/);
  });
});

describe("unknown sender fallback", () => {
  it("routes unresolved numeric, gateway and urn senders to the generic SMS icon", () => {
    for (const from of ["40209", "10655888", "49503", "1065547701", "106948812627331", "106941260074578", "10692670110234", "10655166", "urn:biz:example"]) {
      expect(isNumericSenderId(from), from).toBe(true);
      expect(senderLogoSlug(from), from).toBeNull();
    }
    expect(isNumericSenderId("Acme")).toBe(false);
    expect(isNumericSenderId("")).toBe(false);
    expect(isNumericSenderId(null)).toBe(false);
  });

  it("keeps country flags for international numbers", () => {
    expect(flagCountryForNumber("+15106915127")).toBe("us");
    expect(flagCountryForNumber("+886912345678")).toBe("tw");
    expect(flagCountryForNumber("+442922541951")).toBe("gb");
    expect(flagCountryForNumber("+441280485044")).toBe("gb");
    expect(flagCountryForNumber("10655888")).toBeNull();
  });

  it("derives initials and a stable tone for unknown alphanumeric senders", () => {
    expect(senderInitials("Acme")).toBe("AC");
    expect(senderInitials("Acme Alerts")).toBe("AA");
    expect(senderInitials("  ")).toBe("");
    expect(senderTone("Acme")).toBe(senderTone("Acme"));
    expect(senderTone("Acme")).toBeGreaterThanOrEqual(1);
    expect(senderTone("Acme")).toBeLessThanOrEqual(6);
  });

  it("uses the shared avatar component in the inbox detail drawer", () => {
    const detail = readFileSync("public/inbox-detail.js", "utf8");
    expect(detail).toContain('import { avatarNode } from "./inbox-avatars.js";');
    expect(detail).toContain("avatarNode(message, state.devices || [])");
    const icons = readFileSync("public/icons.svg", "utf8");
    expect(icons).toContain('id="icon-sender-generic"');
    const avatars = readFileSync("public/inbox-avatars.js", "utf8");
    expect(avatars).toContain("/icons.svg#icon-sender-generic");
    const css = readFileSync("public/css/pages.css", "utf8");
    expect(css).toContain(".avatar .avatar-sender-icon");
    expect(css).toContain(".avatar.avatar-initials");
  });
});
