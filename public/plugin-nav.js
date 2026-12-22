// Plugin panel navigation: one tab strip that also owns the location hash, so
// every way into a panel — the 设置 dock entry, the standalone plugin page, a
// deep link like #accounts/domains — lands on the same tab with browser
// back/forward working. Panel modules render a strip per page group and never
// write the hash themselves.
import { el } from "./plugin-panels-shared.js";

const HASH_PREFIX = "#";

function readHash() {
  const raw = decodeURIComponent(location.hash.replace(HASH_PREFIX, "")).trim();
  return raw ? raw.split("/").filter(Boolean) : [];
}

function writeHash(parts) {
  const next = parts.filter(Boolean).length ? `${HASH_PREFIX}${parts.map(encodeURIComponent).join("/")}` : "";
  if (location.hash === next) return;
  history.replaceState(history.state, "", `${location.pathname}${location.search}${next}`);
}

/**
 * Render a role=tablist strip plus one panel per view, show the view that the
 * hash names (or the first one), and keep hash and strip in sync both ways.
 * `onShown(view)` runs after a view becomes visible, so panels can lazily
 * fetch only what the admin is looking at.
 */
export function mountTabs({ host, id, label, views: viewList }) {
  const tabs = el("div", "tabs plugin-tabs");
  tabs.setAttribute("role", "tablist");
  if (label) tabs.setAttribute("aria-label", label);
  const panels = new Map();
  const buttons = new Map();

  function partsFor(key) {
    return [id, key];
  }

  function show(key, { push = false } = {}) {
    const view = viewList.find((item) => item.key === key) || viewList[0];
    if (!view) return;
    for (const [panelKey, panel] of panels) panel.hidden = panelKey !== view.key;
    for (const [buttonKey, button] of buttons) button.setAttribute("aria-selected", String(buttonKey === view.key));
    const parts = partsFor(view.key);
    if (push) {
      const next = `${HASH_PREFIX}${parts.map(encodeURIComponent).join("/")}`;
      if (location.hash !== next) history.pushState(history.state, "", `${location.pathname}${location.search}${next}`);
    } else {
      writeHash(parts);
    }
    view.onShown?.();
  }

  for (const view of viewList) {
    const tab = el("button", "tab", view.label);
    tab.type = "button";
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-selected", "false");
    tab.dataset.tabKey = view.key;
    tab.addEventListener("click", () => show(view.key, { push: true }));
    tabs.append(tab);
    buttons.set(view.key, tab);
    const panel = el("div", "tab-panel plugin-tab-panel");
    panel.hidden = true;
    panel.setAttribute("role", "tabpanel");
    panel.dataset.panelKey = view.key;
    panels.set(view.key, panel);
    host.append(panel);
  }
  tabs.setAttribute("aria-label", label || "");
  host.prepend(tabs);

  const fromHash = readHash();
  const wanted = fromHash[0] === id && viewList.some((view) => view.key === fromHash[1]) ? fromHash[1] : viewList[0]?.key;
  show(wanted);

  // Browser back/forward and hand-typed deep links land here too. Only the
  // mounted copy of a group answers: the tab strip is checked against the
  // live document, which drops the listener of a closed drawer or an
  // unloaded panel.
  const onHash = () => {
    const parts = readHash();
    if (parts[0] !== id) return;
    const key = viewList.some((view) => view.key === parts[1]) ? parts[1] : viewList[0]?.key;
    show(key);
  };
  window.addEventListener("hashchange", onHash);
  // Deep links can land while the panel is still mounting (the plugin drawer
  // opens from an async status load); answer the current hash once mounted.
  queueMicrotask(onHash);

  return {
    show,
    tabs,
    panels,
    current: () => readHash()[1],
    /** Release the hash listener; called when the host goes away. */
    dispose: () => window.removeEventListener("hashchange", onHash),
    /** False once the strip left the document (drawer closed). */
    mounted: () => tabs.isConnected,
  };
}
