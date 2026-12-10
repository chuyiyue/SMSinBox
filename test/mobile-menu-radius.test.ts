import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Regression guard for the 2026-12-10 mobile floating-panel radius fix.
// Reproduced with headless Chromium at a 390px mobile viewport against
// `wrangler dev`: every openMenu()/mountSelect() ".menu" kept its 10px
// radius, the .ui-drawer-panel is full-bleed on mobile, and the modal
// bottom sheet keeps its intentional square bottom — the one floating
// surface that visibly lost its corners was the mobile nav drawer
// (.sidebar at width min(84vw, 320px), exposed right edge, radius 0).
// These assertions pin the CSS rules so the radius cannot silently
// disappear again on mobile.
describe("mobile floating-panel radius", () => {
  const tokens = readFileSync(join(process.cwd(), "public", "css", "tokens.css"), "utf8");
  const components = readFileSync(join(process.cwd(), "public", "css", "components.css"), "utf8");
  const shell = readFileSync(join(process.cwd(), "public", "css", "shell.css"), "utf8");
  const pages = readFileSync(join(process.cwd(), "public", "css", "pages.css"), "utf8");
  const base = readFileSync(join(process.cwd(), "public", "css", "base.css"), "utf8");

  it("keeps the radius tokens that floating panels rely on", () => {
    expect(tokens).toMatch(/--r-md:\s*10px;/);
    expect(tokens).toMatch(/--r-lg:\s*12px;/);
  });

  it("keeps the shared .menu base rule rounded", () => {
    const menuRule = components.match(/\.menu\s*\{[^}]*\}/);
    expect(menuRule, ".menu rule").toBeTruthy();
    expect(menuRule![0]).toContain("border-radius: var(--r-md)");
    expect(menuRule![0]).toContain("position: fixed");
  });

  it("never zeroes a radius on .menu in any stylesheet", () => {
    for (const css of [tokens, components, shell, pages, base]) {
      for (const rule of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
        const selector = rule[1];
        const body = rule[2];
        if (/\.menu\b/.test(selector) && /border-radius:\s*0/.test(body)) {
          throw new Error(`radius zeroed on menu selector: ${selector.trim()}`);
        }
      }
    }
    // The only sanctioned radius reset in the whole CSS layer is the
    // message-list skeleton shimmer.
    const resets = [...[tokens, components, shell, pages, base].join("\n").matchAll(/border-radius:\s*0\s*;/g)];
    expect(resets).toHaveLength(1);
    expect(pages).toContain(".message-list .skeleton { border-radius: 0;");
  });

  it("rounds the exposed right edge of the floating mobile nav drawer", () => {
    const mobileBlock = shell.match(/@media \(max-width: 639px\) \{[\s\S]*?\n\}/);
    expect(mobileBlock, "mobile shell media query").toBeTruthy();
    const sidebar = mobileBlock![0].match(/\.sidebar \{[^}]*\}/);
    expect(sidebar, ".sidebar rule inside the mobile media query").toBeTruthy();
    expect(sidebar![0]).toContain("width: min(84vw, 320px)");
    expect(sidebar![0]).toContain("border-radius: 0 var(--r-lg) var(--r-lg) 0");
  });

  it("keeps the desktop sidebar square (mobile-only radius)", () => {
    const desktopSidebar = shell.match(/^\.sidebar \{[^}]*\}/m);
    expect(desktopSidebar, "base .sidebar rule").toBeTruthy();
    expect(desktopSidebar![0]).not.toContain("border-radius");
  });

  it("keeps the modal bottom sheet: rounded top, intentional square bottom on mobile", () => {
    expect(components).toContain(".modal-card { border-radius: var(--r-lg) var(--r-lg) 0 0;");
  });

  it("keeps the shared drawer full-bleed on mobile (flush edges need no radius)", () => {
    const drawerMobile = components.match(/@media \(max-width: 639px\) \{[\s\S]*?\.ui-drawer-panel \{[^}]*\}/);
    expect(drawerMobile, "mobile drawer rule").toBeTruthy();
    expect(drawerMobile![0]).toContain("width: 100%");
  });
});
