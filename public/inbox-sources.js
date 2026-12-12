// Inbox message-source multi-select (04 §4/§5), split out of inbox.js (0.2.51).
//
// Preference semantics: {mode:'all'} includes every source, including future
// ones; {mode:'custom', sourceIds} is an exact match, and custom with an empty
// list shows no messages at all (never a silent fallback to all). Checking or
// unchecking a single item switches to custom; the select-all and
// restore-default buttons switch back to all. The server stores the
// preference per user; a read failure falls back to all sources with a hint,
// and a save failure keeps the local selection with a retry (04 §5).
import { api, closeDrawer, openDrawer } from "./common.js";
import { positionAnchoredPanel } from "./ui.js";
import { t } from "./i18n.js";
import { state, visibleSources } from "./inbox-core.js";

let sourcePicker = null;
let sourceNote = null;
let sourcePanel = null;
let sourceNoteKind = "save";
// Injected by inbox.js: the media query, and a reload that refetches page 1.
let isMobile = () => false;
let reload = () => {};

export function initInboxSources(options) {
  sourcePicker = options.sourcePicker;
  sourceNote = options.sourceNote;
  isMobile = options.isMobile;
  reload = options.reload;
}

function sourceLabel(entry) {
  const label = t(entry.labelKey);
  return label === entry.labelKey ? entry.type : label;
}

export function messageSourceLabel(type) {
  const entry = state.sourceCatalog.find((item) => item.type === type);
  if (entry) return sourceLabel(entry);
  const raw = t(`source.${type}`);
  return raw === `source.${type}` ? t("source.unknown") : raw;
}

function messageSourceIcon(type) {
  const entry = state.sourceCatalog.find((item) => item.type === type);
  return entry?.iconKey || (type === "device" ? "icon-smartphone" : null);
}

export function sourceBadge(message) {
  const type = message.source_type || "device";
  const badge = document.createElement("span");
  badge.className = `message-source${type === "device" ? " is-device" : ""}`;
  const iconKey = messageSourceIcon(type);
  if (iconKey) {
    const icon = document.createElement("span");
    icon.className = "message-source-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.innerHTML = `<svg class="icon" viewBox="0 0 24 24"><use href="/icons.svg#${iconKey}"/></svg>`;
    badge.append(icon);
  }
  badge.append(messageSourceLabel(type));
  return badge;
}

function sourceStatusLabel(entry) {
  if (entry.status === "disabled") return t("inbox.sourceStatusDisabled");
  if (entry.status === "not-built") return t("inbox.sourceStatusNotBuilt");
  return "";
}

function isCheckedSource(type) {
  if (state.sourcePref.mode !== "custom") return true;
  return state.sourcePref.sourceIds.includes(type);
}

export function paintSourcePicker() {
  if (!sourcePicker) return;
  let label;
  if (state.sourcePref.mode !== "custom") {
    label = t("inbox.sourceAll");
  } else {
    const ids = state.sourcePref.sourceIds;
    if (ids.length === 1) {
      const entry = state.sourceCatalog.find((item) => item.type === ids[0]);
      label = entry ? sourceLabel(entry) : ids[0];
    } else {
      label = t("inbox.sourceSelected", { n: ids.length });
    }
  }
  sourcePicker.textContent = label;
  sourcePicker.title = state.sourceCatalogFailed ? t("inbox.sourceLoadFailed") : t("inbox.sourcePicker");
}

export function paintSourceNote(kind) {
  if (!sourceNote) return;
  sourceNoteKind = kind;
  const span = sourceNote.querySelector("span");
  const retry = sourceNote.querySelector("#source-note-retry");
  if (span) span.textContent = kind === "save" ? t("inbox.sourceSaveFailed") : t("inbox.sourceLoadFailed");
  if (retry) retry.textContent = t("inbox.sourceRetry");
  sourceNote.hidden = false;
}

export function retrySourceNote() {
  if (sourceNoteKind === "save") persistSourcePref().catch(() => {});
  else loadSourceCatalog().catch(() => {});
}

export function dismissSourceNote() {
  if (sourceNote) sourceNote.hidden = true;
}

export async function loadSourceCatalog() {
  try {
    const result = await api("/api/v1/inbox/sources");
    if (!result.response.ok) throw new Error("sources");
    state.sourceCatalog = result.data.sources || [];
    const pref = result.data.preference;
    if (pref && (pref.mode === "all" || pref.mode === "custom") && Array.isArray(pref.sourceIds)) {
      state.sourcePref = { mode: pref.mode, sourceIds: [...pref.sourceIds] };
    }
    state.sourceCatalogFailed = false;
    if (sourceNote && sourceNoteKind === "load") sourceNote.hidden = true;
  } catch {
    // Catalog/preference read failure: use the default (all sources) and
    // hint at it; the inbox itself keeps working (04 §5).
    state.sourceCatalog = [];
    state.sourcePref = { mode: "all", sourceIds: [] };
    state.sourceCatalogFailed = true;
    paintSourceNote("load");
  }
  paintSourcePicker();
}

export async function persistSourcePref() {
  try {
    const result = await api("/api/v1/me/preferences", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ inbox_sources: state.sourcePref }),
    });
    if (!result.response.ok) throw new Error("save");
    if (sourceNote && sourceNoteKind === "save") sourceNote.hidden = true;
  } catch {
    // Save failed: the selection stays applied on this page; offer a retry so
    // the preference is not silently lost (04 §5).
    paintSourceNote("save");
  }
}

export function applySourcePref(pref) {
  state.sourcePref = pref;
  paintSourcePicker();
  syncSourcePanelChecks();
  persistSourcePref().catch(() => {});
  // Switching the filter resets pagination; the stale-response guard in
  // loadMessages (listGen) cancels the previous page's effect (04 §4/§8).
  state.page = 1;
  reload();
}

// Desktop: an anchored dropdown panel. Mobile: the bottom sheet (the same
// drawer the mobile filters use). Both are plain checkboxes with readable
// labels, so they are fully keyboard operable (04 §4).
export function openSourcePanel() {
  if (isMobile()) {
    const body = document.createElement("div");
    body.className = "inbox-filter-sheet source-sheet";
    body.append(buildSourcePanelBody());
    openDrawer({ title: t("inbox.sourcePicker"), bodyHTML: body });
    return;
  }
  closeSourcePanel();
  const panel = buildSourcePanelBody();
  panel.classList.add("source-panel");
  panel.setAttribute("role", "group");
  panel.setAttribute("aria-label", t("inbox.sourcePicker"));
  document.body.append(panel);
  positionAnchoredPanel(sourcePicker, panel);
  const onPointer = (event) => {
    if (!panel.contains(event.target) && event.target !== sourcePicker) closeSourcePanel();
  };
  const onKey = (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    closeSourcePanel();
    sourcePicker.focus();
  };
  document.addEventListener("pointerdown", onPointer);
  document.addEventListener("keydown", onKey, true);
  panel.cleanup = () => {
    document.removeEventListener("pointerdown", onPointer);
    document.removeEventListener("keydown", onKey, true);
  };
  sourcePanel = panel;
  sourcePicker.setAttribute("aria-expanded", "true");
  panel.querySelector("input[type=checkbox]")?.focus();
}

export function closeSourcePanel() {
  if (!sourcePanel) return;
  sourcePanel.cleanup?.();
  sourcePanel.remove();
  sourcePanel = null;
  sourcePicker?.setAttribute("aria-expanded", "false");
}

export function buildSourcePanelBody() {
  const body = document.createElement("div");
  body.className = "source-panel-body";
  if (state.sourceCatalogFailed) {
    body.append(buildSourcePanelFailed());
    return body;
  }
  const listEl = document.createElement("div");
  listEl.className = "source-panel-list";
  for (const entry of state.sourceCatalog) {
    listEl.append(buildSourceOption(entry));
  }
  body.append(listEl);
  const footer = document.createElement("div");
  footer.className = "source-panel-actions";
  footer.append(
    sourcePanelButton("inbox.sourceSelectAll", () => applySourcePref({ mode: "all", sourceIds: [] })),
    sourcePanelButton("inbox.sourceClear", () => applySourcePref({ mode: "custom", sourceIds: [] })),
    sourcePanelButton("inbox.sourceRestore", () => applySourcePref({ mode: "all", sourceIds: [] })),
  );
  body.append(footer);
  const note = document.createElement("p");
  note.className = "source-panel-note";
  note.textContent = t("inbox.sourceSemantics");
  body.append(note);
  return body;
}

function buildSourcePanelFailed() {
  const box = document.createElement("div");
  box.className = "source-panel-failed";
  const text = document.createElement("p");
  text.textContent = t("inbox.sourceLoadFailed");
  const retry = sourcePanelButton("inbox.sourceRetry", () => {
    loadSourceCatalog()
      .then(() => {
        // The retry lives inside the mobile sheet drawer; close it too.
        closeDrawer();
        closeSourcePanel();
        openSourcePanel();
      })
      .catch(() => {});
  });
  box.append(text, retry);
  return box;
}

function sourcePanelButton(key, onClick) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "secondary";
  button.textContent = t(key);
  button.addEventListener("click", onClick);
  return button;
}

function buildSourceOption(entry) {
  const label = document.createElement("label");
  label.className = "source-option";
  const box = document.createElement("input");
  box.type = "checkbox";
  box.checked = isCheckedSource(entry.type);
  box.dataset.source = entry.type;
  const status = sourceStatusLabel(entry);
  box.setAttribute("aria-label", `${sourceLabel(entry)}${status ? `（${status}）` : ""}，${entry.count ?? 0}`);
  box.addEventListener("change", () => {
    // Manual toggles always land in custom mode — even selecting every
    // listed item stays custom, so future sources are not auto-included
    // (04 §5).
    const next = new Set(state.sourcePref.mode === "custom" ? state.sourcePref.sourceIds : state.sourceCatalog.map((item) => item.type));
    if (box.checked) next.add(entry.type);
    else next.delete(entry.type);
    applySourcePref({ mode: "custom", sourceIds: [...next] });
  });
  label.append(box);
  if (entry.iconKey) {
    const icon = document.createElement("span");
    icon.className = "source-option-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.innerHTML = `<svg class="icon" viewBox="0 0 24 24"><use href="/icons.svg#${entry.iconKey}"/></svg>`;
    label.append(icon);
  }
  const name = document.createElement("span");
  name.className = "source-option-name";
  name.textContent = sourceLabel(entry);
  label.append(name);
  if (status) {
    const stateTag = document.createElement("span");
    stateTag.className = "source-option-status";
    stateTag.textContent = status;
    label.append(stateTag);
  }
  const count = document.createElement("span");
  count.className = "source-option-count";
  count.textContent = `${entry.count ?? 0}`;
  label.append(count);
  return label;
}

function syncSourcePanelChecks() {
  const root = sourcePanel || document.querySelector(".ui-drawer .source-panel-body");
  if (!root) return;
  for (const box of root.querySelectorAll("input[type=checkbox][data-source]")) {
    box.checked = isCheckedSource(box.dataset.source);
  }
}

export { visibleSources };
