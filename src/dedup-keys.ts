import { resolveContentKey, type ContentKey } from "./crypto";
import { DEDUP_STATE_KEY, readSchemaMeta } from "./db";
import { dedupMac, deriveDedupKey, importDedupKey } from "./dedup";
import { logError } from "./log";

declare global {
  interface Env {
    DEDUP_KEY?: string;
    DEDUP_KEY_VERSION?: string;
    DEDUP_PREVIOUS_KEYS?: string;
    DEDUP_BACKFILL?: string;
  }
}

export const DEDUP_UNAVAILABLE = "短信去重密钥不可用";
export const IDEMPOTENCY_UNAVAILABLE = "使用短信标识需要配置去重密钥";
const MAX_KEY_VERSIONS = 32;

type Source = "independent" | "content";
type KeyIdentity = { source: Source; check: string };
type KeyState = { active: number; versions: Record<string, KeyIdentity> };
export type DedupKeys =
  | { state: "legacy"; marker: null }
  | { state: "unavailable" }
  | { state: "protected"; marker: string; active: number; keys: Map<number, CryptoKey> };

let warnedLegacy = false;

export async function resolveDedupKeys(env: Env, contentKey: ContentKey): Promise<DedupKeys> {
  try {
    const marker = await readSchemaMeta(env.DB, DEDUP_STATE_KEY);
    const saved = marker === null ? null : parseKeyState(marker);
    const requested = env.DEDUP_KEY_VERSION === undefined ? saved?.active ?? 1 : version(env.DEDUP_KEY_VERSION);
    const configuredSource = env.DEDUP_KEY === undefined ? "content" : "independent";
    const source = saved?.active === requested ? saved.versions[requested].source : configuredSource;
    if (!saved && source === "content" && contentKey.state !== "on" &&
        env.DEDUP_KEY_VERSION === undefined && env.DEDUP_PREVIOUS_KEYS === undefined) {
      if (contentKey.state === "off" && !warnedLegacy) {
        warnedLegacy = true;
        console.warn(JSON.stringify({ level: "warn", message: "dedup_key_not_configured", protection: "legacy" }));
      }
      return { state: "legacy", marker: null };
    }
    if (saved && requested < saved.active) throw new Error();
    const previous = env.DEDUP_PREVIOUS_KEYS === undefined ? {} : jsonObject(env.DEDUP_PREVIOUS_KEYS);
    const keys = new Map<number, CryptoKey>();
    const versions: KeyState["versions"] = {};
    for (const [id, identity] of Object.entries(saved?.versions ?? {})) {
      if (Number(id) === requested) continue;
      const key = await loadKey(identity.source, previous[id], contentKey);
      if (await checkKey(key, Number(id)) !== identity.check) throw new Error();
      keys.set(Number(id), key);
      versions[id] = identity;
    }
    const current = await loadKey(source, source === "independent" ? env.DEDUP_KEY : undefined, contentKey);
    const check = await checkKey(current, requested);
    if (saved?.active === requested && saved.versions[requested].check !== check) throw new Error();
    keys.set(requested, current);
    versions[requested] = { source, check };
    if (keys.size > MAX_KEY_VERSIONS) throw new Error();

    if (saved?.active === requested && marker !== null) {
      return { state: "protected", marker, active: requested, keys };
    }
    const next = JSON.stringify({ active: requested, versions } satisfies KeyState);
    const result = await env.DB.prepare(
      `INSERT INTO schema_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE schema_meta.value = ?`,
    ).bind(DEDUP_STATE_KEY, next, marker).run();
    // Concurrent first use with the same configuration may have won the CAS.
    if (!result.meta.changes && await readSchemaMeta(env.DB, DEDUP_STATE_KEY) !== next) throw new Error();
    return { state: "protected", marker: next, active: requested, keys };
  } catch {
    logError({ message: "dedup_key_unavailable" });
    return { state: "unavailable" };
  }
}

function jsonObject(value: string): Record<string, unknown> {
  const result: unknown = JSON.parse(value);
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error();
  return result as Record<string, unknown>;
}

function version(value: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || String(number) !== value) throw new Error();
  return number;
}

function parseKeyState(marker: string): KeyState {
  const state = JSON.parse(marker) as KeyState;
  const active = version(String(state.active));
  const entries = Object.entries(state.versions);
  if (!Object.hasOwn(state.versions, active) || entries.length > MAX_KEY_VERSIONS) throw new Error();
  for (const [id, identity] of entries) {
    if (version(id) > active || !["independent", "content"].includes(identity.source) ||
        !/^[0-9a-f]{64}$/.test(identity.check)) throw new Error();
  }
  return state;
}

function checkKey(key: CryptoKey, id: number): Promise<string> {
  return dedupMac(key, ["SMSinBox/dedup/key-check/v1", id]);
}

async function loadKey(source: Source, value: unknown, contentKey: ContentKey): Promise<CryptoKey> {
  // A retired content-derived version can be supplied as its former CONTENT_KEY.
  if (typeof value !== "string" && value !== undefined) throw new Error();
  const key = source === "content" && value === undefined ? contentKey : resolveContentKey(value);
  if (key.state !== "on") throw new Error();
  return source === "independent" ? importDedupKey(key.raw) : deriveDedupKey(key.raw);
}
