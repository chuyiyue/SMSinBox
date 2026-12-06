// The unified-inbox source catalog (04-Unified-Inbox-Upgrade §2/§5/§7).
//
// Every message row carries (source_type, source_ref, source_external_id).
// The catalog is STATIC CORE knowledge: core sources (device, unknown) are
// defined here, plugin sources are declared in the build-time plugin manifest
// (src/plugins/catalog.ts `sources`) and merged here, so history keeps its
// labels even when the plugin is not compiled into this build. A plugin can
// never override a core source id. Icons come from the core sprite whitelist
// only; anything else renders as text (04 §2).
import { PLUGIN_CATALOG } from "./plugins/catalog";

/** Core icon whitelist for source badges (ids must exist in public/icons.svg). */
export const SOURCE_ICON_WHITELIST: readonly string[] = [
  "icon-smartphone",
  "icon-mail",
  "icon-message-square",
  "icon-message-square-text",
  "icon-inbox",
  "icon-bell",
  "icon-terminal",
  "icon-link",
  "icon-send",
  "icon-pin",
];

export interface SourceDescriptor {
  /** Stable source id (never reused; core ids cannot be overridden by plugins). */
  id: string;
  /** i18n key for the display label. */
  labelKey: string;
  /** Core-whitelist icon id, or null for text-only rendering. */
  iconKey: string | null;
  /** Owning plugin id, or null for core sources. */
  pluginId: string | null;
  /** Core source or registered by a plugin manifest. */
  availability: "core" | "plugin";
  /** Whether this source's messages can match the device filter (04 §2). */
  supportsDeviceFilter: boolean;
}

const CORE_SOURCES: readonly SourceDescriptor[] = [
  {
    id: "device",
    labelKey: "source.device",
    iconKey: "icon-smartphone",
    pluginId: null,
    availability: "core",
    supportsDeviceFilter: true,
  },
  {
    id: "unknown",
    labelKey: "source.unknown",
    iconKey: "icon-inbox",
    pluginId: null,
    availability: "core",
    supportsDeviceFilter: false,
  },
] as const;

/** Manifest source registration: `sources` on a PLUGIN_CATALOG entry. */
export interface ManifestSource {
  id: string;
  iconKey?: string;
}

function manifestDescriptor(pluginId: string, manifest: ManifestSource): SourceDescriptor {
  const iconKey = manifest.iconKey && SOURCE_ICON_WHITELIST.includes(manifest.iconKey) ? manifest.iconKey : null;
  return {
    id: manifest.id,
    labelKey: `source.${manifest.id}`,
    iconKey,
    pluginId,
    availability: "plugin",
    supportsDeviceFilter: true,
  };
}

/**
 * The unified catalog: core sources first, then manifest-registered plugin
 * sources. Core ids win over a plugin that tries to register the same id;
 * duplicate plugin registrations keep the first (catalog order). Violations
 * are surfaced by validateSourceRegistry() for build-time tests.
 */
export function buildSourceCatalog(manifests: ReadonlyArray<{ id: string; sources?: readonly ManifestSource[] }> = PLUGIN_CATALOG): readonly SourceDescriptor[] {
  const merged: SourceDescriptor[] = [...CORE_SOURCES];
  const seen = new Set(merged.map((entry) => entry.id));
  for (const plugin of manifests) {
    for (const manifest of plugin.sources ?? []) {
      if (seen.has(manifest.id)) continue;
      seen.add(manifest.id);
      merged.push(manifestDescriptor(plugin.id, manifest));
    }
  }
  return merged;
}

/** Registry violations a plugin manifest must never commit (04 §2/§9). */
export function validateSourceRegistry(
  manifests: ReadonlyArray<{ id: string; sources?: readonly ManifestSource[] }> = PLUGIN_CATALOG,
): string[] {
  const violations: string[] = [];
  const coreIds = new Set(CORE_SOURCES.map((entry) => entry.id));
  const seen = new Set<string>();
  for (const plugin of manifests) {
    for (const manifest of plugin.sources ?? []) {
      if (coreIds.has(manifest.id)) violations.push(`${plugin.id} 注册了核心来源 ID ${manifest.id}`);
      if (seen.has(manifest.id)) violations.push(`来源 ID ${manifest.id} 被重复注册`);
      seen.add(manifest.id);
    }
  }
  return violations;
}

export const SOURCE_CATALOG: readonly SourceDescriptor[] = buildSourceCatalog();

export const SOURCE_TYPES: readonly string[] = SOURCE_CATALOG.map((entry) => entry.id);

export function isKnownSourceType(value: string): boolean {
  return (SOURCE_TYPES as readonly string[]).includes(value);
}

export function findSourceDescriptor(id: string): SourceDescriptor | null {
  return SOURCE_CATALOG.find((entry) => entry.id === id) ?? null;
}

/** A source id is format-legal when it is a plain lowercase slug (04 §7). */
export const SOURCE_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MAX_SOURCE_FILTER = 32;

export function isValidSourceIdFormat(value: string): boolean {
  return value.length <= 64 && SOURCE_ID_RE.test(value);
}

export type SourceSelection = { ok: true; sources: string[] | null } | { ok: false; error: string };

/**
 * Parse a source filter from query params (04 §7):
 *  - no mode, no values -> all sources (null), the old-client default
 *  - no mode, values present -> custom selection (legacy clients, incl. the
 *    comma-separated single-param form)
 *  - sourceMode=all with any source value -> 400
 *  - sourceMode=custom without values -> an explicit empty selection (zero
 *    messages, never a silent fallback to all)
 *  - format-illegal ids -> 400; format-legal but unknown ids are kept (they
 *    simply match nothing)
 */
export function parseSourceSelection(options: { mode: string | null; values: readonly string[] }): SourceSelection {
  const mode = options.mode;
  if (mode !== null && mode !== "all" && mode !== "custom") {
    return { ok: false, error: "sourceMode 必须是 all 或 custom" };
  }
  // Accept both repeated params and the legacy comma-separated single param.
  const parts: string[] = [];
  for (const value of options.values) {
    for (const item of value.split(",")) {
      const trimmed = item.trim().toLowerCase();
      if (trimmed.length > 0) parts.push(trimmed);
    }
  }
  if (mode === "all") {
    if (parts.length > 0) return { ok: false, error: "sourceMode=all 不能携带 source 参数" };
    return { ok: true, sources: null };
  }
  if (mode === "custom") {
    const ids = dedupeSourceIds(parts);
    if (!Array.isArray(ids)) return ids;
    return { ok: true, sources: ids };
  }
  // No mode: absent values mean "all" (old clients never send a filter).
  if (options.values.length === 0 || parts.length === 0) return { ok: true, sources: null };
  const ids = dedupeSourceIds(parts);
  if (!Array.isArray(ids)) return ids;
  return { ok: true, sources: ids };
}

function dedupeSourceIds(parts: string[]): string[] | { ok: false; error: string } {
  const unique = [...new Set(parts)];
  if (unique.length > MAX_SOURCE_FILTER) return { ok: false, error: `来源数量超过上限 ${MAX_SOURCE_FILTER}` };
  for (const part of unique) {
    if (!isValidSourceIdFormat(part)) return { ok: false, error: `来源 ID 非法: ${part}` };
  }
  return unique;
}

/** Legacy single-param form (`?source=a,b`); null means "all sources". */
export function parseSourceFilter(raw: string | null): SourceSelection {
  if (raw === null) return { ok: true, sources: null };
  return parseSourceSelection({ mode: null, values: [raw] });
}

// ─── Per-user source preference (04 §5) ─────────────────────────────────────
//
// {mode:'all', sourceIds:[]} — the default; future sources are included
// automatically. {mode:'custom', sourceIds} — exact match; custom with an empty
// list shows no messages at all. Format-legal ids that are unknown today are
// retained so a re-enabled plugin restores the original selection.

export interface InboxSourcePref {
  mode: "all" | "custom";
  sourceIds: string[];
}

export const DEFAULT_INBOX_SOURCE_PREF: InboxSourcePref = { mode: "all", sourceIds: [] };

export function parseInboxSourcePref(value: unknown): InboxSourcePref | { error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "来源偏好无效" };
  const body = value as Record<string, unknown>;
  const mode = body.mode;
  if (mode !== "all" && mode !== "custom") return { error: "来源偏好 mode 必须是 all 或 custom" };
  const hasIds = Object.prototype.hasOwnProperty.call(body, "sourceIds");
  if (mode === "custom" && !hasIds) return { error: "custom 偏好必须提供 sourceIds" };
  if (!hasIds) return { mode: "all", sourceIds: [] };
  const raw = body.sourceIds;
  if (!Array.isArray(raw)) return { error: "sourceIds 必须是字符串数组" };
  const ids = raw.map((item) => (typeof item === "string" ? item.trim().toLowerCase() : ""));
  if (ids.some((item) => item.length === 0 || !isValidSourceIdFormat(item))) return { error: "sourceIds 含非法来源 ID" };
  const unique = [...new Set(ids)];
  if (unique.length > MAX_SOURCE_FILTER) return { error: `来源数量超过上限 ${MAX_SOURCE_FILTER}` };
  return { mode, sourceIds: unique };
}

/** Stored-preference read: anything unreadable or malformed falls back to all. */
export function readInboxSourcePrefJson(raw: string | null | undefined): InboxSourcePref {
  if (!raw) return DEFAULT_INBOX_SOURCE_PREF;
  try {
    const parsed = parseInboxSourcePref(JSON.parse(raw));
    return "error" in parsed ? DEFAULT_INBOX_SOURCE_PREF : parsed;
  } catch {
    return DEFAULT_INBOX_SOURCE_PREF;
  }
}

/** Legacy hidden[] view over the new preference (old clients keep working). */
export function prefToHidden(pref: InboxSourcePref, knownIds: readonly string[]): string[] {
  if (pref.mode === "all") return [];
  const selected = new Set(pref.sourceIds);
  return knownIds.filter((id) => !selected.has(id));
}

export function hiddenToPref(hidden: readonly string[], knownIds: readonly string[]): InboxSourcePref {
  const hiddenSet = new Set(hidden);
  if (hiddenSet.size === 0) return { mode: "all", sourceIds: [] };
  return { mode: "custom", sourceIds: knownIds.filter((id) => !hiddenSet.has(id)) };
}
