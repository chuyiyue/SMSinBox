import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Regression guard for the 2026-12-10 plugin-page flicker: closing the plugin
// drawer (or toggling enable) used to run a full loadPlugins() ->
// renderPlugins() -> replaceChildren(), so every open/close flashed the whole
// grid and refetched every summary, and the async summaries then resized the
// cards after first paint. The fix refreshes only the affected card in place
// and reserves summary space up front. These assertions pin the wiring so a
// future edit cannot silently reintroduce the full repaint on close.
describe("plugin page flicker fix", () => {
  const src = readFileSync(join(process.cwd(), "public", "plugins.js"), "utf8");
  const css = readFileSync(join(process.cwd(), "public", "css", "pages.css"), "utf8");

  it("drawer onClose refreshes only the affected card, not the whole list", () => {
    expect(src).not.toContain("onClose: () => void loadPlugins()");
    expect(src).toContain("onClose: () => void refreshPluginCard(plugin.id)");
  });

  it("enable toggle refreshes the card in place instead of a full reload", () => {
    expect(src).toContain("await refreshPluginCard(id)");
    // loadPlugins must survive only as the definition plus the initial page
    // load in start() — never as a side effect of drawer close / enable.
    const occurrences = src.match(/loadPlugins/g) ?? [];
    expect(occurrences).toHaveLength(2);
  });

  it("refreshPluginCard repaints the card in place and only falls back to a full render when the list shape changed", () => {
    expect(src).toContain(".plugin-card[data-plugin-id=");
    expect(src).toContain("paintPhase(card.querySelector(");
    expect(src).toContain("void loadPluginSummary(fresh, summary)");
    expect(src).toMatch(/if \(!card \|\| !fresh \|\| !sameShape\) \{\s*renderPlugins\(\);/);
  });

  it("summary cards reserve one line up front so async summaries cannot resize the card", () => {
    expect(src).toContain('summary.classList.add("has-summary")');
    expect(css).toContain(".plugin-card-summary.has-summary");
  });

  it("phase badge painting is shared between initial render and in-place refresh", () => {
    expect(src).toContain("function paintPhase(badge, plugin)");
    expect(src).toMatch(/const badge = el\("span", "badge plugin-phase"\);\s*paintPhase\(badge, plugin\);/);
  });
});
