// The unified-inbox source catalog (GV §15 / SA §11).
//
// Every message row carries (source_type, source_ref, source_external_id).
// The catalog is STATIC CORE knowledge: it lists the plugin source labels even
// when the plugin is not compiled into this build, so history keeps its labels
// after a plugin is trimmed ("核心历史来源目录在插件裁剪后仍保留标签").
// The inbox defaults to ALL sources; a user may hide sources in the UI, which
// only affects display — never receiving, notification, or settlement.
import { readSchemaMeta, writeSchemaMeta } from "./db";

export interface SourceCatalogEntry {
  type: string;
  labelKey: string;
}

export const SOURCE_CATALOG: readonly SourceCatalogEntry[] = [
  { type: "device", labelKey: "source.device" },
  { type: "google-voice", labelKey: "source.google-voice" },
  { type: "sms-activation", labelKey: "source.sms-activation" },
] as const;

export const SOURCE_TYPES: readonly string[] = SOURCE_CATALOG.map((entry) => entry.type);

export function isKnownSourceType(value: string): boolean {
  return (SOURCE_TYPES as readonly string[]).includes(value);
}

/** Parse a comma-separated ?source= filter; null means "all sources" (default). */
export function parseSourceFilter(raw: string | null): { ok: true; sources: string[] | null } | { ok: false; error: string } {
  if (raw === null) return { ok: true, sources: null };
  const parts = raw.split(",").map((part) => part.trim().toLowerCase()).filter((part) => part.length > 0);
  if (parts.length === 0) return { ok: true, sources: null };
  if (parts.length > SOURCE_TYPES.length) return { ok: false, error: "来源筛选无效" };
  for (const part of parts) {
    if (!isKnownSourceType(part)) return { ok: false, error: `未知来源: ${part}` };
  }
  return { ok: true, sources: [...new Set(parts)] };
}

const HIDDEN_SOURCES_KEY = "inbox_hidden_sources";

/** Sources the admin has hidden in the inbox UI (display-only preference). */
export async function readHiddenSources(db: D1Database): Promise<string[]> {
  try {
    const raw = await readSchemaMeta(db, HIDDEN_SOURCES_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && isKnownSourceType(item));
  } catch {
    return [];
  }
}

export async function writeHiddenSources(db: D1Database, hidden: string[]): Promise<void> {
  const normalized = [...new Set(hidden)].filter(isKnownSourceType);
  await writeSchemaMeta(db, HIDDEN_SOURCES_KEY, JSON.stringify(normalized));
}
