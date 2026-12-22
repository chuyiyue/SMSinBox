import {
  api,
  closeDrawer,
  emptyState,
  errorBanner,
  formatDateTime,
  initShell,
  isUnauthorized,
  loadNav,
  loadingState,
  logout,
  mountSelect,
  openDrawer,
  openEventStream,
  openModal,
  renderContent,
  toast,
} from "./common.js";
import { ensureDevices, getDevices, noteDeviceSeen, setActiveId } from "./device-store.js";
import { registerView, syncShellHistory } from "./shell.js";
import { isTyping } from "./ui.js";
import { t } from "./i18n.js";
import {
  debounce,
  FALLBACK_MS,
  hasTranslation,
  likePatternBytes,
  maxCursor,
  cursorIsNewer,
  messages,
  PAGE_SIZE,
  previewText,
  rangeSince,
  saveReadSet,
  shownContent,
  state,
  translatedTag,
  unreadable,
  visibleSources,
} from "./inbox-core.js";
import { avatarNode } from "./inbox-avatars.js";
import {
  applySourcePref,
  closeSourcePanel,
  dismissSourceNote,
  initInboxSources,
  loadSourceCatalog,
  openSourcePanel,
  paintSourcePicker,
  retrySourceNote,
  sourceBadge,
} from "./inbox-sources.js";
import { buildDetail, codeChip, initInboxDetail } from "./inbox-detail.js";

let filters;
let rangeButtons;
let manageButton;
let list;
let summary;
let errorBox;
let deviceSelect;
let banner;
let qInput;
let qCount;
let queryError;
let searchNote;
let sourcePicker;
let sourceNote;
let pager;
let pagerInfo;
let pagerPrev;
let pagerNext;
let announcer;
let filterToggle;
let chips;
let media = null;
let viewToken = 0;

function startView() {
  viewToken += 1;
  const token = viewToken;
  resetInbox();
  filters = document.querySelector("#filters");
  manageButton = document.querySelector("#manage-toggle");
  manageButton.addEventListener("click", () => {
    onManageToggle().catch(showError);
  });
  paintManageButton();
  list = document.querySelector("#list");
  summary = document.querySelector("#summary");
  errorBox = document.querySelector("#inbox-error");
  deviceSelect = mountSelect({
    name: "device_id",
    options: deviceOptions(),
    ariaLabel: t("inbox.device"),
  });
  deviceSelect.root.id = "device";
  document.querySelector("#device")?.replaceWith(deviceSelect.root);
  banner = document.querySelector("#live-banner");
  qInput = document.querySelector("input[name=q]");
  qCount = document.querySelector("#q-count");
  queryError = document.querySelector("#query-error");
  searchNote = document.querySelector("#search-note");
  sourcePicker = document.querySelector("#source-picker");
  sourceNote = document.querySelector("#source-note");
  initInboxSources({
    sourcePicker,
    sourceNote,
    isMobile: () => media?.matches ?? false,
    reload: () => loadMessages().catch(showError),
  });
  initInboxDetail({ requestDeleteMessages, reloadCurrentPage, paintManageButton });
  sourcePicker?.addEventListener("click", openSourcePanel);
  sourceNote?.querySelector("#source-note-retry")?.addEventListener("click", retrySourceNote);
  sourceNote?.querySelector("#source-note-close")?.addEventListener("click", dismissSourceNote);
  pager = document.querySelector("#pager");
  pagerInfo = document.querySelector("#pager-info");
  pagerPrev = document.querySelector("#pager-prev");
  pagerNext = document.querySelector("#pager-next");
  announcer = document.querySelector("#live-announcer");
  filterToggle = document.querySelector("#open-filters");
  chips = document.querySelector("#filter-chips");
  rangeButtons = document.querySelectorAll("[data-range]");
  rangeButtons.forEach((button) => {
    button.addEventListener("click", () => {
      const next = button.dataset.range;
      if (!next || state.range === next) return;
      state.range = next;
      paintRangeButtons();
      state.page = 1;
      loadMessages().catch(showError);
    });
  });
  paintRangeButtons();
  // Options that are already cached (previous page load or an earlier visit)
  // paint before any request goes out.
  paintDeviceSelect();
  initShell({
    onLogout() {
      stopRealtime();
      return logout().catch(() => toast(t("inbox.logoutFailed"), { tone: "danger" }));
    },
    onRefresh() {
      banner.hidden = true;
      loadMessages().catch(showError);
    },
    onEscape() {
      closeDrawer();
    },
  });
  // Aligned with the unified mobile drawer breakpoint (< 640px) in tokens.css.
  media = window.matchMedia("(max-width: 639px)");
  media.addEventListener("change", onMedia);
  banner.addEventListener("click", flushPending);
  filterToggle.addEventListener("click", openFilterSheet);
  document.querySelector("#search-note-close")?.addEventListener("click", () => {
    state.dismissedQuery = qInput.value.trim();
    searchNote.hidden = true;
  });
  filters.addEventListener("submit", (event) => {
    event.preventDefault();
    state.page = 1;
    loadMessages().catch(showError);
    if (media.matches) closeDrawer();
  });
  deviceSelect.input.addEventListener("change", () => {
    state.page = 1;
    setActiveId(deviceSelect.value);
    loadMessages().catch(showError);
  });
  const queueSearch = debounce(() => {
    state.page = 1;
    loadMessages().catch(showError);
  }, 300);
  filters.elements.from.addEventListener("input", queueSearch);
  qInput.addEventListener("input", () => {
    paintQueryGuard();
    queueSearch();
  });
  document.addEventListener("keydown", onInboxKey, true);
  pagerPrev.addEventListener("click", () => turnPage(-1));
  pagerNext.addEventListener("click", () => turnPage(1));
  paintSummary();
  paintPager();
  setLive("connecting");
  document.addEventListener("smsinbox:locale", onInboxLocale);
  showSkeleton();
  boot(token).catch((error) => {
    if (token !== viewToken || isUnauthorized(error)) return;
    showError(error);
  });
  return () => {
    if (viewToken === token) viewToken += 1;
    state.listGen += 1;
    stopRealtime();
    closeSourcePanel();
    document.removeEventListener("keydown", onInboxKey, true);
    document.removeEventListener("smsinbox:locale", onInboxLocale);
    document.removeEventListener("visibilitychange", onVisibility);
    media?.removeEventListener("change", onMedia);
    closeDrawer();
  };
}

function onInboxLocale() {
  paintDeviceSelect();
  paintManageButton();
  paintSourcePicker();
  repaintList();
  paintSummary();
  paintPager();
  paintLive();
  paintNotes();
  paintChips();
  paintPending();
  repaintOpenDrawer();
}

function paintNotes() {
  const note = searchNote?.querySelector("span");
  if (note) note.textContent = t("inbox.searchNote");
  if (queryError) queryError.textContent = t("inbox.queryTooLong");
}

function paintLive() {
  setLive(state.liveMode);
}

// Explicit live-connection state machine: each mode names its label key and
// status class, so call sites only pass the mode.
const LIVE_MODES = {
  connecting: { labelKey: "inbox.liveConnecting", className: "" },
  ok: { labelKey: "inbox.liveOk", className: "is-ok" },
  warn: { labelKey: "inbox.liveReconnecting", className: "is-warn" },
  danger: { labelKey: "inbox.liveInterrupted", className: "is-danger" },
  paused: { labelKey: "inbox.livePaused", className: "is-paused" },
};

function deviceOptions() {
  return [{ value: "", label: t("inbox.allDevices") }, ...state.devices.map((device) => ({ value: device.id, label: device.name }))];
}

function paintDeviceSelect() {
  if (!deviceSelect) return;
  deviceSelect.setOptions(deviceOptions(), deviceSelect.value);
  deviceSelect.root.querySelector(".select-toggle")?.setAttribute("aria-label", t("inbox.device"));
}

function repaintList() {
  if (!list) return;
  const rows = [...list.querySelectorAll(".message-row")];
  if (rows.length === 0) {
    const empty = list.querySelector(".empty-state");
    if (empty) empty.replaceWith(inboxEmptyState());
    return;
  }
  const active = document.activeElement;
  const focusId = active instanceof Element && list.contains(active) ? active.closest(".message-row")?.id || "" : "";
  for (const row of rows) {
    const message = messages.get(row.id.replace(/^msg-/, ""));
    if (!message) continue;
    const next = renderMessage(message);
    if (row.classList.contains("is-selected")) next.classList.add("is-selected");
    if (row.classList.contains("is-fresh")) next.classList.add("is-fresh");
    row.replaceWith(next);
  }
  if (focusId) document.getElementById(focusId)?.focus();
}

function repaintOpenDrawer() {
  const drawer = document.querySelector(".ui-drawer");
  if (!drawer) return;
  const title = drawer.querySelector(".ui-drawer-title");
  const closeButton = drawer.querySelector(".ui-drawer-close");
  if (closeButton) closeButton.textContent = t("common.close");
  if (drawer.classList.contains("ui-drawer--filters")) {
    if (title) title.textContent = t("inbox.filter");
    return;
  }
  const message = state.selectedId ? messages.get(state.selectedId) : null;
  if (!message) return;
  if (title) title.textContent = t("inbox.detailTitle");
  const body = drawer.querySelector(".ui-drawer-body");
  if (body) body.replaceChildren(buildDetail(message));
}

function resetInbox() {
  stopRealtime();
  state.page = 1;
  state.total = 0;
  state.loading = false;
  state.cursor = "";
  state.liveMode = "connecting";
  state.failures = 0;
  state.expectReconnect = false;
  state.paused = false;
  state.devices = [];
  state.pending = [];
  state.seen.clear();
  state.dismissedQuery = null;
  state.listGen += 1;
  state.selectedId = "";
  state.range = "all";
  state.manageMode = false;
  state.checked.clear();
  messages.clear();
}

function onMedia(event) {
  if (!event.matches) closeDrawer();
}

function onVisibility() {
  if (document.hidden) {
    state.paused = true;
    stopRealtime();
    setLive("paused");
    return;
  }
  state.paused = false;
  loadMessages({ silent: true })
    .then(() => startRealtime())
    .catch(showError);
}

// Entry sequence (0.2.61): the three independent reads — devices, the source
// catalogue and page 1 of the list — start together instead of one after the
// other, and the identity check that only feeds the sidebar runs beside them.
// The device picker is painted as soon as its own answer lands.
async function boot(token) {
  const params = new URLSearchParams(location.search);
  if (params.get("q") && !qInput.value) qInput.value = params.get("q");
  if (params.get("from") && !filters.elements.from.value) filters.elements.from.value = params.get("from");
  const preferred = params.get("device") || params.get("device_id") || "";
  const identity = loadNav();
  await Promise.all([
    loadDevices(preferred).then((done) => {
      if (!done || token !== viewToken) return;
      paintDeviceSelect();
    }),
    loadSourceCatalog(),
  ]);
  if (token !== viewToken) return;
  await loadMessages();
  if (token !== viewToken) return;
  startRealtime();
  document.addEventListener("visibilitychange", onVisibility);
  await identity;
}

function startRealtime() {
  stopRealtime();
  if (state.paused) return;
  if (!state.cursor) state.cursor = `${Date.now()}:`;
  state.live = openEventStream(state.cursor, {
    onOpen() {
      const wasReconnect = state.expectReconnect;
      state.expectReconnect = false;
      state.failures = 0;
      setLive("ok");
      // After a reconnect the list and counts are refetched; mergeHead and
      // the seen-set deduplicate anything the events already delivered (04 §8).
      if (wasReconnect) loadMessages({ silent: true }).catch(() => {});
    },
    onMessage(message) {
      onLiveMessage(message);
    },
    onBye() {
      state.expectReconnect = true;
      setLive("warn");
    },
    onError() {
      if (state.expectReconnect) {
        state.expectReconnect = false;
        setLive("warn");
        return;
      }
      state.failures += 1;
      if (state.failures > 3) setLive("danger");
      else setLive("warn");
    },
  });
  state.fallback = window.setInterval(() => {
    if (!state.loading) loadMessages({ silent: true }).catch(() => {});
  }, FALLBACK_MS);
}

function stopRealtime() {
  state.live?.close();
  state.live = null;
  window.clearInterval(state.fallback);
  state.fallback = 0;
}

function onLiveMessage(message) {
  // Live arrivals only touch the list. Never close or rebuild the detail
  // drawer here: an open message must stay put while new SMS come in.
  if (message?.device_id) noteDeviceSeen(message.device_id, message.created_at || message.received_at || Date.now());
  if (!message?.id || state.seen.has(message.id)) return;
  remember(message);
  const next = `${message.created_at}:${message.id}`;
  if (cursorIsNewer(next, state.cursor)) state.cursor = next;
  if (!matchesFilters(message) || document.getElementById(`msg-${message.id}`)) return;
  announce(message);
  state.total += 1;
  if (state.page !== 1) {
    // Later pages stay exactly as rendered; only the counts move, and
    // the pager picks the new total up from paintPager.
    paintSummary();
    paintPager();
    return;
  }
  if (nearTop()) {
    prependMessage(message);
    trimToPageSize();
    paintSummary();
    paintPager();
    return;
  }
  state.pending.push(message);
  paintPending();
  paintSummary();
  paintPager();
}

async function loadDevices(preferred = "") {
  const token = viewToken;
  const result = await ensureDevices();
  if (token !== viewToken || result?.stale) return false;
  state.devices = getDevices();
  const current = preferred || deviceSelect.value;
  deviceSelect.setOptions(deviceOptions(), current);
  setActiveId(deviceSelect.value);
  if (!result.ok && state.devices.length === 0) showError(result.error || t("devices.loadFailed"));
  return true;
}

async function loadMessages(options = {}) {
  const silent = options.silent === true;
  if (queryTooLong()) {
    paintQueryGuard();
    list.removeAttribute("aria-busy");
    list.querySelectorAll(".skeleton").forEach((node) => node.remove());
    return;
  }
  if (state.loading && !silent) return;
  const ticket = state.listGen;
  if (!silent) state.listGen = ticket + 1;
  const mine = silent ? ticket : state.listGen;
  if (!silent) state.loading = true;
  // Silent refreshes always probe page 1: on page 1 the fresh head rows
  // merge in; on later pages only the total (and with it the pager)
  // moves, so a page the user is reading never re-renders under them.
  // Explicit loads render exactly one page, replace-style; state.page
  // commits only on success, so a failed turn keeps the old page.
  const page = silent ? 1 : Math.min(Math.max(1, options.page ?? state.page), totalPages());
  try {
    const result = await api(`/api/v1/messages?${queryParams(page)}`);
    if (state.listGen !== mine) return;
    if (!result.response.ok) {
      showError(result.data.error || t("inbox.loadFailed"));
      return;
    }
    clearError();
    state.total = result.data.total || 0;
    const rows = result.data.messages || [];
    for (const message of rows) remember(message);
    const nextCursor = maxCursor(rows);
    if (nextCursor && cursorIsNewer(nextCursor, state.cursor)) state.cursor = nextCursor;
    else if (!state.cursor) state.cursor = `${Date.now()}:`;
    if (silent) {
      if (state.page === 1) mergeHead(rows);
    } else {
      state.page = page;
      replaceMessages(rows);
    }
    paintSearchNote(Boolean(result.data.search_truncated));
    paintSummary();
    paintPager();
    syncUrl();
    paintChips();
    setActiveId(deviceSelect.value);
  } catch (error) {
    if (state.listGen !== mine) return;
    if (isUnauthorized(error)) throw error;
    showError(error);
  } finally {
    if (!silent && state.listGen === mine) {
      state.loading = false;
      list.removeAttribute("aria-busy");
    }
  }
}

function totalPages() {
  return Math.max(1, Math.ceil(state.total / PAGE_SIZE));
}

function paintPager() {
  if (!pager) return;
  pager.hidden = state.total === 0;
  pagerInfo.textContent = t("inbox.pageInfo", { page: state.page, pages: totalPages(), total: state.total });
  pagerPrev.disabled = state.page <= 1;
  pagerNext.disabled = state.page >= totalPages();
}

async function turnPage(delta) {
  const target = state.page + delta;
  if (target < 1 || target > totalPages() || state.loading) return;
  await loadMessages({ page: target }).catch(showError);
  if (state.page === target) window.scrollTo({ top: 0 });
}

// Live prepends and head merges may push the rendered page past
// PAGE_SIZE; the overflow belongs to the next page, so drop it from
// the tail instead of letting the page grow.
function trimToPageSize() {
  const rows = list.querySelectorAll(".message-row");
  for (let index = PAGE_SIZE; index < rows.length; index += 1) rows[index].remove();
}

// After a delete, reload the page the user is on; if the delete
// emptied it, step back to the last page that still has rows.
async function reloadCurrentPage() {
  await loadMessages().catch(showError);
  if (state.page > totalPages()) {
    state.page = totalPages();
    await loadMessages().catch(showError);
  }
}

function replaceMessages(rows) {
  closeDrawer();
  state.pending = [];
  banner.hidden = true;
  paintTitle();
  list.replaceChildren();
  list.removeAttribute("aria-busy");
  if (rows.length === 0) {
    list.append(inboxEmptyState());
    return;
  }
  for (const message of rows) list.append(renderMessage(message));
}

function mergeHead(rows) {
  const fresh = rows.filter((message) => !document.getElementById(`msg-${message.id}`));
  if (fresh.length === 0) return;
  if (nearTop()) {
    for (let index = fresh.length - 1; index >= 0; index -= 1) prependMessage(fresh[index]);
    trimToPageSize();
    return;
  }
  state.pending.push(...[...fresh].reverse());
  paintPending();
  paintSummary();
}

function prependMessage(message) {
  list.querySelector(".empty-state")?.remove();
  const row = renderMessage(message);
  row.classList.add("is-fresh");
  list.prepend(row);
}

function renderMessage(message) {
  messages.set(message.id, message);
  const read = state.read.has(message.id);
  const article = document.createElement("article");
  article.className = `message-row ${read ? "is-read" : "is-unread"}`;
  article.id = `msg-${message.id}`;
  article.tabIndex = 0;
  const senderText = message.from_number || t("inbox.unknownSender");
  const line = document.createElement("div");
  line.className = "message-row-line";
  const senderLine = document.createElement("div");
  senderLine.className = "sender-line";
  if (!read) senderLine.append(unreadDot());
  const sender = document.createElement("div");
  sender.className = "sender";
  sender.textContent = senderText;
  senderLine.append(sender);
  if (message.device_name) {
    const device = document.createElement("span");
    device.className = "message-device";
    device.textContent = message.device_name;
    senderLine.append(device);
  }
  // Every message carries a low-noise source chip with its icon (04 §4); the
  // device source uses the muted variant.
  senderLine.append(sourceBadge(message));
  if (hasTranslation(message)) {
    const tag = document.createElement("span");
    tag.className = "message-translated";
    tag.textContent = translatedTag(message);
    senderLine.append(tag);
  }
  const inlineTime = timeNode(message, "time-inline");
  senderLine.append(inlineTime);
  const preview = document.createElement("div");
  preview.className = "preview";
  if (!unreadable(message)) {
    // The list prefers the translation; the original stays in the detail.
    const previewSource = hasTranslation(message) ? message.translated_content : message.content;
    renderContent(preview, previewText(shownContent(previewSource)), message.code);
  } else preview.textContent = t("inbox.unreadableShort");
  const slot = document.createElement("div");
  slot.className = "chip-slot";
  if (message.code && !unreadable(message)) slot.append(codeChip(message.code));
  line.append(state.manageMode ? rowSelectNode(message) : avatarNode(message, state.devices), senderLine, timeNode(message, "time-end"), preview, slot);
  article.append(line);
  article.addEventListener("click", (event) => {
    if (state.manageMode) {
      // The checkbox itself toggles through its own change event; other
      // row clicks flip it here. The detail drawer never opens in manage mode.
      if (event.target.closest("input, button, a")) return;
      toggleRowSelection(article, message);
      return;
    }
    if (event.target.closest("button, a")) return;
    openMessage(article, message);
  });
  article.addEventListener("keydown", (event) => {
    if (event.target.closest("button, a, input")) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    if (state.manageMode) {
      toggleRowSelection(article, message);
      return;
    }
    openMessage(article, message);
  });
  return article;
}

// Manage mode swaps every row's avatar slot for a checkbox. The toggle
// button next to the range segments is the only way in and out: with
// nothing checked it reads 管理 and exits, with a selection it turns
// into a red 删除（N） that deletes through the shared confirm dialog.
function rowSelectNode(message) {
  const node = document.createElement("div");
  node.className = "avatar message-select";
  const input = document.createElement("input");
  input.type = "checkbox";
  input.className = "message-check";
  input.checked = state.checked.has(message.id);
  input.setAttribute("aria-label", t("inbox.selectMessage"));
  input.addEventListener("change", () => {
    if (input.checked) state.checked.add(message.id);
    else state.checked.delete(message.id);
    paintManageButton();
  });
  node.append(input);
  return node;
}

function toggleRowSelection(article, message) {
  const on = !state.checked.has(message.id);
  if (on) state.checked.add(message.id);
  else state.checked.delete(message.id);
  const input = article.querySelector(".message-check");
  if (input) input.checked = on;
  paintManageButton();
}

function repaintRowSlots() {
  for (const row of list.querySelectorAll(".message-row")) {
    const message = messages.get(row.id.replace(/^msg-/, ""));
    if (!message) continue;
    const line = row.querySelector(".message-row-line");
    const current = line?.querySelector(".avatar");
    if (!line || !current) continue;
    current.replaceWith(state.manageMode ? rowSelectNode(message) : avatarNode(message, state.devices));
  }
}

function paintManageButton() {
  if (!manageButton) return;
  const count = state.checked.size;
  const deleting = state.manageMode && count > 0;
  manageButton.textContent = deleting ? t("inbox.deleteCount", { count }) : t("inbox.manage");
  manageButton.classList.toggle("danger", deleting);
  manageButton.setAttribute("aria-pressed", String(state.manageMode));
}

function exitManageMode() {
  state.manageMode = false;
  state.checked.clear();
  repaintRowSlots();
  paintManageButton();
}

async function onManageToggle() {
  if (!state.manageMode) {
    state.manageMode = true;
    state.checked.clear();
    repaintRowSlots();
    paintManageButton();
    return;
  }
  if (state.checked.size === 0) {
    exitManageMode();
    return;
  }
  const ids = [...state.checked];
  const confirmed = await openModal({
    title: t("inbox.deleteTitle"),
    body: t("inbox.deleteManyConfirm", { count: ids.length }),
    confirmLabel: t("common.delete"),
    danger: true,
  });
  if (!confirmed) return;
  const outcome = await requestDeleteMessages(ids);
  if (!outcome.ok) {
    toast(outcome.error, { tone: "danger" });
    return;
  }
  exitManageMode();
  await reloadCurrentPage();
  toast(t("inbox.deletedCount", { count: outcome.deleted }));
}

async function requestDeleteMessages(ids) {
  const result = await api("/api/v1/messages/delete", {
    method: "POST",
    body: JSON.stringify({ ids }),
  });
  if (!result.response.ok) return { ok: false, error: result.data?.error || t("inbox.deleteFailed") };
  return { ok: true, deleted: result.data?.deleted ?? ids.length };
}

function openMessage(article, message) {
  state.selectedId = message.id;
  markRead(message.id, article);
  for (const row of list.querySelectorAll(".message-row.is-selected")) row.classList.remove("is-selected");
  article.classList.add("is-selected");
  showDrawer(message);
}

function showDrawer(message) {
  openDrawer({
    title: t("inbox.detailTitle"),
    bodyHTML: buildDetail(message),
  });
}

function openFilterSheet() {
  const parent = filters.parentElement;
  const nextSibling = filters.nextSibling;
  const body = document.createElement("div");
  body.className = "inbox-filter-sheet";
  body.append(filters);
  filterToggle.setAttribute("aria-expanded", "true");
  const drawer = openDrawer({
    title: t("inbox.filter"),
    bodyHTML: body,
    onClose() {
      parent.insertBefore(filters, nextSibling);
      filterToggle.setAttribute("aria-expanded", "false");
    },
  });
  drawer.classList.add("ui-drawer--filters");
}

function inboxEmptyState() {
  // Three distinct empty states (04 §4): no source selected at all, filters
  // with no match, and load failures (the error banner, not this list).
  if (state.sourcePref.mode === "custom" && state.sourcePref.sourceIds.length === 0) {
    const restore = document.createElement("button");
    restore.type = "button";
    restore.className = "button";
    restore.textContent = t("inbox.sourceEmptyRestore");
    restore.addEventListener("click", () => applySourcePref({ mode: "all", sourceIds: [] }));
    return emptyState({
      title: t("inbox.sourceEmptyTitle"),
      text: t("inbox.sourceEmptyText"),
      actions: [restore],
    });
  }
  const filtered = Boolean(deviceSelect.value || filters.elements.from.value.trim() || qInput.value.trim() || state.range !== "all" || state.sourcePref.mode === "custom");
  if (filtered) {
    return emptyState({
      title: t("inbox.emptyFilteredTitle"),
      text: t("inbox.emptyFilteredText"),
    });
  }
  if (state.devices.length === 0) {
    const link = document.createElement("a");
    link.className = "button";
    link.href = "/devices.html";
    link.textContent = t("inbox.addDevice");
    const box = emptyState({
      title: t("inbox.emptyTitle"),
      text: t("inbox.emptyNoDevice"),
      actions: [link],
    });
    const steps = document.createElement("ol");
    steps.className = "steps";
    for (const line of [t("inbox.stepCreate"), t("inbox.stepSetup"), t("inbox.stepTest")]) {
      const item = document.createElement("li");
      item.textContent = line;
      steps.append(item);
    }
    box.insertBefore(steps, box.querySelector(".empty-actions"));
    return box;
  }
  const link = document.createElement("a");
  link.className = "button";
  link.href = "/devices.html";
  link.textContent = t("inbox.stepTest");
  return emptyState({
    title: t("inbox.emptyTitle"),
    text: t("inbox.emptyReady"),
    actions: [link],
  });
}

function showSkeleton() {
  list.setAttribute("aria-busy", "true");
  list.replaceChildren();
  list.append(loadingState({ count: 6 }));
}

function timeNode(message, extra) {
  const time = document.createElement("time");
  time.className = `time ${extra}`;
  const at = Number(message.received_at);
  if (Number.isFinite(at) && at > 0) {
    time.dateTime = new Date(at).toISOString();
    time.textContent = formatDateTime(at);
  }
  return time;
}

function queryParams(page) {
  const params = new URLSearchParams();
  if (deviceSelect.value) params.set("device_id", deviceSelect.value);
  const from = String(filters.elements.from.value || "").trim();
  if (from) params.set("from", from);
  const query = String(qInput.value || "").trim();
  if (query && !queryTooLong()) params.set("q", query);
  const since = rangeSince();
  if (since != null) params.set("since", String(since));
  const visible = visibleSources();
  if (visible !== null) {
    // New client contract (04 §7): custom mode plus repeated source params.
    params.set("sourceMode", "custom");
    for (const id of visible) params.append("source", id);
  }
  params.set("page", String(page));
  params.set("page_size", String(PAGE_SIZE));
  return params;
}

function syncUrl() {
  const params = queryParams(1);
  params.delete("page");
  params.delete("page_size");
  const next = params.toString();
  const url = next ? `/?${next}` : "/";
  if (`${location.pathname}${location.search}` !== url) history.replaceState({ shell: 1 }, "", url);
  syncShellHistory();
}

function paintRangeButtons() {
  rangeButtons?.forEach((button) => {
    const active = button.dataset.range === state.range;
    button.setAttribute("aria-pressed", String(active));
    button.classList.toggle("is-active", active);
  });
}

function paintChips() {
  chips.replaceChildren();
  if (deviceSelect.value) {
    const deviceLabel = t("inbox.device");
    chips.append(filterChip(deviceLabel, deviceSelect.label || deviceLabel, () => {
      deviceSelect.value = "";
      state.page = 1;
      loadMessages().catch(showError);
    }));
  }
  const from = String(filters.elements.from.value || "").trim();
  if (from) {
    chips.append(filterChip(t("inbox.number"), from, () => {
      filters.elements.from.value = "";
      state.page = 1;
      loadMessages().catch(showError);
    }));
  }
  const query = String(qInput.value || "").trim();
  if (query) {
    chips.append(filterChip(t("inbox.chipSearch"), query, () => {
      qInput.value = "";
      paintQueryGuard();
      state.page = 1;
      loadMessages().catch(showError);
    }));
  }
  if (state.range !== "all") {
    chips.append(filterChip(t("inbox.chipTime"), rangeLabel(state.range), () => {
      state.range = "all";
      paintRangeButtons();
      state.page = 1;
      loadMessages().catch(showError);
    }));
  }
}

function rangeLabel(range) {
  if (range === "today") return t("inbox.rangeToday");
  if (range === "7d") return t("inbox.range7d");
  return t("inbox.rangeAll");
}

function filterChip(label, value, onRemove) {
  const chip = document.createElement("span");
  chip.className = "filter-chip";
  chip.append(t("inbox.chipValue", { label, value }));
  const button = document.createElement("button");
  button.type = "button";
  button.setAttribute("aria-label", t("inbox.removeFilter", { label }));
  button.textContent = "×";
  button.addEventListener("click", onRemove);
  chip.append(button);
  return chip;
}

function paintQueryGuard() {
  const bytes = likePatternBytes(qInput.value);
  const tooLong = bytes > 50;
  qInput.classList.toggle("is-invalid", tooLong);
  queryError.hidden = !tooLong;
  const near = bytes >= 40;
  qCount.hidden = !near;
  qCount.textContent = `${bytes}/50`;
}

function queryTooLong() {
  return likePatternBytes(qInput.value) > 50;
}

function paintSearchNote(truncated) {
  const query = qInput.value.trim();
  if (!truncated || !query) {
    searchNote.hidden = true;
    return;
  }
  searchNote.hidden = state.dismissedQuery === query;
}

function paintSummary() {
  summary.textContent = t("inbox.summary", { count: state.total });
}

function paintPending() {
  const count = state.pending.length;
  banner.hidden = count === 0;
  banner.textContent = t("inbox.newCount", { count });
  paintTitle();
}

function paintTitle() {
  const base = t("inbox.documentTitle");
  document.title = state.pending.length ? `(${state.pending.length}) ${base}` : base;
}

function flushPending() {
  const batch = state.pending.splice(0);
  for (const message of batch) prependMessage(message);
  trimToPageSize();
  banner.hidden = true;
  paintTitle();
  paintSummary();
  window.scrollTo({ top: 0, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
}

function announce(message) {
  const sender = message.from_number || t("inbox.unknownSender");
  announcer.textContent = t("inbox.announced", { sender });
}

function remember(message) {
  if (message?.id) state.seen.add(message.id);
}

function unreadDot() {
  const dot = document.createElement("span");
  dot.className = "unread-dot";
  dot.setAttribute("role", "img");
  dot.setAttribute("aria-label", t("inbox.unread"));
  return dot;
}

function markRead(id, article) {
  if (!state.read.has(id)) {
    state.read.add(id);
    saveReadSet();
  }
  article?.classList.remove("is-unread");
  article?.classList.add("is-read");
  article?.querySelector(".unread-dot")?.remove();
}

function matchesFilters(message) {
  const sources = visibleSources();
  if (sources !== null && !sources.includes(message.source_type)) return false;
  const since = rangeSince();
  if (since != null && (message.received_at || 0) < since) return false;
  const device = deviceSelect.value;
  const from = String(filters.elements.from.value || "").trim();
  const query = String(qInput.value || "").trim().toLowerCase();
  if (device && message.device_id !== device) return false;
  if (from && message.from_number !== from) return false;
  if (query && !queryTooLong()) {
    const haystack = `${message.content}\n${message.from_number}\n${message.code || ""}`.toLowerCase();
    return haystack.includes(query);
  }
  return true;
}

function nearTop() {
  return window.scrollY < 80;
}

function setLive(mode) {
  state.liveMode = mode;
  const live = LIVE_MODES[mode] || LIVE_MODES.connecting;
  const node = document.querySelector("#live-status");
  const label = document.querySelector("#live-status-text");
  if (label) label.textContent = t(live.labelKey);
  node?.classList.remove("is-ok", "is-warn", "is-danger", "is-paused");
  if (live.className) node?.classList.add(live.className);
}

function showError(reason) {
  const message = reason instanceof Error ? t("inbox.loadFailedRetry") : String(reason || t("inbox.loadFailed"));
  errorBanner(errorBox, message, () => {
    loadMessages().catch(showError);
  });
  list.removeAttribute("aria-busy");
  list.querySelectorAll(".skeleton").forEach((node) => node.remove());
}

function clearError() {
  errorBox.hidden = true;
  errorBox.replaceChildren();
}

function onInboxKey(event) {
  if (document.querySelector(".modal-root, dialog[open], .ui-drawer")) return;
  if (event.key === "Escape" && document.activeElement === qInput) {
    event.stopPropagation();
    if (qInput.value) {
      qInput.value = "";
      paintQueryGuard();
      state.page = 1;
      loadMessages().catch(showError);
    }
    qInput.blur();
    document.querySelector(".topbar")?.classList.remove("is-searching");
    return;
  }
  if (isTyping(event.target)) return;
  const rows = [...list.querySelectorAll(".message-row")];
  if (event.key === "j" || event.key === "k") {
    if (rows.length === 0) return;
    event.preventDefault();
    const current = rows.findIndex((row) => row.id === `msg-${state.selectedId}`);
    const next = event.key === "j" ? Math.min(rows.length - 1, current + 1) : Math.max(0, current < 0 ? 0 : current - 1);
    const row = rows[next];
    state.selectedId = row.id.replace(/^msg-/, "");
    for (const item of rows) item.classList.toggle("is-selected", item === row);
    row.classList.add("is-selected");
    row.focus();
    row.scrollIntoView({ block: "nearest" });
  } else if (event.key === "Enter" && state.selectedId) {
    const row = document.getElementById(`msg-${state.selectedId}`);
    const message = messages.get(state.selectedId);
    if (!row || !message || event.target.closest("button, a")) return;
    // A focused row already handles Enter on its own; don't toggle twice.
    if (event.target.closest(".message-row")) return;
    event.preventDefault();
    openMessage(row, message);
  } else if (event.key === "c" && state.selectedId) {
    const message = messages.get(state.selectedId);
    if (!message?.code) return;
    event.preventDefault();
    document.querySelector(`#msg-${CSS.escape(state.selectedId)} .message-codechip`)?.click();
  }
}

registerView("/", startView);
