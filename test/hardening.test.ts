import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("transport hardening and AI disclosure", () => {
  it("sends HSTS from the static asset headers", () => {
    const headers = readFileSync("public/_headers", "utf8");
    expect(headers).toMatch(/Strict-Transport-Security:\s*max-age=31536000;\s*includeSubDomains/);
    expect(headers).not.toMatch(/preload/);
  });

  it("does not publish a workers.dev origin", () => {
    const config = readFileSync("wrangler.jsonc", "utf8");
    expect(config).toMatch(/"workers_dev":\s*false/);
  });

  it("says message text is sent to Workers AI for translation and code recognition", () => {
    const readme = readFileSync("README.md", "utf8");
    expect(readme).toContain("短信内容会发送到 Workers AI 做翻译与验证码识别");
  });
});
