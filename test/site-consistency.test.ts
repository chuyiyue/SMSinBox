import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { copyBytes } from "../src/auth";
import { errorText } from "../src/log";
import { MESSAGES } from "../public/i18n.js";

// A sentence that moved into the dictionary still has to be present there,
// and the page still has to reference that key.
function expectCopy(source: string, key: string, zh: string) {
  expect(MESSAGES["zh-CN"][key], key).toContain(zh);
  expect(MESSAGES.en[key], key).toBeTruthy();
  expect(source, key).toContain(key);
}

const pages = ["public/index.html", "public/devices.html", "public/notify.html", "public/api-mcp.html", "public/plugins.html", "public/users.html"];

function navHrefs(html: string): string[] {
  const nav = html.match(/<nav class="sidebar-nav"[\s\S]*?<\/nav>/)?.[0] ?? "";
  return [...nav.matchAll(/href="([^"]+)"/g)].map((match) => match[1] ?? "");
}

function registryHrefs(registry: string): string[] {
  return [...registry.matchAll(/href: "([^"]+)"/g)].map((match) => match[1] ?? "");
}

const PANEL_FILES = [
  "public/plugin-panels-shared.js",
  "public/plugin-config-panels.js",
  "public/plugin-config-panels-gv.js",
  "public/plugin-config-panels-sms.js",
];

// Dynamic t() families in the panels: every member must exist in both locales.
const PANEL_DYNAMIC_KEYS = [
  "gv.guide.step1", "gv.guide.step2", "gv.guide.step3", "gv.guide.noToken",
];

describe("plugin config panels (plugins page)", () => {
  const sources = PANEL_FILES.map((file) => readFileSync(file, "utf8"));

  it("keeps plugins.js wired to the panel registry and users.js free of it", () => {
    const plugins = readFileSync("public/plugins.js", "utf8");
    expect(plugins).toContain('from "./plugin-config-panels.js"');
    // Cards only summarize; the config form and the panel move into the
    // shared drawer body (0.2.28), never back under the card.
    expect(plugins).toContain("openDrawer({");
    expect(plugins).toContain("attachPluginPanel(plugin, body)");
    expect(plugins).not.toContain("attachPluginPanel(plugin, card)");
    const users = readFileSync("public/users.js", "utf8");
    expect(users).not.toContain('from "./plugin-config-panels.js"');
    expect(users).not.toContain("attachPluginPanel");
  });

  it("groups activation and account actions with the settings they control", () => {
    const plugins = readFileSync("public/plugins.js", "utf8");
    const [, , gv, sms] = sources;
    expect(plugins).toContain("titleGroup.append(heading, phaseBadge)");
    expect(plugins).toContain("actions.append(enable, close)");
    expect(gv).toContain('toolbar.append(el("h3", "plugin-group-title", t("gv.tab.addresses")), add)');
    // 0.2.61: the addresses tab keeps only the mailbox list; the domains and
    // the connect guide moved into the settings tab's setup block.
    expect(gv).toContain("panel.append(gvSetupBlock(reloadSettings))");
    expect(gv).toContain("actions.append(remove);\n  record.append(actions)");
    expect(sms).toContain("actions.append(remove);\n  record.append(actions, advanced)");
  });

  it("translates every panel string in both locales", () => {
    const keys = new Set<string>(PANEL_DYNAMIC_KEYS);
    for (const source of sources) {
      for (const match of source.matchAll(/(?<![a-zA-Z0-9_.])t\("([a-zA-Z0-9._]+)"/g)) {
        keys.add(match[1] ?? "");
      }
    }
    expect(keys.size).toBeGreaterThan(100);
    for (const key of keys) {
      expect(MESSAGES["zh-CN"][key], key).toBeTruthy();
      expect(MESSAGES.en[key], key).toBeTruthy();
    }
  });

  it("only speaks to plugin API routes and never invents an endpoint client-side", () => {
    for (const source of sources) {
      // Every absolute API path the panels build starts at /api/plugins/.
      for (const match of source.matchAll(/["'`]((?:\/api|\$\{.*\}\/api)[^"'`]*)["'`]/g)) {
        const path = (match[1] ?? "")
          .replace(/\$\{GV\}/g, "google-voice")
          .replace(/\$\{SA\}/g, "sms-activation")
          .replace(/\$\{[^}]*\}/g, "");
        if (!path.startsWith("/api/") && !path.includes("/api/")) continue;
        expect(path, path).toMatch(/^\/api\/plugins\/(google-voice|sms-activation)(\/|$)/);
      }
      // No provider-URL input: the provider host is fixed by the backend.
      expect(source).not.toContain('type: "url"');
    }
  });

  it("paints each GV page group through the callback mountTabs actually calls", () => {
    // mountTabs runs the view's own onShown on every show. A callback parked
    // on the returned nav object is never read, which left the settings tab
    // rendered as an empty panel while the strip still changed tabs.
    const [, , gv] = sources;
    const nav = readFileSync("public/plugin-nav.js", "utf8");
    expect(nav).toContain("view.onShown?.()");
    expect(gv).toContain('onShown: firstShow("addresses"');
    expect(gv).toContain('onShown: firstShow("settings"');
    expect(gv).not.toContain("nav.onShown");
  });

  it("precaches the panel modules and the plugins page script in the service worker", () => {
    const sw = readFileSync("public/sw.js", "utf8");
    for (const file of [...PANEL_FILES, "public/plugin-nav.js", "public/plugins.js"]) {
      expect(sw, file).toContain(`"${file.slice("public".length)}"`);
    }
    // The precache list changed, so the cache version must have moved too.
    expect(sw).toContain("smsinbox-shell-v7");
  });
});

// The Google Voice settings panel was flattened in 0.2.23 and regrouped in
// 0.2.44 (Roye's UI passes): one plugin, one flat card — the settings tab
// groups by task (intake & display switches, keyword allowlist) with rare
// surfaces inside a single default-collapsed advanced fold (the notify
// page's advanced-block pattern), the persistent summary strip and the
// per-control hint lines were deleted, and the two necessary long
// explanations sit behind the circle-alert icon. These assertions pin the
// simplified shape so a future edit cannot quietly re-grow the old layout,
// while every pre-simplification control stays reachable.
describe("google voice settings panel shape", () => {
  const gv = readFileSync("public/plugin-config-panels-gv.js", "utf8");

  it("keeps the entry route and the two tab keys", () => {
    expect(gv).toContain('const GV = "google-voice"');
    expect(gv).toContain('key: "addresses"');
    expect(gv).toContain('key: "settings"');
  });

  it("drops the persistent banner and the permanent hint lines", () => {
    expect(gv).not.toContain("plugin-summary");
    expect(gv).not.toContain('"/summary"');
    // Hint paragraphs deleted in 0.2.23 must not come back.
    for (const key of [
      "gv.settings.strictSourceHint",
      "gv.settings.smartHint",
      "gv.settings.keywordsHint",
      "gv.settings.filteredHint",
      "gv.diagnostics.hint",
    ]) {
      expect(gv, key).not.toContain(`t("${key}")`);
    }
  });

  it("folds the rare surfaces and keeps the long explanations behind the icon", () => {
    // Default-collapsed folds: the domains list (which 0.2.61 moved into the
    // settings tab's setup block) and the stored confirmation mail sit closed;
    // the connect guide and the settings tab's single advanced fold follow.
    const folds = [...gv.matchAll(/fold\("([a-zA-Z.]+)"/g)].map((match) => match[1]).sort();
    expect(folds).toEqual([
      "gv.domains.title",
      "gv.guide.confirmationMail",
      "gv.guide.title",
      "gv.settings.advanced",
    ]);
    // The four rare settings surfaces live as labeled subsections inside
    // the one advanced fold (0.2.44), never as separate folds.
    for (const key of [
      "gv.settings.expansions",
      "gv.settings.previewTitle",
      "gv.settings.filteredTitle",
      "gv.diagnostics.title",
    ]) {
      expect(gv).toContain(`advSection("${key}")`);
    }
    // The two necessary long explanations sit behind the circle-alert icon:
    // the mode hint rides on the section heading, the master-switch hint on
    // its field. Both still go through the shared helpers.
    expect(gv).toContain('settingsBlock("gv.settings.mode", "gv.settings.modeHint")');
    expect(gv).toContain('sec.append(heading(titleKey, hintKey))');
    expect(gv).toContain('hintTip("gv.settings.filterMasterHint")');
  });

  it("keeps every pre-simplification control reachable", () => {
    // One code path per control surface; folding moved controls, never
    // removed them: address CRUD, domains, forward confirmations, settings
    // PUT, keyword expansion terms, expansion regeneration, rule preview,
    // filtered/quarantined release and delete, diagnostics.
    for (const fragment of [
      "/addresses",
      "/domains",
      "/forward-confirmations",
      "/settings",
      "/keywords/",
      "/expand",
      "/filter/preview",
      "/filtered/messages/",
      "/filtered/quarantine/",
      "/diagnostics",
    ]) {
      expect(gv, fragment).toContain(fragment);
    }
    // The connect guide still auto-opens after an address is saved, so the
    // first-run flow is unchanged.
    expect(gv).toContain("data-gv-guide");
  });
});


describe("site consistency", () => {
  it("uses the same navigation and shell on every app page", () => {
    // The HTML shells carry no nav links: the boot renders them from the registry.
    const expected = ["/", "/devices.html", "/notify.html", "/plugins.html", "/api-mcp.html", "/users.html"];
    expect(registryHrefs(readFileSync("public/registry.js", "utf8"))).toEqual(expected);
    for (const file of pages) {
      const html = readFileSync(file, "utf8");
      expect(navHrefs(html)).toEqual([]);
      expect(html).toContain('class="app-layout"');
      expect(html).toContain('class="sidebar"');
      expect(html).toContain('src="/registry.js"');
      expect(html).toContain('src="/sidebar-boot.js"');
      expect(html).toContain('class="topbar"');
      // The message search box belongs to the inbox only; the other pages'
      // topbars do not carry it (Roye, 2026-11-04).
      if (file === "public/index.html") {
        expect(html).toContain('placeholder="搜索正文、号码或验证码"');
      } else {
        expect(html).not.toContain("topbar-search");
        expect(html).not.toContain('id="search-toggle"');
      }
    }
  });

  it("renders the sidebar from one shared definition, not per-page copies", () => {
    const boot = readFileSync("public/sidebar-boot.js", "utf8");
    expect(boot).toContain("SIDEBAR_CHROME");
    expect(boot).toContain("renderSidebarChrome()");
    // Sidebar wordmark: orange in glyph followed by SMS, so the brand name
    // does not repeat the "in" (logo-light stays on the 404 page).
    expect(boot).toContain('class="brand brand-wordmark"');
    expect(boot).toContain('src="/logo-dark.svg"');
    expect(boot).not.toContain('src="/logo-light.svg"');
    expect(boot).toContain('<span class="brand-name">SMS</span>');
    expect(boot).not.toContain('<span class="brand-name">inSMS</span>');
    expect(boot).toContain('id="sidebar-devices"');
    // The device section is a plain capped list now: no collapse toggle.
    expect(boot).not.toContain("sidebar-devices-toggle");
    // The boot IIFE must invoke initSidebarChrome() only after the
    // SIDEBAR_CHROME assignment has executed (var hoisting trap).
    expect(boot.indexOf("initSidebarChrome();")).toBeGreaterThan(boot.indexOf("var SIDEBAR_CHROME"));
    for (const file of pages) {
      const html = readFileSync(file, "utf8");
      // Pages carry only the empty aside shell; the chrome is boot-rendered.
      expect(html, file).not.toContain('class="brand"');
      expect(html, file).not.toContain("account-btn");
      expect(html, file).not.toContain("sidebar-devices-toggle");
    }
    // Controls inside the swapped .main are delegated from the document:
    // a direct binding dies with the node on the first in-app navigation,
    // which is what made the mobile menu button stop responding.
    const common = readFileSync("public/common.js", "utf8");
    expect(common).toContain('target.closest("#menu-toggle")');
    expect(common).toContain('target.closest("[data-theme-toggle]")');
    expect(common).not.toMatch(/toggle\?\.addEventListener\("click"/);
  });

  it("styles the signed-out pages the same way", () => {
    for (const file of ["public/login.html", "public/404.html"]) {
      const html = readFileSync(file, "utf8");
      expect(html).toContain('class="auth-body"');
      expect(html).toContain('class="auth-card"');
      // Login centers the two-color wordmark; 404 keeps the plain brand with
      // the theme-adapted logo mark. Both must carry the brand element.
      expect(html).toMatch(/class="brand(\s|")/);
    }
    const login = readFileSync("public/login.html", "utf8");
    expect(login).toContain('class="auth-title wordmark"');
    expect(login).toContain('<span class="wordmark-in">in</span><span class="wordmark-sms">SMS</span>');
    const notFound = readFileSync("public/404.html", "utf8");
    expect(notFound).toContain('src="/logo-light.svg"');
    expect(notFound).toContain('src="/logo-dark.svg"');
    expect(notFound).toContain('brand-name">inSMS</span>');
  });

  it("keeps tab and segment hovers off the black accent button hover", () => {
    // .tab/.segment bases are transparent (specificity 0,1,0) and lose to the
    // generic button:hover accent (0,1,1) unless they declare their own
    // hover background — that is what turned tabs black on hover.
    const components = readFileSync("public/css/components.css", "utf8");
    expect(components).toContain(".tab:hover { background: var(--surface-hover); color: var(--text); }");
    expect(components).toContain(".segment:hover { background: var(--surface-hover); color: var(--text); }");
  });

  it("keeps shared colors on tokens and failed loads out of the empty state", () => {
    const css = readFileSync("public/style.css", "utf8");
    // Status banner colors live in the theme tokens: light literals in the
    // light block, soft-token derivations in the dark blocks. style.css only
    // consumes them and must not redefine them.
    const tokens = readFileSync("public/css/tokens.css", "utf8");
    expect(tokens).toContain("--danger-bg: #fde8e4");
    expect(tokens).toContain("--ok-bg: #e7f5ef");
    expect(tokens).toContain("--warn-bg: #fff7e8");
    expect(tokens).toContain("--danger-bg: var(--danger-soft)");
    expect(tokens).toContain("--ok-bg: var(--success-soft)");
    expect(tokens).toContain("--warn-bg: var(--warning-soft)");
    expect(css).not.toContain("--danger-bg:");
    expect(css).not.toContain("--ok-bg:");
    expect(css).not.toContain("--warn-bg:");
    expect(css).toContain("background: var(--danger-bg)");
    expect(css).toContain("background: var(--warn-bg)");
    expect(css).toContain(".device, .record");
    const devices = readFileSync("public/devices.js", "utf8");
    const notify = readFileSync("public/notify.js", "utf8");
    const users = readFileSync("public/users.js", "utf8");
    const apimcp = readFileSync("public/api-mcp.js", "utf8");
    expect(devices).toContain("if (!result.response.ok)");
    expect(notify).toContain("if (!result.response.ok)");
    expect(users).toContain("if (!result.response.ok)");
    expect(apimcp).toContain("if (!result.response.ok)");
    expect(devices).toContain("flashLabel");
    // The inbox code chip / copy buttons live in inbox-detail.js (0.2.51 split).
    expect(readFileSync("public/inbox-detail.js", "utf8")).toContain("flashLabel");
    expectCopy(readFileSync("public/common.js", "utf8"), "devices.sidebarEmpty", "还没有设备");
    const shell = readFileSync("public/shell.js", "utf8");
    const store = readFileSync("public/device-store.js", "utf8");
    const common = readFileSync("public/common.js", "utf8");
    expect(shell).toContain("history.pushState");
    expect(shell).toContain('.app-layout > .main');
    expect(shell).not.toContain('querySelector("#sidebar")?.replaceWith');
    expect(shell).toContain("registerView");
    expect(store).toContain("noteDeviceSeen");
    expect(store).toContain("generation");
    expect(store).toContain("smsinbox.shell");
    expect(common).toContain("data-key");
    expect(common).toContain("insertBefore");
    expect(common).not.toContain("box.replaceChildren");
    expect(readFileSync("public/sidebar-boot.js", "utf8")).toContain("smsinbox.shell");
    expect(readFileSync("public/inbox.js", "utf8")).toContain("noteDeviceSeen");
    expect(readFileSync("public/devices.js", "utf8")).toContain("refreshDevices");
  });

  it("keeps the inbox filter bar, code chips and empty state on shared components", () => {
    const html = readFileSync("public/index.html", "utf8");
    const inbox = readFileSync("public/inbox.js", "utf8");
    const common = readFileSync("public/common.js", "utf8");
    const css = readFileSync("public/css/pages.css", "utf8");

    // The device and number controls live in one filter form; the search box
    // sits in the FilterBar beside the icon-only filter toggle and stays
    // bound to that form, so it remains visible when the form is sheeted.
    expect(html).toContain('class="filterbar"');
    expect(html).toMatch(/<form id="filters" class="filters"[\s\S]*id="device"[\s\S]*name="from"[\s\S]*<\/form>/);
    expect(inbox).toContain('name: "device_id"');
    expect(html).toMatch(/id="open-filters"[^>]*aria-label="筛选"[\s\S]*?icons\.svg#icon-filter[\s\S]*?name="q" form="filters"/);

    // First-run and filtered-empty views use the shared EmptyState helper.
    expect(inbox).toContain("emptyState({");
    expect(inbox).not.toContain("function emptyState(");

    // Rows and the drawer share CodeChip's monospace value; the recognition
    // source is never labelled on a message. The drawer card now lives in
    // inbox-detail.js (0.2.51 split).
    expect(readFileSync("public/inbox-detail.js", "utf8")).toContain("CodeChip(message.code");
    expect(inbox).not.toContain("ui-codechip-source");
    expect(inbox).not.toContain('"正则识别"');
    expect(inbox).not.toContain('"AI 识别"');
    expect(common).not.toContain("ui-codechip-source");
    expect(common).not.toContain("codeSourceLabel");
    expect(css).toContain(".message-codechip");

    // Live arrivals may update the list but must not rebuild an open drawer.
    const live = inbox.match(/function onLiveMessage\([\s\S]*?\n\}/)?.[0] ?? "";
    expect(live).toContain("prependMessage");
    expect(live).not.toContain("closeDrawer");
  });

  it("shows inbox item and detail times in absolute device-receive format", () => {
    const common = readFileSync("public/common.js", "utf8");
    const inbox = readFileSync("public/inbox.js", "utf8");
    expect(common).toContain("export function formatDateTime(ms)");
    expect(common).toContain("export function formatTime(ms)");
    expect(common).toMatch(/export function receivedStamp\(ms\)[\s\S]*?formatDateTime\(ms\)/);

    const timeNode = inbox.match(/function timeNode\([\s\S]*?\n\}/)?.[0] ?? "";
    expect(timeNode).toContain("Number(message.received_at)");
    expect(timeNode).toContain("time.textContent = formatDateTime(at)");
    expect(timeNode).not.toContain("formatTime(");
    expect(timeNode).not.toContain("created_at");
    expect(readFileSync("public/inbox-detail.js", "utf8")).toContain("receivedStamp(message.received_at)");
  });

  it("links sidebar devices to their device-page card and scrolls long device lists", () => {
    const common = readFileSync("public/common.js", "utf8");
    const css = readFileSync("public/css/pages.css", "utf8");
    const shellCss = readFileSync("public/css/shell.css", "utf8");
    expect(common).toContain('`/devices.html#dev-${encodeURIComponent(id)}`');
    expect(common).toContain('"/devices.html"');
    expectCopy(common, "devices.sidebarEmpty", "还没有设备");
    expect(common).not.toContain("sidebar-empty-add");
    expect(common).not.toContain('key: "all"');
    expect(shellCss).not.toContain(".sidebar-add-row");
    expect(readFileSync("public/sidebar-boot.js", "utf8")).not.toContain("relocateAddDeviceLink");
    expect(css).toMatch(/\.sidebar \.device-list \{[\s\S]*?max-height:[^;]+;[\s\S]*?overflow-y: auto;/);
    expect(css).toMatch(/\.sidebar \.sidebar-devices \{[\s\S]*?border-top:/);
  });

  it("places the collapse control beside the brand and keeps the device header controls aligned", () => {
    const boot = readFileSync("public/sidebar-boot.js", "utf8");
    const css = readFileSync("public/css/shell.css", "utf8");
    expect(boot).toContain('row.className = "sidebar-brand-row"');
    // The device section has no header row at all (Roye): no 设备 label,
    // no container for it, no collapse toggle — just the list.
    expect(boot).not.toContain("sidebar-label");
    expect(boot).not.toContain("sidebar-devices-title");
    expect(css).not.toContain(".sidebar-label");
    expect(css).not.toContain(".sidebar-section-toggle");
    // No add-device shortcut in the sidebar: adding happens on the devices
    // page.
    expect(css).not.toContain(".sidebar-add");
    for (const page of pages) {
      expect(readFileSync(page, "utf8"), page).not.toContain("sidebar-add");
    }
    // The account entry centers the avatar and name inside its container.
    expect(css).toMatch(/\.account-btn \{[\s\S]*?display: flex;[\s\S]*?justify-content: center;/);
    expect(css).toMatch(/\.account-name \{[\s\S]*?text-align: left;/);
    expect(css).toMatch(/\.sidebar \.device-link \{[\s\S]*?padding: 6px 12px;/);
    expect(boot).toContain('button.setAttribute("aria-expanded", collapsed ? "false" : "true")');
    expect(css).toContain(":root[data-sidebar=\"collapsed\"] .sidebar-brand-row");
    expect(css).toContain(".sidebar-collapse { display: none; }");
    // The collapse control uses the panel glyph (no arrows anywhere), and
    // in the rail the logo takes over as the expand control: its mark
    // swaps for the panel icon on hover, the separate button hides, and
    // the account footer sinks to the bottom.
    expect(boot).toContain("/icons.svg#icon-panel-left");
    expect(boot).not.toContain("icon-chevron-left");
    expect(boot).toContain("brand-expand");
    expect(css).toContain(":root[data-sidebar=\"collapsed\"] .sidebar-collapse { display: none; }");
    expect(css).toContain(":root[data-sidebar=\"collapsed\"] .brand:hover .brand-expand");
    expect(css).toMatch(/:root\[data-sidebar="collapsed"\] \.sidebar-footer \{ margin-top: auto;/);
    expect(readFileSync("public/icons.svg", "utf8")).toContain('id="icon-panel-left"');
  });

  it("keeps the device page actions in the body toolbar beside the tabs", () => {
    const html = readFileSync("public/devices.html", "utf8");
    const topbar = html.slice(html.indexOf('<header class="topbar">'), html.indexOf("</header>"));
    // New-group / add-device live in the page, aligned with the view tabs;
    // the topbar keeps only chrome (menu, theme, refresh).
    expect(topbar).not.toContain('id="add-device"');
    expect(topbar).not.toContain('id="add-group"');
    expect(html).toContain('class="devices-toolbar"');
    expect(html).toContain('class="devices-actions"');
    const toolbar = html.slice(html.indexOf('class="devices-toolbar"'), html.indexOf('class="devices-section"'));
    expect(toolbar).toContain('id="dtab-list"');
    expect(toolbar).toContain('id="add-group"');
    expect(toolbar).toContain('id="add-device"');
    // The actions belong to the list tab; the guide tab hides them.
    const js = readFileSync("public/devices.js", "utf8");
    expect(js).toContain("actions.hidden = guide");
  });

  it("keeps the API page action in the body toolbar beside the tabs", () => {
    const html = readFileSync("public/api-mcp.html", "utf8");
    const topbar = html.slice(html.indexOf('<header class="topbar">'), html.indexOf("</header>"));
    // New-token lives in the page toolbar aligned with the section tabs;
    // the topbar keeps only chrome (menu, theme, refresh).
    expect(topbar).not.toContain('id="add-token"');
    expect(html).toContain('class="api-toolbar"');
    expect(html).toContain('class="api-actions"');
    const toolbar = html.slice(html.indexOf('class="api-toolbar"'), html.indexOf('id="page-error"'));
    expect(toolbar).toContain('id="tab-token"');
    expect(toolbar).toContain('id="add-token"');
    // The button belongs to the tokens tab only.
    const js = readFileSync("public/api-mcp.js", "utf8");
    expect(js).toContain('addToken.hidden = name !== "tokens"');
  });

  it("keeps the notify history list on one explicit state machine", () => {
    // 0.2.51: the overlapping historyLoading boolean was folded into
    // historyState, which now names every phase: idle → loading → ready /
    // error, with loadingMore for pager appends. The busy guard reads only
    // the state machine.
    const js = readFileSync("public/notify.js", "utf8");
    // (?<![.\w]) keeps the i18n key t("notify.historyLoading") out of the match.
    expect(js).not.toMatch(/(?<![.\\w])historyLoading\\b/);
    expect(js).toContain('let historyState = "idle";');
    expect(js).toContain('historyState === "loading" || historyState === "loadingMore"');
    expect(js).toContain('historyState = reset ? "loading" : "loadingMore";');
    expect(js).toContain('if (historyBusy()) return;');
  });

  it("keeps every notify kind label and hint a locale function", () => {
    // Regression: the notifyx entry shipped with plain-string label/hint
    // while every render path calls them as functions; startView died in
    // renderKindGrid and the whole channels page went inert.
    const js = readFileSync("public/notify.js", "utf8");
    const block = js.slice(js.indexOf("const KINDS = ["), js.indexOf("];", js.indexOf("const KINDS = [")));
    const entries = block.match(/kind: "/g) || [];
    const labels = block.match(/label: \(\) =>/g) || [];
    const hints = block.match(/hint: \(\) =>/g) || [];
    expect(entries.length).toBeGreaterThan(0);
    expect(labels.length).toBe(entries.length);
    expect(hints.length).toBe(entries.length);
  });

  it("shows only the recipient on notify channel cards", () => {
    // Roye: the one line under a channel's name names who receives its
    // pushes — never a key, token, sender or transport detail — and the
    // card carries no test-status row.
    const js = readFileSync("public/notify.js", "utf8");
    const describe = js.slice(js.indexOf("function describe(channel)"), js.indexOf("function retryState"));
    expect(describe).toContain("chat ${config.chat_id");
    expect(describe).toContain("config.to");
    expect(describe).toContain("maskTail(config.device_key)");
    expect(describe).toContain("hostOf(config.webhook_url)");
    expect(describe).toContain("hostOf(config.url)");
    expect(describe).not.toContain("bot_token");
    expect(describe).not.toContain("api_key");
    expect(describe).not.toContain("config.from");
    expect(describe).not.toContain("smtp_host");
    expect(describe).not.toContain("密钥");
    expect(describe).not.toContain("Webhook ·");
    expect(js).not.toContain("lastTest");
    expect(js).not.toContain("channel-test");
  });

  it("titles notify channel cards with the note and badges the kind under it", () => {
    // Roye: the owner's remark is the big plain title; the kind label
    // (Webhook, email, Telegram, ...) rides under it as a pill badge.
    // Never the other way round, and never the raw kind value.
    const js = readFileSync("public/notify.js", "utf8");
    const css = readFileSync("public/css/pages.css", "utf8");
    expect(js).toContain('nameNode.className = "channel-name"');
    expect(js).toContain("nameNode.textContent = channel.note || kindName");
    expect(js).toContain('kindBadge.className = "channel-kind badge"');
    expect(js).toContain("kindBadge.textContent = kindName");
    expect(js).not.toContain('nameNode.className = "channel-name badge"');
    expect(js).not.toContain("channel-hint");
    expect(css).toContain("font-size: var(--fs-md)");
    expect(css).not.toContain(".channel-hint");
  });

  it("keeps the notify page actions in the body toolbar beside the tabs", () => {
    const html = readFileSync("public/notify.html", "utf8");
    const js = readFileSync("public/notify.js", "utf8");
    const css = readFileSync("public/css/pages.css", "utf8");
    const topbar = html.slice(html.indexOf('<header class="topbar">'), html.indexOf("</header>"));
    expect(topbar).not.toContain('id="add-channel"');
    expect(html).toContain('class="notify-toolbar"');
    expect(html).toContain('aria-label="推送页面视图"');
    const toolbar = html.slice(html.indexOf('class="notify-toolbar"'), html.indexOf('id="npanel-system"'));
    expect(toolbar).toContain('id="ntab-system"');
    expect(toolbar).toContain("系统推送");
    expect(toolbar).toContain('id="ntab-external"');
    expect(toolbar).toContain("外部推送");
    expect(toolbar).toContain('id="ntab-history"');
    expect(toolbar).toContain("推送历史");
    expect(toolbar).toContain('id="add-channel"');
    expect(toolbar).toContain('class="primary"');
    expect(html).toContain('id="notify-list"');
    expect(html).toContain('id="notify-error"');
    expect(html).not.toContain('id="notify-status"');
    const external = html.slice(html.indexOf('id="npanel-external"'), html.indexOf("</section>", html.indexOf('id="npanel-external"')));
    expect(external).toContain("hidden");
    expect(external).toMatch(/<h2[^>]*data-i18n="notify.tabExternal"[^>]*>外部推送<\/h2>/);
    expect(MESSAGES["zh-CN"]["notify.tabExternal"]).toBe("外部推送");
    expect(external).not.toContain("<button");
    expect(external).not.toContain("<form");
    const history = html.slice(html.indexOf('id="npanel-history"'), html.indexOf("</section>", html.indexOf('id="npanel-history"')));
    expect(history).toContain('id="notify-history-list"');
    expect(history).toContain('id="notify-history-error"');
    expect(history).toContain('id="notify-history-more"');
    expect(history).toContain('id="notify-history-end"');
    expect(js).toContain('querySelector("#ntab-system")');
    expect(js).toContain('querySelector("#ntab-external")');
    expect(js).toContain('querySelector("#ntab-history")');
    expect(js).toContain('querySelector("#npanel-history")');
    expect(js).toContain("addButton.hidden = name !== \"system\"");
    expect(js).toContain("/api/v1/notify/history?limit=50&offset=");
    expectCopy(js, "notify.historyEmpty", "还没有推送记录。短信推送到渠道后会记在这里");
    expect(css).toMatch(/\.notify-toolbar \{[^}]*display: flex;[^}]*flex-wrap: wrap;/);
    expect(css).toContain(".notify-actions { display: flex; gap: 8px; margin-left: auto; }");
  });

  it("shares one aligned top-right cluster and shows no count next to add buttons", () => {
    const shellCss = readFileSync("public/css/shell.css", "utf8");
    expect(shellCss).toMatch(/\.topbar-actions > \* \{ height: 38px; \}/);
    for (const page of pages) {
      const html = readFileSync(page, "utf8");
      expect(html, page).not.toContain("count-pill");
      expect(html, page).not.toContain("token-count");
      expect(html, page).not.toContain("channel-count");
    }
    expect(readFileSync("public/api-mcp.js", "utf8")).not.toContain("tokenCountEl");
    expect(readFileSync("public/notify.js", "utf8")).not.toContain("channel-count");
  });

  it("gives the devices page a guide tab and keeps the guide out of device cards", () => {
    const html = readFileSync("public/devices.html", "utf8");
    // The detail drawer moved to the shared device-detail.js module.
    const js =
      readFileSync("public/devices.js", "utf8") + "\n" + readFileSync("public/device-detail.js", "utf8");
    expect(html).toContain('id="dtab-guide"');
    expect(html).toContain("接入指引");
    expect(html).toContain('id="dpanel-guide"');
    expect(html).toContain('id="device-guide"');
    expect(js).toContain("buildPageGuide()");
    expect(js).not.toContain('"access", "接入配置"');
    expect(js).not.toMatch(/access\.append\(buildApiConfig/);
    expect(js).toMatch(/panels\.append\(overview, messages, push, advanced\)/);
    // The expanded card body is facts + actions only, and the API config is
    // built exactly once (its definition plus the page-guide call).
    expect(js).toContain("body.append(facts, actions);");
    expect(js.split("buildApiConfig()").length - 1).toBe(2);
    // Expanding one card must not stretch its grid row-mates.
    const pagesCss = readFileSync("public/css/pages.css", "utf8");
    expect(pagesCss).toMatch(/\.devices \{[^}]*align-items: start;/);
  });

  it("imports every shared helper the device drawer calls", () => {
    // Regression: the drawer rendered messages through CodeChip and
    // formatTime without importing either, so any device with at
    // least one message failed the whole panel with "load failed".
    const detail = readFileSync("public/device-detail.js", "utf8");
    expect(detail).toMatch(/import \{[^}]*\bCodeChip\b[^}]*\} from "\.\/common\.js";/s);
    expect(detail).toMatch(/import \{[^}]*\bformatTime\b[^}]*\} from "\.\/common\.js";/s);
    expect(detail).toContain("chipWrap.append(CodeChip(message.code));");
  });

  it("page modules import every shared helper they call", () => {
    // Plain-JS page modules get no tsc import checking, so a helper
    // used without an import only fails at runtime. Scan for it.
    const sharedFiles = [
      "public/common.js",
      "public/ui.js",
      "public/device-panel.js",
      "public/device-store.js",
    ];
    const exported = new Set<string>();
    for (const file of sharedFiles) {
      for (const m of readFileSync(file, "utf8").matchAll(
        /export (?:function|const|class) (\w+)/g,
      )) {
        exported.add(m[1]);
      }
    }
    const pages = [
      "public/inbox.js",
      "public/inbox-avatars.js",
      "public/inbox-core.js",
      "public/inbox-detail.js",
      "public/inbox-sources.js",
      "public/devices.js",
      "public/device-detail.js",
      "public/notify.js",
      "public/api-mcp.js",
      "public/users.js",
      "public/shell.js",
      "public/sidebar-boot.js",
      "public/login.js",
      "public/totp-settings.js",
    ];
    for (const page of pages) {
      // Strip comments first: sidebar-boot documents the shared helpers
      // it mirrors inline, and a mention is not a call.
      const src = readFileSync(page, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/(^|[^:])\/\/.*$/gm, "$1");
      const imported = new Set<string>();
      for (const m of src.matchAll(/import \{([\s\S]*?)\} from/g)) {
        for (const part of m[1].split(",")) {
          const name = part.trim().split(" as ").pop()?.trim();
          if (name) imported.add(name);
        }
      }
      const local = new Set(
        [...src.matchAll(/(?:function|const|let|var|class) (\w+)/g)].map((m) => m[1]),
      );
      for (const name of exported) {
        const used = new RegExp(`(?<![.\\w$])${name}\\s*\\(`).test(src);
        if (used && !imported.has(name) && !local.has(name)) {
          throw new Error(`${page} calls ${name}() without importing it`);
        }
      }
    }
  });

  it("labels the admin entry as system management on every page", () => {
    // The admin nav entry is defined once in the registry with this title.
    const registry = readFileSync("public/registry.js", "utf8");
    expect(registry).toContain('key: "users", title: "系统管理"');
    expect(registry).not.toContain('title: "用户"');
    // The admin entry lives in the shared sidebar footer rendered by
    // sidebar-boot.js, not in per-page markup or a mobile sheet.
    const boot = readFileSync("public/sidebar-boot.js", "utf8");
    expect(boot).toContain('<a class="account-btn" href="/users.html"');
    expect(boot).toContain('aria-label="系统管理"');
    expect(boot).toContain('<span class="account-name btn-label" id="sidebar-account-name">管理员</span>');
  });

  it("drives the sidebar avatar from the profile username's GitHub avatar", () => {
    const common = readFileSync("public/common.js", "utf8");
    expect(common).toContain("profile_username");
    expect(common).toContain("https://github.com/${encodeURIComponent(profileUsername)}.png?s=96");
    // Layered fallback: a name that is not a GitHub handle still gets an
    // avatar, generated from the name by DiceBear's initials style.
    expect(common).toContain("https://api.dicebear.com/10.x/initials/svg?seed=${encodeURIComponent(profileUsername)}");
    const css = readFileSync("public/css/shell.css", "utf8");
    expect(css).toContain(".account-avatar img");
    expect(css).toContain("object-fit: cover");
  });

  it("keeps the drawer scrim translucent instead of the black button hover", () => {
    // .ui-drawer-overlay is a <button>; without its own hover rule the
    // generic button:hover accent paints the whole scrim solid black.
    const css = readFileSync("public/css/components.css", "utf8");
    expect(css).toMatch(/\.ui-drawer-overlay:hover \{ background: var\(--overlay\); \}/);
  });

  it("lets mobile dialogs span the full width instead of the UA max-width cap", () => {
    // A native dialog keeps the UA max-width (below 100%) unless the author
    // resets it; the mobile sheet sets width: 100% with zeroed margins, so
    // the cap would trim the sheet and leave it hugging the left edge.
    const css = readFileSync("public/css/components.css", "utf8");
    expect(css).toMatch(/dialog\.modal \{[^}]*max-width: none;/);
  });

  it("renders the primary nav from a single registry", () => {
    const registry = readFileSync("public/registry.js", "utf8");
    expect(registry).toContain("window.SMSINBOX_MODULES");
    for (const text of ['key: "inbox"', 'title: "收件箱"', 'title: "设备列表"', 'title: "推送渠道"', 'title: "API 与 MCP"', 'key: "plugins"', 'title: "插件"', 'title: "系统管理"']) {
      expect(registry).toContain(text);
    }
    for (const icon of ["icon-inbox", "icon-smartphone", "icon-bell", "icon-terminal", "icon-puzzle", "icon-settings"]) {
      expect(registry).toContain(icon);
    }
    for (const script of ['script: "/inbox.js"', 'script: "/devices.js"', 'script: "/notify.js"', 'script: "/api-mcp.js"', 'script: "/plugins.js"', 'script: "/users.js"']) {
      expect(registry).toContain(script);
    }
    expect(registryHrefs(registry)).toEqual(["/", "/devices.html", "/notify.html", "/plugins.html", "/api-mcp.html", "/users.html"]);

    // All five modules stay registered for routing, but system management is
    // the one module kept out of the nav: it is entered via the account
    // button in the sidebar footer instead.
    expect(registry).toMatch(/key: "users"[^}]*nav: false/);
    expect(registry.match(/, nav: false \}/g)).toHaveLength(1);

    // The boot renders the nav from the registry instead of its own list.
    const boot = readFileSync("public/sidebar-boot.js", "utf8");
    expect(boot).toContain("window.SMSINBOX_MODULES");
    expect(boot).not.toContain("var NAV_ITEMS = [");
    expect(boot).not.toContain('key: "inbox"');
    expect(boot).toContain("window.SMSINBOX_NAV");
    expect(boot).toContain("renderNav");
    // The nav (and SMSINBOX_NAV) only takes modules shown in the nav.
    expect(boot).toContain("item.nav !== false");

    // The account button carries the current-page state on /users.html,
    // marked at boot and re-marked by the shell on in-app navigation.
    expect(boot).toContain("markAccountEntry");
    const shellCss = readFileSync("public/css/shell.css", "utf8");
    expect(shellCss).toContain(".account-btn.active");

    // The shell generates its route map from the registry, not a literal map.
    const shell = readFileSync("public/shell.js", "utf8");
    expect(shell).toContain("SMSINBOX_MODULES");
    expect(shell).not.toContain('"/devices.html": "/devices.js"');
    expect(shell).not.toContain('"/users.html": "/users.js"');
    // ...and re-marks the account button as the current entry on /users,
    // compared against the canonical (extensionless) path like the boot.
    expect(shell).toContain('document.querySelector(".account-btn")');
    expect(shell).toContain('path === "/users"');
    expect(shell).not.toContain('path === "/users.html"');

    // No page hardcodes nav links or a noscript fallback any more.
    for (const file of pages) {
      const nav = readFileSync(file, "utf8").match(/<nav class="sidebar-nav"[\s\S]*?<\/nav>/)?.[0] ?? "";
      expect(nav).not.toContain("<noscript>");
      expect(nav).not.toContain("href=");
    }
  });

  it("defines every referenced icon symbol in the shared sprite", () => {
    const sprite = readFileSync("public/icons.svg", "utf8");
    const defined = new Set([...sprite.matchAll(/<symbol id="(icon-[a-z-]+)"/g)].map((m) => m[1]));
    const referenced = new Set();
    // plugin-config-panels-gv.js joins the scanned sources in 0.2.23: the
    // simplified settings panel references the shared sprite directly for
    // its circle-alert hint icons, so its references must be counted too.
    // device-panel.js joins in 0.2.33: DEVICE_TYPES carries the icon keys
    // (including the bespoke Google Voice glyph) without inline geometry.
    const sources = [...pages, "public/login.html", "public/registry.js", "public/sidebar-boot.js", "public/common.js", "public/ui.js", "public/inbox.js", "public/inbox-avatars.js", "public/inbox-core.js", "public/inbox-detail.js", "public/inbox-sources.js", "public/devices.js", "public/device-detail.js", "public/device-panel.js", "public/notify.js", "public/plugin-config-panels-gv.js"];
    for (const file of sources) {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/icons\.svg#(icon-[a-z-]+)/g)) referenced.add(m[1]);
      for (const m of text.matchAll(/icon: "(icon-[a-z-]+)"/g)) referenced.add(m[1]);
    }
    // The sprite is the single icon source: no referenced id may be missing,
    // and pages/scripts must not carry inline hand-drawn icon geometry.
    expect([...referenced].sort()).toEqual([...defined].sort());
    for (const file of [...pages, "public/login.html"]) {
      const html = readFileSync(file, "utf8");
      expect(html).not.toMatch(/<svg[^>]*>\s*<(path|circle|rect|polyline|line)/);
    }
  });

  it("renders the four-zone system page and drops the multi-user UI", () => {
    const html = readFileSync("public/users.html", "utf8");
    const js = readFileSync("public/users.js", "utf8");
    for (const id of ["account-panel", "sessions-panel", "totp-panel", "system-panel"]) {
      expect(html).toContain(`id="${id}"`);
    }
    for (const heading of ["管理员账号", "会话管理", "两步验证", "系统信息"]) {
      expect(html).toContain(heading);
    }
    expect(html).toMatch(/<title[^>]*>系统管理 · inSMS<\/title>/);
    expectCopy(html, "users.documentTitle", "系统管理 · inSMS");
    expect(html).toMatch(/<h1 class="topbar-title"[^>]*>系统管理<\/h1>/);
    expect(MESSAGES["zh-CN"]["nav.users"]).toBe("系统管理");
    // The only username surface is the display-only profile nickname form;
    // there is still no form that changes a login username.
    expect(html).not.toContain('id="username-form"');
    expect(html).toContain('id="profile-form"');
    expect(html).toContain('id="profile-username"');
    expect(html).toContain("仅用于显示与头像：与 GitHub 账号同名时显示其头像，其它名字按名生成头像。不用于登录");
    expect(html).toContain('id="password-form"');
    expect(html).toContain('name="current_password"');
    expect(html).toContain('id="session-list"');
    expect(html).toContain('id="revoke-others"');
    expect(html).toContain('id="fact-version"');
    expect(html).toContain('id="fact-devices"');

    for (const gone of ['id="add-user"', 'id="user-table"', 'id="user-dialog"', 'id="user-form"']) {
      expect(html).not.toContain(gone);
    }
    expect(js).not.toContain("/api/v1/users");
    expect(js).not.toContain("/api/v1/auth/username");
    expect(js).toContain("/api/v1/auth/profile");
    expect(js).toContain("/api/v1/auth/password");
    expect(js).toContain("current_password");
    expect(js).toContain("/api/v1/auth/sessions");
    expect(js).toContain("/api/v1/auth/sessions/revoke-others");
    expect(js).toContain("initTotpSettings");
    expect(js).toContain("if (!result.response.ok)");

    // Mobile shows all four sections expanded in one scroll: there is no
    // list-to-detail folding, no back header, and no section is CSS-hidden.
    expect(html).not.toContain("settings-mobile-header");
    expect(html).not.toContain('id="settings-back"');
    expect(js).not.toContain("initMobileSettingsNav");
    expect(js).not.toContain("mobileSection");
    const css = readFileSync("public/css/pages.css", "utf8");
    // The in-page settings menu is gone entirely: sections stack in one
    // column with no anchor nav in the markup, styles, or script.
    expect(css).not.toContain(".settings-nav");
    expect(html).not.toContain("settings-nav");
    expect(js).not.toContain("initSettingsNav");
    expect(css).not.toContain(".settings-section.is-visible");
    expect(css).not.toMatch(/\.settings-section\s*\{[^}]*display:\s*none/);
  });

  it("loads the displayed version from package.json instead of hardcoding it", () => {
    const html = readFileSync("public/users.html", "utf8");
    const js = readFileSync("public/users.js", "utf8");
    const version = (JSON.parse(readFileSync("package.json", "utf8")) as { version: string }).version;
    expect(html).not.toContain(`>${version}<`);
    expect(html).toContain('<dd id="fact-version">读取中…</dd>');
    expect(html).not.toContain("静态信息");
    expect(html).not.toContain("package.json");
    expect(js).toContain('/api/v1/system/info');
    expect(js).toContain('querySelector("#fact-version")');
    expect(js).toContain("loadSystemInfo");
    expect(js).toContain("factVersion.textContent");
  });

  it("wires the login second step and the two-factor panel", () => {
    const login = readFileSync("public/login.html", "utf8");
    const loginJs = readFileSync("public/login.js", "utf8");
    expect(login).toContain('id="totp-form"');
    expect(login).toContain('autocomplete="one-time-code"');
    expect(loginJs).toContain("/api/v1/auth/totp/verify");
    expect(loginJs).toContain("totp_required");
    // Password login is username + password again: a visible username
    // field above the password, submitted with the login request.
    expect(login).toContain('id="username"');
    expect(login).toContain('autocomplete="username"');
    expect(login).not.toContain("auth-username-proxy");
    expect(loginJs).toContain('querySelector("#username")');
    expect(loginJs).toContain("username: usernameValue");

    const users = readFileSync("public/users.html", "utf8");
    expect(users).toContain('id="totp-panel"');
    expect(readFileSync("public/users.js", "utf8")).toContain("initTotpSettings");

    const settings = readFileSync("public/totp-settings.js", "utf8");
    expect(settings).toContain("/api/v1/auth/totp/setup");
    expect(settings).toContain("/api/v1/auth/totp/disable");
    expect(settings).toContain("/api/v1/auth/totp/recovery");
    expect(settings).toContain("recovery_codes");
    expect(settings).not.toContain("console.log");
    // Setup offers a scannable QR plus the otpauth link; the raw secret is
    // never displayed, and the code field is labelled per mode.
    expect(settings).toContain('data-totp="qr"');
    expect(settings).toContain('data-totp="uri"');
    expect(settings).toContain("复制链接");
    expect(settings).not.toContain('data-totp="secret"');
    expect(settings).not.toContain("复制密钥");
    expect(settings).toContain("vendor/qrcode.mjs");
    expect(settings).toContain('data-totp="code-label"');
    expect(settings).toContain("codeLabel");
    const components = readFileSync("public/css/components.css", "utf8");
    expect(components).toContain("scrollbar-width: none");
    expect(components).toContain(".totp-qr");
  });

  it("wires the GitHub login entry, binding panel, and custom avatar upload", () => {
    const login = readFileSync("public/login.html", "utf8");
    const loginJs = readFileSync("public/login.js", "utf8");
    // The GitHub entry is a plain navigation link (no fetch), rendered in
    // the alternatives slot and shown only when the server enables OAuth.
    expect(login).toContain('id="auth-alternatives"');
    expect(login).toContain('id="github-login"');
    expect(login).toContain('href="/api/v1/auth/github/start?intent=login"');
    expect(login).toContain("/icons.svg#icon-github");
    expect(login).toContain("使用 GitHub 登录");
    expect(loginJs).toContain("/api/v1/system/info");
    expect(loginJs).toContain("github_enabled");
    for (const code of ["github_forbidden", "github_state", "github_exchange"]) {
      expect(loginJs).toContain(code);
    }
    expectCopy(loginJs, "auth.githubForbidden", "该 GitHub 账号无权登录本系统");
    expect(loginJs).toContain("history.replaceState");

    const users = readFileSync("public/users.html", "utf8");
    const usersJs = readFileSync("public/users.js", "utf8");
    expect(users).toContain('id="github-panel"');
    expect(users).toContain('id="github-bind"');
    // First bind is a credential change: a button wired through the
    // current-password confirmation, not a plain navigation link.
    expect(usersJs).toContain('githubBind.addEventListener("click"');
    expect(usersJs).toContain('location.assign("/api/v1/auth/github/start?intent=bind")');
    expect(users).toContain('id="github-unbind"');
    expect(users).toContain('id="github-avatar"');
    expect(users).toContain('id="github-login-name"');
    expect(usersJs).toContain("/api/v1/auth/github/unbind");
    expect(usersJs).toContain("github_enabled");
    expectCopy(usersJs, "users.githubBound", "GitHub 已绑定");
    expect(usersJs).not.toContain("window.confirm");

    // Custom avatar upload lives in the account panel: file picker,
    // canvas export bounded to 400 KB, upload + delete endpoints.
    expect(users).toContain('id="avatar-preview"');
    expect(users).toContain('id="avatar-file"');
    expect(users).toContain('accept="image/*"');
    expect(users).toContain('id="avatar-remove"');
    expect(usersJs).toContain("/api/v1/auth/avatar");
    expect(usersJs).toContain('method: "DELETE"');
    expect(usersJs).toContain("toDataURL");
    expect(usersJs).toContain("400 * 1024");

    // Sidebar avatar priority: uploaded avatar, then the bound GitHub
    // avatar, then the existing name-based chain.
    const common = readFileSync("public/common.js", "utf8");
    expect(common).toContain("avatar_data");
    expect(common).toContain("avatar_url");
    expect(common.indexOf("avatar_data")).toBeLessThan(common.indexOf("avatar_url"));
    expect(common.indexOf("avatar_url")).toBeLessThan(common.indexOf("api.dicebear.com"));
  });

  it("wires the SMS translation toggle and the translated message display", () => {
    const users = readFileSync("public/users.html", "utf8");
    const usersJs = readFileSync("public/users.js", "utf8");
    expect(users).toContain('id="features-panel"');
    expect(users).toContain("功能设置");
    expect(users).toContain("短信翻译");
    expect(MESSAGES["zh-CN"]["users.translateOnDetail"]).toBe("已开启，新收到的非简体中文短信会自动翻译成简体中文");
    expect(MESSAGES["zh-CN"]["users.translateOffDetail"]).toBe("开启后，新收到的非简体中文短信会自动翻译成简体中文");
    expect(users).toContain('id="translate-toggle"');
    expect(usersJs).toContain("/api/v1/me/preferences");
    expect(usersJs).toContain('method: "PATCH"');
    expect(usersJs).toContain("translate_enabled");
    expect(usersJs).toContain("paintTranslate");

    const inbox = readFileSync("public/inbox.js", "utf8");
    // The message-text helpers moved to inbox-core.js, the detail cards to
    // inbox-detail.js (0.2.51 split); the row renderer stays in inbox.js.
    const core = readFileSync("public/inbox-core.js", "utf8");
    const detail = readFileSync("public/inbox-detail.js", "utf8");
    expect(core).toContain("translated_content");
    expect(core).toContain("source_lang");
    expectCopy(core, "inbox.translatedFrom", "已翻译 · 来自");
    expectCopy(detail, "inbox.translationHeading", "短信翻译");
    expect(core).toContain('"zh-Hant": "lang.zh-Hant"');
    expect(MESSAGES["zh-CN"]["lang.zh-Hant"]).toBe("繁体中文");
    expect(inbox).toContain("message-translated");
    expect(detail).toContain("message-card");

    const css = readFileSync("public/css/pages.css", "utf8");
    expect(css).toContain(".message-card {");
    expect(css).toContain(".message-card-note");
    expect(css).toContain(".message-translated {");
  });

  it("shows country flags or device platform icons as inbox row avatars", () => {
    // The avatar tables and renderer moved to inbox-avatars.js (0.2.51 split);
    // inbox.js still passes the device list in at the call site.
    const inbox = readFileSync("public/inbox.js", "utf8");
    const avatars = readFileSync("public/inbox-avatars.js", "utf8");
    expect(avatars).toContain("flagCountryForNumber");
    expect(avatars).toContain("/flags/");
    expect(avatars).toContain("sidebarDeviceIcon");
    expect(avatars).toContain("devices.find");
    expect(inbox).toContain("avatarNode(message, state.devices)");

    // Every country the dial table can produce ships its flag file.
    const tableStart = avatars.indexOf("DIAL_CODE_COUNTRIES");
    const table = avatars.slice(tableStart, avatars.indexOf("];", tableStart));
    const pairs = [...table.matchAll(/\["(\d+)", "([a-z]{2})"\]/g)];
    expect(pairs.length).toBe(39);
    for (const [, code, iso] of pairs) {
      expect(existsSync(`public/flags/${iso}.svg`), `+${code} → public/flags/${iso}.svg`).toBe(true);
    }
    // Longest-prefix anchors: Hong Kong before any shorter rule, +1 is us.
    expect(table).toContain('["852", "hk"]');
    expect(table).toContain('["886", "tw"]');
    expect(table).toContain('["358", "fi"]');
    expect(table).toContain('["1", "us"]');

    const css = readFileSync("public/css/pages.css", "utf8");
    expect(css).toContain(".avatar .avatar-flag");
    expect(css).toContain(".avatar .avatar-type-icon");
  });

  it("ships the 04 unified-inbox source picker with keyboard and mobile affordances", () => {
    const html = readFileSync("public/index.html", "utf8");
    const inbox = readFileSync("public/inbox.js", "utf8");
    // The picker panel and preference persistence moved to inbox-sources.js
    // (0.2.51 split); the empty-selection state and live filter stay in inbox.js.
    const sources = readFileSync("public/inbox-sources.js", "utf8");
    const css = readFileSync("public/css/pages.css", "utf8");

    // Toolbar multi-select button (04 §4): default "全部来源", aria-expanded,
    // and a filter-field label of its own.
    expect(html).toMatch(/id="source-picker"[^>]*aria-haspopup="true"/);
    expect(html).toContain('data-i18n="inbox.sourcePicker"');
    // Checkbox rows with readable labels, plus select-all/clear/restore.
    expect(sources).toContain("openSourcePanel");
    expect(sources).toContain('input[type=checkbox][data-source]');
    expect(sources).toContain('"inbox.sourceSelectAll"');
    expect(sources).toContain('"inbox.sourceClear"');
    expect(sources).toContain('"inbox.sourceRestore"');
    // Desktop dropdown panel + mobile bottom sheet share one body builder.
    expect(sources).toContain("buildSourcePanelBody");
    expect(css).toContain(".source-panel {");
    expect(css).toContain(".source-sheet");
    // Keyboard: Escape closes the panel and returns focus to the trigger.
    expect(sources).toMatch(/closeSourcePanel\(\);\s*sourcePicker\.focus\(\)/);
    // Preference semantics: all/custom over PATCH /api/v1/me/preferences, and
    // the server is the only source of truth (no localStorage cache).
    expect(sources).toContain('"/api/v1/me/preferences"');
    expect(sources).toContain("inbox_sources");
    expect(sources).not.toContain("localStorage.setItem(\"inbox_sources\"");
    expect(inbox).not.toContain("localStorage.setItem(\"inbox_sources\"");
    // The empty-selection state is distinct from no-match and load failure.
    expect(inbox).toContain('"inbox.sourceEmptyTitle"');
    expect(inbox).toContain('"inbox.sourceEmptyRestore"');
    expect(html).toContain('id="source-note"');
    // Live arrivals respect the active source filter (04 §8).
    const matches = inbox.match(/function matchesFilters\([\s\S]*?\n\}/)?.[0] ?? "";
    expect(matches).toContain("visibleSources()");
  });

  it("prefers brand logos, then the system logo, as inbox row avatars", () => {
    const avatars = readFileSync("public/inbox-avatars.js", "utf8");
    expect(avatars).toContain("senderLogoSlug");
    expect(avatars).toContain("/logos/");
    expect(avatars).toContain('"/logo-fill.png"');

    // Every brand the sender table can produce ships its logo file.
    const tableStart = avatars.indexOf("SENDER_LOGOS");
    const table = avatars.slice(tableStart, avatars.indexOf("];", tableStart));
    const slugs = [...table.matchAll(/\["([a-z0-9]+)", \[/g)].map((match) => match[1]);
    expect(slugs.length).toBe(53);
    const pngSlugs = new Set(["gotyme", "ifast", "nala", "skrill", "voxi", "yonder"]);
    for (const slug of slugs) {
      const ext = pngSlugs.has(slug) ? "png" : "svg";
      expect(existsSync(`public/logos/${slug}.${ext}`), `public/logos/${slug}.${ext}`).toBe(true);
    }
    // Alias coverage anchors: old names and regional senders fold in.
    expect(table).toContain('"twitter"');
    expect(table).toContain('"meta"');
    expect(table).toContain('"hsbcuk"');
    expect(table).toContain('"vodafoneuk"');

    // Priority inside the row renderer: brand logo first, the inSMS
    // system logo second, the country flag only after both.
    const avatarStart = avatars.indexOf("function avatarNode");
    const avatar = avatars.slice(avatarStart, avatars.indexOf("\n}", avatarStart));
    const brandAt = avatar.indexOf("senderLogoSlug");
    const systemAt = avatar.indexOf('"/logo-fill.png"');
    const flagAt = avatar.indexOf("flagCountryForNumber");
    expect(brandAt).toBeGreaterThan(-1);
    expect(systemAt).toBeGreaterThan(brandAt);
    expect(flagAt).toBeGreaterThan(systemAt);
    expect(avatar).toContain('"insms"');
    expect(avatar).toContain('"smsinbox"');

    const css = readFileSync("public/css/pages.css", "utf8");
    expect(css).toContain(".avatar.has-logo");
    expect(css).toContain(".avatar .avatar-logo");
  });

  it("wires manual message deletion into the inbox manage mode and detail drawer", () => {
    const html = readFileSync("public/index.html", "utf8");
    const inbox = readFileSync("public/inbox.js", "utf8");
    // The detail drawer (copy buttons, single delete) lives in inbox-detail.js
    // since the 0.2.51 split; manage mode stays in inbox.js.
    const detail = readFileSync("public/inbox-detail.js", "utf8");
    const css = readFileSync("public/css/pages.css", "utf8");

    // The manage toggle sits in the range group, right outside the
    // 全部 / 今天 / 近 7 天 segments.
    expect(html).toMatch(/data-range="7d"[\s\S]*?<\/div>\s*<button id="manage-toggle" class="manage-toggle" type="button" aria-pressed="false">管理<\/button>/);
    expect(css).toContain(".manage-toggle");

    // Manage mode: rows swap the avatar slot for a checkbox and row
    // clicks toggle instead of opening the drawer; the toggle button
    // turns into the red delete once anything is checked.
    expect(inbox).toContain("rowSelectNode(message)");
    expect(inbox).toContain('input.className = "message-check"');
    expect(inbox).toContain("toggleRowSelection(article, message)");
    expect(inbox).toContain("state.manageMode ? rowSelectNode(message) : avatarNode(message, state.devices)");
    expect(inbox).toContain("paintManageButton()");
    expect(inbox).toContain('manageButton.classList.toggle("danger", deleting)');
    expectCopy(inbox, "inbox.deleteCount", "删除（{count}）");
    expect(css).toContain(".avatar .message-check");

    // Both delete flows share the confirm dialog and the delete endpoint.
    expect(inbox).toContain('"/api/v1/messages/delete"');
    expect(inbox).toContain("requestDeleteMessages(ids)");
    expect(detail).toContain("requestDeleteMessages([message.id])");
    expectCopy(inbox, "inbox.deleteManyConfirm", "删除后不可恢复");
    expectCopy(detail, "inbox.deleteOneConfirm", "删除后不可恢复");

    // Detail cards carry their own copy buttons; the old standalone
    // copy-full action is gone and a full-width danger delete sits in
    // its place.
    expect(detail).toContain('cardCopyButton(t("inbox.copyCode")');
    expectCopy(detail, "inbox.copyCode", "复制验证码");
    expect(detail).toContain('cardCopyButton(t("inbox.copyTranslation")');
    expectCopy(detail, "inbox.copyTranslation", "复制译文");
    expect(detail).toContain('cardCopyButton(t("inbox.copyOriginal")');
    expectCopy(detail, "inbox.copyOriginal", "复制原文");
    expect(inbox).not.toContain("复制全文");
    expect(detail).not.toContain("复制全文");
    expect(detail).toContain('"danger message-detail-delete"');
    expectCopy(detail, "inbox.deleteMessage", "删除这条短信");
    expect(css).toContain(".message-card-head");
    expect(css).toContain(".message-detail-delete");

    // Deletes reload the page in place (falling back when it empties),
    // instead of bouncing the user back to page 1.
    expect(inbox).toContain("reloadCurrentPage()");
  });

  it("filters the inbox by device with the device_id parameter the API reads", () => {
    const inbox = readFileSync("public/inbox.js", "utf8");
    // The messages API reads device_id; sending it as "device" silently
    // disables the device filter (regression: the dropdown looked alive
    // but the server returned every device's messages).
    expect(inbox).toContain('params.set("device_id", deviceSelect.value)');
    expect(inbox).not.toContain('params.set("device",');
  });

  it("pages the inbox 20 at a time with a pager bar instead of infinite scroll", () => {
    const html = readFileSync("public/index.html", "utf8");
    const inbox = readFileSync("public/inbox.js", "utf8");
    const css = readFileSync("public/css/pages.css", "utf8");

    // The pager bar replaces the end note and the scroll sentinel.
    expect(html).toContain('id="pager"');
    expect(html).toContain('id="pager-prev"');
    expect(html).toContain('id="pager-info"');
    expect(html).toContain('id="pager-next"');
    expect(html).not.toContain('id="list-end"');
    expect(html).not.toContain('id="list-sentinel"');
    expect(css).toContain(".pager {");
    expect(css).toContain(".pager-info");

    // One page of 20, replace-loaded through the paged endpoint params.
    // PAGE_SIZE itself lives in inbox-core.js since the 0.2.51 split.
    expect(readFileSync("public/inbox-core.js", "utf8")).toContain("export const PAGE_SIZE = 20;");
    expect(inbox).toContain('params.set("page", String(page))');
    expect(inbox).toContain('params.set("page_size", String(PAGE_SIZE))');

    // No observer-driven append path survives.
    expect(inbox).not.toContain("IntersectionObserver");
    expect(inbox).not.toContain("loadMore");
    expect(inbox).not.toContain("appendMessages");
    expect(inbox).not.toContain("hasMore");

    // Pager state: hidden when empty, edges disabled, copy interpolated
    // from the dictionary in both languages.
    expect(inbox).toContain("function paintPager()");
    expect(inbox).toContain("pager.hidden = state.total === 0");
    expect(inbox).toContain("pagerPrev.disabled = state.page <= 1");
    expect(inbox).toContain("pagerNext.disabled = state.page >= totalPages()");
    expect(inbox).toContain('t("inbox.pageInfo"');
    expect(MESSAGES["zh-CN"]["inbox.pageInfo"]).toBe("第 {page} / {pages} 页 · 共 {total} 条");
    expect(MESSAGES.en["inbox.pageInfo"]).toBe("Page {page} of {pages} · {total} messages");
    expect(MESSAGES["zh-CN"]["inbox.prevPage"]).toBe("上一页");
    expect(MESSAGES.en["inbox.nextPage"]).toBe("Next");
    expect(MESSAGES["zh-CN"]["inbox.listEnd"]).toBeUndefined();
    expect(MESSAGES.en["inbox.listEnd"]).toBeUndefined();

    // Live arrivals never re-render later pages; page-1 prepends keep
    // the page capped at PAGE_SIZE rows.
    expect(inbox).toMatch(/if \(state\.page !== 1\) \{\n    \/\/ Later pages stay exactly as rendered/);
    expect(inbox).toContain("trimToPageSize()");
  });

  it("shortens log errors the same way everywhere", () => {
    expect(errorText(new Error("x".repeat(200)))).toHaveLength(180);
    expect(errorText(new Error("短"))).toBe("短");
    expect(errorText("nope")).toBe("unknown");
    const bytes = new Uint8Array([1, 2, 3]);
    const copy = copyBytes(bytes);
    bytes[0] = 9;
    expect(new Uint8Array(copy)).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("routes /mcp to the worker before static assets", () => {
    const config = readFileSync("wrangler.jsonc", "utf8");
    const workerFirst = config.match(/"run_worker_first":\s*\[([^\]]*)\]/)?.[1] ?? "";
    expect(workerFirst).toContain('"/api/*"');
    expect(workerFirst).toContain('"/mcp"');
  });
});
