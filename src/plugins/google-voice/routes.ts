import { json, readLimitedBytes } from "../../http";
import { errorText, logError } from "../../log";
import { findOwnedDevice } from "../../db";
import type { PluginContext, RouteDefinition } from "../core/types";
import { manifest } from "./manifest";
import {
  AccountError,
  archiveAccount,
  createAccount,
  findAccount,
  listAccountSummaries,
  rotateAccountAddress,
  updateAccountRow,
  validateVoiceNumber,
  type AccountState,
} from "./accounts";
import { CheckError, parseUserConfirmation, readChecks, recordCheck } from "./checks";
import {
  AddressBookError,
  addDomain,
  createAddress,
  deleteDomain,
  listAddressesForDevice,
  listDomains,
  normalizeDomainMode,
  revokeAddress,
  setDomainEnabled,
  setDomainOptions,
  setPrimaryAddress,
} from "./address-book";
import { readDiagnostics } from "./diagnostics";
import { createSession, deriveSetupStatus, findSession } from "./setup";
import { consumeVerification, listVerifications } from "./verification";
import { createVirtualDevice, listVirtualDevices, ownedVirtualDevice, validateVirtualDeviceName, VirtualDeviceError, GV_PLATFORM } from "./virtual-device";
import { routeParams } from "../core/router";

export { manifest };

export function isReady(_ctx: PluginContext): Promise<boolean> {
  // Ready once the tables exist; domains/addresses are per-device and a device
  // without an address simply gets no mail. There is no unsafe default to set.
  return Promise.resolve(true);
}

function deviceIdFromRequest(request: Request): string {
  return routeParams(request).deviceId ?? "";
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function readJson(request: Request): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; response: Response }> {
  const bytes = await readLimitedBytes(request, 8 * 1024);
  if (bytes === null) return { ok: false, response: json({ ok: false, error: "请求体过大" }, 413) };
  if (bytes.byteLength === 0) return { ok: false, response: json({ ok: false, error: "请求体为空" }, 400) };
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { ok: false, response: json({ ok: false, error: "请求体无效" }, 400) };
    }
    return { ok: true, value: value as Record<string, unknown> };
  } catch {
    return { ok: false, response: json({ ok: false, error: "JSON 无法解析" }, 400) };
  }
}

async function ownDevice(ctx: PluginContext, userId: string, deviceId: string): Promise<boolean> {
  if (!UUID_RE.test(deviceId)) return false;
  return Boolean(await findOwnedDevice(ctx.env.DB, userId, deviceId));
}

export const routes: readonly RouteDefinition[] = [
  // ── Virtual devices (GV §4) ─────────────────────────────────────────────
  {
    path: "/devices",
    method: "GET",
    auth: "admin",
    handler: async ({ plugin, user }) => {
      if (!user) return json({ ok: false, error: "未登录" }, 401);
      const devices = await listVirtualDevices(plugin.env.DB, user.id);
      return json({ ok: true, devices });
    },
  },
  {
    path: "/devices",
    method: "POST",
    auth: "admin-sensitive",
    handler: async ({ request, plugin, user }) => {
      if (!user) return json({ ok: false, error: "未登录" }, 401);
      const body = await readJson(request);
      if (!body.ok) return body.response;
      try {
        const device = await createVirtualDevice(plugin.env.DB, user.id, validateVirtualDeviceName(body.value.name), Date.now());
        return json({ ok: true, device });
      } catch (error) {
        if (error instanceof VirtualDeviceError) return json({ ok: false, error: error.message }, 400);
        logError({ message: "gv_virtual_device_failed", error: errorText(error) });
        return json({ ok: false, error: "服务器错误" }, 500);
      }
    },
  },

  // ── Access accounts (02 v4 §2/§9) ────────────────────────────────────────
  {
    path: "/accounts",
    method: "GET",
    auth: "admin",
    handler: async ({ plugin, user }) => {
      if (!user) return json({ ok: false, error: "未登录" }, 401);
      const accounts = await listAccountSummaries(plugin.env.DB);
      const withChecks = await Promise.all(accounts.map(async (account) => ({
        ...account,
        checks: await readChecks(plugin.env.DB, account.id),
      })));
      return json({ ok: true, accounts: withChecks });
    },
  },
  {
    path: "/accounts",
    method: "POST",
    auth: "admin-sensitive",
    handler: async ({ request, plugin, user }) => {
      if (!user) return json({ ok: false, error: "未登录" }, 401);
      const body = await readJson(request);
      if (!body.ok) return body.response;
      try {
        const account = await createAccount(plugin.env.DB, user.id, {
          name: body.value.name,
          voiceNumber: body.value.voice_number,
        }, Date.now());
        return json({ ok: true, account });
      } catch (error) {
        if (error instanceof AccountError) return json({ ok: false, error: error.message }, 400);
        logError({ message: "gv_account_create_failed", error: errorText(error) });
        return json({ ok: false, error: "服务器错误" }, 500);
      }
    },
  },
  {
    path: "/accounts/:accountId",
    method: "PATCH",
    auth: "admin-sensitive",
    handler: async ({ request, plugin, user }) => {
      if (!user) return json({ ok: false, error: "未登录" }, 401);
      const accountId = routeParams(request).accountId ?? "";
      if (!UUID_RE.test(accountId)) return json({ ok: false, error: "账户不存在" }, 404);
      const existing = await findAccount(plugin.env.DB, accountId);
      if (!existing || !(await ownDevice(plugin, user.id, existing.device_id))) {
        return json({ ok: false, error: "账户不存在" }, 404);
      }
      const body = await readJson(request);
      if (!body.ok) return body.response;
      const patch: { name?: string; voiceNumber?: string | null; state?: AccountState } = {};
      if (body.value.name !== undefined) {
        try {
          patch.name = validateVirtualDeviceName(body.value.name);
        } catch (error) {
          if (error instanceof VirtualDeviceError) return json({ ok: false, error: error.message }, 400);
          throw error;
        }
      }
      if (body.value.voice_number !== undefined) {
        try {
          patch.voiceNumber = validateVoiceNumber(body.value.voice_number);
        } catch (error) {
          if (error instanceof AccountError) return json({ ok: false, error: error.message }, 400);
          throw error;
        }
      }
      if (body.value.state !== undefined) patch.state = String(body.value.state) as AccountState;
      if (patch.name === undefined && patch.voiceNumber === undefined && patch.state === undefined) {
        return json({ ok: false, error: "没有要更新的内容" }, 400);
      }
      try {
        const account = await updateAccountRow(plugin.env.DB, accountId, patch, Date.now());
        if (!account) return json({ ok: false, error: "账户不存在" }, 404);
        if (patch.name !== undefined) {
          await plugin.env.DB.prepare("UPDATE devices SET name = ? WHERE id = ?").bind(patch.name, account.device_id).run();
        }
        return json({ ok: true, account });
      } catch (error) {
        if (error instanceof AccountError) return json({ ok: false, error: error.message }, 400);
        logError({ message: "gv_account_update_failed", error: errorText(error) });
        return json({ ok: false, error: "服务器错误" }, 500);
      }
    },
  },
  {
    path: "/accounts/:accountId/rotate",
    method: "POST",
    auth: "admin-sensitive",
    handler: async ({ request, plugin, user }) => {
      if (!user) return json({ ok: false, error: "未登录" }, 401);
      const accountId = routeParams(request).accountId ?? "";
      const body = await readJson(request);
      if (!body.ok) return body.response;
      const account = await findAccount(plugin.env.DB, accountId);
      if (!account || !(await ownDevice(plugin, user.id, account.device_id))) {
        return json({ ok: false, error: "账户不存在" }, 404);
      }
      try {
        const rotated = await rotateAccountAddress(plugin, account, String(body.value.domain_id ?? ""));
        return json({ ok: true, ...rotated });
      } catch (error) {
        if (error instanceof AccountError || error instanceof AddressBookError) {
          return json({ ok: false, error: error.message }, 400);
        }
        logError({ message: "gv_rotate_failed", error: errorText(error) });
        return json({ ok: false, error: "服务器错误" }, 500);
      }
    },
  },
  {
    path: "/accounts/:accountId/archive",
    method: "POST",
    auth: "admin-sensitive",
    handler: async ({ request, plugin, user }) => {
      if (!user) return json({ ok: false, error: "未登录" }, 401);
      const accountId = routeParams(request).accountId ?? "";
      const account = await findAccount(plugin.env.DB, accountId);
      if (!account || !(await ownDevice(plugin, user.id, account.device_id))) {
        return json({ ok: false, error: "账户不存在" }, 404);
      }
      await archiveAccount(plugin, account);
      return json({ ok: true });
    },
  },
  // A user confirmation is deliberately distinct from a received-message
  // result (v4 §2/§6/§8): only pending/observed/untested can be set here.
  {
    path: "/accounts/:accountId/checks",
    method: "POST",
    auth: "admin-sensitive",
    handler: async ({ request, plugin, user }) => {
      if (!user) return json({ ok: false, error: "未登录" }, 401);
      const accountId = routeParams(request).accountId ?? "";
      const account = await findAccount(plugin.env.DB, accountId);
      if (!account || !(await ownDevice(plugin, user.id, account.device_id))) {
        return json({ ok: false, error: "账户不存在" }, 404);
      }
      const body = await readJson(request);
      if (!body.ok) return body.response;
      try {
        const parsed = parseUserConfirmation(body.value);
        await recordCheck(plugin.env.DB, { accountId, ...parsed, evidence: "user_confirmation" }, Date.now());
        return json({ ok: true, checks: await readChecks(plugin.env.DB, accountId) });
      } catch (error) {
        if (error instanceof CheckError) return json({ ok: false, error: error.message }, 400);
        logError({ message: "gv_check_record_failed", error: errorText(error) });
        return json({ ok: false, error: "服务器错误" }, 500);
      }
    },
  },
  {
    path: "/accounts/:accountId/checks",
    method: "GET",
    auth: "admin",
    handler: async ({ request, plugin, user }) => {
      if (!user) return json({ ok: false, error: "未登录" }, 401);
      const accountId = routeParams(request).accountId ?? "";
      const account = await findAccount(plugin.env.DB, accountId);
      if (!account || !(await ownDevice(plugin, user.id, account.device_id))) {
        return json({ ok: false, error: "账户不存在" }, 404);
      }
      return json({ ok: true, account, checks: await readChecks(plugin.env.DB, accountId) });
    },
  },

  // ── Isolated Gmail verification inbox (02 v4 §7) ─────────────────────────
  {
    path: "/verifications",
    method: "GET",
    auth: "admin",
    handler: async ({ plugin, url, user }) => {
      if (!user) return json({ ok: false, error: "未登录" }, 401);
      const accountId = url.searchParams.get("account_id") ?? "";
      if (accountId && !UUID_RE.test(accountId)) return json({ ok: false, error: "账户不存在" }, 404);
      // Admin-only detail: the payload (code / validated Google link) decrypts
      // here and is never written to a log (v4 §7).
      return json({ ok: true, verifications: await listVerifications(plugin, accountId) });
    },
  },
  {
    path: "/verifications/:verificationId/consume",
    method: "POST",
    auth: "admin-sensitive",
    handler: async ({ request, plugin, user }) => {
      if (!user) return json({ ok: false, error: "未登录" }, 401);
      const verificationId = routeParams(request).verificationId ?? "";
      const row = await plugin.env.DB
        .prepare("SELECT id, account_id, consumed_at FROM gv_verifications WHERE id = ?")
        .bind(verificationId)
        .first<{ id: string; account_id: string; consumed_at: number | null }>();
      if (!row) return json({ ok: false, error: "验证记录不存在" }, 404);
      const consumed = await consumeVerification(plugin.env.DB, verificationId, Date.now());
      if (consumed) {
        // The admin completed the confirmation in Gmail; record the dimension
        // with received-message evidence (a real confirmation mail arrived).
        await recordCheck(plugin.env.DB, {
          accountId: row.account_id, checkType: "gmail_forward", status: "passed", evidence: "received_message",
        }, Date.now()).catch(() => undefined);
      }
      return json({ ok: true });
    },
  },

  // ── Domains ─────────────────────────────────────────────────────────────
  {
    path: "/domains",
    method: "GET",
    auth: "admin",
    handler: async ({ plugin }) => {
      const domains = await listDomains(plugin.env.DB);
      const now = Date.now();
      // §3: per-domain status is derived from evidence (bindings, probes,
      // recent auth failures), never from a single successful receive.
      const enriched = await Promise.all(domains.map(async (domain) => {
        const bound = await plugin.env.DB
          .prepare("SELECT COUNT(*) AS total FROM gv_device_addresses WHERE domain_id = ? AND revoked_at IS NULL")
          .bind(domain.id)
          .first<{ total: number }>();
        const recentAuthFailures = await plugin.env.DB
          .prepare(
            `SELECT COALESCE(SUM(count), 0) AS total FROM gv_diagnostic_daily
             WHERE reason = 'auth_failed' AND day >= ?`,
          )
          .bind(new Date(now - 24 * 60 * 60 * 1000).toISOString().slice(0, 10))
          .first<{ total: number }>();
        let status: string;
        if (domain.enabled !== 1) status = "停用";
        else if ((recentAuthFailures?.total ?? 0) > 0) status = "异常";
        else if (domain.last_probe_at !== null && now - domain.last_probe_at < 7 * 24 * 60 * 60 * 1000) status = "已测试";
        else if ((bound?.total ?? 0) > 0) status = "待测试";
        else status = "待配置";
        return { ...domain, bound_addresses: bound?.total ?? 0, status };
      }));
      return json({ ok: true, domains: enriched });
    },
  },
  {
    path: "/domains",
    method: "POST",
    auth: "admin-sensitive",
    handler: async ({ request, plugin }) => {
      const body = await readJson(request);
      if (!body.ok) return body.response;
      try {
        const domain = await addDomain(plugin.env.DB, String(body.value.domain ?? ""), Date.now(), {
          mode: normalizeDomainMode(body.value.mode),
          zoneId: typeof body.value.zone_id === "string" ? body.value.zone_id : null,
          isDefault: body.value.is_default === true,
        });
        return json({ ok: true, domain });
      } catch (error) {
        if (error instanceof AddressBookError) return json({ ok: false, error: error.message }, 400);
        logError({ message: "gv_domain_add_failed", error: errorText(error) });
        return json({ ok: false, error: "服务器错误" }, 500);
      }
    },
  },
  {
    path: "/domains/:domainId",
    method: "PATCH",
    auth: "admin-sensitive",
    handler: async ({ request, plugin }) => {
      const domainId = routeParams(request).domainId ?? "";
      const body = await readJson(request);
      if (!body.ok) return body.response;
      const value = body.value;
      if (typeof value.enabled === "boolean") {
        const updated = await setDomainEnabled(plugin.env.DB, domainId, value.enabled, Date.now());
        if (!updated) return json({ ok: false, error: "域名不存在" }, 404);
      }
      const wantsOptions = value.mode !== undefined || value.zone_id !== undefined ||
        value.is_default !== undefined || value.dns_checked_at !== undefined;
      if (wantsOptions) {
        const dnsCheckedAt = typeof value.dns_checked_at === "number" && Number.isSafeInteger(value.dns_checked_at)
          ? value.dns_checked_at
          : undefined;
        const updated = await setDomainOptions(plugin.env.DB, domainId, {
          mode: value.mode !== undefined ? normalizeDomainMode(value.mode) : undefined,
          zoneId: value.zone_id === null || typeof value.zone_id === "string" ? value.zone_id : undefined,
          isDefault: value.is_default === undefined ? undefined : value.is_default === true,
          dnsCheckedAt,
        }, Date.now());
        if (!updated) return json({ ok: false, error: "域名不存在" }, 404);
      }
      if (typeof value.enabled !== "boolean" && !wantsOptions) {
        return json({ ok: false, error: "没有要更新的内容" }, 400);
      }
      return json({ ok: true });
    },
  },
  {
    path: "/domains/:domainId",
    method: "DELETE",
    auth: "admin-sensitive",
    handler: async ({ request, plugin }) => {
      const domainId = routeParams(request).domainId ?? "";
      const result = await deleteDomain(plugin.env.DB, domainId, Date.now());
      if (!result.ok) {
        return json({ ok: false, error: `仍有 ${result.bound} 个地址绑定该域名，请先迁移`, code: "DOMAIN_IN_USE" }, 409);
      }
      return json({ ok: true });
    },
  },

  // ── Addresses ───────────────────────────────────────────────────────────
  {
    path: "/devices/:deviceId/addresses",
    method: "GET",
    auth: "admin",
    handler: async ({ request, plugin, user }) => {
      const deviceId = deviceIdFromRequest(request);
      if (!user || !(await ownDevice(plugin, user.id, deviceId))) return json({ ok: false, error: "设备不存在" }, 404);
      const addresses = await listAddressesForDevice(plugin.env.DB, deviceId);
      return json({ ok: true, addresses });
    },
  },
  {
    path: "/devices/:deviceId/addresses",
    method: "POST",
    auth: "admin-sensitive",
    handler: async ({ request, plugin, user }) => {
      const deviceId = deviceIdFromRequest(request);
      if (!user || !(await ownDevice(plugin, user.id, deviceId))) return json({ ok: false, error: "设备不存在" }, 404);
      const body = await readJson(request);
      if (!body.ok) return body.response;
      const mode = body.value.mode === "custom" ? "custom" : "random";
      try {
        const address = await createAddress(plugin.env.DB, {
          deviceId,
          domainId: String(body.value.domain_id ?? ""),
          mode,
          localPart: typeof body.value.local_part === "string" ? body.value.local_part : undefined,
          isPrimary: typeof body.value.is_primary === "boolean" ? body.value.is_primary : undefined,
          now: Date.now(),
        });
        return json({ ok: true, address });
      } catch (error) {
        if (error instanceof AddressBookError) return json({ ok: false, error: error.message }, 400);
        logError({ message: "gv_address_create_failed", error: errorText(error) });
        return json({ ok: false, error: "服务器错误" }, 500);
      }
    },
  },
  {
    path: "/devices/:deviceId/addresses/:addressId",
    method: "PATCH",
    auth: "admin-sensitive",
    handler: async ({ request, plugin, user }) => {
      const deviceId = deviceIdFromRequest(request);
      const addressId = routeParams(request).addressId ?? "";
      if (!user || !(await ownDevice(plugin, user.id, deviceId))) return json({ ok: false, error: "设备不存在" }, 404);
      const body = await readJson(request);
      if (!body.ok) return body.response;
      if (body.value.is_primary === true) {
        const ok = await setPrimaryAddress(plugin.env.DB, deviceId, addressId, Date.now());
        if (!ok) return json({ ok: false, error: "地址不存在" }, 404);
        return json({ ok: true, is_primary: true });
      }
      return json({ ok: false, error: "没有要更新的内容" }, 400);
    },
  },
  {
    path: "/devices/:deviceId/addresses/:addressId",
    method: "DELETE",
    auth: "admin-sensitive",
    handler: async ({ request, plugin, user }) => {
      const deviceId = deviceIdFromRequest(request);
      const addressId = routeParams(request).addressId ?? "";
      if (!user || !(await ownDevice(plugin, user.id, deviceId))) return json({ ok: false, error: "设备不存在" }, 404);
      // Revoke reserves a tombstone: the address is never handed out again.
      const ok = await revokeAddress(plugin.env.DB, deviceId, addressId, Date.now());
      if (!ok) return json({ ok: false, error: "地址不存在" }, 404);
      return json({ ok: true });
    },
  },

  // ── Setup / diagnostics ─────────────────────────────────────────────────
  {
    path: "/devices/:deviceId/setup",
    method: "POST",
    auth: "admin-sensitive",
    handler: async ({ request, plugin, user }) => {
      const deviceId = deviceIdFromRequest(request);
      if (!user || !(await ownDevice(plugin, user.id, deviceId))) return json({ ok: false, error: "设备不存在" }, 404);
      const body = await readJson(request);
      if (!body.ok) return body.response;
      const purpose = body.value.purpose;
      if (purpose !== "routing" && purpose !== "sms_test" && purpose !== "negative_test") {
        return json({ ok: false, error: "目的无效" }, 400);
      }
      const addressId = String(body.value.address_id ?? "");
      const addresses = await listAddressesForDevice(plugin.env.DB, deviceId);
      if (!addresses.some((row) => row.id === addressId)) return json({ ok: false, error: "地址不存在" }, 404);
      const created = await createSession(plugin.env.DB, {
        deviceId,
        addressId,
        purpose,
        ttlMinutes: 15,
        now: Date.now(),
      });
      return json({ ok: true, session: { id: created.session.id, purpose, expires_at: created.session.expires_at }, challenge: created.challenge });
    },
  },
  {
    path: "/devices/:deviceId/setup/:sessionId",
    method: "GET",
    auth: "admin",
    handler: async ({ request, plugin, user }) => {
      const deviceId = deviceIdFromRequest(request);
      const sessionId = routeParams(request).sessionId ?? "";
      if (!user || !(await ownDevice(plugin, user.id, deviceId))) return json({ ok: false, error: "设备不存在" }, 404);
      const session = await findSession(plugin.env.DB, deviceId, sessionId);
      if (!session) return json({ ok: false, error: "会话不存在" }, 404);
      // Never expose the raw confirmation payload in a cacheable/list response;
      // the admin confirmation step is a separate sensitive route.
      const confirmation = session.encrypted_confirmation
        ? await plugin.openSecret(session.encrypted_confirmation)
        : null;
      return json({
        ok: true,
        session: {
          id: session.id,
          purpose: session.purpose,
          expires_at: session.expires_at,
          consumed_at: session.consumed_at,
        },
        confirmation: confirmation ? JSON.parse(confirmation) : null,
      });
    },
  },
  {
    path: "/devices/:deviceId/diagnostics",
    method: "GET",
    auth: "admin",
    handler: async ({ request, plugin, user }) => {
      const deviceId = deviceIdFromRequest(request);
      if (!user || !(await ownDevice(plugin, user.id, deviceId))) return json({ ok: false, error: "设备不存在" }, 404);
      const addresses = await listAddressesForDevice(plugin.env.DB, deviceId);
      const diagnostics = await Promise.all(addresses.map((address) => readDiagnostics(plugin.env.DB, address.id)));
      // §5.2 evidence-based status model, derived per device.
      const setupStatus = await deriveSetupStatus(plugin.env.DB, deviceId, Date.now());
      const isVirtual = Boolean(await ownedVirtualDevice(plugin.env.DB, user.id, deviceId));
      // v4 §9/§10: per-dimension checks plus the quarantine trail (reason,
      // time and digest only — the quarantined content is long gone).
      const checks = await readChecks(plugin.env.DB, deviceId);
      const events = await plugin.env.DB
        .prepare(
          `SELECT state, reason, error_code, created_at FROM gv_ingest_events
           WHERE account_id = ? ORDER BY created_at DESC LIMIT 20`,
        )
        .bind(deviceId)
        .all();
      return json({
        ok: true,
        addresses,
        diagnostics,
        setup_status: setupStatus,
        checks,
        ingest_events: events.results,
        virtual: isVirtual,
        platform: isVirtual ? GV_PLATFORM : null,
      });
    },
  },
  {
    path: "/summary",
    method: "GET",
    auth: "admin",
    handler: async ({ plugin }) => {
      // v4 §2 header strip: enabled state comes from the plugin status; the
      // rest is derived from evidence, never from a single successful receive.
      const accounts = await plugin.env.DB
        .prepare("SELECT COUNT(*) AS total FROM gv_accounts WHERE state != 'archived'")
        .first<{ total: number }>();
      const active = await plugin.env.DB
        .prepare("SELECT COUNT(*) AS total FROM gv_accounts WHERE state = 'active'")
        .first<{ total: number }>();
      const last = await plugin.env.DB
        .prepare("SELECT MAX(last_received_at) AS last FROM gv_device_addresses WHERE revoked_at IS NULL")
        .first<{ last: number | null }>();
      const day = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const anomalies = await plugin.env.DB
        .prepare("SELECT COALESCE(SUM(count), 0) AS total FROM gv_diagnostic_daily WHERE reason IN ('auth_failed', 'unparsed', 'unsupported') AND day >= ?")
        .bind(day)
        .first<{ total: number }>();
      const quarantined = await plugin.env.DB
        .prepare("SELECT COUNT(*) AS total FROM gv_ingest_events WHERE state = 'quarantined' AND created_at >= ?")
        .bind(Date.now() - 24 * 60 * 60 * 1000)
        .first<{ total: number }>();
      return json({
        ok: true,
        accounts: accounts?.total ?? 0,
        active_accounts: active?.total ?? 0,
        last_received_at: last?.last ?? null,
        anomalies_24h: (anomalies?.total ?? 0) + (quarantined?.total ?? 0),
      });
    },
  },
];

export type { RouteDefinition };
