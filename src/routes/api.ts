import { scheduleSmsNotifications, touchSmsDevice } from "../notify-outbox";
import { pickDesignatedUser } from "../admin-user";
import {
  bytesToBase64Url,
  bytesToHex,
  hashPassword,
  parseStoredHash,
  PBKDF2_ITERATIONS,
  requestIsSecure,
  SESSION_COOKIE,
  sessionCookieHeader,
  sha256Hex,
  verifyPassword,
} from "../auth";
import { guardContentWrite } from "../content-guard";
import { decryptString, ENCRYPTED_PREFIX, resolveContentKey, revealCode, sealMessage, sealString } from "../crypto";
import {
  hiddenToPref,
  isKnownSourceType,
  parseInboxSourcePref,
  parseSourceSelection,
  SOURCE_CATALOG,
  SOURCE_TYPES,
  type InboxSourcePref,
} from "../inbox-sources";
import { compiledIds } from "../plugins/core/registry";
import { readSettingsRow } from "../plugins/core/settings";
import {
  accountPasswordLimited,
  clearAccountPasswordFailures,
  clearLoginFailures,
  countDevices,
  countMessagesBySource,
  countNotifyChannels,
  deleteApiToken,
  deleteDevice,
  deleteMessages,
  deleteNotifyChannel,
  deleteOtherUserSessions,
  deleteSession,
  deleteUserSessionById,
  deleteUserSessions,
  deleteUserTotpTickets,
  findDeviceForUser,
  findNotifyChannel,
  findOwnedDevice,
  findTotpUser,
  findUserRecordById,
  getMessage,
  getProfileUsername,
  getUserInboxSourcePref,
  readNotifyOutboxRecovery,
  setNotifyOutboxRecovery,
  setUserInboxSourcePref,
  insertApiToken,
  insertDevice,
  insertMessage,
  insertNotifyChannel,
  listPushLogs,
  updateNotifyChannelConfig,
  updateNotifyChannelNote,
  consumeRateLimitWindow,
  countPinnedDevices,
  createDeviceGroup,
  deleteDeviceGroup,
  isDevicePinned,
  listApiTokens,
  listDeviceGroups,
  moveDeviceGroup,
  renameApiToken,
  renameDeviceGroup,
  setDeviceGroup,
  setDevicePinned,
  listDevices,
  listMessages,
  listMessagesSince,
  listNotifyChannels,
  listUserRecords,
  listUserSessions,
  LOGIN_ENTRY_IP_LIMIT,
  LOGIN_ENTRY_ROUTE_LIMIT,
  LOGIN_FAILURE_LIMIT,
  loginAttemptCount,
  loginPairKey,
  loginRateKey,
  loginRetryAfterSeconds,
  MAX_DEVICES,
  MAX_PINNED_DEVICES,
  mergeIntoAdmin,
  pushState,
  recordAccountPasswordFailure,
  recordLoginFailure,
  replaceDevicePushToken,
  revokeDevicePush,
  rotateApiToken,
  setNotifyChannelEnabled,
  setProfileUsername,
  setUserLocale,
  setUserTranslateEnabled,
  updateDeviceName,
  updateDevicePlatform,
  updateApiTokenDisabled,
  updateApiTokenRevoked,
  updatePasswordHash,
} from "../db";
import { DEDUP_UNAVAILABLE, resolveDedupKeys } from "../dedup-keys";
import { findDedupMatch, isDedupConstraint, planMessageDedup } from "../message-dedup";
import { recognizeCode } from "../code-recognition";
import { clientAddress, json, readCookie, readJsonBody, readLimitedBytes, rejectsSensitiveWrite } from "../http";
import { errorText, logError, logInfo } from "../log";
import { findRequestSession, issueSession, publicUser, requireSensitiveUser, requireUser } from "../session";
import { githubSettings } from "../github-oauth";
import {
  authMeExtras,
  deleteAvatar,
  githubCallback,
  githubConfig,
  githubLoginEnabled,
  githubRebindConfirm,
  githubStart,
  githubUnbind,
  uploadAvatar,
} from "./github";
import { parseUserAgent } from "../user-agent";
import {
  beginTotpSetup,
  disableTotp,
  enableTotpHandler,
  regenerateRecoveryCodes,
  startTotpChallenge,
  totpStatus,
  verifyTotpLogin,
} from "./totp";
import {
  channelFromRow,
  mergeChannelConfig,
  defaultDeps,
  deliverChannels,
  MAX_NOTIFY_CHANNELS,
  parseChannelInput,
  recordPushResults,
  redactConfig,
  webhookTemplateWarnings,
  type WebhookConfig,
} from "../notify";
import { newDeviceTokenId, resolveDeviceJwtSecret, signDeviceToken } from "../device-jwt";
import { buildRawPayload } from "../parse";
import { compileLikeQuery } from "../search";
import { buildShortcut, shortcutFilename, type ShortcutVariant } from "../shortcut";
import { buildTestSms } from "./sms";
import { createInboxStream, resolveCursor, SSE_BATCH, SSE_HOLD_MS } from "../sse";
import type { UserRecord } from "../types";
import type { ApiTokenView } from "../types";
import { EXT_PERMISSIONS, type ExtPermission, tokenRecordToView } from "./ext-auth";
import { APP_VERSION } from "../version";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SESSION_ID_RE = /^[0-9a-f]{64}$/;

type WaitCtx = { waitUntil(promise: Promise<unknown>): void };

export async function handleApi(request: Request, env: Env, ctx: WaitCtx = { waitUntil() {} }): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (method === "OPTIONS") return new Response(null, { status: 204, headers: { allow: "GET, POST, DELETE" } });

  if (path === "/api/v1/auth/login") {
    if (method !== "POST") return methodNotAllowed("POST");
    return login(request, env);
  }
  if (path === "/api/v1/auth/logout") {
    if (method !== "POST") return methodNotAllowed("POST");
    return logout(request, env);
  }
  if (path === "/api/v1/auth/me" || path === "/api/v1/me") {
    if (method !== "GET") return methodNotAllowed("GET");
    return me(request, env);
  }
  if (path === "/api/v1/me/preferences") {
    if (method === "GET") return getPreferences(request, env);
    if (method !== "PATCH") return methodNotAllowed("GET, PATCH");
    return updatePreferences(request, env);
  }
  if (path === "/api/v1/auth/profile") {
    if (method !== "POST") return methodNotAllowed("POST");
    return updateProfile(request, env);
  }
  if (path === "/api/v1/auth/config") {
    if (method !== "GET") return methodNotAllowed("GET");
    return githubConfig(env);
  }
  if (path === "/api/v1/auth/github/start") {
    if (method !== "GET") return methodNotAllowed("GET");
    return githubStart(request, env);
  }
  if (path === "/api/v1/auth/github/callback") {
    if (method !== "GET") return methodNotAllowed("GET");
    return githubCallback(request, env);
  }
  if (path === "/api/v1/auth/github/unbind") {
    if (method !== "POST") return methodNotAllowed("POST");
    return githubUnbind(request, env);
  }
  if (path === "/api/v1/auth/github/rebind") {
    if (method !== "POST") return methodNotAllowed("POST");
    return githubRebindConfirm(request, env);
  }
  if (path === "/api/v1/auth/avatar") {
    if (method === "POST") return uploadAvatar(request, env);
    if (method === "DELETE") return deleteAvatar(request, env);
    return methodNotAllowed("POST, DELETE");
  }
  if (path === "/api/v1/auth/password") {
    if (method !== "POST") return methodNotAllowed("POST");
    return changePassword(request, env);
  }
  if (path === "/api/v1/auth/sessions") {
    if (method !== "GET") return methodNotAllowed("GET");
    return sessions(request, env);
  }
  if (path === "/api/v1/auth/sessions/revoke-others") {
    if (method !== "POST") return methodNotAllowed("POST");
    return revokeOtherSessions(request, env);
  }
  const sessionMatch = /^\/api\/v1\/auth\/sessions\/([^/]+)$/.exec(path);
  if (sessionMatch?.[1]) {
    if (method !== "DELETE") return methodNotAllowed("DELETE");
    return revokeSession(request, env, sessionMatch[1]);
  }
  if (path === "/api/v1/auth/totp") {
    if (method !== "GET") return methodNotAllowed("GET");
    return totpStatus(request, env);
  }
  if (path === "/api/v1/auth/totp/setup") {
    if (method !== "POST") return methodNotAllowed("POST");
    return beginTotpSetup(request, env);
  }
  if (path === "/api/v1/auth/totp/enable") {
    if (method !== "POST") return methodNotAllowed("POST");
    return enableTotpHandler(request, env);
  }
  if (path === "/api/v1/auth/totp/disable") {
    if (method !== "POST") return methodNotAllowed("POST");
    return disableTotp(request, env);
  }
  if (path === "/api/v1/auth/totp/recovery") {
    if (method !== "POST") return methodNotAllowed("POST");
    return regenerateRecoveryCodes(request, env);
  }
  if (path === "/api/v1/auth/totp/verify") {
    if (method !== "POST") return methodNotAllowed("POST");
    return verifyTotpLogin(request, env);
  }
  if (path === "/api/v1/events") {
    if (method !== "GET") return methodNotAllowed("GET");
    return events(request, env, url);
  }
  if (path === "/api/v1/messages") {
    if (method !== "GET") return methodNotAllowed("GET");
    return list(request, env, url);
  }
  if (path === "/api/v1/inbox/sources") {
    if (method === "GET") return inboxSources(request, env);
    if (method === "POST") return setInboxSources(request, env);
    return methodNotAllowed("GET, POST");
  }
  if (path === "/api/v1/notify/history") {
    if (method !== "GET") return methodNotAllowed("GET");
    return notifyHistory(request, env, url);
  }
  if (path === "/api/v1/messages/delete") {
    if (method !== "POST") return methodNotAllowed("POST");
    return deleteMessagesHandler(request, env);
  }
  const messageMatch = /^\/api\/v1\/messages\/([^/]+)$/.exec(path);
  if (messageMatch?.[1]) {
    if (method !== "GET") return methodNotAllowed("GET");
    return detail(request, env, messageMatch[1]);
  }
  if (path === "/api/v1/notifications") {
    if (method === "GET") return listNotifications(request, env);
    if (method === "POST") return createNotification(request, env);
    return methodNotAllowed("GET, POST");
  }
  const notifyTest = /^\/api\/v1\/notifications\/([^/]+)\/test$/.exec(path);
  if (notifyTest?.[1]) {
    if (method !== "POST") return methodNotAllowed("POST");
    return testNotification(request, env, notifyTest[1]);
  }
  const notifyItem = /^\/api\/v1\/notifications\/([^/]+)$/.exec(path);
  if (notifyItem?.[1]) {
    if (method === "DELETE") return removeNotification(request, env, notifyItem[1]);
    if (method === "POST") return setNotificationEnabled(request, env, notifyItem[1]);
    if (method === "PATCH") return updateNotification(request, env, notifyItem[1]);
    return methodNotAllowed("POST, PATCH, DELETE");
  }
  if (path === "/api/v1/ios/shortcut") {
    if (method !== "GET") return methodNotAllowed("GET");
    return iosShortcut(request, env, url);
  }
  if (path === "/api/v1/devices") {
    if (method === "GET") return devices(request, env);
    if (method === "POST") return createDevice(request, env);
    return methodNotAllowed("GET, POST");
  }
  const deviceTest = /^\/api\/v1\/devices\/([^/]+)\/test$/.exec(path);
  if (deviceTest?.[1]) {
    if (method !== "POST") return methodNotAllowed("POST");
    return testDevice(request, env, ctx, deviceTest[1]);
  }
  const devicePush = /^\/api\/v1\/devices\/([^/]+)\/push$/.exec(path);
  if (devicePush?.[1]) {
    if (method !== "POST") return methodNotAllowed("POST");
    return updateDevicePush(request, env, devicePush[1]);
  }
  const devicePin = /^\/api\/v1\/devices\/([^/]+)\/(pin|unpin)$/.exec(path);
  if (devicePin?.[1]) {
    if (method !== "POST") return methodNotAllowed("POST");
    return setDevicePin(request, env, devicePin[1], devicePin[2] === "pin");
  }
  if (path === "/api/v1/device-groups") {
    if (method === "GET") return deviceGroups(request, env);
    if (method === "POST") return createDeviceGroupEndpoint(request, env);
    return methodNotAllowed("GET, POST");
  }
  const deviceGroupMove = /^\/api\/v1\/device-groups\/([^/]+)\/move$/.exec(path);
  if (deviceGroupMove?.[1]) {
    if (method !== "POST") return methodNotAllowed("POST");
    return moveDeviceGroupEndpoint(request, env, deviceGroupMove[1]);
  }
  const deviceGroupMatch = /^\/api\/v1\/device-groups\/([^/]+)$/.exec(path);
  if (deviceGroupMatch?.[1]) {
    if (method === "PATCH") return renameDeviceGroupEndpoint(request, env, deviceGroupMatch[1]);
    if (method !== "DELETE") return methodNotAllowed("DELETE, PATCH");
    return removeDeviceGroup(request, env, deviceGroupMatch[1]);
  }
  const deviceMatch = /^\/api\/v1\/devices\/([^/]+)$/.exec(path);
  if (deviceMatch?.[1]) {
    if (method === "PATCH") return renameDevice(request, env, deviceMatch[1]);
    if (method !== "DELETE") return methodNotAllowed("DELETE, PATCH");
    return removeDevice(request, env, deviceMatch[1]);
  }
  if (path === "/api/v1/api-tokens") {
    if (method === "GET") return apiTokens(request, env);
    if (method === "POST") return createApiToken(request, env);
    return methodNotAllowed("GET, POST");
  }
  const tokenDisableMatch = /^\/api\/v1\/api-tokens\/([^/]+)\/disable$/.exec(path);
  if (tokenDisableMatch?.[1]) {
    if (method !== "POST") return methodNotAllowed("POST");
    return disableApiTokenEndpoint(request, env, tokenDisableMatch[1]);
  }
  const tokenEnableMatch = /^\/api\/v1\/api-tokens\/([^/]+)\/enable$/.exec(path);
  if (tokenEnableMatch?.[1]) {
    if (method !== "POST") return methodNotAllowed("POST");
    return enableApiTokenEndpoint(request, env, tokenEnableMatch[1]);
  }
  const tokenRevokeMatch = /^\/api\/v1\/api-tokens\/([^/]+)\/revoke$/.exec(path);
  if (tokenRevokeMatch?.[1]) {
    if (method !== "POST") return methodNotAllowed("POST");
    return revokeApiTokenEndpoint(request, env, tokenRevokeMatch[1]);
  }
  const tokenRotateMatch = /^\/api\/v1\/api-tokens\/([^/]+)\/rotate$/.exec(path);
  if (tokenRotateMatch?.[1]) {
    if (method !== "POST") return methodNotAllowed("POST");
    return rotateApiTokenEndpoint(request, env, tokenRotateMatch[1]);
  }
  const tokenDeleteMatch = /^\/api\/v1\/api-tokens\/([^/]+)$/.exec(path);
  if (tokenDeleteMatch?.[1]) {
    if (method === "PATCH") return renameApiTokenEndpoint(request, env, tokenDeleteMatch[1]);
    if (method !== "DELETE") return methodNotAllowed("DELETE, PATCH");
    return deleteApiTokenEndpoint(request, env, tokenDeleteMatch[1]);
  }
  if (path === "/api/v1/system/info") {
    if (method !== "GET") return methodNotAllowed("GET");
    return systemInfo(request, env);
  }
  if (/^\/api\/v1\/users(\/|$)/.test(path)) {
    return json({ ok: false, error: "用户管理已关闭" }, 410);
  }
  return json({ ok: false, error: "未找到" }, 404);
}

async function login(request: Request, env: Env): Promise<Response> {
  if (rejectsSensitiveWrite(request)) return json({ ok: false, error: "跨站请求被拒绝" }, 403);
  const body = await readJsonBody(request, 8 * 1024);
  if (!body.ok) return body.response;
  // Login takes a username and a password. The username must match the
  // single administrator row (case-insensitively); a mismatch is refused
  // with the same wording as a wrong password so the response never says
  // which field failed.
  const username = readLoginUsername(body.value);
  if (username === null) return json({ ok: false, error: "请填写用户名" }, 400);
  const password = readLoginPassword(body.value);
  if (password === null) return json({ ok: false, error: "请填写密码" }, 400);

  const now = Date.now();
  const ip = clientAddress(request);
  // A07: bounded entry budgets are consumed first, each by a single atomic
  // INSERT ... ON CONFLICT ... RETURNING, so (a) username spraying cannot
  // multiply the password-derivation work or D1 writes beyond the caps, and
  // (b) concurrent requests cannot jointly pass the gate before the counter
  // write lands — the atomic increment is the budget check.
  // B02: the per-source bucket is checked first and a rejection returns
  // immediately, so requests from an already-limited source never consume the
  // shared route budget. The route bucket stays the backstop for distributed /
  // no-IP traffic, and the per-pair budget below remains the independent,
  // success-resetting budget that keeps a legitimate login available — the
  // admin can never be locked out by anonymous traffic alone.
  const ipCount = await recordLoginFailure(env.DB, await loginRateKey("ip", ip ?? "unknown"), now);
  if (ipCount > LOGIN_ENTRY_IP_LIMIT) return loginLimited(now);
  const routeCount = await recordLoginFailure(env.DB, await loginRateKey("route", "auth/login"), now);
  if (routeCount > LOGIN_ENTRY_ROUTE_LIMIT) return loginLimited(now);
  // The budget is keyed by the (username, client IP) pair: one pair's
  // failures never lock another pair out, and the key is fixed before the
  // user row is resolved, so attempts cannot dodge it by changing fields.
  const pairKey = await loginPairKey(username, ip);
  if (await loginIsLimited(env, pairKey, now)) return loginLimited(now);

  const users = await listUserRecords(env.DB);
  if (users.length === 0) {
    return json({ ok: false, error: "管理员尚未同步，请先完成部署" }, 503);
  }

  // The administrator is the only users row. A larger set is refused rather
  // than guessed. The submitted name is then checked against that row.
  const designated = pickDesignatedUser(users);
  if (!designated) {
    return json(
      {
        ok: false,
        error: "存在多个账号，无法确定管理员。请先只保留一个 users 行",
      },
      409,
    );
  }
  // The password check runs whether or not the username matched, so the
  // time a refusal takes cannot reveal which of the two was wrong. The old
  // "password belongs to another row" branch went away with it: login
  // already refuses whenever there is more than one row, so by this point
  // no other row exists that a password could belong to.
  const usernameOk = username.toLowerCase() === designated.username.toLowerCase();
  const rowPasswordOk = await verifyPassword(password, designated.password_hash);
  if (!usernameOk || !rowPasswordOk) {
    await recordLoginFailure(env.DB, pairKey, now);
    return json({ ok: false, error: "密码错误" }, 401);
  }

  const user = designated;
  if (user.disabled_at != null) {
    return json({ ok: false, error: "账号已停用" }, 401);
  }
  if (user.role !== "admin") {
    return json({ ok: false, error: "仅管理员可以登录" }, 401);
  }

  // Opportunistic hash upgrade (M3): a stored hash below the current
  // iteration count is rehashed while the plaintext is at hand. A failed
  // write never blocks a good login; the next login retries the upgrade.
  const storedIterations = parseStoredHash(user.password_hash)?.iterations ?? 0;
  if (storedIterations < PBKDF2_ITERATIONS) {
    try {
      await updatePasswordHash(env.DB, user.id, await hashPassword(password));
    } catch {
      // Best effort only.
    }
  }

  await finishLogin(env, user, { pairKey, now });
  return issueSessionFor(request, env, user);
}

async function finishLogin(
  env: Env,
  user: UserRecord,
  budget: { pairKey: string; now: number },
): Promise<void> {
  await clearLoginFailures(env.DB, budget.pairKey, budget.now);
  // Claim any devices/channels still attached to stale user rows, then remove
  // those rows and sessions. Messages are never touched here.
  await mergeIntoAdmin(env.DB, user);
}

// Session issuance stays in one place, including the TOTP challenge.
async function issueSessionFor(request: Request, env: Env, user: UserRecord): Promise<Response> {
  const totp = await findTotpUser(env.DB, user.id);
  logInfo({ message: "login", user_id: user.id });
  if (totp?.totp_enabled_at != null && totp.totp_secret != null) {
    return startTotpChallenge(env, user);
  }
  return issueSession(request, env, { ...user, totp_enabled_at: totp?.totp_enabled_at ?? null });
}

async function logout(request: Request, env: Env): Promise<Response> {
  if (rejectsSensitiveWrite(request)) return json({ ok: false, error: "跨站请求被拒绝" }, 403);
  const token = readCookie(request.headers.get("cookie"), SESSION_COOKIE);
  if (token) await deleteSession(env.DB, await sha256Hex(token));
  const headers = new Headers();
  headers.set("set-cookie", sessionCookieHeader("", requestIsSecure(request), 0));
  return json({ ok: true }, 200, headers);
}

async function me(request: Request, env: Env): Promise<Response> {
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const profileUsername = await getProfileUsername(env.DB);
  const extras = await authMeExtras(env.DB);
  return json({
    ok: true,
    user: {
      ...publicUser(user),
      profile_username: profileUsername,
      ...extras,
      translate_enabled: user.translate_enabled === 1,
      notify_outbox_recovery: await readNotifyOutboxRecovery(env.DB),
      locale: user.locale === "en" ? "en" : "zh-CN",
    },
  });
}

async function getPreferences(request: Request, env: Env): Promise<Response> {
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const pref = await getUserInboxSourcePref(env.DB, user.id);
  return json({
    ok: true,
    translate_enabled: user.translate_enabled === 1,
    locale: user.locale === "en" ? "en" : "zh-CN",
    notify_outbox_recovery: await readNotifyOutboxRecovery(env.DB),
    inbox_sources: pref,
  });
}

async function updatePreferences(request: Request, env: Env): Promise<Response> {
  const user = await requireSensitiveUser(request, env);
  if (user instanceof Response) return user;
  const body = await readJsonBody(request, 8 * 1024);
  if (!body.ok) return body.response;
  const parsed = readPreferences(body.value);
  if ("error" in parsed) return json({ ok: false, error: parsed.error }, 400);
  const response: { ok: true } & Preferences = { ok: true };
  if (parsed.translate_enabled !== undefined) {
    await setUserTranslateEnabled(env.DB, user.id, parsed.translate_enabled);
    response.translate_enabled = parsed.translate_enabled;
    logInfo({ message: "translate_pref_updated", user_id: user.id, translate_enabled: parsed.translate_enabled });
  }
  if (parsed.locale !== undefined) {
    await setUserLocale(env.DB, user.id, parsed.locale);
    response.locale = parsed.locale;
    logInfo({ message: "locale_pref_updated", user_id: user.id, locale: parsed.locale });
  }
  if (parsed.notify_outbox_recovery !== undefined) {
    await setNotifyOutboxRecovery(env.DB, parsed.notify_outbox_recovery);
    response.notify_outbox_recovery = parsed.notify_outbox_recovery;
  }
  if (parsed.inbox_sources !== undefined) {
    await setUserInboxSourcePref(env.DB, user.id, parsed.inbox_sources);
    response.inbox_sources = parsed.inbox_sources;
    logInfo({ message: "inbox_source_pref_updated", user_id: user.id, mode: parsed.inbox_sources.mode });
  }
  return json(response);
}

type Preferences = {
  translate_enabled?: boolean;
  locale?: "zh-CN" | "en";
  notify_outbox_recovery?: boolean;
  inbox_sources?: InboxSourcePref;
};

function readPreferences(value: unknown): Preferences | { error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "参数无效" };
  const body = value as Record<string, unknown>;
  const hasTranslate = Object.prototype.hasOwnProperty.call(body, "translate_enabled");
  const hasLocale = Object.prototype.hasOwnProperty.call(body, "locale");
  const hasRecovery = Object.prototype.hasOwnProperty.call(body, "notify_outbox_recovery");
  const hasInboxSources = Object.prototype.hasOwnProperty.call(body, "inbox_sources");
  if (!hasTranslate && !hasLocale && !hasRecovery && !hasInboxSources) return { error: "参数无效" };
  const parsed: Preferences = {};
  if (hasTranslate) {
    if (typeof body.translate_enabled !== "boolean") return { error: "参数无效" };
    parsed.translate_enabled = body.translate_enabled;
  }
  if (hasLocale) {
    if (body.locale !== "zh-CN" && body.locale !== "en") return { error: "参数无效" };
    parsed.locale = body.locale;
  }
  if (hasRecovery) {
    if (typeof body.notify_outbox_recovery !== "boolean") return { error: "参数无效" };
    parsed.notify_outbox_recovery = body.notify_outbox_recovery;
  }
  if (hasInboxSources) {
    const pref = parseInboxSourcePref(body.inbox_sources);
    if ("error" in pref) return { error: pref.error };
    parsed.inbox_sources = pref;
  }
  return parsed;
}

async function updateProfile(request: Request, env: Env): Promise<Response> {
  const user = await requireSensitiveUser(request, env);
  if (user instanceof Response) return user;
  const body = await readJsonBody(request, 8 * 1024);
  if (!body.ok) return body.response;
  const parsed = readProfileUsername(body.value);
  if ("error" in parsed) return json({ ok: false, error: parsed.error }, 400);
  await setProfileUsername(env.DB, parsed.username);
  logInfo({ message: "profile_username_updated", user_id: user.id });
  return json({ ok: true, profile_username: parsed.username });
}

async function systemInfo(request: Request, env: Env): Promise<Response> {
  // The login page reads github_enabled before signing in (to decide
  // whether to show the GitHub button), so that one flag is public; the
  // version/runtime details stay behind the session. Anonymous readers get
  // the login-ready flag (configured AND bound); the signed-in settings page
  // gets the plain configured flag so the first binding can still be made.
  const configured = githubSettings(env) !== null;
  const user = await findRequestSession(request, env);
  if (!user) return json({ ok: true, github_enabled: await githubLoginEnabled(env) });
  return json({ ok: true, version: APP_VERSION, runtime: "Cloudflare Workers + D1", github_enabled: configured });
}

async function changePassword(request: Request, env: Env): Promise<Response> {
  const user = await requireSensitiveUser(request, env);
  if (user instanceof Response) return user;
  const body = await readJsonBody(request, 8 * 1024);
  if (!body.ok) return body.response;
  const parsed = readPasswordChange(body.value);
  if ("error" in parsed) return json({ ok: false, error: parsed.error }, 400);
  const check = await checkCurrentPassword(env, user.id, parsed.currentPassword);
  if (check.status !== "ok") return passwordCheckResponse(check.status);
  if (parsed.password === parsed.currentPassword) {
    return json({ ok: false, error: "新密码不能与当前密码相同" }, 400);
  }
  await updatePasswordHash(env.DB, user.id, await hashPassword(parsed.password));
  await deleteUserSessions(env.DB, user.id);
  await deleteUserTotpTickets(env.DB, user.id);
  logInfo({ message: "password_changed", user_id: user.id });
  const headers = new Headers();
  headers.set("set-cookie", sessionCookieHeader("", requestIsSecure(request), 0));
  return json({ ok: true }, 200, headers);
}

async function sessions(request: Request, env: Env): Promise<Response> {
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const now = Date.now();
  const rows = await listUserSessions(env.DB, user.id, now);
  return json({
    ok: true,
    sessions: rows.map((row) => {
      const info = parseUserAgent(row.user_agent);
      return {
        id: row.id,
        created_at: row.created_at,
        expires_at: row.expires_at,
        current: row.id === user.session_id,
        browser: info.browser,
        os: info.os,
        device: info.device,
        ip: row.ip ?? null,
      };
    }),
  });
}

async function revokeOtherSessions(request: Request, env: Env): Promise<Response> {
  const user = await requireSensitiveUser(request, env);
  if (user instanceof Response) return user;
  const bytes = await readLimitedBytes(request, 8 * 1024);
  if (bytes === null) return json({ ok: false, error: "请求体过大" }, 413);
  await deleteOtherUserSessions(env.DB, user.id, user.session_id);
  logInfo({ message: "sessions_revoked", user_id: user.id });
  return json({ ok: true });
}

async function revokeSession(request: Request, env: Env, rawId: string): Promise<Response> {
  const user = await requireSensitiveUser(request, env);
  if (user instanceof Response) return user;
  const id = decodePart(rawId)?.toLowerCase() ?? "";
  if (!SESSION_ID_RE.test(id)) return json({ ok: false, error: "会话编号无效" }, 400);
  const removed = await deleteUserSessionById(env.DB, user.id, id);
  if (!removed) return json({ ok: false, error: "会话不存在" }, 404);
  logInfo({ message: "session_revoked", user_id: user.id });
  if (id !== user.session_id) return json({ ok: true });
  const headers = new Headers();
  headers.set("set-cookie", sessionCookieHeader("", requestIsSecure(request), 0));
  return json({ ok: true }, 200, headers);
}

async function events(request: Request, env: Env, url: URL): Promise<Response> {
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const cursor = resolveCursor(request.headers.get("last-event-id"), url.searchParams.get("cursor"), Date.now());
  // A12: the stream never outlives the session — the hold window is capped at
  // the session expiry, and every poll batch re-validates the session (hash,
  // state, admin role) so a revoked or expired session closes the stream
  // immediately instead of reading until the hold window ends.
  const holdMs = Math.max(0, Math.min(SSE_HOLD_MS, user.expires_at - Date.now()));
  const stream = createInboxStream({
    cursor,
    signal: request.signal,
    holdMs,
    guard: async () => {
      const fresh = await findRequestSession(request, env);
      return fresh !== null && fresh.id === user.id;
    },
    poll: async (current) => {
      try {
        return await listMessagesSince(env.DB, {
          userId: user.id,
          createdAt: current.createdAt,
          id: current.id,
          limit: SSE_BATCH,
          contentKey: resolveContentKey(env.CONTENT_KEY),
        });
      } catch (error) {
        logError({
          message: "sse_poll_failed",
          user_id: user.id,
          error: errorText(error),
        });
        throw error;
      }
    },
  });
  return sseResponse(stream);
}

async function list(request: Request, env: Env, url: URL): Promise<Response> {
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;

  const deviceId = url.searchParams.get("device_id")?.trim() ?? "";
  if (deviceId && !UUID_RE.test(deviceId)) return json({ ok: false, error: "设备编号无效" }, 400);
  const from = url.searchParams.get("from")?.trim() ?? "";
  if (from.length > 80) return json({ ok: false, error: "号码过长" }, 400);
  const sinceRaw = url.searchParams.get("since");
  let since: number | null = null;
  if (sinceRaw !== null) {
    const normalized = sinceRaw.trim();
    if (!/^\d+$/.test(normalized)) return json({ ok: false, error: "since 参数无效" }, 400);
    const parsed = Number(normalized);
    if (!Number.isSafeInteger(parsed) || parsed < 0) return json({ ok: false, error: "since 参数无效" }, 400);
    since = parsed;
  }
  const like = compileLikeQuery(url.searchParams.get("q"));
  if (!like.ok) return json({ ok: false, error: like.error }, 400);
  // 04 §7: sourceMode=all|custom plus repeated `source=` params (the legacy
  // comma-separated single param still works). Absent params = all sources,
  // so old clients are unaffected. Display filter only: hiding a source never
  // affects receiving or notifications.
  const sourceFilter = parseSourceSelection({ mode: url.searchParams.get("sourceMode"), values: url.searchParams.getAll("source") });
  if (!sourceFilter.ok) return json({ ok: false, error: sourceFilter.error }, 400);

  const page = boundedInt(url.searchParams.get("page"), 1, 500);
  const pageSize = boundedInt(url.searchParams.get("page_size"), 20, 50);
  const result = await listMessages(env.DB, {
    userId: user.id,
    deviceId: deviceId || null,
    from: from || null,
    since,
    like: like.pattern,
    text: like.pattern ? (url.searchParams.get("q")?.trim() ?? null) : null,
    limit: pageSize,
    offset: (page - 1) * pageSize,
    contentKey: resolveContentKey(env.CONTENT_KEY),
    sources: sourceFilter.sources,
  });
  return json({
    ok: true,
    messages: result.messages,
    page,
    page_size: pageSize,
    total: result.total,
    search_truncated: result.searchTruncated,
  });
}

// The unified source catalog (04 §2/§3): core descriptors plus manifest-
// registered plugin sources, with live availability and per-source history
// counts. A source is listed when it is available (built + enabled), when it
// has accessible history, or always for the core device source; unavailable
// sources with history keep their labels and get a status annotation
// ("已停用"/"未构建"). GET also returns the per-user source preference.
async function inboxSources(request: Request, env: Env): Promise<Response> {
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const pref = await getUserInboxSourcePref(env.DB, user.id);
  const counts = await countMessagesBySource(env.DB, user.id);
  const built = new Set(compiledIds());
  const enabled = new Map<string, boolean>();
  for (const pluginId of built) {
    try {
      const row = await readSettingsRow(env.DB, pluginId);
      enabled.set(pluginId, row?.enabled === 1);
    } catch {
      // Settings unavailable: display treats it as disabled (never enables).
      enabled.set(pluginId, false);
    }
  }
  const sources = SOURCE_CATALOG.flatMap((descriptor) => {
    let status: "available" | "disabled" | "not-built" | "historical";
    if (descriptor.id === "device") status = "available";
    else if (descriptor.availability === "plugin") {
      const pluginId = descriptor.pluginId ?? "";
      status = !built.has(pluginId) ? "not-built" : enabled.get(pluginId) ? "available" : "disabled";
    } else {
      // Core compatibility label for history that no longer maps to a source.
      status = "historical";
    }
    const count = counts[descriptor.id] ?? 0;
    if (descriptor.id !== "device" && status !== "available" && count === 0) return [];
    return [{
      type: descriptor.id,
      id: descriptor.id,
      labelKey: descriptor.labelKey,
      iconKey: descriptor.iconKey,
      pluginId: descriptor.pluginId,
      availability: descriptor.availability,
      supportsDeviceFilter: descriptor.supportsDeviceFilter,
      status,
      count,
      hidden: pref.mode === "custom" && !pref.sourceIds.includes(descriptor.id),
    }];
  });
  return json({ ok: true, sources, preference: pref, default_all: true });
}

async function setInboxSources(request: Request, env: Env): Promise<Response> {
  if (rejectsSensitiveWrite(request)) return json({ ok: false, error: "跨站请求被拒绝" }, 403);
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const body = await readJsonBody(request, 8 * 1024);
  if (!body.ok) return body.response;
  const raw = (body.value as Record<string, unknown>).hidden;
  if (!Array.isArray(raw) || raw.length > SOURCE_TYPES.length || raw.some((item) => typeof item !== "string" || !isKnownSourceType(item))) {
    return json({ ok: false, error: "hidden 必须是已知来源类型数组" }, 400);
  }
  // Legacy hidden[] view; stored as the 04 §5 preference so old clients and
  // a rolled-back UI keep working against the same per-user record.
  await setUserInboxSourcePref(env.DB, user.id, hiddenToPref(raw as string[], SOURCE_TYPES));
  logInfo({ message: "inbox_sources_updated", user_id: user.id, hidden: (raw as string[]).length });
  return json({ ok: true, hidden: raw });
}

async function detail(request: Request, env: Env, rawId: string): Promise<Response> {
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const id = decodePart(rawId);
  if (!id || !UUID_RE.test(id)) return json({ ok: false, error: "短信不存在" }, 404);
  const message = await getMessage(env.DB, user.id, id, resolveContentKey(env.CONTENT_KEY));
  if (!message) return json({ ok: false, error: "短信不存在" }, 404);
  return json({ ok: true, message });
}

async function deleteMessagesHandler(request: Request, env: Env): Promise<Response> {
  if (rejectsSensitiveWrite(request)) return json({ ok: false, error: "跨站请求被拒绝" }, 403);
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const body = await readJsonBody(request, 8 * 1024);
  if (!body.ok) return body.response;
  if (!body.value || typeof body.value !== "object" || Array.isArray(body.value)) {
    return json({ ok: false, error: "请求体无效" }, 400);
  }
  const rawIds = (body.value as Record<string, unknown>).ids;
  if (!Array.isArray(rawIds) || rawIds.length === 0 || rawIds.length > 100) {
    return json({ ok: false, error: "请选择要删除的短信（一次 1 到 100 条）" }, 400);
  }
  const ids: string[] = [];
  for (const raw of rawIds) {
    if (typeof raw !== "string" || !raw.trim()) {
      return json({ ok: false, error: "短信编号无效" }, 400);
    }
    ids.push(raw.trim());
  }
  const deleted = await deleteMessages(env.DB, user.id, ids);
  logInfo({ message: "messages_deleted", user_id: user.id, requested: ids.length, deleted });
  return json({ ok: true, deleted });
}

// Stored secrets (device push tokens, API tokens) are kept so the owner
// can view them at any time: sealed with CONTENT_KEY when one is
// configured, as-is otherwise (the database is the owner's own; the hash
// remains the auth source).
async function sealSecret(env: Env, token: string): Promise<string> {
  const key = resolveContentKey(env.CONTENT_KEY);
  if (key.state === "on") return (await sealString(key, token)) ?? token;
  return token;
}

async function revealSecret(env: Env, stored: string | null | undefined): Promise<string | null> {
  if (!stored) return null;
  if (!stored.startsWith(ENCRYPTED_PREFIX)) return stored;
  const key = resolveContentKey(env.CONTENT_KEY);
  if (key.state !== "on") return null;
  return decryptString(key.raw, stored);
}

async function devices(request: Request, env: Env): Promise<Response> {
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const origin = new URL(request.url).origin;
  const list = await listDevices(env.DB, user.id, resolveContentKey(env.CONTENT_KEY));
  for (const device of list) {
    if (device.push_url) device.push_url = `${origin}${device.push_url}`;
  }
  return json({ ok: true, devices: list });
}

export type CreateDeviceForUserResult =
  | {
      ok: true;
      id: string;
      name: string;
      platform: string;
      createdAt: number;
      token: string;
      tokenExpiresAt: number;
      pushToken: string;
    }
  | { ok: false; status: number; error: string };

/**
 * Shared device-creation core: the admin console handler and the external
 * API (devices:create) both go through here so validation, the device
 * limit, JWT issuance and push-secret storage can never drift apart.
 * `value` is the raw request body ({ name, platform }).
 */
export async function createDeviceForUser(
  env: Env,
  userId: string,
  value: unknown,
): Promise<CreateDeviceForUserResult> {
  const parsed = readDeviceBody(value);
  if ("error" in parsed) return { ok: false, status: 400, error: parsed.error };
  if ((await countDevices(env.DB, userId)) >= MAX_DEVICES) {
    return { ok: false, status: 400, error: "设备数量已达上限" };
  }

  const secret = await resolveDeviceJwtSecret(env);
  if (!secret) {
    return {
      ok: false,
      status: 503,
      error: "设备认证尚未配置。请先设置 DEVICE_JWT_SECRET（至少 16 个字符），再添加设备",
    };
  }

  const id = crypto.randomUUID();
  const createdAt = Date.now();
  const version = 0;
  const issued = await signDeviceToken({
    secret,
    deviceId: id,
    version,
    tokenId: newDeviceTokenId(),
    now: createdAt,
  });
  const pushToken = newPushToken();
  await insertDevice(env.DB, {
    id,
    userId,
    name: parsed.name,
    platform: parsed.platform,
    tokenHash: issued.tokenHash,
    tokenVersion: version,
    pushTokenHash: await sha256Hex(pushToken),
    pushSecretStored: await sealSecret(env, pushToken),
    createdAt,
  });
  logInfo({ message: "device_created", device_id: id, user_id: userId, platform: parsed.platform, auth: "jwt" });
  return {
    ok: true,
    id,
    name: parsed.name,
    platform: parsed.platform,
    createdAt,
    token: issued.token,
    tokenExpiresAt: issued.expiresAt,
    pushToken,
  };
}

async function createDevice(request: Request, env: Env): Promise<Response> {
  if (rejectsSensitiveWrite(request)) return json({ ok: false, error: "跨站请求被拒绝" }, 403);
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const body = await readJsonBody(request, 8 * 1024);
  if (!body.ok) return body.response;
  const created = await createDeviceForUser(env, user.id, body.value);
  if (!created.ok) return json({ ok: false, error: created.error }, created.status);
  return json({
    ok: true,
    // One-time credential. Per-device HMAC signing is gone; auth is the
    // system-signed JWT or the push link.
    token: created.token,
    token_type: "Bearer",
    token_expires_at: created.tokenExpiresAt,
    push_url: ingestUrl(request, created.pushToken),
    device: {
      id: created.id,
      name: created.name,
      platform: created.platform,
      created_at: created.createdAt,
      last_seen_at: null,
      pinned_at: null,
      group_id: null,
      push: "active" as const,
    },
  });
}

async function updateDevicePush(request: Request, env: Env, rawId: string): Promise<Response> {
  if (rejectsSensitiveWrite(request)) return json({ ok: false, error: "跨站请求被拒绝" }, 403);
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const body = await readJsonBody(request, 8 * 1024);
  if (!body.ok) return body.response;
  const action = readPushAction(body.value);
  if (typeof action !== "string") return json({ ok: false, error: action.error }, 400);
  const id = decodePart(rawId);
  if (!id || !UUID_RE.test(id)) return json({ ok: false, error: "设备不存在" }, 404);
  const device = await findOwnedDevice(env.DB, user.id, id);
  if (!device) return json({ ok: false, error: "设备不存在" }, 404);
  const state = pushState(device.push_token_hash, device.push_revoked_at);

  if (action === "revoke") {
    if (state !== "active") {
      return json({ ok: false, error: state === "none" ? "还没有推送链接" : "推送链接已经撤销" }, 409);
    }
    const revoked = await revokeDevicePush(env.DB, user.id, id, Date.now());
    if (!revoked) return json({ ok: false, error: "推送链接已经撤销" }, 409);
    logInfo({ message: "device_push_revoked", device_id: id, user_id: user.id });
    return json({ ok: true, device: { id, push: "revoked" } });
  }

  if (action === "issue" && state === "active") {
    return json({ ok: false, error: "推送链接仍有效，请改用轮换" }, 409);
  }
  if (action === "rotate") {
    const rotated = await rotateDevicePushForUser(env, user.id, id);
    if (!rotated.ok) return json({ ok: false, error: rotated.error }, rotated.status);
    return json({
      ok: true,
      push_url: ingestUrl(request, rotated.pushToken),
      device: { id, push: "active" },
    });
  }

  // action === "issue" on a device with no live link (none or revoked).
  const pushToken = await replacePushWithNewToken(env, user.id, id, "issue");
  if (!pushToken) return json({ ok: false, error: "推送链接状态已变化" }, 409);
  logInfo({ message: "device_push_issued", device_id: id, user_id: user.id, action });
  return json({
    ok: true,
    push_url: ingestUrl(request, pushToken),
    device: { id, push: "active" },
  });
}

/**
 * Generates a fresh push token and atomically swaps it in (hash + sealed
 * stored copy), returning the plaintext token, or null when the guarded
 * update matched no row (the push state changed under us).
 */
async function replacePushWithNewToken(
  env: Env,
  userId: string,
  deviceId: string,
  action: "issue" | "rotate",
): Promise<string | null> {
  const pushToken = newPushToken();
  const updated = await replaceDevicePushToken(
    env.DB,
    userId,
    deviceId,
    await sha256Hex(pushToken),
    action,
    await sealSecret(env, pushToken),
  );
  return updated ? pushToken : null;
}

export type RotateDevicePushResult =
  | { ok: true; pushToken: string }
  | { ok: false; status: number; error: string; reason: "not_found" | "no_push" | "state_changed" };

/**
 * Shared push-link rotation core: the admin console handler and the
 * external API (devices:push) both rotate through here. A device whose
 * link was revoked can be rotated back to active; a device that never
 * had a link cannot be rotated.
 */
export async function rotateDevicePushForUser(
  env: Env,
  userId: string,
  deviceId: string,
): Promise<RotateDevicePushResult> {
  const device = await findOwnedDevice(env.DB, userId, deviceId);
  if (!device) return { ok: false, status: 404, error: "设备不存在", reason: "not_found" };
  const state = pushState(device.push_token_hash, device.push_revoked_at);
  if (state === "none") return { ok: false, status: 409, error: "还没有推送链接", reason: "no_push" };
  const pushToken = await replacePushWithNewToken(env, userId, deviceId, "rotate");
  if (!pushToken) return { ok: false, status: 409, error: "推送链接状态已变化", reason: "state_changed" };
  logInfo({ message: "device_push_issued", device_id: deviceId, user_id: userId, action: "rotate" });
  return { ok: true, pushToken };
}

function newPushToken(): string {
  // 32 lowercase hex characters (a hyphenless UUID, 128 bits of entropy):
  // no prefix and no base64url symbols — some devices/apps reject "_"/"-"
  // in the ingest URL (Roye, 2026-11-04). Legacy psh_ tokens keep working
  // until rotated; see PUSH_TOKEN_PATTERN in routes/sms.ts.
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

function ingestUrl(request: Request, pushToken: string): string {
  return `${new URL(request.url).origin}/api/v1/ingest/${pushToken}`;
}

function readPushAction(value: unknown): "issue" | "rotate" | "revoke" | { error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "请求体无效" };
  const action = (value as Record<string, unknown>).action;
  if (action === "issue" || action === "rotate" || action === "revoke") return action;
  return { error: "请指定 issue、rotate 或 revoke" };
}

async function listNotifications(request: Request, env: Env): Promise<Response> {
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const channels = [];
  for (const row of await listNotifyChannels(env.DB, user.id)) {
    const channel = channelFromRow(row);
    if (!channel) continue;
    channels.push(presentChannel(channel));
  }
  return json({ ok: true, channels });
}

async function notifyHistory(request: Request, env: Env, url: URL): Promise<Response> {
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const limit = boundedInt(url.searchParams.get("limit"), 50, 100);
  const offsetRaw = url.searchParams.get("offset");
  const offsetValue = offsetRaw === null || offsetRaw.trim() === "" ? 0 : Number(offsetRaw);
  const offset = Number.isSafeInteger(offsetValue) && offsetValue >= 0 ? offsetValue : 0;
  const result = await listPushLogs(env.DB, user.id, limit, offset);
  return json({
    ok: true,
    items: result.items.map((item) => ({ ...item, ok: item.ok === 1 })),
    total: result.total,
  });
}

async function createNotification(request: Request, env: Env): Promise<Response> {
  if (rejectsSensitiveWrite(request)) return json({ ok: false, error: "跨站请求被拒绝" }, 403);
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const body = await readJsonBody(request, 8 * 1024);
  if (!body.ok) return body.response;
  const parsed = parseChannelInput(body.value);
  if (!parsed.ok) return json({ ok: false, error: parsed.error }, 400);
  if ((await countNotifyChannels(env.DB, user.id)) >= MAX_NOTIFY_CHANNELS) {
    return json({ ok: false, error: "推送渠道已达上限" }, 400);
  }
  const note = readChannelNote((body.value as Record<string, unknown>).note);
  if (note === null) return json({ ok: false, error: "备注需要 80 个字符以内" }, 400);
  const id = crypto.randomUUID();
  const createdAt = Date.now();
  await insertNotifyChannel(env.DB, {
    id,
    userId: user.id,
    kind: parsed.kind,
    config: JSON.stringify(parsed.config),
    enabled: 1,
    createdAt,
    note,
  });
  logInfo({ message: "notify_channel_created", channel_id: id, user_id: user.id, kind: parsed.kind });
  // Unknown {{variables}} in a webhook template are preserved verbatim at
  // send time; surface them as a save-time hint instead of failing.
  const warnings = parsed.kind === "webhook" ? webhookTemplateWarnings(parsed.config as WebhookConfig) : [];
  return json({
    ok: true,
    ...(warnings.length > 0 ? { warnings } : {}),
    channel: presentChannel({
      id,
      kind: parsed.kind,
      config: parsed.config,
      enabled: true,
      createdAt,
      note,
    }),
  });
}

// A channel remark is free text the owner writes for themselves: trimmed,
// capped, no control characters. Missing means empty.
function readChannelNote(value: unknown): string | null {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") return null;
  const note = value.trim();
  if (note.length > 80 || /[\u0000-\u001f\u007f]/.test(note)) return null;
  return note;
}

/**
 * PATCH a channel: { note } updates the note (original behaviour);
 * { config } replaces the editable config — empty-string fields keep their
 * stored values so secrets survive an edit round-trip (see mergeChannelConfig).
 * Both may arrive together.
 */
async function updateNotification(request: Request, env: Env, rawId: string): Promise<Response> {
  if (rejectsSensitiveWrite(request)) return json({ ok: false, error: "跨站请求被拒绝" }, 403);
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const id = decodePart(rawId);
  if (!id || !UUID_RE.test(id)) return json({ ok: false, error: "渠道不存在" }, 404);
  const body = await readJsonBody(request, 8 * 1024);
  if (!body.ok) return body.response;
  if (!body.value || typeof body.value !== "object" || Array.isArray(body.value)) {
    return json({ ok: false, error: "请求体无效" }, 400);
  }
  const record = body.value as Record<string, unknown>;
  const hasConfig = "config" in record;
  const hasNote = "note" in record;
  if (!hasConfig && !hasNote) return json({ ok: false, error: "请求体无效" }, 400);
  let note: string | null = null;
  if (hasNote) {
    note = readChannelNote(record.note);
    if (note === null) return json({ ok: false, error: "备注需要 80 个字符以内" }, 400);
  }
  let warnings: string[] = [];
  let channelDto: ReturnType<typeof presentChannel> | null = null;
  if (hasConfig) {
    if (!record.config || typeof record.config !== "object" || Array.isArray(record.config)) {
      return json({ ok: false, error: "请求体无效" }, 400);
    }
    const row = await findNotifyChannel(env.DB, user.id, id);
    if (!row) return json({ ok: false, error: "渠道不存在" }, 404);
    const stored = channelFromRow(row);
    if (!stored) return json({ ok: false, error: "渠道不存在" }, 404);
    const merged = mergeChannelConfig(stored, record.config as Record<string, unknown>);
    if (!merged.ok) return json({ ok: false, error: merged.error }, 400);
    const updated = await updateNotifyChannelConfig(env.DB, user.id, id, JSON.stringify(merged.config));
    if (!updated) return json({ ok: false, error: "渠道不存在" }, 404);
    logInfo({ message: "notify_channel_config_set", channel_id: id, user_id: user.id });
    channelDto = presentChannel({ ...stored, config: merged.config });
    if (stored.kind === "webhook") {
      warnings = webhookTemplateWarnings(merged.config as WebhookConfig);
    }
  }
  if (hasNote) {
    const updated = await updateNotifyChannelNote(env.DB, user.id, id, note as string);
    if (!updated) return json({ ok: false, error: "渠道不存在" }, 404);
    logInfo({ message: "notify_channel_note_set", channel_id: id, user_id: user.id });
  }
  return json({ ok: true, id, ...(warnings.length > 0 ? { warnings } : {}), ...(hasNote ? { note } : {}), ...(channelDto ? { channel: channelDto } : {}) });
}

async function removeNotification(request: Request, env: Env, rawId: string): Promise<Response> {
  if (rejectsSensitiveWrite(request)) return json({ ok: false, error: "跨站请求被拒绝" }, 403);
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const id = decodePart(rawId);
  if (!id || !UUID_RE.test(id)) return json({ ok: false, error: "渠道不存在" }, 404);
  const removed = await deleteNotifyChannel(env.DB, user.id, id);
  if (!removed) return json({ ok: false, error: "渠道不存在" }, 404);
  logInfo({ message: "notify_channel_deleted", channel_id: id, user_id: user.id });
  return json({ ok: true });
}

async function setNotificationEnabled(request: Request, env: Env, rawId: string): Promise<Response> {
  if (rejectsSensitiveWrite(request)) return json({ ok: false, error: "跨站请求被拒绝" }, 403);
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const id = decodePart(rawId);
  if (!id || !UUID_RE.test(id)) return json({ ok: false, error: "渠道不存在" }, 404);
  const body = await readJsonBody(request, 8 * 1024);
  if (!body.ok) return body.response;
  if (!body.value || typeof body.value !== "object" || Array.isArray(body.value)) {
    return json({ ok: false, error: "请求体无效" }, 400);
  }
  const enabled = (body.value as Record<string, unknown>).enabled;
  if (typeof enabled !== "boolean") return json({ ok: false, error: "请指定是否启用" }, 400);
  const updated = await setNotifyChannelEnabled(env.DB, user.id, id, enabled);
  if (!updated) return json({ ok: false, error: "渠道不存在" }, 404);
  return json({ ok: true, enabled });
}

async function testNotification(request: Request, env: Env, rawId: string): Promise<Response> {
  if (rejectsSensitiveWrite(request)) return json({ ok: false, error: "跨站请求被拒绝" }, 403);
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const id = decodePart(rawId);
  if (!id || !UUID_RE.test(id)) return json({ ok: false, error: "渠道不存在" }, 404);
  const row = await findNotifyChannel(env.DB, user.id, id);
  const channel = row ? channelFromRow(row) : null;
  if (!channel) return json({ ok: false, error: "渠道不存在" }, 404);
  const payload = { title: "SMSinBox 测试", text: "这是一条测试通知，不包含短信内容" };
  const channels = [channel];
  // B05: the test button has its own light budget (per channel per 5 min);
  // it never touches the channel's delivery guard state, so a cooling or
  // paused channel can still be probed manually by the owner.
  const testHits = await consumeRateLimitWindow(env.DB, `notify:test:${id}`, Date.now(), 5 * 60 * 1000);
  if (testHits > 3) return json({ ok: false, error: "测试发送过于频繁，请稍后再试" }, 429);
  // Test sends go out even when the channel is disabled; real SMS
  // notifications still only reach enabled channels.
  const results = await deliverChannels(channels, payload, defaultDeps(), { includeDisabled: true });
  await recordPushResults(env, user.id, "test", payload, channels, results, null, null);
  const [result] = results;
  if (!result?.ok) {
    // Delivery errors can carry raw runtime text; the owner only needs
    // the outcome here — the detail is already logged by deliverChannels.
    return json({ ok: false, error: "发送失败，请检查渠道配置后重试" }, 502);
  }
  return json({ ok: true });
}

function presentChannel(channel: {
  id: string;
  kind: Parameters<typeof redactConfig>[0];
  config: Parameters<typeof redactConfig>[1];
  enabled: boolean;
  createdAt: number;
  note: string;
}) {
  return {
    id: channel.id,
    kind: channel.kind,
    enabled: channel.enabled,
    created_at: channel.createdAt,
    note: channel.note,
    config: redactConfig(channel.kind, channel.config),
  };
}

async function iosShortcut(request: Request, env: Env, url: URL): Promise<Response> {
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const raw = url.searchParams.get("variant") ?? "all";
  if (raw !== "all" && raw !== "code") return json({ ok: false, error: "未知的快捷指令版本" }, 400);
  const variant: ShortcutVariant = raw;
  const filename = shortcutFilename(variant);
  const body = variant === "code" ? buildShortcut("code", `${url.origin}/api/v1/sms`) : buildShortcut("all");
  return new Response(body, {
    status: 200,
    headers: {
      "cache-control": "no-store",
      "content-disposition": `attachment; filename="${filename}"`,
      "content-type": "application/octet-stream",
      "x-content-type-options": "nosniff",
    },
  });
}

async function testDevice(request: Request, env: Env, ctx: WaitCtx, rawId: string): Promise<Response> {
  if (rejectsSensitiveWrite(request)) return json({ ok: false, error: "跨站请求被拒绝" }, 403);
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const body = await readJsonBody(request, 8 * 1024);
  if (!body.ok) return body.response;
  const id = decodePart(rawId);
  if (!id || !UUID_RE.test(id)) return json({ ok: false, error: "设备不存在" }, 404);
  const device = await findDeviceForUser(env.DB, user.id, id);
  if (!device) return json({ ok: false, error: "设备不存在" }, 404);

  const contentKey = resolveContentKey(env.CONTENT_KEY);
  const guard = await guardContentWrite(env.DB, contentKey, env.CONTENT_ENCRYPTION_REQUIRED);
  if (!guard.ok) return json({ ok: false, error: guard.error }, guard.status);

  const now = Date.now();
  const nonce = crypto.randomUUID().slice(0, 8);
  const content = buildTestSms(nonce);
  const from = "SMSinBox";
  const keys = await resolveDedupKeys(env, contentKey);
  if (keys.state === "unavailable") return json({ ok: false, error: DEDUP_UNAVAILABLE }, 503);
  const plan = await planMessageDedup(keys, { deviceId: device.id, from, content, receivedAt: now });
  const findDuplicate = async (): Promise<Response | null> => {
    const existing = await findDedupMatch(env.DB, plan, device.id, contentKey, keys);
    if (!existing || existing === "conflict") return null;
    const revealed = await revealCode(contentKey, existing.code, existing.encrypted === 1);
    await touchSmsDevice(env, device.id, now);
    return json({ ok: true, id: existing.id, code: revealed, duplicate: true });
  };
  const recognized = await recognizeCode(env, content);
  const code = recognized.code;
  const sealed = await sealMessage(contentKey, {
    content,
    code,
    rawPayload: buildRawPayload(content, {
      from,
      to: "",
      content,
      sim: "",
      receivedAt: now,
      receivedAtSource: "server",
    }),
  });
  if ("error" in sealed) return json({ ok: false, error: "内容加密密钥无效" }, 500);

  const messageId = crypto.randomUUID();
  let stored: boolean;
  try {
    stored = await insertMessage(env.DB, {
      id: messageId,
      deviceId: device.id,
      from,
      to: "",
      content: sealed.content,
      contentHash: plan.contentHash,
      code: sealed.code,
      codeSource: recognized.source,
      rawPayload: sealed.rawPayload,
      receivedAt: now,
      createdAt: now,
      encrypted: sealed.encrypted,
      translatedContent: sealed.translatedContent,
      sourceLang: null,
      sourceType: "device",
      sourceRef: device.id,
      sourceExternalId: null,
    }, plan.write, "zh-CN");
  } catch (error) {
    if (!isDedupConstraint(error, plan)) throw error;
    const raced = await findDuplicate();
    if (raced) return raced;
    throw error;
  }
  if (!stored) {
    const raced = await findDuplicate();
    if (raced) return raced;
    const currentGuard = await guardContentWrite(env.DB, contentKey, env.CONTENT_ENCRYPTION_REQUIRED);
    return json({ ok: false, error: currentGuard.ok ? DEDUP_UNAVAILABLE : currentGuard.error }, 503);
  }

  scheduleSmsNotifications(ctx, env, messageId);
  await touchSmsDevice(env, device.id, now);
  logInfo({
    message: "sms_test_stored",
    device_id: device.id,
    message_id: messageId,
    has_code: code !== null,
    code_source: recognized.source,
  });
  return json({ ok: true, id: messageId, code });
}

async function renameDevice(request: Request, env: Env, rawId: string): Promise<Response> {
  if (rejectsSensitiveWrite(request)) return json({ ok: false, error: "跨站请求被拒绝" }, 403);
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const id = decodePart(rawId);
  if (!id || !UUID_RE.test(id)) return json({ ok: false, error: "设备不存在" }, 404);
  const body = await readJsonBody(request, 8 * 1024);
  if (!body.ok) return body.response;
  const record =
    body.value && typeof body.value === "object" && !Array.isArray(body.value)
      ? (body.value as Record<string, unknown>)
      : {};
  // The same PATCH carries the rename, the group assignment and/or the
  // device-type change; at least one of the three must be present.
  const hasName = "name" in record;
  const hasGroup = "group_id" in record;
  const hasPlatform = "platform" in record;
  if (!hasName && !hasGroup && !hasPlatform) return json({ ok: false, error: "没有要更新的内容" }, 400);
  let name: string | undefined;
  if (hasName) {
    name = typeof record.name === "string" ? record.name.trim() : "";
    if (!name || name.length > 64 || /[\u0000-\u001f\u007f]/.test(name)) {
      return json({ ok: false, error: "设备名称需要 1 到 64 个字符" }, 400);
    }
    const renamed = await updateDeviceName(env.DB, user.id, id, name);
    if (!renamed) return json({ ok: false, error: "设备不存在" }, 404);
    logInfo({ message: "device_renamed", device_id: id, user_id: user.id });
  }
  let groupId: string | null | undefined;
  if (hasGroup) {
    const rawGroup = record.group_id;
    if (rawGroup !== null && typeof rawGroup !== "string") {
      return json({ ok: false, error: "分组无效" }, 400);
    }
    groupId = rawGroup === null ? null : decodePart(rawGroup);
    if (groupId !== null && !UUID_RE.test(groupId)) {
      return json({ ok: false, error: "分组无效" }, 400);
    }
    const grouped = await setDeviceGroup(env.DB, user.id, id, groupId);
    if (!grouped) return json({ ok: false, error: "设备或分组不存在" }, 404);
    logInfo({ message: "device_group_set", device_id: id, user_id: user.id, group_id: groupId });
  }
  let platform: string | undefined;
  if (hasPlatform) {
    platform = canonicalPlatform(record.platform) ?? undefined;
    if (!platform) return json({ ok: false, error: "设备类型无效" }, 400);
    const updated = await updateDevicePlatform(env.DB, user.id, id, platform);
    if (!updated) return json({ ok: false, error: "设备不存在" }, 404);
    logInfo({ message: "device_platform_set", device_id: id, user_id: user.id, platform });
  }
  return json({
    ok: true,
    id,
    ...(name !== undefined ? { name } : {}),
    ...(groupId !== undefined ? { group_id: groupId } : {}),
    ...(platform !== undefined ? { platform } : {}),
  });
}

async function setDevicePin(request: Request, env: Env, rawId: string, pin: boolean): Promise<Response> {
  if (rejectsSensitiveWrite(request)) return json({ ok: false, error: "跨站请求被拒绝" }, 403);
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const id = decodePart(rawId);
  if (!id || !UUID_RE.test(id)) return json({ ok: false, error: "设备不存在" }, 404);
  if (pin) {
    const already = await isDevicePinned(env.DB, user.id, id);
    if (!already) {
      const owned = await findOwnedDevice(env.DB, user.id, id);
      if (!owned) return json({ ok: false, error: "设备不存在" }, 404);
      const count = await countPinnedDevices(env.DB, user.id);
      if (count >= MAX_PINNED_DEVICES) {
        return json({ ok: false, error: `侧边栏最多置顶 ${MAX_PINNED_DEVICES} 台设备` }, 400);
      }
    }
  }
  const updated = await setDevicePinned(env.DB, user.id, id, pin ? Date.now() : null);
  if (!updated) return json({ ok: false, error: "设备不存在" }, 404);
  logInfo({ message: pin ? "device_pinned" : "device_unpinned", device_id: id, user_id: user.id });
  return json({ ok: true, id, pinned: pin });
}

async function deviceGroups(request: Request, env: Env): Promise<Response> {
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const groups = await listDeviceGroups(env.DB, user.id);
  return json({ ok: true, groups });
}

function readGroupName(value: unknown): string | { error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "请求体无效" };
  const raw = (value as Record<string, unknown>).name;
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name || name.length > 32 || /[\u0000-\u001f\u007f]/.test(name)) {
    return { error: "分组名称需要 1 到 32 个字符" };
  }
  return name;
}

async function createDeviceGroupEndpoint(request: Request, env: Env): Promise<Response> {
  if (rejectsSensitiveWrite(request)) return json({ ok: false, error: "跨站请求被拒绝" }, 403);
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const body = await readJsonBody(request, 8 * 1024);
  if (!body.ok) return body.response;
  const parsed = readGroupName(body.value);
  if (typeof parsed !== "string") return json({ ok: false, error: parsed.error }, 400);
  const id = crypto.randomUUID();
  const createdAt = Date.now();
  await createDeviceGroup(env.DB, { id, userId: user.id, name: parsed, createdAt });
  logInfo({ message: "device_group_created", group_id: id, user_id: user.id });
  return json({ ok: true, group: { id, name: parsed, created_at: createdAt, device_count: 0 } });
}

async function renameDeviceGroupEndpoint(request: Request, env: Env, rawId: string): Promise<Response> {
  if (rejectsSensitiveWrite(request)) return json({ ok: false, error: "跨站请求被拒绝" }, 403);
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const id = decodePart(rawId);
  if (!id || !UUID_RE.test(id)) return json({ ok: false, error: "分组不存在" }, 404);
  const body = await readJsonBody(request, 8 * 1024);
  if (!body.ok) return body.response;
  const parsed = readGroupName(body.value);
  if (typeof parsed !== "string") return json({ ok: false, error: parsed.error }, 400);
  const renamed = await renameDeviceGroup(env.DB, user.id, id, parsed);
  if (!renamed) return json({ ok: false, error: "分组不存在" }, 404);
  logInfo({ message: "device_group_renamed", group_id: id, user_id: user.id });
  return json({ ok: true, id, name: parsed });
}

async function moveDeviceGroupEndpoint(request: Request, env: Env, rawId: string): Promise<Response> {
  if (rejectsSensitiveWrite(request)) return json({ ok: false, error: "跨站请求被拒绝" }, 403);
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const id = decodePart(rawId);
  if (!id || !UUID_RE.test(id)) return json({ ok: false, error: "分组不存在" }, 404);
  const body = await readJsonBody(request, 8 * 1024);
  if (!body.ok) return body.response;
  const direction =
    body.value && typeof body.value === "object" && !Array.isArray(body.value)
      ? (body.value as Record<string, unknown>).direction
      : null;
  if (direction !== "up" && direction !== "down") {
    return json({ ok: false, error: "方向无效" }, 400);
  }
  const moved = await moveDeviceGroup(env.DB, user.id, id, direction);
  if (!moved) return json({ ok: false, error: "分组不存在或已在该方向的尽头" }, 400);
  logInfo({ message: "device_group_moved", group_id: id, user_id: user.id, direction });
  return json({ ok: true, id, direction });
}

async function removeDeviceGroup(request: Request, env: Env, rawId: string): Promise<Response> {
  if (rejectsSensitiveWrite(request)) return json({ ok: false, error: "跨站请求被拒绝" }, 403);
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const id = decodePart(rawId);
  if (!id || !UUID_RE.test(id)) return json({ ok: false, error: "分组不存在" }, 404);
  const removed = await deleteDeviceGroup(env.DB, user.id, id);
  if (!removed) return json({ ok: false, error: "分组不存在" }, 404);
  logInfo({ message: "device_group_deleted", group_id: id, user_id: user.id });
  return json({ ok: true, id });
}

async function removeDevice(request: Request, env: Env, rawId: string): Promise<Response> {
  if (rejectsSensitiveWrite(request)) return json({ ok: false, error: "跨站请求被拒绝" }, 403);
  const user = await requireUser(request, env);
  if (user instanceof Response) return user;
  const id = decodePart(rawId);
  if (!id || !UUID_RE.test(id)) return json({ ok: false, error: "设备不存在" }, 404);
  const removed = await deleteDevice(env.DB, user.id, id);
  if (!removed) return json({ ok: false, error: "设备不存在" }, 404);
  logInfo({ message: "device_deleted", device_id: id, user_id: user.id });
  return json({ ok: true });
}

type PasswordCheck = "ok" | "bad" | "limited" | "missing";

async function loginIsLimited(env: Env, pairKey: string, now: number): Promise<boolean> {
  return (await loginAttemptCount(env.DB, pairKey, now)) >= LOGIN_FAILURE_LIMIT;
}

function loginLimited(now: number): Response {
  return json({ ok: false, error: "登录尝试过多，请稍后再试" }, 429, {
    "retry-after": String(loginRetryAfterSeconds(now)),
  });
}

async function checkCurrentPassword(env: Env, userId: string, password: string): Promise<
  { status: "ok"; user: UserRecord } | { status: Exclude<PasswordCheck, "ok"> }
> {
  const now = Date.now();
  if (await accountPasswordLimited(env.DB, userId, now)) return { status: "limited" };
  const record = await findUserRecordById(env.DB, userId);
  if (!record) return { status: "missing" };
  if (!(await verifyPassword(password, record.password_hash))) {
    await recordAccountPasswordFailure(env.DB, userId, now);
    return { status: "bad" };
  }
  await clearAccountPasswordFailures(env.DB, userId, now);
  return { status: "ok", user: record };
}

function passwordCheckResponse(status: Exclude<PasswordCheck, "ok">): Response {
  if (status === "limited") {
    return json({ ok: false, error: "尝试过多，请稍后再试" }, 429, {
      "retry-after": String(loginRetryAfterSeconds(Date.now())),
    });
  }
  if (status === "missing") return json({ ok: false, error: "未登录" }, 401);
  return json({ ok: false, error: "当前密码不正确" }, 401);
}

function readLoginPassword(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const password = (value as Record<string, unknown>).password;
  if (typeof password !== "string") return null;
  if (password.length === 0 || password.length > 256) return null;
  return password;
}

function readLoginUsername(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const username = (value as Record<string, unknown>).username;
  if (typeof username !== "string") return null;
  const trimmed = username.trim();
  if (trimmed.length === 0 || trimmed.length > 128) return null;
  return trimmed;
}

function readCurrentPassword(record: Record<string, unknown>): string | { error: string } {
  if (typeof record.current_password !== "string" || record.current_password.length === 0) {
    return { error: "请填写当前密码" };
  }
  if (record.current_password.length > 256) return { error: "当前密码需要 1 到 256 个字符" };
  return record.current_password;
}

function readPasswordChange(value: unknown): { currentPassword: string; password: string } | { error: string } {
  if (!value || typeof value !== "object") return { error: "请求体无效" };
  const record = value as Record<string, unknown>;
  const currentPassword = readCurrentPassword(record);
  if (typeof currentPassword !== "string") return currentPassword;
  if (typeof record.password !== "string" || record.password.length === 0) {
    return { error: "请填写新密码" };
  }
  if (record.password.length < 8 || record.password.length > 256) {
    return { error: "新密码需要 8 到 256 个字符" };
  }
  return { currentPassword, password: record.password };
}

// The profile username is a display nickname only; it never takes part
// in login. The sidebar avatar resolves it in layers — a GitHub photo
// when the name happens to be a GitHub handle, a generated avatar for
// any other name — so no GitHub syntax is imposed here.
function readProfileUsername(value: unknown): { username: string } | { error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "请求体无效" };
  const raw = (value as Record<string, unknown>).username;
  if (typeof raw !== "string") return { error: "请填写用户名" };
  const username = raw.trim();
  if (username === "") return { username: "" };
  if (username.length > 39 || /[\u0000-\u001f\u007f]/.test(username)) {
    return { error: "用户名需为 1 到 39 个字符" };
  }
  return { username };
}

// Device types are operating systems, plus the Google Voice plugin's
// virtual device platform. Aliases cover what reporters and older clients
// send (an iPhone reports "iphone", routers ran OpenWrt, the retired
// phone/computer presets fold into "other").
const PLATFORMS = new Set(["ios", "android", "macos", "windows", "linux", "openwrt", "google-voice", "other"]);
const PLATFORM_ALIASES: Record<string, string> = {
  gv: "google-voice",
  iphone: "ios",
  ipad: "ios",
  apple: "ios",
  mac: "macos",
  osx: "macos",
  darwin: "macos",
  win: "windows",
  router: "openwrt",
  phone: "other",
  computer: "other",
};

function canonicalPlatform(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return null;
  const resolved = PLATFORM_ALIASES[normalized] ?? normalized;
  return PLATFORMS.has(resolved) ? resolved : null;
}

function readDeviceBody(value: unknown): { name: string; platform: string } | { error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "请求体无效" };
  const record = value as Record<string, unknown>;
  if (typeof record.name !== "string") return { error: "请填写设备名称" };
  const name = record.name.trim();
  if (!name || name.length > 64 || /[\u0000-\u001f]/.test(name)) return { error: "设备名称需要 1 到 64 个字符" };
  return { name, platform: readPlatform(record.platform) };
}

function readPlatform(value: unknown): string {
  if (value === undefined || value === null) return "other";
  if (typeof value !== "string") return "other";
  const canonical = canonicalPlatform(value);
  if (canonical) return canonical;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return "other";
  return /^[a-z0-9_-]{1,16}$/.test(normalized) ? normalized : "other";
}

function boundedInt(value: string | null, fallback: number, max: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, max);
}

function decodePart(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function methodNotAllowed(allow: string): Response {
  return json({ ok: false, error: "方法不允许" }, 405, { allow });
}

function sseResponse(stream: ReadableStream<Uint8Array>): Response {
  const headers = new Headers();
  headers.set("content-type", "text/event-stream; charset=utf-8");
  headers.set("cache-control", "no-cache, no-store");
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-accel-buffering", "no");
  headers.set("referrer-policy", "same-origin");
  headers.set("cross-origin-resource-policy", "same-origin");
  return new Response(stream, { status: 200, headers });
}

// ─── API Tokens (Admin) ──────────────────────────────────────────────────────

async function apiTokens(request: Request, env: Env): Promise<Response> {
  const auth = await requireUser(request, env);
  if (auth instanceof Response) return auth;
  const rows = await listApiTokens(env.DB, auth.id);
  const tokens = await Promise.all(
    rows.map(async (row) => {
      const view = tokenRecordToView(row);
      // The owner's list shows the full token (0013); revoked tokens had
      // their stored copy cleared at revoke time.
      if (row.revoked_at == null) view.token = await revealSecret(env, row.token_enc);
      return view;
    }),
  );
  return json({ ok: true, tokens });
}

async function createApiToken(request: Request, env: Env): Promise<Response> {
  if (rejectsSensitiveWrite(request)) return json({ ok: false, error: "跨站请求被拒绝" }, 403);
  const auth = await requireUser(request, env);
  if (auth instanceof Response) return auth;
  const body = await readJsonBody(request, 8 * 1024);
  if (!body.ok) return body.response;

  const input = body.value as Record<string, unknown>;
  const name = typeof input?.name === "string" ? input.name.trim() : "";
  if (!name || name.length > 80 || /[\u0000-\u001f]/.test(name)) {
    return json({ ok: false, error: "请填写 1 到 80 个字符的 Token 名称" }, 400);
  }

  // Parse permissions
  const rawPerms = Array.isArray(input?.permissions) ? input.permissions : [];
  const permissions = rawPerms.filter((p): p is ExtPermission =>
    typeof p === "string" && (EXT_PERMISSIONS as readonly string[]).includes(p),
  );
  if (permissions.length === 0) {
    return json({ ok: false, error: "请至少选择一项有效权限" }, 400);
  }

  // An explicit empty array authorizes all devices.
  if (
    !Array.isArray(input.device_scope) ||
    input.device_scope.some((d) => typeof d !== "string" || d.trim().length === 0)
  ) {
    return json({ ok: false, error: "设备范围格式不正确" }, 400);
  }
  const deviceScope = input.device_scope.map((d) => (d as string).trim());

  const createdAt = Date.now();
  const { expires_in_days: days, expires_at: timestamp } = input;
  const expiresAt = typeof days === "number" && days > 0
    ? createdAt + Math.floor(days * 24 * 60 * 60 * 1000)
    : typeof timestamp === "number" ? Math.floor(timestamp) : NaN;
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= createdAt) {
    return json({ ok: false, error: "请填写有效的未来过期时间" }, 400);
  }

  // Generate random token with smsx_ prefix
  const randomBytes = crypto.getRandomValues(new Uint8Array(24));
  const plaintext = `smsx_${bytesToBase64Url(randomBytes)}`;
  const tokenPrefix = `${plaintext.slice(0, 10)}...`;
  const tokenHash = await sha256Hex(plaintext);
  const id = crypto.randomUUID();

  await insertApiToken(env.DB, {
    id,
    userId: auth.id,
    name,
    tokenHash,
    tokenPrefix,
    tokenEnc: await sealSecret(env, plaintext),
    permissions: JSON.stringify(permissions),
    deviceScope: JSON.stringify(deviceScope),
    expiresAt,
    createdAt,
  });

  logInfo({
    message: "api_token_created",
    token_id: id,
    user_id: auth.id,
    name,
  });

  const record: ApiTokenView = {
    id,
    name,
    token_prefix: tokenPrefix,
    token: plaintext,
    permissions,
    device_scope: deviceScope,
    expires_at: expiresAt,
    disabled_at: null,
    revoked_at: null,
    created_at: createdAt,
    last_used_at: null,
    status: "active",
  };

  return json({ ok: true, token: plaintext, record });
}

async function disableApiTokenEndpoint(request: Request, env: Env, id: string): Promise<Response> {
  if (rejectsSensitiveWrite(request)) return json({ ok: false, error: "跨站请求被拒绝" }, 403);
  const auth = await requireUser(request, env);
  if (auth instanceof Response) return auth;
  const updated = await updateApiTokenDisabled(env.DB, auth.id, id, Date.now());
  if (!updated) return json({ ok: false, error: "未找到 Token" }, 404);
  logInfo({ message: "api_token_disabled", token_id: id, user_id: auth.id });
  return json({ ok: true });
}

async function enableApiTokenEndpoint(request: Request, env: Env, id: string): Promise<Response> {
  if (rejectsSensitiveWrite(request)) return json({ ok: false, error: "跨站请求被拒绝" }, 403);
  const auth = await requireUser(request, env);
  if (auth instanceof Response) return auth;
  const updated = await updateApiTokenDisabled(env.DB, auth.id, id, null);
  if (!updated) return json({ ok: false, error: "未找到 Token" }, 404);
  logInfo({ message: "api_token_enabled", token_id: id, user_id: auth.id });
  return json({ ok: true });
}

async function revokeApiTokenEndpoint(request: Request, env: Env, id: string): Promise<Response> {
  if (rejectsSensitiveWrite(request)) return json({ ok: false, error: "跨站请求被拒绝" }, 403);
  const auth = await requireUser(request, env);
  if (auth instanceof Response) return auth;
  const updated = await updateApiTokenRevoked(env.DB, auth.id, id, Date.now());
  if (!updated) return json({ ok: false, error: "未找到 Token" }, 404);
  logInfo({ message: "api_token_revoked", token_id: id, user_id: auth.id });
  return json({ ok: true });
}

// Rotation supersedes revocation in the UI (Roye, 2026-11-04): the token
// row keeps its identity and permissions, only the secret is replaced.
async function rotateApiTokenEndpoint(request: Request, env: Env, id: string): Promise<Response> {
  if (rejectsSensitiveWrite(request)) return json({ ok: false, error: "跨站请求被拒绝" }, 403);
  const auth = await requireUser(request, env);
  if (auth instanceof Response) return auth;
  const randomBytes = crypto.getRandomValues(new Uint8Array(24));
  const plaintext = `smsx_${bytesToBase64Url(randomBytes)}`;
  const tokenPrefix = `${plaintext.slice(0, 10)}...`;
  const updated = await rotateApiToken(env.DB, auth.id, id, {
    tokenHash: await sha256Hex(plaintext),
    tokenPrefix,
    tokenEnc: await sealSecret(env, plaintext),
  });
  if (!updated) return json({ ok: false, error: "未找到 Token" }, 404);
  logInfo({ message: "api_token_rotated", token_id: id, user_id: auth.id });
  return json({ ok: true, token: plaintext });
}

async function deleteApiTokenEndpoint(request: Request, env: Env, id: string): Promise<Response> {
  if (rejectsSensitiveWrite(request)) return json({ ok: false, error: "跨站请求被拒绝" }, 403);
  const auth = await requireUser(request, env);
  if (auth instanceof Response) return auth;
  const deleted = await deleteApiToken(env.DB, auth.id, id);
  if (!deleted) return json({ ok: false, error: "未找到 Token" }, 404);
  logInfo({ message: "api_token_deleted", token_id: id, user_id: auth.id });
  return json({ ok: true });
}

async function renameApiTokenEndpoint(request: Request, env: Env, rawId: string): Promise<Response> {
  if (rejectsSensitiveWrite(request)) return json({ ok: false, error: "跨站请求被拒绝" }, 403);
  const auth = await requireUser(request, env);
  if (auth instanceof Response) return auth;
  const id = decodePart(rawId);
  if (!id || !UUID_RE.test(id)) return json({ ok: false, error: "未找到 Token" }, 404);
  const body = await readJsonBody(request, 8 * 1024);
  if (!body.ok) return body.response;
  const raw = (body.value as { name?: unknown } | null)?.name;
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name || name.length > 64 || /[\u0000-\u001f\u007f]/.test(name)) {
    return json({ ok: false, error: "Token 名称需要 1 到 64 个字符" }, 400);
  }
  const updated = await renameApiToken(env.DB, auth.id, id, name);
  if (!updated) return json({ ok: false, error: "未找到 Token" }, 404);
  logInfo({ message: "api_token_renamed", token_id: id, user_id: auth.id });
  return json({ ok: true, id, name });
}
