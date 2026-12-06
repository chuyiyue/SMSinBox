import {
  api,
  closeDrawer,
  CodeChip,
  emptyState,
  errorBanner,
  flashLabel,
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
  receivedStamp,
  renderContent,
  toast,
} from "./common.js";
import { ensureDevices, getDevices, noteDeviceSeen, setActiveId } from "./device-store.js";
import { sidebarDeviceIcon } from "./device-panel.js";
import { registerView, syncShellHistory } from "./shell.js";
import { isTyping } from "./ui.js";
import { t } from "./i18n.js";

const PAGE_SIZE = 20;
const FALLBACK_MS = 30_000;
const UNREADABLE = "无法解密这条短信。请确认 CONTENT_KEY 与写入时一致。";
const READ_KEY = "smsinbox-inbox-read";
const READ_LIMIT = 500;
const state = {
  page: 1,
  total: 0,
  loading: false,
  live: null,
  fallback: 0,
  cursor: "",
  liveMode: "connecting",
  failures: 0,
  expectReconnect: false,
  paused: false,
  devices: [],
  pending: [],
  seen: new Set(),
  dismissedQuery: null,
  listGen: 0,
  selectedId: "",
  range: "all",
  read: loadReadSet(),
  manageMode: false,
  checked: new Set(),
  sourceCatalog: [],
  sourcePref: { mode: "all", sourceIds: [] },
  sourceCatalogFailed: false,
};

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
let sourcePanel = null;
let pager;
let pagerInfo;
let pagerPrev;
let pagerNext;
let announcer;
let filterToggle;
let chips;
let media = null;
const messages = new Map();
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
  sourcePicker?.addEventListener("click", openSourcePanel);
  sourceNote?.querySelector("#source-note-retry")?.addEventListener("click", () => {
    if (sourceNoteKind === "save") persistSourcePref().catch(() => {});
    else loadSourceCatalog().catch(() => {});
  });
  sourceNote?.querySelector("#source-note-close")?.addEventListener("click", () => {
    sourceNote.hidden = true;
  });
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
  setLive(t("inbox.liveConnecting"), "connecting");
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
  setLive(liveLabel(state.liveMode), state.liveMode);
}

function liveLabel(mode) {
  if (mode === "ok") return t("inbox.liveOk");
  if (mode === "paused") return t("inbox.livePaused");
  if (mode === "danger") return t("inbox.liveInterrupted");
  if (mode === "warn") return t("inbox.liveReconnecting");
  return t("inbox.liveConnecting");
}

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
    setLive(t("inbox.livePaused"), "paused");
    return;
  }
  state.paused = false;
  loadMessages({ silent: true })
    .then(() => startRealtime())
    .catch(showError);
}

async function boot(token) {
  const params = new URLSearchParams(location.search);
  if (params.get("q") && !qInput.value) qInput.value = params.get("q");
  if (params.get("from") && !filters.elements.from.value) filters.elements.from.value = params.get("from");
  const preferred = params.get("device") || params.get("device_id") || "";
  await loadDevices(preferred);
  if (token !== viewToken) return;
  await loadSourceCatalog();
  if (token !== viewToken) return;
  await loadMessages();
  if (token !== viewToken) return;
  startRealtime();
  document.addEventListener("visibilitychange", onVisibility);
  await loadNav();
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
      setLive(t("inbox.liveOk"), "ok");
      // After a reconnect the list and counts are refetched; mergeHead and
      // the seen-set deduplicate anything the events already delivered (04 §8).
      if (wasReconnect) loadMessages({ silent: true }).catch(() => {});
    },
    onMessage(message) {
      onLiveMessage(message);
    },
    onBye() {
      state.expectReconnect = true;
      setLive(t("inbox.liveReconnecting"), "warn");
    },
    onError() {
      if (state.expectReconnect) {
        state.expectReconnect = false;
        setLive(t("inbox.liveReconnecting"), "warn");
        return;
      }
      state.failures += 1;
      if (state.failures > 3) setLive(t("inbox.liveInterrupted"), "danger");
      else setLive(t("inbox.liveReconnecting"), "warn");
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
  if (token !== viewToken || result?.stale) return;
  state.devices = getDevices();
  const current = preferred || deviceSelect.value;
  deviceSelect.setOptions(deviceOptions(), current);
  setActiveId(deviceSelect.value);
  if (!result.ok && state.devices.length === 0) showError(result.error || t("devices.loadFailed"));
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
  line.append(state.manageMode ? rowSelectNode(message) : avatarNode(message), senderLine, timeNode(message, "time-end"), preview, slot);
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
    current.replaceWith(state.manageMode ? rowSelectNode(message) : avatarNode(message));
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

function buildDetail(message) {
  const wrap = document.createElement("div");
  wrap.className = "message-detail-inner";

  const meta = document.createElement("div");
  meta.className = "ui-drawer-meta message-detail-meta";
  meta.append(
    detailRow(t("inbox.fromLabel"), message.from_number || t("inbox.unknownSender")),
    detailRow(t("inbox.device"), message.device_name || message.device_id || t("inbox.unknownDevice")),
    detailRow(t("inbox.source"), messageSourceLabel(message.source_type || "device")),
  );
  // Temp-number messages link to their order via source_ref (04 §2/§4); the
  // console reader is the admin, so the reference is shown as-is.
  if (message.source_type === "sms-activation" && message.source_ref) {
    meta.append(detailRow(t("inbox.linkedOrder"), `#${message.source_ref}`));
  }
  const stamp = receivedStamp(message.received_at);
  if (stamp) meta.append(detailRow(t("inbox.receivedLabel"), formatDateTime(message.received_at) || stamp));
  wrap.append(meta);

  if (unreadable(message)) {
    const warn = document.createElement("div");
    warn.className = "callout warn";
    warn.textContent = t("inbox.unreadableDetail");
    wrap.append(warn);
  } else {
    if (message.code) {
      const codeBlock = document.createElement("section");
      codeBlock.className = "message-card";
      codeBlock.append(
        cardHead(t("inbox.codeHeading"), cardCopyButton(t("inbox.copyCode"), message.code, t("common.copiedCode", { code: message.code }))),
        CodeChip(message.code),
      );
      wrap.append(codeBlock);
    }
    if (hasTranslation(message)) {
      const translatedCard = document.createElement("section");
      translatedCard.className = "message-card";
      const translatedBody = document.createElement("p");
      translatedBody.className = "content";
      translatedBody.dir = "auto";
      translatedBody.textContent = message.translated_content;
      const translatedNote = document.createElement("p");
      translatedNote.className = "message-card-note";
      translatedNote.textContent = translatedTag(message);
      translatedCard.append(
        cardHead(t("inbox.translationHeading"), cardCopyButton(t("inbox.copyTranslation"), message.translated_content, t("inbox.translationCopied"))),
        translatedBody,
        translatedNote,
      );
      wrap.append(translatedCard);
    }
    const contentCard = document.createElement("section");
    contentCard.className = "message-card";
    const content = document.createElement("p");
    content.className = "content";
    content.dir = "auto";
    renderContent(content, shownContent(message.content), message.code);
    contentCard.append(
      cardHead(t("inbox.bodyHeading"), cardCopyButton(t("inbox.copyOriginal"), message.content, t("inbox.originalCopied"))),
      content,
    );
    wrap.append(contentCard);
  }

  const del = document.createElement("button");
  del.type = "button";
  del.className = "danger message-detail-delete";
  del.textContent = t("inbox.deleteMessage");
  del.addEventListener("click", async (event) => {
    event.stopPropagation();
    const confirmed = await openModal({
      title: t("inbox.deleteTitle"),
      body: t("inbox.deleteOneConfirm"),
      confirmLabel: t("common.delete"),
      danger: true,
    });
    if (!confirmed) return;
    const outcome = await requestDeleteMessages([message.id]);
    if (!outcome.ok) {
      toast(outcome.error, { tone: "danger" });
      return;
    }
    state.checked.delete(message.id);
    paintManageButton();
    closeDrawer();
    await reloadCurrentPage();
    toast(t("inbox.deletedCount", { count: outcome.deleted }));
  });
  wrap.append(del);

  wrap.append(rawJsonFold(message));
  return wrap;
}

function cardHead(title, copyButton) {
  const head = document.createElement("div");
  head.className = "message-card-head";
  const label = document.createElement("h3");
  label.className = "message-card-title";
  label.textContent = title;
  head.append(label);
  if (copyButton) head.append(copyButton);
  return head;
}

function cardCopyButton(label, value, doneText) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "ghost message-card-copy";
  button.textContent = label;
  button.addEventListener("click", async (event) => {
    event.stopPropagation();
    const copied = await flashLabel(button, value || "", label);
    if (copied) toast(doneText);
    else toast(t("common.copyFailed"), { tone: "danger" });
  });
  return button;
}

function detailRow(label, value) {
  const row = document.createElement("div");
  row.className = "ui-drawer-meta-row";
  const dt = document.createElement("span");
  dt.className = "ui-drawer-meta-label";
  dt.textContent = label;
  const dd = document.createElement("span");
  dd.className = "ui-drawer-meta-value";
  dd.textContent = value;
  row.append(dt, dd);
  return row;
}

function rawJsonFold(message) {
  const details = document.createElement("details");
  details.className = "fold message-raw";
  const summary = document.createElement("summary");
  summary.textContent = t("inbox.rawJson");
  const pre = document.createElement("pre");
  pre.className = "code-block";
  pre.textContent = JSON.stringify(message, null, 2);
  details.append(summary, pre);
  return details;
}

function codeChip(code) {
  const chip = document.createElement("button");
  chip.type = "button";
  chip.className = "message-codechip";
  chip.title = t("inbox.copyCode");
  chip.setAttribute("aria-label", t("inbox.copyCodeValue", { code }));
  const value = document.createElement("span");
  value.className = "ui-codechip-code";
  value.textContent = code;
  chip.append(value);
  chip.addEventListener("click", async (event) => {
    event.stopPropagation();
    const copied = await flashLabel(value, code, code);
    if (copied) toast(t("common.copiedCode", { code }));
    else toast(t("common.copyFailed"), { tone: "danger" });
  });
  return chip;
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

// Calling-code prefix → ISO country for the row avatar flag. Matching is
// longest-prefix first, so +852 resolves to hk before any shorter rule
// and +1 stays us. Only these countries ship a flag file in /flags.
const DIAL_CODE_COUNTRIES = [
  ["852", "hk"], ["886", "tw"], ["358", "fi"], ["353", "ie"], ["351", "pt"],
  ["971", "ae"], ["972", "il"],
  ["86", "cn"], ["44", "gb"], ["81", "jp"], ["82", "kr"], ["65", "sg"],
  ["61", "au"], ["49", "de"], ["33", "fr"], ["39", "it"], ["34", "es"],
  ["91", "in"], ["66", "th"], ["84", "vn"], ["62", "id"], ["60", "my"],
  ["63", "ph"], ["31", "nl"], ["41", "ch"], ["46", "se"], ["47", "no"],
  ["45", "dk"], ["48", "pl"], ["90", "tr"], ["55", "br"], ["52", "mx"],
  ["27", "za"], ["64", "nz"], ["30", "gr"], ["43", "at"], ["32", "be"],
  ["7", "ru"], ["1", "us"],
];
const DIAL_CODE_MAP = new Map(DIAL_CODE_COUNTRIES);

function flagCountryForNumber(from) {
  const text = String(from ?? "").trim();
  if (!text.startsWith("+")) return null;
  const digits = text.slice(1).replace(/\D/g, "");
  for (const length of [3, 2, 1]) {
    const hit = DIAL_CODE_MAP.get(digits.slice(0, length));
    if (hit) return hit;
  }
  return null;
}

// Sender-id → brand logo. The sender is normalized (lowercased, stripped
// of everything but letters and digits) and must equal an alias exactly,
// so ordinary phone numbers never match. Only brands with a file in
// /logos are listed; aliases are written already normalized.
const SENDER_LOGOS = [
  ["whatsapp", ["whatsapp"]],
  ["telegram", ["telegram"]],
  ["signal", ["signal"]],
  ["facebook", ["facebook", "meta"]],
  ["instagram", ["instagram"]],
  ["x", ["x", "twitter"]],
  ["google", ["google"]],
  ["apple", ["apple"]],
  ["github", ["github"]],
  ["discord", ["discord"]],
  ["steam", ["steam"]],
  ["tiktok", ["tiktok"]],
  ["netflix", ["netflix"]],
  ["spotify", ["spotify"]],
  ["ebay", ["ebay"]],
  ["uber", ["uber", "ubereats"]],
  ["paypal", ["paypal"]],
  ["visa", ["visa"]],
  ["mastercard", ["mastercard"]],
  ["americanexpress", ["americanexpress", "amex"]],
  ["hsbc", ["hsbc", "hsbcuk"]],
  ["barclays", ["barclays", "barclaysuk"]],
  ["chase", ["chase"]],
  ["bankofamerica", ["bankofamerica", "bofa"]],
  ["revolut", ["revolut"]],
  ["wise", ["wise", "transferwise"]],
  ["binance", ["binance"]],
  ["coinbase", ["coinbase"]],
  ["alipay", ["alipay"]],
  ["wechat", ["wechat", "weixin"]],
  ["vodafone", ["vodafone", "vodafoneuk"]],
  ["orange", ["orange"]],
  ["dhl", ["dhl"]],
  ["fedex", ["fedex"]],
  // These five were removed from newer simple-icons releases; the SVGs
  // are vendored from simple-icons 9.21.0 instead.
  ["microsoft", ["microsoft"]],
  ["amazon", ["amazon"]],
  ["tmobile", ["tmobile"]],
  ["linkedin", ["linkedin"]],
  ["openai", ["openai", "chatgpt"]],
];
const SENDER_LOGO_MAP = new Map();
for (const [slug, aliases] of SENDER_LOGOS) {
  for (const alias of aliases) SENDER_LOGO_MAP.set(alias, slug);
}

function senderLogoSlug(from) {
  const normalized = String(from ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!normalized) return null;
  return SENDER_LOGO_MAP.get(normalized) ?? null;
}

function logoImg(src) {
  const img = document.createElement("img");
  img.className = "avatar-logo";
  img.src = src;
  img.alt = "";
  return img;
}

function avatarNode(message) {
  const node = document.createElement("div");
  node.className = "avatar";
  node.setAttribute("aria-hidden", "true");
  const from = message?.from_number;
  // A known brand sender id wins over every other avatar treatment.
  const slug = senderLogoSlug(from);
  if (slug) {
    node.classList.add("has-logo");
    node.append(logoImg(`/logos/${slug}.svg`));
    return node;
  }
  // Internal test messages come from the system itself: use its logo.
  // The full-bleed variant fills the avatar circle exactly like a flag
  // does; the plain app icon is a squircle with transparent corners and
  // would show the disc behind it at the diagonals.
  if (String(from ?? "").trim().toLowerCase() === "smsinbox") {
    node.classList.add("has-logo-fill");
    const img = logoImg("/logo-full.png");
    img.className = "avatar-logo-fill";
    node.append(img);
    return node;
  }
  const iso = flagCountryForNumber(from);
  if (iso) {
    const img = document.createElement("img");
    img.className = "avatar-flag";
    img.src = `/flags/${iso}.svg`;
    img.alt = "";
    node.append(img);
    return node;
  }
  // No country to infer (no + prefix, or an alphanumeric sender id):
  // fall back to the platform icon of the device that received it.
  const device = state.devices.find((item) => item.id === message?.device_id);
  const icon = sidebarDeviceIcon(device);
  node.innerHTML = `<svg class="avatar-type-icon" viewBox="0 0 24 24"><use href="/icons.svg#${icon}"/></svg>`;
  return node;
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

function previewText(content) {
  return String(content || "").replace(/\s+/g, " ").trim();
}

// Source-language code → display name for the translation tag; codes the
// map does not know fall back to the raw code.
const LANG_NAMES = {
  en: "lang.en",
  ja: "lang.ja",
  ko: "lang.ko",
  ru: "lang.ru",
  uk: "lang.uk",
  th: "lang.th",
  ar: "lang.ar",
  hi: "lang.hi",
  el: "lang.el",
  he: "lang.he",
  fr: "lang.fr",
  de: "lang.de",
  es: "lang.es",
  it: "lang.it",
  pt: "lang.pt",
  nl: "lang.nl",
  vi: "lang.vi",
  id: "lang.id",
  "zh-Hant": "lang.zh-Hant",
};

function langName(code) {
  if (typeof code !== "string" || !code) return "";
  const key = LANG_NAMES[code];
  if (!key) return code;
  const name = t(key);
  return name === key ? code : name;
}

function hasTranslation(message) {
  return typeof message?.translated_content === "string" && message.translated_content.trim() !== "";
}

function translatedTag(message) {
  const lang = langName(message?.source_lang);
  return lang ? t("inbox.translatedFrom", { lang }) : t("inbox.translated");
}

function unreadable(message) {
  return message?.content === UNREADABLE;
}

function shownContent(content) {
  return content === UNREADABLE ? t("inbox.unreadable") : content;
}

function rangeSince() {
  if (state.range === "all") return null;
  if (state.range === "today") return new Date().setHours(0, 0, 0, 0);
  if (state.range === "7d") return Date.now() - 7 * 864e5;
  return null;
}

// ─── Message source multi-select (04 §4/§5) ─────────────────────────────────
//
// Preference semantics: {mode:'all'} includes every source, including future
// ones; {mode:'custom', sourceIds} is an exact match, and custom with an empty
// list shows no messages at all (never a silent fallback to all). Checking or
// unchecking a single item switches to custom; the select-all and
// restore-default buttons switch back to all. The server stores the
// preference per user; a read failure falls back to all sources with a hint,
// and a save failure keeps the local selection with a retry (04 §5).

let sourceNoteKind = "save";

function visibleSources() {
  if (state.sourcePref.mode !== "custom") return null; // all sources = default
  return [...state.sourcePref.sourceIds];
}

function sourceLabel(entry) {
  const label = t(entry.labelKey);
  return label === entry.labelKey ? entry.type : label;
}

function messageSourceLabel(type) {
  const entry = state.sourceCatalog.find((item) => item.type === type);
  if (entry) return sourceLabel(entry);
  const raw = t(`source.${type}`);
  return raw === `source.${type}` ? t("source.unknown") : raw;
}

function messageSourceIcon(type) {
  const entry = state.sourceCatalog.find((item) => item.type === type);
  return entry?.iconKey || (type === "device" ? "icon-smartphone" : null);
}

function sourceBadge(message) {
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

function paintSourcePicker() {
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

function paintSourceNote(kind) {
  if (!sourceNote) return;
  sourceNoteKind = kind;
  const span = sourceNote.querySelector("span");
  const retry = sourceNote.querySelector("#source-note-retry");
  if (span) span.textContent = kind === "save" ? t("inbox.sourceSaveFailed") : t("inbox.sourceLoadFailed");
  if (retry) retry.textContent = t("inbox.sourceRetry");
  sourceNote.hidden = false;
}

async function loadSourceCatalog() {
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

async function persistSourcePref() {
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

function applySourcePref(pref) {
  state.sourcePref = pref;
  paintSourcePicker();
  syncSourcePanelChecks();
  persistSourcePref().catch(() => {});
  // Switching the filter resets pagination; the stale-response guard in
  // loadMessages (listGen) cancels the previous page's effect (04 §4/§8).
  state.page = 1;
  loadMessages().catch(showError);
}

// Desktop: an anchored dropdown panel. Mobile: the bottom sheet (the same
// drawer the mobile filters use). Both are plain checkboxes with readable
// labels, so they are fully keyboard operable (04 §4).
function openSourcePanel() {
  if (media?.matches) {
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
  const rect = sourcePicker.getBoundingClientRect();
  panel.style.top = `${Math.min(rect.bottom + 6, window.innerHeight - 8)}px`;
  panel.style.left = `${Math.max(8, rect.left)}px`;
  window.requestAnimationFrame(() => {
    const box = panel.getBoundingClientRect();
    if (box.right > window.innerWidth - 8) panel.style.left = `${Math.max(8, window.innerWidth - box.width - 8)}px`;
    if (box.bottom > window.innerHeight - 8) panel.style.top = `${Math.max(8, rect.top - box.height - 6)}px`;
  });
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

function closeSourcePanel() {
  if (!sourcePanel) return;
  sourcePanel.cleanup?.();
  sourcePanel.remove();
  sourcePanel = null;
  sourcePicker?.setAttribute("aria-expanded", "false");
}

function buildSourcePanelBody() {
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

function likePatternBytes(query) {
  const trimmed = String(query || "").trim();
  if (!trimmed) return 0;
  const escaped = trimmed.replace(/[\\%_]/g, (char) => `\\${char}`);
  return new TextEncoder().encode(`%${escaped}%`).length;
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

// Read state is a local convenience only: the API has no read flag, so we
// remember which messages were opened in this browser. Never send it upstream.
function loadReadSet() {
  try {
    const raw = JSON.parse(localStorage.getItem(READ_KEY) || "[]");
    if (!Array.isArray(raw)) return new Set();
    return new Set(raw.filter((id) => typeof id === "string").slice(-READ_LIMIT));
  } catch {
    return new Set();
  }
}

function saveReadSet() {
  try {
    localStorage.setItem(READ_KEY, JSON.stringify([...state.read].slice(-READ_LIMIT)));
  } catch {
    // Storage may be unavailable; the mark still holds for this view.
  }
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

function setLive(text, mode) {
  state.liveMode = mode;
  const node = document.querySelector("#live-status");
  const label = document.querySelector("#live-status-text");
  if (label) label.textContent = text;
  node?.classList.remove("is-ok", "is-warn", "is-danger", "is-paused");
  if (mode === "ok") node?.classList.add("is-ok");
  if (mode === "warn") node?.classList.add("is-warn");
  if (mode === "danger") node?.classList.add("is-danger");
  if (mode === "paused") node?.classList.add("is-paused");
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

function maxCursor(rows) {
  let createdAt = -1;
  let id = "";
  for (const message of rows) {
    if (message.created_at > createdAt || (message.created_at === createdAt && message.id > id)) {
      createdAt = message.created_at;
      id = message.id;
    }
  }
  if (createdAt < 0) return "";
  return `${createdAt}:${id}`;
}

function cursorIsNewer(next, current) {
  const left = cursorTuple(next);
  if (!left) return false;
  const right = cursorTuple(current);
  if (!right) return true;
  if (left.createdAt !== right.createdAt) return left.createdAt > right.createdAt;
  return left.id > right.id;
}

function cursorTuple(value) {
  if (!value) return null;
  const separator = value.indexOf(":");
  if (separator <= 0) return null;
  const createdAt = Number(value.slice(0, separator));
  if (!Number.isSafeInteger(createdAt)) return null;
  return { createdAt, id: value.slice(separator + 1) };
}

function debounce(fn, wait) {
  let timer = 0;
  return () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(fn, wait);
  };
}

registerView("/", startView);
