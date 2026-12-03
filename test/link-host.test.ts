import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { linkDestinationHost, linkifySegments } from "../public/link-host.js";

describe("SMS link destination host", () => {
  it("uses the parsed hostname, including userinfo and punycode cases", () => {
    expect(linkDestinationHost("https://example.com/a")).toBe("example.com");
    expect(linkDestinationHost("https://paypal.com.evil.example/login")).toBe("paypal.com.evil.example");
    expect(linkDestinationHost("https://user:pass@evil.example/x")).toBe("evil.example");
    expect(linkDestinationHost("https://evil.com@paypal.com/")).toBe("paypal.com");
    expect(linkDestinationHost("https://example.com:8443/a")).toBe("example.com");
    expect(linkDestinationHost("http://[::1]/x")).toBe("[::1]");
    expect(linkDestinationHost("https://例子.测试/path")).toBe("xn--fsqu00a.xn--0zwm56d");
    expect(linkDestinationHost("https://xn--e1awd7f.com/")).toBe("xn--e1awd7f.com");
    expect(linkDestinationHost("not a url")).toBe("");
    expect(linkDestinationHost("ftp://example.com/file")).toBe("");
  });

  it("keeps the raw URL as the link and annotates the destination host", () => {
    expect(linkifySegments("no link here")).toEqual([{ type: "text", text: "no link here" }]);
    expect(linkifySegments("see https://example.com/a.")).toEqual([
      { type: "text", text: "see " },
      { type: "link", href: "https://example.com/a", host: "example.com" },
      { type: "text", text: "." },
    ]);
    expect(linkifySegments("go https://user:pass@evil.example/phish, now")).toEqual([
      { type: "text", text: "go " },
      { type: "link", href: "https://user:pass@evil.example/phish", host: "evil.example" },
      { type: "text", text: "," },
      { type: "text", text: " now" },
    ]);
    const two = linkifySegments("https://a.example/x and https://b.example/y");
    expect(two.filter((segment) => segment.type === "link")).toEqual([
      { type: "link", href: "https://a.example/x", host: "a.example" },
      { type: "link", href: "https://b.example/y", host: "b.example" },
    ]);
  });

  it("wires the host into the title and a visible note without changing the link", () => {
    const common = readFileSync("public/common.js", "utf8");
    expect(common).toContain('import { linkifySegments } from "./link-host.js"');
    expect(common).toContain("link.textContent = segment.href");
    expect(common).toContain('link.rel = "noopener noreferrer"');
    expect(common).toContain('link.target = "_blank"');
    expect(common).toContain("link.title = segment.host");
    expect(common).toContain('note.className = "link-host"');
    expect(common).toContain("note.textContent = host");
    const css = readFileSync("public/css/pages.css", "utf8");
    expect(css).toContain(".link-host");
  });
});
