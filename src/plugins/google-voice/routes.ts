import { json, readLimitedBytes } from "../../http";
import { errorText, logError } from "../../log";
import { findOwnedDevice } from "../../db";
import type { PluginContext, RouteDefinition } from "../core/types";
import { manifest } from "./manifest";
import {
  AddressBookError,
  addDomain,
  createAddress,
  deleteDomain,
  listAddressesForDevice,
  listDomains,
  revokeAddress,
  setDomainEnabled,
  setPrimaryAddress,
} from "./address-book";
import { readDiagnostics } from "./diagnostics";
import { createSession, deriveSetupStatus, findSession } from "./setup";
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
        const domain = await addDomain(plugin.env.DB, String(body.value.domain ?? ""), Date.now());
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
      if (typeof body.value.enabled !== "boolean") return json({ ok: false, error: "请指定是否启用" }, 400);
      const updated = await setDomainEnabled(plugin.env.DB, domainId, body.value.enabled, Date.now());
      if (!updated) return json({ ok: false, error: "域名不存在" }, 404);
      return json({ ok: true, enabled: body.value.enabled });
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
      return json({ ok: true, addresses, diagnostics, setup_status: setupStatus, virtual: isVirtual, platform: isVirtual ? GV_PLATFORM : null });
    },
  },
];

export type { RouteDefinition };
