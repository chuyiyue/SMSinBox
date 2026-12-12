import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MESSAGES } from "../public/i18n.js";

// The inbox live indicator is an explicit state machine (0.2.46): one
// LIVE_MODES table maps each mode to its label key and status class, and
// every call site passes only the mode. These pins keep the table and the
// call sites in sync.
describe("inbox live-mode state machine", () => {
  const inbox = readFileSync("public/inbox.js", "utf8");

  const table = inbox.match(/const LIVE_MODES = \{([\s\S]*?)\n\};/);
  expect(table, "LIVE_MODES table").toBeTruthy();
  const modes = [...(table?.[1].matchAll(/(\w+): \{ labelKey: "([^"]+)", className: "([^"]*)" \}/g) ?? [])]
    .map((m) => ({ mode: m[1], labelKey: m[2], className: m[3] }))
    .sort((a, b) => a.mode.localeCompare(b.mode));

  it("declares exactly the five live modes with their labels and classes", () => {
    expect(modes).toEqual([
      { mode: "connecting", labelKey: "inbox.liveConnecting", className: "" },
      { mode: "danger", labelKey: "inbox.liveInterrupted", className: "is-danger" },
      { mode: "ok", labelKey: "inbox.liveOk", className: "is-ok" },
      { mode: "paused", labelKey: "inbox.livePaused", className: "is-paused" },
      { mode: "warn", labelKey: "inbox.liveReconnecting", className: "is-warn" },
    ]);
  });

  it("has a label key for every mode in both locales", () => {
    for (const { labelKey } of modes) {
      expect(MESSAGES["zh-CN"][labelKey], labelKey).toBeTruthy();
      expect(MESSAGES.en[labelKey], labelKey).toBeTruthy();
    }
  });

  it("transitions with a single mode argument at every call site", () => {
    expect(inbox).not.toContain("liveLabel");
    expect(inbox).toMatch(/function setLive\(mode\) \{/);
    const calls = [...inbox.matchAll(/(?<![\w.])setLive\((?!mode\))([^)]*)\)/g)].map((m) => m[1]);
    expect(calls.length).toBeGreaterThanOrEqual(8);
    for (const arg of calls) {
      if (arg === "state.liveMode") continue;
      const mode = arg.match(/^"(\w+)"$/)?.[1];
      expect(mode, `call setLive(${arg})`).toBeTruthy();
      expect(modes.some((entry) => entry.mode === mode), `unknown mode ${mode}`).toBe(true);
    }
  });
});
