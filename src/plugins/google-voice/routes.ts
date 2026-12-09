// Google Voice plugin routes (v5 §2/§8). Addresses are independent and
// equal: no wizard, no challenge codes, no primary/alias, no verification
// gate. Every mutation keeps the core admin auth/CSRF/sensitive-session
// machinery and uses a revision for optimistic concurrency (409 on conflict).
//
// The v4 wizard/verification endpoints are gone; short-lived 410 compat
// stubs answer old clients so they can never force a verification again.
import { json, readJsonBody } from "../../http";
import { errorText, logError } from "../../log";
import { deleteMessages } from "../../db";
import type { PluginContext, RouteDefinition } from "../core/types";
import {
  AddressBookError,
  AddressConflictError,
  addDomain,
  createAddress,
  deleteDomain,
  editAddress,
  listDomains,
  setDomainEnabled,
  softDeleteAddress,
} from "./address-book";
import { DIAGNOSTIC_RETENTION_DAYS, readDiagnostics } from "./diagnostics";
import {
  expandKeywordsInBackground,
  generateAiExpansions,
  KeywordError,
  listExpansions,
  listKeywords,
  matchSmsKeywords,
  parseKeywordTexts,
  readFilterSettings,
  saveAiExpansions,
  saveKeywordSet,
  syncDictionaryExpansions,
  writeFilterSettings,
  type FilterMode,
} from "./keywords";
import { deleteConfirmation, listConfirmations } from "./confirmations";
import {
  deleteQuarantine,
  listQuarantine,
  releaseQuarantine,
} from "./quarantine";
import { routeParams } from "../core/router";


export function isReady(_ctx: PluginContext): Promise<boolean> {
  // Ready once the tables exist; an address without external routing simply
  // gets no mail. There is no unsafe default and nothing to force-verify.
  return Promise.resolve(true);
}

function addressErrorResponse(error: unknown): Response {
  if (error instanceof AddressConflictError) {
    return json({ ok: false, error: error.message, code: error.code }, 409);
  }
  if (error instanceof AddressBookError) {
    return json({ ok: false, error: error.message, code: error.code }, 400);
  }
  logError({ message: "gv_route_failed", error: errorText(error) });
  return json({ ok: false, error: "服务器错误" }, 500);
}

interface AddressView {
  id: string;
  name: string | null;
  address: string;
  domain: string;
  domain_id: string;
  enabled: boolean;
  revision: number;
  created_at: number;
  updated_at: number;
  last_received_at: number | null;
  device_id: string;
}

async function addressViews(db: D1Database): Promise<AddressView[]> {
  const rows = await db
    .prepare(
      `SELECT a.id, a.name, a.address, d.domain, a.domain_id, a.enabled, a.revision,
              a.created_at, a.updated_at, a.last_received_at, a.device_id
       FROM gv_device_addresses a JOIN gv_email_domains d ON d.id = a.domain_id
       WHERE a.revoked_at IS NULL
       ORDER BY a.created_at ASC`,
    )
    .all<{
      id: string; name: string | null; address: string; domain: string; domain_id: string;
      enabled: number; revision: number; created_at: number; updated_at: number;
      last_received_at: number | null; device_id: string;
    }>();
  return rows.results.map((row) => ({
    id: row.id,
    name: row.name,
    address: row.address,
    domain: row.domain,
    domain_id: row.domain_id,
    enabled: row.enabled === 1,
    revision: row.revision,
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_received_at: row.last_received_at,
    device_id: row.device_id,
  }));
}

/** JSON view of an address row (booleans, not D1 integers). */
function addressJson(address: Record<string, unknown>, domain: string): Record<string, unknown> {
  return {
    id: address.id,
    name: address.name ?? null,
    address: address.address,
    domain,
    domain_id: address.domain_id,
    enabled: address.enabled === 1,
    revision: address.revision,
    created_at: address.created_at,
    updated_at: address.updated_at,
    last_received_at: address.last_received_at ?? null,
    device_id: address.device_id,
  };
}

async function settingsView(db: D1Database): Promise<Record<string, unknown>> {
  const settings = await readFilterSettings(db);
  const keywords = await listKeywords(db);
  const expansions = await listExpansions(db);
  return {
    settings: {
      mode: settings.mode,
      smart_enabled: settings.smartEnabled,
      compat_accept_unverified: settings.compatAcceptUnverified,
      filter_enabled: settings.filterEnabled,
      strict_source: settings.strictSource,
      revision: settings.revision,
      rules_version: settings.rulesVersion,
      updated_at: settings.updatedAt,
    },
    keywords: keywords.map((keyword) => ({
      id: keyword.id,
      text: keyword.text,
      enabled: keyword.enabled === 1,
      expansions: expansions
        .filter((row) => row.keyword_id === keyword.id)
        .map((row) => ({
          term: row.term,
          origin: row.origin,
          enabled: row.enabled === 1,
          generated_at: row.generated_at,
        })),
    })),
  };
}

export const routes: readonly RouteDefinition[] = [
  // ── Addresses (v5 §2) ───────────────────────────────────────────────────
  {
    path: "/addresses",
    method: "GET",
    auth: "admin",
    handler: async ({ plugin }) => {
      const addresses = await addressViews(plugin.env.DB);
      return json({ ok: true, addresses });
    },
  },
  {
    path: "/addresses",
    method: "POST",
    auth: "admin-sensitive",
    handler: async ({ request, plugin, user }) => {
      const body = await readJsonBody(request, 32 * 1024, true);
      if (!body.ok) return body.response;
      const mode = body.value.mode === "custom" ? "custom" : "auto";
      try {
        const address = await createAddress(plugin.env.DB, {
          userId: user!.id,
          domainId: String(body.value.domain_id ?? ""),
          mode,
          localPart: typeof body.value.local_part === "string" ? body.value.local_part : undefined,
          name: body.value.name,
          now: Date.now(),
        });
        const domain = (await listDomains(plugin.env.DB)).find((row) => row.id === address.domain_id);
        return json({ ok: true, address: addressJson(address as unknown as Record<string, unknown>, domain?.domain ?? "") });
      } catch (error) {
        return addressErrorResponse(error);
      }
    },
  },
  {
    path: "/addresses/:addressId",
    method: "PATCH",
    auth: "admin-sensitive",
    handler: async ({ request, plugin }) => {
      const addressId = routeParams(request).addressId ?? "";
      const body = await readJsonBody(request, 32 * 1024, true);
      if (!body.ok) return body.response;
      const revision = body.value.revision;
      if (typeof revision !== "number" || !Number.isSafeInteger(revision)) {
        return json({ ok: false, error: "缺少 revision" }, 400);
      }
      const patch: {
        addressId: string;
        expectedRevision: number;
        name?: unknown;
        localPart?: string;
        domainId?: string;
        enabled?: boolean;
        now: number;
      } = { addressId, expectedRevision: revision, now: Date.now() };
      if (body.value.name !== undefined) patch.name = body.value.name;
      if (typeof body.value.local_part === "string") patch.localPart = body.value.local_part;
      if (typeof body.value.domain_id === "string") patch.domainId = body.value.domain_id;
      if (typeof body.value.enabled === "boolean") patch.enabled = body.value.enabled;
      try {
        const address = await editAddress(plugin.env.DB, patch);
        if (!address) return json({ ok: false, error: "地址不存在" }, 404);
        const domain = (await listDomains(plugin.env.DB)).find((row) => row.id === address.domain_id);
        return json({ ok: true, address: addressJson(address as unknown as Record<string, unknown>, domain?.domain ?? "") });
      } catch (error) {
        return addressErrorResponse(error);
      }
    },
  },
  {
    path: "/addresses/:addressId",
    method: "DELETE",
    auth: "admin-sensitive",
    handler: async ({ request, plugin }) => {
      const addressId = routeParams(request).addressId ?? "";
      // Soft delete (v5 §2.2): one confirmation client-side; history and the
      // address reservation are preserved, only intake stops.
      const ok = await softDeleteAddress(plugin.env.DB, addressId, Date.now());
      if (!ok) return json({ ok: false, error: "地址不存在" }, 404);
      return json({ ok: true });
    },
  },

  // ── Domains (v5 §2/§3) ──────────────────────────────────────────────────
  {
    path: "/domains",
    method: "GET",
    auth: "admin",
    handler: async ({ plugin }) => {
      const domains = await listDomains(plugin.env.DB);
      const counts = await plugin.env.DB
        .prepare("SELECT domain_id, COUNT(*) AS total FROM gv_device_addresses WHERE revoked_at IS NULL GROUP BY domain_id")
        .all<{ domain_id: string; total: number }>();
      const byDomain = new Map(counts.results.map((row) => [row.domain_id, Number(row.total)]));
      return json({
        ok: true,
        domains: domains.map((domain) => ({
          id: domain.id,
          domain: domain.domain,
          enabled: domain.enabled === 1,
          mode: domain.mode,
          is_default: domain.is_default === 1,
          created_at: domain.created_at,
          updated_at: domain.updated_at,
          bound_addresses: byDomain.get(domain.id) ?? 0,
        })),
      });
    },
  },
  {
    path: "/domains",
    method: "POST",
    auth: "admin-sensitive",
    handler: async ({ request, plugin }) => {
      const body = await readJsonBody(request, 32 * 1024, true);
      if (!body.ok) return body.response;
      try {
        const domain = await addDomain(plugin.env.DB, String(body.value.domain ?? ""), Date.now());
        return json({ ok: true, domain });
      } catch (error) {
        return addressErrorResponse(error);
      }
    },
  },
  {
    path: "/domains/:domainId",
    method: "PATCH",
    auth: "admin-sensitive",
    handler: async ({ request, plugin }) => {
      const domainId = routeParams(request).domainId ?? "";
      const body = await readJsonBody(request, 32 * 1024, true);
      if (!body.ok) return body.response;
      if (typeof body.value.enabled !== "boolean") {
        return json({ ok: false, error: "没有要更新的内容" }, 400);
      }
      const updated = await setDomainEnabled(plugin.env.DB, domainId, body.value.enabled, Date.now());
      if (!updated) return json({ ok: false, error: "域名不存在" }, 404);
      return json({ ok: true });
    },
  },
  {
    path: "/domains/:domainId",
    method: "DELETE",
    auth: "admin-sensitive",
    handler: async ({ request, plugin }) => {
      const domainId = routeParams(request).domainId ?? "";
      const result = await deleteDomain(plugin.env.DB, domainId);
      if (!result.ok) {
        return json({ ok: false, error: `仍有 ${result.bound} 个地址绑定该域名，请先修改或删除地址`, code: "DOMAIN_IN_USE" }, 409);
      }
      return json({ ok: true });
    },
  },

  // ── Filter settings and keywords (v5 §4/§5) ──────────────────────────────
  {
    path: "/settings",
    method: "GET",
    auth: "admin",
    handler: async ({ plugin }) => json({ ok: true, ...(await settingsView(plugin.env.DB)) }),
  },
  {
    path: "/settings",
    method: "PUT",
    auth: "admin-sensitive",
    handler: async ({ request, plugin, ctx }) => {
      const body = await readJsonBody(request, 32 * 1024, true);
      if (!body.ok) return body.response;
      const value = body.value;
      const revision = value.revision;
      if (typeof revision !== "number" || !Number.isSafeInteger(revision)) {
        return json({ ok: false, error: "缺少 revision" }, 400);
      }
      const current = await readFilterSettings(plugin.env.DB);
      if (current.revision !== revision) {
        return json({ ok: false, error: "设置已被更新，请刷新后重试", code: "REVISION_CONFLICT" }, 409);
      }
      const wantsMode = value.mode === "all" || value.mode === "allowlist" ? (value.mode as FilterMode) : undefined;
      const effectiveMode = wantsMode ?? current.mode;
      const hasKeywords = Array.isArray(value.keywords);
      let parsedKeywords: string[] | null = null;
      if (hasKeywords) {
        try {
          parsedKeywords = parseKeywordTexts(value.keywords as readonly unknown[]);
        } catch (error) {
          if (error instanceof KeywordError) return json({ ok: false, error: error.message }, 400);
          throw error;
        }
        if (effectiveMode === "allowlist" && parsedKeywords.length === 0) {
          return json({ ok: false, error: "关键词白名单至少需要一个有效关键词，请先切换回全部短信", code: "EMPTY_ALLOWLIST" }, 400);
        }
      }
      if (hasKeywords) {
        try {
          await saveKeywordSet(plugin.env.DB, value.keywords as readonly unknown[], Date.now());
        } catch (error) {
          if (error instanceof KeywordError) return json({ ok: false, error: error.message }, 400);
          throw error;
        }
      }
      const wantsSettings = wantsMode !== undefined ||
        typeof value.smart_enabled === "boolean" ||
        typeof value.compat_accept_unverified === "boolean" ||
        typeof value.filter_enabled === "boolean" ||
        typeof value.strict_source === "boolean";
      if (wantsSettings) {
        try {
          const updated = await writeFilterSettings(plugin.env.DB, {
            expectedRevision: revision,
            mode: wantsMode,
            smartEnabled: typeof value.smart_enabled === "boolean" ? value.smart_enabled : undefined,
            compatAcceptUnverified: typeof value.compat_accept_unverified === "boolean" ? value.compat_accept_unverified : undefined,
            filterEnabled: typeof value.filter_enabled === "boolean" ? value.filter_enabled : undefined,
            strictSource: typeof value.strict_source === "boolean" ? value.strict_source : undefined,
            now: Date.now(),
          });
          if (!updated) {
            return json({ ok: false, error: "设置已被更新，请刷新后重试", code: "REVISION_CONFLICT" }, 409);
          }
        } catch (error) {
          if (error instanceof KeywordError) return json({ ok: false, error: error.message }, 400);
          throw error;
        }
      }
      // AI expansion is asynchronous (v5 §5.2): literal + dictionary rules are
      // already live; a failure here never blocks or relaxes anything.
      if (hasKeywords) {
        ctx.waitUntil(expandKeywordsInBackground(plugin.env, plugin.env.DB, Date.now()).catch((error) => {
          logError({ message: "gv_keyword_expansion_failed", error: errorText(error) });
        }));
      }
      return json({ ok: true, ...(await settingsView(plugin.env.DB)) });
    },
  },
  {
    path: "/filter/preview",
    method: "POST",
    auth: "admin",
    handler: async ({ request, plugin }) => {
      const body = await readJsonBody(request, 32 * 1024, true);
      if (!body.ok) return body.response;
      const text = body.value.text;
      if (typeof text !== "string" || text.length === 0) {
        return json({ ok: false, error: "请输入要预览的文本" }, 400);
      }
      if (text.length > 16 * 1024) {
        return json({ ok: false, error: "文本过长" }, 400);
      }
      const settings = await readFilterSettings(plugin.env.DB);
      const match = await matchSmsKeywords(plugin.env.DB, text, settings);
      return json({
        ok: true,
        mode: settings.mode,
        smart_enabled: settings.smartEnabled,
        matched: match.matched,
        matched_keyword: match.keyword,
        matched_term: match.term,
      });
    },
  },
  {
    path: "/keywords/:keywordId/expansions",
    method: "DELETE",
    auth: "admin-sensitive",
    handler: async ({ request, plugin, url }) => {
      const keywordId = routeParams(request).keywordId ?? "";
      const term = url.searchParams.get("term") ?? "";
      if (!term) return json({ ok: false, error: "缺少扩展词" }, 400);
      const result = await plugin.env.DB
        .prepare("UPDATE gv_keyword_expansions SET enabled = 0 WHERE keyword_id = ? AND normalized = ?")
        .bind(keywordId, term)
        .run();
      if (!result.meta.changes) return json({ ok: false, error: "扩展词不存在" }, 404);
      return json({ ok: true });
    },
  },
  {
    path: "/keywords/:keywordId/expand",
    method: "POST",
    auth: "admin-sensitive",
    handler: async ({ request, plugin, ctx }) => {
      const keywordId = routeParams(request).keywordId ?? "";
      const keyword = (await listKeywords(plugin.env.DB)).find((row) => row.id === keywordId);
      if (!keyword) return json({ ok: false, error: "关键词不存在" }, 404);
      await syncDictionaryExpansions(plugin.env.DB, keyword, Date.now()).catch(() => undefined);
      ctx.waitUntil((async () => {
        const terms = await generateAiExpansions(plugin.env, keyword.text);
        if (terms && terms.length > 0) {
          await saveAiExpansions(plugin.env.DB, keyword, terms, Date.now()).catch(() => undefined);
        }
      })());
      return json({ ok: true, queued: true });
    },
  },

  // ── Forward confirmations (v5 §3) ────────────────────────────────────────
  {
    path: "/forward-confirmations",
    method: "GET",
    auth: "admin",
    handler: async ({ plugin, url }) => {
      const addressId = url.searchParams.get("address_id") ?? "";
      const confirmations = await listConfirmations(plugin.env.DB, (stored) => plugin.openSecret(stored), addressId);
      return json({ ok: true, confirmations });
    },
  },
  {
    path: "/forward-confirmations/:confirmationId",
    method: "DELETE",
    auth: "admin-sensitive",
    handler: async ({ request, plugin }) => {
      const confirmationId = routeParams(request).confirmationId ?? "";
      const ok = await deleteConfirmation(plugin.env.DB, confirmationId);
      if (!ok) return json({ ok: false, error: "确认记录不存在" }, 404);
      return json({ ok: true });
    },
  },

  // ── Filtered view (receive-first, admin-only) ─────────────────────────────
  // Everything the display rules hid from the inbox, in one place: hidden
  // Voice SMS (keyword allowlist / strict source) plus quarantined non-SMS
  // mail. Full content, source verdict and filter reason; release or delete
  // per item. Nothing here is ever lost by the filters themselves.
  {
    path: "/filtered",
    method: "GET",
    auth: "admin",
    handler: async ({ plugin, url }) => {
      const addressId = url.searchParams.get("address_id") ?? "";
      const db = plugin.env.DB;
      const rows = await db
        .prepare(
          `SELECT m.id, m.device_id, m.source_ref, m.from_number, m.to_number, m.content, m.encrypted,
                  m.received_at, m.gv_filter_reason, m.gv_source_state
           FROM messages m
           WHERE m.source_type = 'google-voice' AND m.gv_filter_state = 'hidden'
             AND (? = '' OR m.source_ref = ?)
           ORDER BY m.received_at DESC, m.id DESC
           LIMIT 100`,
        )
        .bind(addressId, addressId)
        .all<{
          id: string; device_id: string; source_ref: string | null;
          from_number: string; to_number: string; content: string; encrypted: number;
          received_at: number; gv_filter_reason: string | null; gv_source_state: string | null;
        }>();
      const hidden = [] as Array<Record<string, unknown>>;
      for (const row of rows.results) {
        let content = row.content;
        if (row.encrypted === 1) {
          const opened = await plugin.openSecret(row.content);
          if (opened !== null) content = opened;
        }
        hidden.push({
          kind: "sms",
          id: row.id,
          device_id: row.device_id,
          address_id: row.source_ref,
          from: row.from_number,
          to: row.to_number,
          content,
          received_at: row.received_at,
          filter_reason: row.gv_filter_reason,
          source_state: row.gv_source_state,
        });
      }
      const quarantined = await listQuarantine(db, (stored) => plugin.openSecret(stored), addressId);
      return json({
        ok: true,
        hidden,
        quarantined: quarantined.map((row) => ({ kind: "quarantine", ...row })),
      });
    },
  },
  {
    path: "/filtered/messages/:messageId/release",
    method: "POST",
    auth: "admin-sensitive",
    handler: async ({ request, plugin }) => {
      const messageId = routeParams(request).messageId ?? "";
      const result = await plugin.env.DB
        .prepare(
          `UPDATE messages SET gv_filter_state = 'released'
           WHERE id = ? AND source_type = 'google-voice' AND gv_filter_state = 'hidden'`,
        )
        .bind(messageId)
        .run();
      if (!result.meta.changes) return json({ ok: false, error: "记录不存在或已放行" }, 404);
      return json({ ok: true });
    },
  },
  {
    path: "/filtered/messages/:messageId",
    method: "DELETE",
    auth: "admin-sensitive",
    handler: async ({ request, plugin, user }) => {
      const messageId = routeParams(request).messageId ?? "";
      const owned = await plugin.env.DB
        .prepare("SELECT COUNT(*) AS total FROM messages WHERE id = ? AND source_type = 'google-voice'")
        .bind(messageId)
        .first<{ total: number }>();
      if (!owned?.total) return json({ ok: false, error: "记录不存在" }, 404);
      const deleted = await deleteMessages(plugin.env.DB, user!.id, [messageId]);
      if (!deleted) return json({ ok: false, error: "记录不存在" }, 404);
      return json({ ok: true });
    },
  },
  {
    path: "/filtered/quarantine/:quarantineId/release",
    method: "POST",
    auth: "admin-sensitive",
    handler: async ({ request, plugin }) => {
      const quarantineId = routeParams(request).quarantineId ?? "";
      const ok = await releaseQuarantine(plugin.env.DB, quarantineId);
      if (!ok) return json({ ok: false, error: "记录不存在或已放行" }, 404);
      return json({ ok: true });
    },
  },
  {
    path: "/filtered/quarantine/:quarantineId",
    method: "DELETE",
    auth: "admin-sensitive",
    handler: async ({ request, plugin }) => {
      const quarantineId = routeParams(request).quarantineId ?? "";
      const ok = await deleteQuarantine(plugin.env.DB, quarantineId);
      if (!ok) return json({ ok: false, error: "记录不存在" }, 404);
      return json({ ok: true });
    },
  },

  // ── Passive diagnostics (v5 §6) ─────────────────────────────────────────
  {
    path: "/diagnostics",
    method: "GET",
    auth: "admin",
    handler: async ({ plugin }) => {
      const db = plugin.env.DB;
      const addresses = await addressViews(db);
      const perAddress = [];
      for (const address of addresses) {
        const summary = await readDiagnostics(db, address.id);
        perAddress.push({
          address_id: address.id,
          address: address.address,
          enabled: address.enabled,
          last_received_at: address.last_received_at,
          status: addressStatus(address, summary),
          counts: summary.counts,
        });
      }
      const day = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const daily = await db
        .prepare("SELECT reason, SUM(count) AS total FROM gv_diagnostic_daily WHERE day >= ? GROUP BY reason")
        .bind(day)
        .all<{ reason: string; total: number }>();
      const counts24h: Record<string, number> = {};
      for (const row of daily.results) counts24h[row.reason] = Number(row.total ?? 0);
      const events = await db
        .prepare(
          "SELECT state, reason, address_id, created_at FROM gv_ingest_events ORDER BY created_at DESC LIMIT 20",
        )
        .all();
      return json({
        ok: true,
        retention_days: DIAGNOSTIC_RETENTION_DAYS,
        addresses: perAddress,
        counts_24h: counts24h,
        events: events.results,
      });
    },
  },
  {
    path: "/summary",
    method: "GET",
    auth: "admin",
    handler: async ({ plugin }) => {
      const db = plugin.env.DB;
      const addresses = await addressViews(db);
      const last = addresses.reduce(
        (max, row) => (row.last_received_at && (!max || row.last_received_at > max) ? row.last_received_at : max),
        null as number | null,
      );
      const day = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const filtered = await db
        .prepare("SELECT COALESCE(SUM(count), 0) AS total FROM gv_diagnostic_daily WHERE reason IN ('keyword_filtered', 'source_filtered') AND day >= ?")
        .bind(day)
        .first<{ total: number }>();
      const anomalies = await db
        .prepare(
          "SELECT COALESCE(SUM(count), 0) AS total FROM gv_diagnostic_daily WHERE reason IN ('auth_failed', 'unparsed', 'unsupported', 'rate_limited', 'too_large') AND day >= ?",
        )
        .bind(day)
        .first<{ total: number }>();
      return json({
        ok: true,
        addresses: addresses.length,
        enabled_addresses: addresses.filter((row) => row.enabled).length,
        last_received_at: last,
        filtered_24h: filtered?.total ?? 0,
        anomalies_24h: anomalies?.total ?? 0,
      });
    },
  },

  // ── v4 compat stubs (v5 §10 step 6): short-lived, explicit, never forcing verification ──
  ...legacyRoutes([
    ["GET", "/accounts"],
    ["POST", "/accounts"],
    ["PATCH", "/accounts/:accountId"],
    ["POST", "/accounts/:accountId/rotate"],
    ["POST", "/accounts/:accountId/archive"],
    ["GET", "/accounts/:accountId/checks"],
    ["POST", "/accounts/:accountId/checks"],
    ["GET", "/verifications"],
    ["POST", "/verifications/:verificationId/consume"],
    ["GET", "/devices"],
    ["POST", "/devices"],
    ["GET", "/devices/:deviceId/addresses"],
    ["POST", "/devices/:deviceId/addresses"],
    ["PATCH", "/devices/:deviceId/addresses/:addressId"],
    ["DELETE", "/devices/:deviceId/addresses/:addressId"],
    ["POST", "/devices/:deviceId/setup"],
    ["GET", "/devices/:deviceId/setup/:sessionId"],
    ["GET", "/devices/:deviceId/diagnostics"],
  ] as const),
];

/** The visible per-address state (v5 §6); no mail never means "broken". */
function addressStatus(
  address: { enabled: boolean; last_received_at: number | null },
  summary: { counts: Record<string, number> },
): string {
  if (!address.enabled) return "disabled";
  if (address.last_received_at) return "enabled";
  if ((summary.counts.valid_sms ?? 0) > 0 || (summary.counts.duplicate ?? 0) > 0) return "enabled";
  if (Object.keys(summary.counts).length > 0) return "filtered";
  return "no_mail";
}

function legacyRoutes(entries: ReadonlyArray<readonly [RouteDefinition["method"], string]>): RouteDefinition[] {
  const message = "此接口属于已移除的 v4 向导流程，请升级客户端并使用新的地址与设置接口";
  return entries.map(([method, path]) => ({
    path,
    method,
    auth: method === "GET" ? ("admin" as const) : ("admin-sensitive" as const),
    handler: async () => json({ ok: false, error: message, code: "GV_V4_REMOVED" }, 410),
  }));
}
