// Deterministic intake rules (v5 §4/§5.1). Layered matching with literal
// keywords first; the versioned concept dictionary only ever adds terms for
// concepts the admin explicitly named. User input is NEVER spliced into a
// regular expression: keywords are matched with an escaped, boundary-guarded
// matcher (word edges for Latin, substring for CJK) so `code` cannot hit
// `postcode`.

/** Bump when the concept table below changes; stored expansions keep their origin. */
export const DICTIONARY_VERSION = 1;

export const MAX_KEYWORDS = 100;
export const MAX_KEYWORD_LENGTH = 128;
/** Matching only ever sees this many characters of a normalized body. */
export const MAX_MATCH_TEXT = 16 * 1024;

/** Broad words that must never be auto-added to a concept (v5 §5.1). */
export const BROAD_TERMS = new Set([
  "code",
  "password",
  "pin",
  "key",
  "number",
  "message",
  "text",
  "sms",
  "email",
]);

export type ConceptId = "verification-code" | "login" | "security-alert";

export interface Concept {
  id: ConceptId;
  terms: readonly string[];
}

/**
 * The built-in multilingual concept dictionary (v5 §5.1). Membership is only
 * consulted when the admin's own keyword already names the concept, so a
 * brand, order number or person name never gets magical expansions.
 */
export const CONCEPTS: readonly Concept[] = [
  {
    id: "verification-code",
    terms: [
      "验证码",
      "verification code",
      "verify code",
      "one-time password",
      "one-time passcode",
      "otp",
      "authentication code",
      "security code",
      "confirmation code",
      "code de vérification",
      "code de confirmation",
      "bestätigungscode",
      "認証コード",
      "인증 코드",
      "código de verificación",
      "код подтверждения",
    ],
  },
  {
    id: "login",
    terms: [
      "登录",
      "sign in",
      "log in",
      "login",
      "connexion",
      "anmeldung",
      "ログイン",
      "로그인",
      "iniciar sesión",
      "вход в систему",
    ],
  },
  {
    id: "security-alert",
    terms: [
      "安全提醒",
      "security alert",
      "suspicious activity",
      "alerte de sécurité",
      "sicherheitswarnung",
      "セキュリティ警告",
      "보안 경고",
      "alerta de seguridad",
      "оповещение о безопасности",
    ],
  },
];

/**
 * Normalize text for matching: Unicode NFKC (full-width → ASCII, ligatures),
 * case folding and whitespace collapsing. The ORIGINAL text is what gets
 * stored; this is only for comparisons.
 */
export function normalizeForMatch(input: string): string {
  return input.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

/** True when a normalized term uses CJK characters (substring matching). */
export function hasWordBoundaryScript(normalizedTerm: string): boolean {
  // Latin/Cyrillic/Greek scripts have word boundaries; CJK does not.
  return !/[\u2e80-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(normalizedTerm);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A cached matcher per normalized keyword (bounded by the keyword count). */
const matcherCache = new Map<string, RegExp>();

/**
 * Match one normalized keyword inside normalized text. Latin terms require
 * word edges (`(?<![a-z0-9])kw(?![a-z0-9])`) so `code` never matches
 * `postcode`; CJK terms match as a phrase (v5 §5.1).
 */
export function matchesKeyword(normalizedText: string, normalizedKeyword: string): boolean {
  if (!normalizedKeyword) return false;
  if (!hasWordBoundaryScript(normalizedKeyword)) {
    return normalizedText.includes(normalizedKeyword);
  }
  let matcher = matcherCache.get(normalizedKeyword);
  if (matcher === undefined) {
    if (matcherCache.size > 500) matcherCache.clear();
    matcher = new RegExp(`(?<![a-z0-9])${escapeRegExp(normalizedKeyword)}(?![a-z0-9])`);
    matcherCache.set(normalizedKeyword, matcher);
  }
  return matcher.test(normalizedText);
}

/**
 * Dictionary expansions for one keyword: the concept terms of every concept
 * this keyword already belongs to (minus the keyword itself and broad terms).
 * An unknown keyword gets nothing — no guessing, no brand expansion.
 */
export function dictionaryExpansionsFor(normalizedKeyword: string): string[] {
  const out = new Set<string>();
  for (const concept of CONCEPTS) {
    const belongs =
      normalizedKeyword === concept.id ||
      concept.terms.some((term) => normalizeForMatch(term) === normalizedKeyword);
    if (!belongs) continue;
    for (const term of concept.terms) {
      const normalized = normalizeForMatch(term);
      if (normalized && normalized !== normalizedKeyword && !BROAD_TERMS.has(normalized)) {
        out.add(normalized);
      }
    }
  }
  return [...out];
}

/** Filter raw AI output down to safe, bounded expansion terms (v5 §5.2). */
export function sanitizeExpansionTerms(raw: readonly unknown[], normalizedKeyword: string): string[] {
  const seen = new Set<string>([normalizedKeyword]);
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_KEYWORD_LENGTH) continue;
    const normalized = normalizeForMatch(trimmed);
    if (!normalized || seen.has(normalized)) continue;
    if (BROAD_TERMS.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length >= 20) break;
  }
  return out;
}

export interface FilterMatch {
  matched: boolean;
  keyword: string | null;
  term: string | null;
}

/**
 * Pure rule evaluation over an already-loaded keyword set (v5 §4/§5.3).
 * Literal keywords always participate; expansions only when smart matching
 * is on. OR logic: any hit stores the message.
 */
export function evaluateFilter(
  normalizedText: string,
  keywords: ReadonlyArray<{ text: string; normalized: string }>,
  expansions: ReadonlyArray<{ keywordNormalized: string; normalized: string }>,
  smartEnabled: boolean,
): FilterMatch {
  const text = normalizedText.slice(0, MAX_MATCH_TEXT);
  for (const keyword of keywords) {
    if (matchesKeyword(text, keyword.normalized)) {
      return { matched: true, keyword: keyword.text, term: null };
    }
  }
  if (!smartEnabled) return { matched: false, keyword: null, term: null };
  const byKeyword = new Map(keywords.map((keyword) => [keyword.normalized, keyword.text]));
  for (const expansion of expansions) {
    if (!byKeyword.has(expansion.keywordNormalized)) continue;
    if (matchesKeyword(text, expansion.normalized)) {
      return { matched: true, keyword: byKeyword.get(expansion.keywordNormalized) ?? null, term: expansion.normalized };
    }
  }
  return { matched: false, keyword: null, term: null };
}
