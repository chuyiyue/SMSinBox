// Global intake settings and keyword storage (v5 §4/§5.2). Rules live in
// D1 so the email handler and the management routes read the same truth.
// Literal keywords are usable the instant they are saved; dictionary and AI
// expansions fill in asynchronously and never block or relax the rule.
import { readChatResponse, resolveAiModel } from "../../ai-model";
import { errorText, logError } from "../../log";
import {
  dictionaryExpansionsFor,
  evaluateFilter,
  normalizeForMatch,
  sanitizeExpansionTerms,
  MAX_KEYWORDS,
  MAX_KEYWORD_LENGTH,
  type FilterMatch,
} from "./filter";

export type FilterMode = "all" | "allowlist";

export interface FilterSettingsRow {
  mode: FilterMode;
  smartEnabled: boolean;
  compatAcceptUnverified: boolean;
  /** Master display-filter switch; OFF hides nothing (receive-first default). */
  filterEnabled: boolean;
  /** Strict source mode: hide unverified/uncertain messages from the inbox. */
  strictSource: boolean;
  revision: number;
  rulesVersion: number;
  updatedAt: number;
}

export interface KeywordRow {
  id: string;
  text: string;
  normalized: string;
  enabled: number;
  created_at: number;
  updated_at: number;
}

export interface ExpansionRow {
  keyword_id: string;
  term: string;
  normalized: string;
  language: string | null;
  origin: "dictionary" | "ai";
  enabled: number;
  generated_at: number;
}

export class KeywordError extends Error {}

export const DEFAULT_SETTINGS: FilterSettingsRow = {
  mode: "all",
  smartEnabled: true,
  compatAcceptUnverified: false,
  filterEnabled: false,
  strictSource: false,
  revision: 1,
  rulesVersion: 1,
  updatedAt: 0,
};

export async function readFilterSettings(db: D1Database): Promise<FilterSettingsRow> {
  const row = await db
    .prepare(
      "SELECT mode, smart_enabled, compat_accept_unverified, filter_enabled, strict_source, revision, rules_version, updated_at FROM gv_filter_settings WHERE id = 1",
    )
    .first<{ mode: FilterMode; smart_enabled: number; compat_accept_unverified: number; filter_enabled: number; strict_source: number; revision: number; rules_version: number; updated_at: number }>();
  if (!row) return { ...DEFAULT_SETTINGS };
  return {
    mode: row.mode === "allowlist" ? "allowlist" : "all",
    smartEnabled: row.smart_enabled === 1,
    compatAcceptUnverified: row.compat_accept_unverified === 1,
    filterEnabled: row.filter_enabled === 1,
    strictSource: row.strict_source === 1,
    revision: row.revision,
    rulesVersion: row.rules_version,
    updatedAt: row.updated_at,
  };
}

/**
 * Optimistic-concurrency settings write. Returns null on a revision conflict
 * (the caller answers 409); a mode switch to allowlist with zero usable
 * keywords is refused — an empty list must never silently pass everything
 * (v5 §4).
 */
/** The singleton row is created by the migration; recreate it if missing. */
async function ensureFilterSettingsRow(db: D1Database, now: number): Promise<void> {
  await db
    .prepare(
      "INSERT OR IGNORE INTO gv_filter_settings (id, mode, smart_enabled, compat_accept_unverified, filter_enabled, strict_source, revision, rules_version, updated_at) VALUES (1, 'all', 1, 0, 0, 0, 1, 1, ?)",
    )
    .bind(now)
    .run();
}

export async function writeFilterSettings(
  db: D1Database,
  input: {
    expectedRevision: number;
    mode?: FilterMode;
    smartEnabled?: boolean;
    compatAcceptUnverified?: boolean;
    filterEnabled?: boolean;
    strictSource?: boolean;
    now: number;
  },
): Promise<FilterSettingsRow | null> {
  await ensureFilterSettingsRow(db, input.now);
  const previous = await readFilterSettings(db);
  if (previous.revision !== input.expectedRevision) return null;
  const mode = input.mode ?? previous.mode;
  const smartEnabled = input.smartEnabled ?? previous.smartEnabled;
  const compat = input.compatAcceptUnverified ?? previous.compatAcceptUnverified;
  const filterEnabled = input.filterEnabled ?? previous.filterEnabled;
  const strictSource = input.strictSource ?? previous.strictSource;
  if (mode === "allowlist") {
    const usable = await countEnabledKeywords(db);
    if (usable === 0) throw new KeywordError("关键词白名单至少需要一个有效关键词");
  }
  const result = await db
    .prepare(
      `UPDATE gv_filter_settings
       SET mode = ?, smart_enabled = ?, compat_accept_unverified = ?, filter_enabled = ?, strict_source = ?, revision = revision + 1, updated_at = ?
       WHERE id = 1 AND revision = ?`,
    )
    .bind(mode, smartEnabled ? 1 : 0, compat ? 1 : 0, filterEnabled ? 1 : 0, strictSource ? 1 : 0, input.now, input.expectedRevision)
    .run();
  if (!result.meta.changes) return null;
  const updated = await readFilterSettings(db);
  // The toggles take effect immediately for messages that are already stored:
  // turning a filter off unhides what it hid; turning strict source on hides
  // the unverified mail that arrived while it was off. The admin's per-message
  // release always wins.
  await syncFilterDisplayState(db, previous, updated).catch((error) => {
    logError({ message: "gv_filter_sync_failed", error: errorText(error) });
  });
  return updated;
}

/**
 * Re-align stored Google Voice messages with the new filter settings (display
 * layer only; intake already stamps every new message). Rules:
 *   - keyword hiding off  -> hidden-by-keyword rows are shown again
 *   - strict source off   -> hidden-by-source rows are shown again
 *   - master off          -> everything hidden is shown again
 *   - strict source on    -> stored unverified/uncertain GV messages are
 *                            hidden retroactively; released rows keep the
 *                            admin override
 * The filter reason stays on the row as metadata for the admin.
 */
export async function syncFilterDisplayState(
  db: D1Database,
  previous: FilterSettingsRow,
  next: FilterSettingsRow,
): Promise<void> {
  const keywordPrev = previous.filterEnabled && previous.mode === "allowlist";
  const keywordNext = next.filterEnabled && next.mode === "allowlist";
  const strictPrev = previous.filterEnabled && previous.strictSource;
  const strictNext = next.filterEnabled && next.strictSource;
  const statements: D1PreparedStatement[] = [];
  if (keywordPrev && !keywordNext) statements.push(unhideStatement(db, "keyword_not_matched"));
  if (strictPrev && !strictNext) statements.push(unhideStatement(db, "unverified_source"));
  if (previous.filterEnabled && !next.filterEnabled) {
    statements.push(unhideStatement(db, "keyword_not_matched"));
    statements.push(unhideStatement(db, "unverified_source"));
  }
  if (strictNext && !strictPrev) {
    statements.push(
      db
        .prepare(
          `UPDATE messages SET gv_filter_state = 'hidden', gv_filter_reason = 'unverified_source'
           WHERE source_type = 'google-voice' AND gv_filter_state IS NULL
             AND gv_source_state IN ('unverified', 'uncertain')`,
        ),
    );
  }
  if (statements.length > 0) await db.batch(statements);
}

function unhideStatement(db: D1Database, reason: string): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE messages SET gv_filter_state = NULL
       WHERE source_type = 'google-voice' AND gv_filter_state = 'hidden' AND gv_filter_reason = ?`,
    )
    .bind(reason);
}

export async function countEnabledKeywords(db: D1Database): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS total FROM gv_keywords WHERE enabled = 1")
    .first<{ total: number }>();
  return row?.total ?? 0;
}

export async function listKeywords(db: D1Database): Promise<KeywordRow[]> {
  const rows = await db
    .prepare("SELECT id, text, normalized, enabled, created_at, updated_at FROM gv_keywords ORDER BY created_at ASC, id ASC")
    .all<KeywordRow>();
  return rows.results;
}

export async function listExpansions(db: D1Database): Promise<ExpansionRow[]> {
  const rows = await db
    .prepare(
      "SELECT keyword_id, term, normalized, language, origin, enabled, generated_at FROM gv_keyword_expansions ORDER BY generated_at ASC",
    )
    .all<ExpansionRow>();
  return rows.results;
}

/** Parse and validate a raw keyword list (v5 §4/§5.1 limits). */
export function parseKeywordTexts(raw: readonly unknown[]): string[] {
  if (raw.length > MAX_KEYWORDS) throw new KeywordError(`关键词最多 ${MAX_KEYWORDS} 个`);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") throw new KeywordError("关键词必须是字符串");
    const trimmed = item.trim();
    if (trimmed.length === 0) continue;
    if (trimmed.length > MAX_KEYWORD_LENGTH) {
      throw new KeywordError(`单个关键词最长 ${MAX_KEYWORD_LENGTH} 个字符`);
    }
    const normalized = normalizeForMatch(trimmed);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(trimmed);
    if (out.length > MAX_KEYWORDS) throw new KeywordError(`关键词最多 ${MAX_KEYWORDS} 个`);
  }
  return out;
}

/**
 * Build the keyword-replacement statements shared by saveKeywordSet and the
 * atomic filter update (A03). Keywords that stay keep their expansions;
 * removed keywords are deleted with their expansions.
 */
function keywordReplaceStatements(
  db: D1Database,
  existing: readonly KeywordRow[],
  parsed: readonly string[],
  now: number,
): D1PreparedStatement[] {
  const wanted = new Map(parsed.map((text) => [normalizeForMatch(text), text]));
  const statements: D1PreparedStatement[] = [];
  for (const row of existing) {
    if (!wanted.has(row.normalized)) {
      statements.push(db.prepare("DELETE FROM gv_keyword_expansions WHERE keyword_id = ?").bind(row.id));
      statements.push(db.prepare("DELETE FROM gv_keywords WHERE id = ?").bind(row.id));
    }
  }
  for (const [normalized, text] of wanted) {
    const current = existing.find((row) => row.normalized === normalized);
    if (current) continue;
    statements.push(
      db
        .prepare("INSERT INTO gv_keywords (id, text, normalized, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)")
        .bind(crypto.randomUUID(), text, normalized, now, now),
    );
  }
  return statements;
}

/**
 * Replace the keyword set atomically. The settings row's rules_version moves
 * so stale expansion caches can be detected. Switching to allowlist with an
 * empty result is refused.
 */
export async function saveKeywordSet(
  db: D1Database,
  texts: readonly unknown[],
  now: number,
): Promise<KeywordRow[]> {
  await ensureFilterSettingsRow(db, now);
  const parsed = parseKeywordTexts(texts);
  if (parsed.length === 0) {
    const settings = await readFilterSettings(db);
    if (settings.mode === "allowlist") {
      throw new KeywordError("白名单模式下不能清空关键词，请先切换回全部短信");
    }
  }
  const existing = await listKeywords(db);
  const statements = keywordReplaceStatements(db, existing, parsed, now);
  statements.push(
    db
      .prepare("UPDATE gv_filter_settings SET rules_version = rules_version + 1, updated_at = ? WHERE id = 1")
      .bind(now),
  );
  await db.batch(statements);
  const saved = await listKeywords(db);
  // Dictionary expansions are cheap and deterministic: fill them in now so
  // a concept keyword is multilingual the moment it is saved.
  for (const row of saved) {
    await syncDictionaryExpansions(db, row, now).catch((error) => {
      logError({ message: "gv_dictionary_sync_failed", error: errorText(error) });
    });
  }
  return saved;
}

export interface AtomicFilterUpdate {
  expectedRevision: number;
  mode?: FilterMode;
  smartEnabled?: boolean;
  filterEnabled?: boolean;
  strictSource?: boolean;
  /** When present, the keyword set is replaced in the same atomic update. */
  keywords?: readonly unknown[];
  now: number;
}

export type AtomicFilterUpdateResult = { conflict: true } | { conflict: false; settings: FilterSettingsRow };

/**
 * A03: apply a keyword replacement and a settings change as ONE atomic
 * update. A single D1 batch carries a revision guard, the keyword
 * replacement, the rules_version bump and the settings UPDATE; if the stored
 * revision has moved on, the guard INSERT collides with the singleton row
 * (id = 1) and aborts the whole batch, so a conflicting update can never
 * land the keywords without the settings (or vice versa). When no settings
 * field is given, only the keyword set moves (revision unchanged), matching
 * the previous MCP behavior.
 */
export async function applyFilterUpdate(db: D1Database, input: AtomicFilterUpdate): Promise<AtomicFilterUpdateResult> {
  await ensureFilterSettingsRow(db, input.now);
  const previous = await readFilterSettings(db);
  if (previous.revision !== input.expectedRevision) return { conflict: true };
  const mode = input.mode ?? previous.mode;
  const smartEnabled = input.smartEnabled ?? previous.smartEnabled;
  const filterEnabled = input.filterEnabled ?? previous.filterEnabled;
  const strictSource = input.strictSource ?? previous.strictSource;
  const parsed = input.keywords !== undefined ? parseKeywordTexts(input.keywords) : null;
  const wantsSettings =
    input.mode !== undefined ||
    typeof input.smartEnabled === "boolean" ||
    typeof input.filterEnabled === "boolean" ||
    typeof input.strictSource === "boolean";
  if (parsed && mode === "allowlist" && parsed.length === 0) {
    throw new KeywordError("关键词白名单至少需要一个有效关键词，请先切换回全部短信");
  }
  if (mode === "allowlist") {
    const usable = parsed ? parsed.length : await countEnabledKeywords(db);
    if (usable === 0) throw new KeywordError("关键词白名单至少需要一个有效关键词");
  }
  const statements: D1PreparedStatement[] = [
    // Revision guard: matches only while the stored revision is unchanged;
    // otherwise the INSERT hits the existing singleton row and, because a D1
    // batch is all-or-nothing, rolls back every statement below.
    db
      .prepare(
        `INSERT INTO gv_filter_settings (id, mode, smart_enabled, compat_accept_unverified, filter_enabled, strict_source, revision, rules_version, updated_at)
         SELECT id, mode, smart_enabled, compat_accept_unverified, filter_enabled, strict_source, revision, rules_version, updated_at
         FROM gv_filter_settings WHERE id = 1 AND revision <> ?`,
      )
      .bind(input.expectedRevision),
  ];
  if (parsed) {
    statements.push(...keywordReplaceStatements(db, await listKeywords(db), parsed, input.now));
    statements.push(
      db.prepare("UPDATE gv_filter_settings SET rules_version = rules_version + 1, updated_at = ? WHERE id = 1").bind(input.now),
    );
  }
  if (wantsSettings) {
    statements.push(
      db
        .prepare(
          `UPDATE gv_filter_settings
           SET mode = ?, smart_enabled = ?, compat_accept_unverified = ?, filter_enabled = ?, strict_source = ?, revision = revision + 1, updated_at = ?
           WHERE id = 1 AND revision = ?`,
        )
        .bind(
          mode,
          smartEnabled ? 1 : 0,
          previous.compatAcceptUnverified ? 1 : 0,
          filterEnabled ? 1 : 0,
          strictSource ? 1 : 0,
          input.now,
          input.expectedRevision,
        ),
    );
  }
  try {
    await db.batch(statements);
  } catch {
    return { conflict: true };
  }
  const updated = await readFilterSettings(db);
  const expectedNext = wantsSettings ? input.expectedRevision + 1 : input.expectedRevision;
  if (updated.revision !== expectedNext) return { conflict: true };
  if (wantsSettings) {
    await syncFilterDisplayState(db, previous, updated).catch((error) => {
      logError({ message: "gv_filter_sync_failed", error: errorText(error) });
    });
  }
  return { conflict: false, settings: updated };
}

/** Insert the built-in concept terms for one keyword (idempotent). */
export async function syncDictionaryExpansions(db: D1Database, keyword: KeywordRow, now: number): Promise<void> {
  const terms = dictionaryExpansionsFor(keyword.normalized);
  if (terms.length === 0) return;
  const statements = terms.map((normalized) =>
    db
      .prepare(
        `INSERT INTO gv_keyword_expansions (keyword_id, term, normalized, language, origin, enabled, generated_at)
         VALUES (?, ?, ?, NULL, 'dictionary', 1, ?)
         ON CONFLICT(keyword_id, normalized) DO NOTHING`,
      )
      .bind(keyword.id, normalized, normalized, now),
  );
  await db.batch(statements);
}

const AI_TIMEOUT_MS = 6000;

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const EXPANSION_PROMPT = [
  "你是关键词近义词扩展器，为短信接收白名单服务",
  "给定一个关键词，输出它的近义词、同义词和常见外语翻译，只输出 JSON：{\"terms\": [\"...\"]}",
  "规则：每词只输出字符串；不要输出宽泛词（如 code、password、pin、key、number）；最多 20 个；不要解释，不要输出其他内容",
].join("。");

/**
 * Ask Workers AI for near-synonyms of ONE keyword (v5 §5.2). The prompt
 * carries only the keyword — never an SMS body, never a code. Any failure
 * resolves to null and the caller keeps the literal + dictionary rules.
 */
export async function generateAiExpansions(env: Env, keyword: string): Promise<string[] | null> {
  const ai = (env as { AI?: Ai }).AI;
  if (!ai || typeof ai.run !== "function") return null;
  try {
    const output = await withTimeout(
      ai.run(resolveAiModel(env), {
        messages: [
          { role: "system", content: EXPANSION_PROMPT },
          { role: "user", content: keyword },
        ],
        temperature: 0,
        max_tokens: 512,
      }),
      AI_TIMEOUT_MS,
    );
    const raw = readChatResponse(output);
    if (!raw) return null;
    const json = parseJsonObject(raw);
    if (!json || !Array.isArray(json.terms)) return null;
    return sanitizeExpansionTerms(json.terms, normalizeForMatch(keyword));
  } catch {
    logError({ message: "gv_ai_expansion_failed" });
    return null;
  }
}

function parseJsonObject(raw: string): { terms?: unknown } | null {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    const value = JSON.parse(cleaned) as unknown;
    if (value && typeof value === "object" && !Array.isArray(value)) return value as { terms?: unknown };
    return null;
  } catch {
    return null;
  }
}

/** Record AI expansions for one keyword (replaces previous AI-origin rows). */
export async function saveAiExpansions(
  db: D1Database,
  keyword: KeywordRow,
  terms: readonly string[],
  now: number,
): Promise<void> {
  const statements: D1PreparedStatement[] = [
    db.prepare("DELETE FROM gv_keyword_expansions WHERE keyword_id = ? AND origin = 'ai'").bind(keyword.id),
  ];
  for (const normalized of terms) {
    statements.push(
      db
        .prepare(
          `INSERT INTO gv_keyword_expansions (keyword_id, term, normalized, language, origin, enabled, generated_at)
           VALUES (?, ?, ?, NULL, 'ai', 1, ?)
           ON CONFLICT(keyword_id, normalized) DO NOTHING`,
        )
        .bind(keyword.id, normalized, normalized, now),
    );
  }
  await db.batch(statements);
}

/**
 * Background AI expansion for the whole keyword set (v5 §5.2): unknown words
 * get AI synonyms asynchronously. Literal rules already work; this never
 * blocks the save and any failure is silent (fallback = literal + dictionary).
 */
export async function expandKeywordsInBackground(env: Env, db: D1Database, now: number): Promise<void> {
  const keywords = await listKeywords(db);
  const known = new Set<string>();
  for (const keyword of keywords) {
    if (dictionaryExpansionsFor(keyword.normalized).length > 0) known.add(keyword.normalized);
  }
  for (const keyword of keywords) {
    if (known.has(keyword.normalized)) continue;
    const terms = await generateAiExpansions(env, keyword.text);
    if (terms && terms.length > 0) {
      await saveAiExpansions(db, keyword, terms, now).catch((error) => {
        logError({ message: "gv_ai_expansion_save_failed", error: errorText(error) });
      });
    }
  }
}

/**
 * Rule evaluation for one SMS body (v5 §5.3). Mode "all" never consults the
 * keywords; mode "allowlist" requires a literal hit, or an expansion hit
 * when smart matching is enabled.
 */
export async function matchSmsKeywords(
  db: D1Database,
  content: string,
  settings: FilterSettingsRow,
): Promise<FilterMatch> {
  if (settings.mode !== "allowlist") return { matched: true, keyword: null, term: null };
  const keywords = (await listKeywords(db)).filter((row) => row.enabled === 1);
  const expansions = settings.smartEnabled
    ? (await listExpansions(db)).filter((row) => row.enabled === 1)
    : [];
  const byKeywordId = new Map(keywords.map((row) => [row.id, row.normalized]));
  return evaluateFilter(
    normalizeForMatch(content),
    keywords,
    expansions
      .map((row) => ({
        keywordNormalized: byKeywordId.get(row.keyword_id) ?? "",
        normalized: row.normalized,
      }))
      .filter((row) => row.keywordNormalized !== ""),
    settings.smartEnabled,
  );
}
