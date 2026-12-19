import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Regression guard for the 0.2.45 plugin-grid layout (Roye's screenshot,
// 2026-12-12): the 已构建插件 cards stacked full width, one plugin per row.
// They now show two per row on wide screens and stay one column on phones —
// presentation only. These assertions pin the grid shape so a future edit
// cannot silently drop back to the tall single column, lose the equal-height
// behaviour of a row, or let the empty state sit in one grid column.
describe("plugin grid is two-up on wide screens", () => {
  const pages = readFileSync(join(process.cwd(), "public", "css", "pages.css"), "utf8");

  const rule = (selector: string) => {
    const match = pages.match(new RegExp(`(^|\\n)${selector.replace(".", "\\.")}\\s*\\{([^}]*)\\}`));
    expect(match, `${selector} rule`).toBeTruthy();
    return match![2];
  };

  it("keeps one column as the base layout", () => {
    const grid = rule(".plugin-grid");
    expect(grid).toContain("display: grid");
    expect(grid).toContain("grid-template-columns: minmax(0, 1fr)");
    // Cards stretch to the row so row-mates share one height.
    expect(grid).toContain("align-items: stretch");
  });

  it("gaps the cards like the other card grids on the site", () => {
    expect(rule(".plugin-grid")).toContain("gap: var(--space-3)");
  });

  it("switches to two equal columns on wide screens", () => {
    const block = pages.match(/@media \(min-width: 1024px\) \{\s*\.plugin-grid \{([^}]*)\}/);
    expect(block, "wide-screen plugin-grid media query").toBeTruthy();
    expect(block![1]).toContain("grid-template-columns: repeat(2, minmax(0, 1fr))");
  });

  it("stretches the card and pins its action row to the bottom edge", () => {
    const card = rule(".plugin-card");
    expect(card).toContain("display: flex");
    expect(card).toContain("flex-direction: column");
    expect(card).toContain("min-width: 0");
    const foot = rule(".plugin-card-foot");
    expect(foot).toContain("margin-top: auto");
    // The minimum 12px breathing room survives the auto margin.
    expect(foot).toContain("padding-top: var(--space-3)");
  });

  it("lets the empty state span the whole grid", () => {
    expect(pages).toContain(".plugin-grid > .empty { grid-column: 1 / -1; }");
  });
});
