// Admin HTTP endpoints for the email intake (§10 of the design).
//
// Every mutating handler requires a sensitive session (CSRF-safe) and validates
// that an address belongs to the named device before acting. Sensitive
// confirmation payloads are only served by the dedicated administrator
// endpoint below; they never appear in device lists, the external API, MCP, or
// SSE.

import { sha256Hex } from "../auth";
import { json, rejectsSensitiveWrite } from "../http";
import { logInfo } from "../log";
import { requireUser } from "../session";
import {
  countDomainAddresses,
  deleteEmailDomain,
  findAddressByString,
  findDeviceAddress,
  findEmailDomain,
  findEmailDomainByName,
  findSessionById,
  insertDeviceAddress,
  insertEmailDomain,
  insertSetupSession,
  listDeviceAddresses,
  listDiagnostics,
  listDeviceSessions,
  listEmailDomains,
  promotePrimaryAddress,
  revokeDeviceAddress,
  setAddressEnabled,
  updateEmailDomain,
} from "../db-email";
import { findDeviceForUser } from "../db";
import {
  composeAddress,
  normalizeDomain,
  randomLocalPart,
  validateCustomLocalPart,
} from "../email-address";
import {
  getDefaultDomainId,
  isEmailIntakeEnabled,
  setDefaultDomainId,
  setEmailIntakeEnabled,
} from "../sources/email/diagnostics";
import { resolveContentKey, decryptString } from "../crypto";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROBE_TTL_MS = 60 * 60 * 1000;
const SMS_TEST_TTL_MS = 15 * 60 * 1000;
const NEGATIVE_TTL_MS = 30 * 60 * 1000;
const CONFIRMATION_TTL_MS = 30 * 60 * 1000;
const MAX_ADDRESS_ATTEMPTS = 8;

type WaitCtx = { waitUntil(promise: Promise<unknown>): void };

export async function handleEmailApi(
  request: Request,
  env: Env,
  _ctx: WaitCtx,
  path: string,
  method: string,
): Promise<Response | null> {
  // Global settings.
  if (path === "/api/v1/email/settings") {
    if (method === "GET") return requireUser_json(request, env, () => getSettings(request, env));
    if (method === "PATCH") return requireSensitive_json(request, env, () => updateSettings(request, env));
    return methodNotAllowed("GET, PATCH");
  }
  if (path === "/api/v1/email/domains") {
    if (method === "GET") return requireUser_json(request, env, () => listDomains(request, env));
    if (method === "POST") return requireSensitive_json(request, env, () => createDomain(request, env));
    return methodNotAllowed("GET, POST");
  }
  const domainMatch = /^\/api\/v1\/email\/domains\/([^/]+)$/.exec(path);
  if (domainMatch?.[1]) {
    if (method === "PATCH") return requireSensitive_json(request, env, () => patchDomain(request, env, domainMatch[1]!));
    if (method === "DELETE") return requireSensitive_json(request, env, () => removeDomain(request, env, domainMatch[1]!));
    return methodNotAllowed("PATCH, DELETE");
  }
  const domainProbe = /^\/api\/v1\/email\/domains\/([^/]+)\/probe$/.exec(path);
  if (domainProbe?.[1]) {
    if (method !== "POST") return methodNotAllowed("POST");
    return requireSensitive_json(request, env, () => createDomainProbe(request, env, domainProbe[1]!));
  }

  const addrList = /^\/api\/v1\/devices\/([^/]+)\/email-addresses$/.exec(path);
  if (addrList?.[1]) {
    if (method === "GET") return requireUser_json(request, env, () => listAddresses(request, env, addrList[1]!));
    if (method === "POST") return requireSensitive_json(request, env, () => createAddress(request, env, addrList[1]!));
    return methodNotAllowed("GET, POST");
  }
  const addrItem = /^\/api\/v1\/devices\/([^/]+)\/email-addresses\/([^/]+)$/.exec(path);
  if (addrItem?.[1] && addrItem[2]) {
    if (method === "PATCH") return requireSensitive_json(request, env, () => patchAddress(request, env, addrItem[1]!, addrItem[2]!));
    if (method === "DELETE") return requireSensitive_json(request, env, () => revokeAddress(request, env, addrItem[1]!, addrItem[2]!));
    return methodNotAllowed("PATCH, DELETE");
  }

  const setup = /^\/api\/v1\/devices\/([^/]+)\/email-setup$/.exec(path);
  if (setup?.[1]) {
    if (method === "POST") return requireSensitive_json(request, env, () => createSetupSession(request, env, setup[1]!));
    return methodNotAllowed("POST");
  }
  const setupConfirm = /^\/api\/v1\/devices\/([^/]+)\/email-setup\/([^/]+)\/confirm$/.exec(path);
  if (setupConfirm?.[1] && setupConfirm[2]) {
    if (method === "POST") return requireSensitive_json(request, env, () => confirmSetup(request, env, setupConfirm[1]!, setupConfirm[2]!));
    return methodNotAllowed("POST");
  }
  const setupDetail = /^\/api\/v1\/devices\/([^/]+)\/email-setup\/([^/]+)$/.exec(path);
  if (setupDetail?.[1] && setupDetail[2]) {
    if (method === "GET") return requireUser_json(request, env, () => getSetupSession(request, env, setupDetail[1]!, setupDetail[2]!));
    return methodNotAllowed("GET");
  }

  const diagnostics = /^\/api\/v1\/devices\/([^/]+)\/email-diagnostics$/.exec(path);
  if (diagnostics?.[1]) {
    if (method !== "GET") return methodNotAllowed("GET");
    return requireUser_json(request, env, () => getDiagnostics(request, env, diagnostics[1]!));
  }
  return null;
}

// ─── helpers ────────────────────────────────────────────────────────────────

async function requireUser_json(
  request: Request,
  env: Env,
  run: () => Promise<Response>,
): Promise<Response> {
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  return run();
}

async function requireSensitive_json(
  request: Request,
  env: Env,
  run: () => Promise<Response>,
): Promise<Response> {
  if (rejectsSensitiveWrite(request)) return json({ ok: false, error: "跨站请求被拒绝" }, 403);
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  return run();
}

async function readJson(request: Request): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  try {
    const text = await request.text();
    if (text.trim() === "") return { ok: true, value: {} };
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, response: json({ ok: false, error: "JSON 无法解析" }, 400) };
  }
}

function methodNotAllowed(allow: string): Response {
  return json({ ok: false, error: "方法不允许" }, 405, { allow });
}

function ownedDeviceOr404(env: Env, userId: string, deviceId: string) {
  return findDeviceForUser(env.DB, userId, deviceId);
}

// ─── settings ───────────────────────────────────────────────────────────────

async function getSettings(_request: Request, env: Env): Promise<Response> {
  const domains = await listEmailDomains(env.DB);
  return json({
    ok: true,
    enabled: await isEmailIntakeEnabled(env),
    default_domain_id: await getDefaultDomainId(env.DB),
    domains: domains.map(presentDomain),
  });
}

async function updateSettings(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const record = asRecord(body.value);
  if (!record) return json({ ok: false, error: "请求体无效" }, 400);
  if (typeof record.enabled === "boolean") {
    await setEmailIntakeEnabled(env.DB, record.enabled);
    logInfo({ message: "email_intake_toggled", enabled: record.enabled });
  }
  if ("default_domain_id" in record) {
    const raw = record.default_domain_id;
    if (raw === null) {
      await setDefaultDomainId(env.DB, null);
    } else if (typeof raw === "string" && UUID_RE.test(raw)) {
      const domain = await findEmailDomain(env.DB, raw);
      if (!domain) return json({ ok: false, error: "域名不存在" }, 404);
      await setDefaultDomainId(env.DB, raw);
    } else {
      return json({ ok: false, error: "默认域名无效" }, 400);
    }
  }
  return getSettings(request, env);
}

// ─── domains ────────────────────────────────────────────────────────────────

function presentDomain(row: {
  id: string;
  domain: string;
  enabled: number;
  created_at: number;
  updated_at: number;
  last_probe_at: number | null;
}) {
  return {
    id: row.id,
    domain: row.domain,
    enabled: row.enabled === 1,
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_probe_at: row.last_probe_at,
  };
}

async function listDomains(_request: Request, env: Env): Promise<Response> {
  const domains = await listEmailDomains(env.DB);
  return json({ ok: true, domains: domains.map(presentDomain) });
}

async function createDomain(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const record = asRecord(body.value);
  const raw = typeof record?.domain === "string" ? record.domain : "";
  const normalized = normalizeDomain(raw);
  if (!normalized.ok) return json({ ok: false, error: normalized.error }, 400);
  if (await findEmailDomainByName(env.DB, normalized.value)) {
    return json({ ok: false, error: "域名已存在" }, 409);
  }
  const id = crypto.randomUUID();
  await insertEmailDomain(env.DB, { id, domain: normalized.value, enabled: false, now: Date.now() });
  logInfo({ message: "email_domain_added", domain_id: id });
  return json({ ok: true, domain: presentDomain({
    id, domain: normalized.value, enabled: 0, created_at: Date.now(), updated_at: Date.now(), last_probe_at: null,
  }) });
}

async function patchDomain(request: Request, env: Env, id: string): Promise<Response> {
  const domain = await findEmailDomain(env.DB, id);
  if (!domain) return json({ ok: false, error: "域名不存在" }, 404);
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const record = asRecord(body.value);
  if (!record) return json({ ok: false, error: "请求体无效" }, 400);
  if (typeof record.enabled === "boolean") {
    await updateEmailDomain(env.DB, id, { enabled: record.enabled });
  }
  return json({ ok: true, domain: presentDomain({ ...(await findEmailDomain(env.DB, id))! }) });
}

async function removeDomain(_request: Request, env: Env, id: string): Promise<Response> {
  const domain = await findEmailDomain(env.DB, id);
  if (!domain) return json({ ok: false, error: "域名不存在" }, 404);
  const bound = await countDomainAddresses(env.DB, id);
  if (bound > 0) {
    return json({ ok: false, error: `还有 ${bound} 个地址绑定在这个域名上，请先迁移或撤销`, bound }, 409);
  }
  await deleteEmailDomain(env.DB, id);
  if ((await getDefaultDomainId(env.DB)) === id) await setDefaultDomainId(env.DB, null);
  logInfo({ message: "email_domain_removed", domain_id: id });
  return json({ ok: true });
}

async function createDomainProbe(_request: Request, env: Env, domainId: string): Promise<Response> {
  const domain = await findEmailDomain(env.DB, domainId);
  if (!domain) return json({ ok: false, error: "域名不存在" }, 404);
  const local = `probe-${randomLocalPart()}`;
  const address = composeAddress(local, domain.domain);
  const challenge = `SMSinBox probe ${crypto.randomUUID()}`;
  const challengeDigest = await sha256Hex(challenge);
  const now = Date.now();
  const id = crypto.randomUUID();
  await insertSetupSession(env.DB, {
    id,
    deviceId: null,
    addressId: null,
    domainId,
    purpose: "domain_probe",
    probeAddress: address,
    challengeDigest,
    encryptedPayload: null,
    expiresAt: now + PROBE_TTL_MS,
    now,
  });
  await updateEmailDomain(env.DB, domainId, { lastProbeAt: now });
  return json({
    ok: true,
    probe: { id, address, challenge, expires_at: now + PROBE_TTL_MS },
  });
}

// ─── addresses ──────────────────────────────────────────────────────────────

function presentAddress(row: {
  id: string;
  address: string;
  domain_id: string;
  is_primary: number;
  enabled: number;
  revoked_at: number | null;
  created_at: number;
  updated_at: number;
  last_received_at: number | null;
}) {
  return {
    id: row.id,
    address: row.address,
    domain_id: row.domain_id,
    is_primary: row.is_primary === 1,
    enabled: row.enabled === 1,
    revoked: row.revoked_at !== null,
    revoked_at: row.revoked_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_received_at: row.last_received_at,
  };
}

async function listAddresses(request: Request, env: Env, deviceId: string): Promise<Response> {
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const device = await ownedDeviceOr404(env, user.id, deviceId);
  if (!device) return json({ ok: false, error: "设备不存在" }, 404);
  const rows = await listDeviceAddresses(env.DB, deviceId);
  return json({ ok: true, addresses: rows.map(presentAddress) });
}

async function createAddress(request: Request, env: Env, deviceId: string): Promise<Response> {
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const device = await ownedDeviceOr404(env, user.id, deviceId);
  if (!device) return json({ ok: false, error: "设备不存在" }, 404);

  const body = await readJson(request);
  if (!body.ok) return body.response;
  const record = asRecord(body.value) ?? {};
  const mode = record.mode === "custom" ? "custom" : "random";

  let domainId = typeof record.domain_id === "string" ? record.domain_id : await getDefaultDomainId(env.DB);
  if (!domainId || !UUID_RE.test(domainId)) return json({ ok: false, error: "请选择收件域名" }, 400);
  const domain = await findEmailDomain(env.DB, domainId);
  if (!domain) return json({ ok: false, error: "域名不存在" }, 404);

  let localPart: string;
  if (mode === "custom") {
    const validated = validateCustomLocalPart(typeof record.local_part === "string" ? record.local_part : "");
    if (!validated.ok) return json({ ok: false, error: customErrorText(validated.error) }, 400);
    localPart = validated.value;
  } else {
    localPart = randomLocalPart();
  }

  const isPrimary = Object.prototype.hasOwnProperty.call(record, "is_primary")
    ? record.is_primary === true
    : (await listDeviceAddresses(env.DB, deviceId)).filter((row) => row.revoked_at === null).length === 0;

  const now = Date.now();
  const attempts = mode === "random" ? MAX_ADDRESS_ATTEMPTS : 1;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const candidateLocal = mode === "random" && attempt > 0 ? randomLocalPart() : localPart;
    const address = composeAddress(candidateLocal, domain.domain);
    if (await findAddressByString(env.DB, address)) {
      if (mode === "custom") return json({ ok: false, error: "地址已被使用" }, 409);
      continue; // collision on random: retry
    }
    const id = crypto.randomUUID();
    try {
      await insertDeviceAddress(env.DB, {
        id,
        deviceId,
        domainId,
        address,
        localPart: candidateLocal,
        isPrimary,
        now,
      });
    } catch (error) {
      if (isUnique(error) && mode === "random") continue;
      if (isUnique(error)) return json({ ok: false, error: "地址已被使用" }, 409);
      throw error;
    }
    logInfo({ message: "email_address_created", device_id: deviceId, address_id: id, primary: isPrimary });
    const rows = await listDeviceAddresses(env.DB, deviceId);
    return json({ ok: true, address: presentAddress(rows.find((row) => row.id === id) ?? {
      id, address, domain_id: domainId, is_primary: isPrimary ? 1 : 0, enabled: 1, revoked_at: null,
      created_at: now, updated_at: now, last_received_at: null,
    }) });
  }
  return json({ ok: false, error: "随机地址生成失败，请重试" }, 500);
}

async function patchAddress(request: Request, env: Env, deviceId: string, addressId: string): Promise<Response> {
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const device = await ownedDeviceOr404(env, user.id, deviceId);
  if (!device) return json({ ok: false, error: "设备不存在" }, 404);
  const row = await findDeviceAddress(env.DB, deviceId, addressId);
  if (!row) return json({ ok: false, error: "地址不存在" }, 404);
  if (row.revoked_at !== null) return json({ ok: false, error: "地址已撤销" }, 409);
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const record = asRecord(body.value);
  if (!record) return json({ ok: false, error: "请求体无效" }, 400);
  const now = Date.now();
  if (record.is_primary === true) {
    await promotePrimaryAddress(env.DB, deviceId, addressId, now);
  }
  if (typeof record.enabled === "boolean") {
    await setAddressEnabled(env.DB, deviceId, addressId, record.enabled);
  }
  const fresh = await findDeviceAddress(env.DB, deviceId, addressId);
  return json({ ok: true, address: fresh ? presentAddress(fresh) : null });
}

async function revokeAddress(request: Request, env: Env, deviceId: string, addressId: string): Promise<Response> {
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const device = await ownedDeviceOr404(env, user.id, deviceId);
  if (!device) return json({ ok: false, error: "设备不存在" }, 404);
  const now = Date.now();
  const revoked = await revokeDeviceAddress(env.DB, deviceId, addressId, now);
  if (!revoked) return json({ ok: false, error: "地址不存在或已撤销" }, 404);
  logInfo({ message: "email_address_revoked", device_id: deviceId, address_id: addressId });
  return json({ ok: true });
}

function customErrorText(error: string): string {
  switch (error) {
    case "empty": return "地址不能为空";
    case "too_long": return "地址最长 64 个字符";
    case "bad_chars": return "只能使用小写字母、数字、连字符、下划线和点";
    case "leading_dot": return "地址不能以点开头";
    case "trailing_dot": return "地址不能以点结尾";
    case "adjacent_dots": return "地址不能包含连续的点";
    case "reserved": return "这个前缀是保留的";
    default: return "地址格式不正确";
  }
}

// ─── setup sessions ─────────────────────────────────────────────────────────

async function createSetupSession(request: Request, env: Env, deviceId: string): Promise<Response> {
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const device = await ownedDeviceOr404(env, user.id, deviceId);
  if (!device) return json({ ok: false, error: "设备不存在" }, 404);
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const record = asRecord(body.value) ?? {};
  const purpose = record.purpose;
  const now = Date.now();
  const addressId = typeof record.address_id === "string" ? record.address_id : null;
  const address = addressId ? await findDeviceAddress(env.DB, deviceId, addressId) : null;

  if (purpose === "sms_test") {
    if (!address || address.revoked_at !== null) return json({ ok: false, error: "请选择有效的收件地址" }, 400);
    const challenge = `SMSinBox test ${randomLocalPart()}`;
    const digest = await sha256Hex(challenge.replace(/\s+/g, " ").trim());
    const id = crypto.randomUUID();
    await insertSetupSession(env.DB, {
      id, deviceId, addressId, domainId: null, purpose: "sms_test",
      probeAddress: address.address, challengeDigest: digest, encryptedPayload: null,
      expiresAt: now + SMS_TEST_TTL_MS, now,
    });
    return json({ ok: true, session: { id, purpose, challenge, expires_at: now + SMS_TEST_TTL_MS } });
  }
  if (purpose === "negative_test") {
    if (!address || address.revoked_at !== null) return json({ ok: false, error: "请选择有效的收件地址" }, 400);
    const subject = `SMSinBox negative ${randomLocalPart()}`;
    const digest = await sha256Hex(subject);
    const id = crypto.randomUUID();
    await insertSetupSession(env.DB, {
      id, deviceId, addressId, domainId: null, purpose: "negative_test",
      probeAddress: address.address, challengeDigest: digest, encryptedPayload: null,
      expiresAt: now + NEGATIVE_TTL_MS, now,
    });
    return json({ ok: true, session: { id, purpose, subject, expires_at: now + NEGATIVE_TTL_MS } });
  }
  if (purpose === "forwarding_confirmation") {
    if (!address || address.revoked_at !== null) return json({ ok: false, error: "请选择有效的收件地址" }, 400);
    const id = crypto.randomUUID();
    await insertSetupSession(env.DB, {
      id, deviceId, addressId, domainId: null, purpose: "forwarding_confirmation",
      probeAddress: address.address, challengeDigest: null, encryptedPayload: null,
      expiresAt: now + CONFIRMATION_TTL_MS, now,
    });
    return json({ ok: true, session: { id, purpose, expires_at: now + CONFIRMATION_TTL_MS } });
  }
  return json({ ok: false, error: "未知的会话用途" }, 400);
}

async function getSetupSession(request: Request, env: Env, deviceId: string, sessionId: string): Promise<Response> {
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const device = await ownedDeviceOr404(env, user.id, deviceId);
  if (!device) return json({ ok: false, error: "设备不存在" }, 404);
  const session = await findSessionById(env.DB, sessionId);
  if (!session || session.device_id !== deviceId) return json({ ok: false, error: "会话不存在" }, 404);
  // The confirmation payload is sensitive: only this admin endpoint returns it,
  // decrypted, never cached.
  let payload: { link: string | null; code: string | null } | null = null;
  if (session.purpose === "forwarding_confirmation" && session.encrypted_payload) {
    payload = await revealConfirmation(env, session.encrypted_payload);
  }
  return json(
    {
      ok: true,
      session: {
        id: session.id,
        purpose: session.purpose,
        status: session.status,
        expires_at: session.expires_at,
        matched_at: session.matched_at,
        consumed_at: session.consumed_at,
        payload,
      },
    },
    200,
    { "cache-control": "no-store" },
  );
}

async function confirmSetup(request: Request, env: Env, deviceId: string, sessionId: string): Promise<Response> {
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const device = await ownedDeviceOr404(env, user.id, deviceId);
  if (!device) return json({ ok: false, error: "设备不存在" }, 404);
  const session = await findSessionById(env.DB, sessionId);
  if (!session || session.device_id !== deviceId) return json({ ok: false, error: "会话不存在" }, 404);
  const now = Date.now();
  // User confirms they completed the Gmail step manually. The Worker never
  // follows the link itself.
  await env.DB
    .prepare(
      `UPDATE email_setup_sessions SET consumed_at = ?, updated_at = ?
       WHERE id = ? AND consumed_at IS NULL AND expires_at > ?`,
    )
    .bind(now, now, sessionId, now)
    .run();
  logInfo({ message: "email_setup_confirmed", device_id: deviceId, purpose: session.purpose });
  return json({ ok: true });
}

async function revealConfirmation(
  env: Env,
  stored: string,
): Promise<{ link: string | null; code: string | null } | null> {
  let raw = stored;
  if (stored.startsWith("enc1:")) {
    const key = resolveContentKey(env.CONTENT_KEY);
    if (key.state !== "on") return null;
    const decrypted = await decryptString(key.raw, stored);
    if (!decrypted) return null;
    raw = decrypted;
  }
  try {
    const parsed = JSON.parse(raw) as { link?: string | null; code?: string | null };
    return { link: parsed.link ?? null, code: parsed.code ?? null };
  } catch {
    return null;
  }
}

async function getDiagnostics(request: Request, env: Env, deviceId: string): Promise<Response> {
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const device = await ownedDeviceOr404(env, user.id, deviceId);
  if (!device) return json({ ok: false, error: "设备不存在" }, 404);
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const counts = await listDiagnostics(env.DB, deviceId, since);
  const addresses = await listDeviceAddresses(env.DB, deviceId);
  const sessions = await listDeviceSessions(env.DB, deviceId);
  return json({
    ok: true,
    diagnostics: counts,
    addresses: addresses.map(presentAddress),
    sessions: sessions.map((session) => ({
      id: session.id,
      purpose: session.purpose,
      status: session.status,
      expires_at: session.expires_at,
      matched_at: session.matched_at,
      consumed_at: session.consumed_at,
    })),
  });
}

// ─── validation helpers ─────────────────────────────────────────────────────

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function isUnique(error: unknown): boolean {
  return error instanceof Error && error.message.includes("UNIQUE constraint failed");
}

export { handleEmailApi as handleEmailRoutes };
export type { WaitCtx as EmailWaitCtx };
