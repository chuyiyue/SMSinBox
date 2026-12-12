// Inbox shared state and pure helpers, split out of inbox.js (0.2.51).
// No DOM element refs live here; view wiring stays in inbox.js.
import { t } from "./i18n.js";

export const PAGE_SIZE = 20;
export const FALLBACK_MS = 30_000;
export const UNREADABLE = "无法解密这条短信。请确认 CONTENT_KEY 与写入时一致。";
const READ_KEY = "smsinbox-inbox-read";
const READ_LIMIT = 500;

export const state = {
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

export const messages = new Map();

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

export function saveReadSet() {
  try {
    localStorage.setItem(READ_KEY, JSON.stringify([...state.read].slice(-READ_LIMIT)));
  } catch {
    // Storage may be unavailable; the mark still holds for this view.
  }
}

export function debounce(fn, wait) {
  let timer = 0;
  return () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(fn, wait);
  };
}

export function maxCursor(rows) {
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

export function cursorIsNewer(next, current) {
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

export function rangeSince() {
  if (state.range === "all") return null;
  if (state.range === "today") return new Date().setHours(0, 0, 0, 0);
  if (state.range === "7d") return Date.now() - 7 * 864e5;
  return null;
}

// Preference semantics (04 §5): {mode:'all'} includes every source;
// {mode:'custom', sourceIds} is an exact match. Null means "no filter".
export function visibleSources() {
  if (state.sourcePref.mode !== "custom") return null; // all sources = default
  return [...state.sourcePref.sourceIds];
}

export function likePatternBytes(query) {
  const trimmed = String(query || "").trim();
  if (!trimmed) return 0;
  const escaped = trimmed.replace(/[\\%_]/g, (char) => `\\${char}`);
  return new TextEncoder().encode(`%${escaped}%`).length;
}

export function unreadable(message) {
  return message?.content === UNREADABLE;
}

export function shownContent(content) {
  return content === UNREADABLE ? t("inbox.unreadable") : content;
}

export function previewText(content) {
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

export function hasTranslation(message) {
  return typeof message?.translated_content === "string" && message.translated_content.trim() !== "";
}

export function translatedTag(message) {
  const lang = langName(message?.source_lang);
  return lang ? t("inbox.translatedFrom", { lang }) : t("inbox.translated");
}
