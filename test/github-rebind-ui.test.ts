import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MESSAGES } from "../public/i18n.js";

describe("GitHub rebind control", () => {
  it("confirms the current password, then starts a bind that can replace the account", () => {
    const html = readFileSync("public/users.html", "utf8");
    const js = readFileSync("public/users.js", "utf8");
    expect(html).toContain('id="github-rebind"');
    expect(html).toContain('data-i18n="users.githubRebind"');
    expect(html).toContain(">换绑</button>");
    expect(js).toContain('querySelector("#github-rebind")');
    expect(js).toContain("githubRebind.hidden = !login");
    expect(js).toContain("githubBind.hidden = Boolean(login)");

    const fn = js.slice(js.indexOf("async function rebindGithub"), js.indexOf("async function unbindGithub"));
    expect(fn).toContain('"/api/v1/auth/github/rebind"');
    expect(fn).toContain("current_password");
    expect(fn).toContain("allowUnauthorized: true");
    expect(fn).toContain('location.assign("/api/v1/auth/github/start?intent=bind")');
    expect(fn.indexOf('"/api/v1/auth/github/rebind"')).toBeLessThan(
      fn.indexOf('location.assign("/api/v1/auth/github/start?intent=bind")'),
    );
    expect(js).not.toContain("window.confirm");
  });

  it("has bilingual copy with no trailing period", () => {
    const keys = [
      "users.githubRebind",
      "users.githubRebindFailed",
      "users.githubRebindText",
      "users.githubRebindTitle",
    ];
    expect(MESSAGES["zh-CN"]["users.githubRebind"]).toBe("换绑");
    expect(MESSAGES.en["users.githubRebind"]).toBe("Switch account");
    for (const key of keys) {
      expect(MESSAGES["zh-CN"][key].endsWith("。"), key).toBe(false);
      expect(MESSAGES.en[key].endsWith("."), key).toBe(false);
      expect(MESSAGES["zh-CN"][key].length, key).toBeGreaterThan(0);
      expect(MESSAGES.en[key].length, key).toBeGreaterThan(0);
    }
  });
});
