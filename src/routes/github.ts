import { pickDesignatedUser } from "../admin-user";
import { requestIsSecure, secretsEqual, verifyPassword } from "../auth";
import { parseAvatarDataUrl, AVATAR_BODY_MAX } from "../avatar";
import {
  accountPasswordLimited,
  AVATAR_DATA_KEY,
  clearAccountPasswordFailures,
  consumeRateLimitWindow,
  deleteSchemaMeta,
  findUserRecordById,
  GITHUB_AVATAR_URL_KEY,
  GITHUB_ID_KEY,
  GITHUB_LOGIN_KEY,
  listUserRecords,
  loginRetryAfterSeconds,
  mergeIntoAdmin,
  rateLimitRetryAfterSeconds,
  readSchemaMeta,
  recordAccountPasswordFailure,
  writeSchemaMeta,
} from "../db";
import { clientAddress, json, readCookie, readJsonBody, readLimitedBytes } from "../http";
import { logInfo } from "../log";
import {
  clearGithubOAuthCookies,
  consumeGithubOauthState,
  consumeGithubRebindGrant,
  decideGithubAccess,
  fetchGithubIdentity,
  GH_CALLBACK_ROUTE_LIMIT,
  GH_CALLBACK_SOURCE_LIMIT,
  GH_CALLBACK_TIMEOUT_MS,
  GH_CALLBACK_WINDOW_MS,
  GH_INTENT_COOKIE,
  GH_STATE_COOKIE,
  githubOAuthCookie,
  githubSettings,
  issueGithubRebindGrant,
  newOauthState,
  recordGithubOauthState,
  type GithubIdentity,
  type GithubOauthPending,
} from "../github-oauth";
import { findRequestSession, issueSessionCookie, requireSensitiveUser, requireUser } from "../session";

const LOGIN_STATE = "/login?error=github_state";
const LOGIN_EXCHANGE = "/login?error=github_exchange";
const LOGIN_FORBIDDEN = "/login?error=github_forbidden";
const USERS_BOUND = "/users?github=bound";
const USERS_ERROR = "/users?github=error";
// Proof that the signed-in admin re-entered the current password is a
// one-time, session-bound grant (see issueGithubRebindGrant): every change to
// the GitHub login credential — first bind, replace, or unbind — requires
// it, so an unbind cannot be used to skip the password step on a re-bind.

// The login page shows its GitHub button only when signing in could actually
// succeed: OAuth configured AND an account bound in settings. The settings
// panel keeps using the plain configured flag (see systemInfo in api.ts), so
// a fresh deployment can still create the first binding.
export async function githubLoginEnabled(env: Env): Promise<boolean> {
  if (!githubSettings(env)) return false;
  const bound = (await readSchemaMeta(env.DB, GITHUB_ID_KEY))?.trim() ?? "";
  return bound.length > 0;
}

export async function githubConfig(env: Env): Promise<Response> {
  return json({ ok: true, github_enabled: await githubLoginEnabled(env) });
}

export async function githubStart(request: Request, env: Env): Promise<Response> {
  const settings = githubSettings(env);
  if (!settings) return json({ ok: false, error: "GitHub 登录未启用" }, 404);
  const intent = readIntent(new URL(request.url).searchParams.get("intent"));
  if (!intent) return json({ ok: false, error: "intent 无效" }, 400);
  let sessionId: string | null = null;
  let authorized = false;
  if (intent === "bind") {
    const user = await requireUser(request, env);
    if (user instanceof Response) return user;
    // B10: first bind and re-bind both require the one-time grant from a
    // recent password confirmation; consuming it here ties the grant to the
    // OAuth state created below, so it cannot be spent twice or by another
    // session.
    if (!(await consumeGithubRebindGrant(env.DB, user.session_id, Date.now()))) {
      return json({ ok: false, error: "请先确认当前密码" }, 403);
    }
    sessionId = user.session_id;
    authorized = true;
  }
  const state = newOauthState();
  // B06: record the state server-side before it ever leaves in a cookie;
  // the callback consumes it exactly once before any outbound request.
  await recordGithubOauthState(env.DB, state, { intent, sessionId, authorized }, Date.now());
  const secure = requestIsSecure(request);
  const authorize = new URL("https://github.com/login/oauth/authorize");
  authorize.searchParams.set("client_id", settings.clientId);
  authorize.searchParams.set("redirect_uri", callbackUrl(request));
  authorize.searchParams.set("scope", "read:user");
  authorize.searchParams.set("state", state);
  return redirect(authorize.toString(), [
    githubOAuthCookie(GH_STATE_COOKIE, state, secure),
    githubOAuthCookie(GH_INTENT_COOKIE, intent, secure),
  ]);
}

export async function githubCallback(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const secure = requestIsSecure(request);
  const clears = clearGithubOAuthCookies(secure);
  // B06: budget the callback source (and the route as a whole) before any
  // state validation or outbound request, so unauthenticated callers cannot
  // drive token-exchange traffic at the fixed GitHub endpoints.
  const now = Date.now();
  const source = clientAddress(request);
  if (source) {
    const sourceHits = await consumeRateLimitWindow(env.DB, `github:callback:ip:${source}`, now, GH_CALLBACK_WINDOW_MS);
    if (sourceHits > GH_CALLBACK_SOURCE_LIMIT) return githubCallbackBudgetExceeded(now);
  }
  const routeHits = await consumeRateLimitWindow(env.DB, "github:callback", now, GH_CALLBACK_WINDOW_MS);
  if (routeHits > GH_CALLBACK_ROUTE_LIMIT) return githubCallbackBudgetExceeded(now);

  const provided = url.searchParams.get("state") ?? "";
  const saved = readCookie(request.headers.get("cookie"), GH_STATE_COOKIE) ?? "";
  if (!provided || !saved || provided.length > 256 || !(await secretsEqual(provided, saved))) {
    return redirect(LOGIN_STATE, clears);
  }
  // B06: consume the server-side one-time state before any outbound request;
  // a replayed or never-issued state fails closed here.
  const pending = await consumeGithubOauthState(env.DB, provided, now);
  if (!pending) return redirect(LOGIN_STATE, clears);
  const settings = githubSettings(env);
  if (!settings) return redirect(LOGIN_EXCHANGE, clears);
  const intent = readIntent(readCookie(request.headers.get("cookie"), GH_INTENT_COOKIE));
  if (!intent || intent !== pending.intent) return redirect(LOGIN_STATE, clears);
  const code = url.searchParams.get("code") ?? "";
  if (!code || code.length > 512) return redirect(LOGIN_EXCHANGE, clears);

  // B06: both GitHub requests share one deadline for the whole exchange.
  const signal = AbortSignal.timeout(GH_CALLBACK_TIMEOUT_MS);
  const identity = await fetchGithubIdentity(
    {
      clientId: settings.clientId,
      clientSecret: settings.clientSecret,
      code,
      redirectUri: callbackUrl(request),
    },
    signal,
  );
  if (!identity) return redirect(LOGIN_EXCHANGE, clears);
  if (intent === "bind") return finishBind(request, env, identity, pending, clears);
  return finishLogin(request, env, identity, clears);
}

function githubCallbackBudgetExceeded(now: number): Response {
  return json({ ok: false, error: "请求过于频繁，请稍后再试" }, 429, {
    "retry-after": String(rateLimitRetryAfterSeconds(now, GH_CALLBACK_WINDOW_MS)),
  });
}

// Re-entering the current password issues a one-time grant bound to the current
// session. The settings client calls this before a bind may change the
// stored GitHub id; the grant is consumed when the OAuth flow starts, so the
// authorization is tied to that session and that state. Unbind verifies the
// password directly with the same check.
export async function githubRebindConfirm(request: Request, env: Env): Promise<Response> {
  const user = await requireSensitiveUser(request, env);
  if (user instanceof Response) return user;
  const body = await readJsonBody(request, 8 * 1024, true);
  if (!body.ok) return body.response;
  const password = readCurrentPassword(body.value);
  if (typeof password !== "string") return json({ ok: false, error: password.error }, 400);
  const check = await confirmCurrentPassword(env, user.id, password);
  if (check !== "ok") return passwordCheckResponse(check);
  await issueGithubRebindGrant(env.DB, user.session_id, Date.now());
  logInfo({ message: "github_rebind_confirmed", user_id: user.id });
  return json({ ok: true });
}

// B10: removing the GitHub login credential is a credential change too, so it
// requires the current password — unbinding must not become a way to re-bind
// a new identity without re-authentication.
export async function githubUnbind(request: Request, env: Env): Promise<Response> {
  const user = await requireSensitiveUser(request, env);
  if (user instanceof Response) return user;
  const body = await readJsonBody(request, 8 * 1024, true);
  if (!body.ok) return body.response;
  const password = readCurrentPassword(body.value);
  if (typeof password !== "string") return json({ ok: false, error: password.error }, 400);
  const check = await confirmCurrentPassword(env, user.id, password);
  if (check !== "ok") return passwordCheckResponse(check);
  await deleteSchemaMeta(env.DB, GITHUB_ID_KEY);
  await deleteSchemaMeta(env.DB, GITHUB_LOGIN_KEY);
  await deleteSchemaMeta(env.DB, GITHUB_AVATAR_URL_KEY);
  logInfo({ message: "github_unbound", user_id: user.id });
  return json({ ok: true });
}

export async function uploadAvatar(request: Request, env: Env): Promise<Response> {
  const user = await requireSensitiveUser(request, env);
  if (user instanceof Response) return user;
  const parsed = await readAvatarBody(request);
  if (!parsed.ok) return parsed.response;
  await writeSchemaMeta(env.DB, AVATAR_DATA_KEY, parsed.image);
  logInfo({ message: "avatar_updated", user_id: user.id });
  return json({ ok: true });
}

export async function deleteAvatar(request: Request, env: Env): Promise<Response> {
  const user = await requireSensitiveUser(request, env);
  if (user instanceof Response) return user;
  await deleteSchemaMeta(env.DB, AVATAR_DATA_KEY);
  logInfo({ message: "avatar_cleared", user_id: user.id });
  return json({ ok: true });
}

export async function authMeExtras(db: D1Database): Promise<{
  github: { login: string; avatar_url: string } | null;
  avatar_data: string | null;
}> {
  const id = await readSchemaMeta(db, GITHUB_ID_KEY);
  const avatar = await readSchemaMeta(db, AVATAR_DATA_KEY);
  if (!id) return { github: null, avatar_data: avatar };
  return {
    github: {
      login: (await readSchemaMeta(db, GITHUB_LOGIN_KEY)) ?? "",
      avatar_url: (await readSchemaMeta(db, GITHUB_AVATAR_URL_KEY)) ?? "",
    },
    avatar_data: avatar,
  };
}

// GitHub redirects the browser here with Sec-Fetch-Site: cross-site. The OAuth
// state cookie is the CSRF check; requireUser would reject that navigation.
async function finishBind(
  request: Request,
  env: Env,
  identity: GithubIdentity,
  pending: GithubOauthPending,
  clears: string[],
): Promise<Response> {
  const user = await findRequestSession(request, env);
  if (!user) return redirect(USERS_ERROR, clears);
  // B10: every bind — first bind or replacing an existing id — must carry the
  // one-time grant that the password confirmation issued to this exact
  // session and which was bound to this exact OAuth state at start. After an
  // unbind the grant is gone, so the same session cannot bind a new identity
  // without the password again.
  if (!pending.authorized || !pending.sessionId || pending.sessionId !== user.session_id) {
    return redirect(USERS_ERROR, clears);
  }
  await syncGithubBinding(env.DB, identity);
  logInfo({ message: "github_bound", user_id: user.id });
  return redirect(USERS_BOUND, clears);
}

// A successful GitHub callback is already a second factor, so this path issues
// the session cookie directly and never opens a TOTP ticket. The bound numeric
// id is the only allow-list; an empty users table is refused, not bootstrapped.
async function finishLogin(
  request: Request,
  env: Env,
  identity: GithubIdentity,
  clears: string[],
): Promise<Response> {
  const decision = decideGithubAccess(
    { login: identity.login, id: identity.id },
    { boundId: await readSchemaMeta(env.DB, GITHUB_ID_KEY) },
  );
  if (!decision.ok) {
    logInfo({ message: "github_login_denied", login: identity.login });
    return redirect(LOGIN_FORBIDDEN, clears);
  }

  const user = pickDesignatedUser(await listUserRecords(env.DB));
  if (!user || user.role !== "admin" || user.disabled_at != null) {
    return redirect(LOGIN_FORBIDDEN, clears);
  }

  await syncGithubDisplay(env.DB, identity);
  await mergeIntoAdmin(env.DB, user);
  const sessionCookie = await issueSessionCookie(request, env, user);
  logInfo({ message: "github_login", user_id: user.id, login: identity.login });
  return redirect("/", [...clears, sessionCookie]);
}

async function syncGithubBinding(db: D1Database, identity: GithubIdentity): Promise<void> {
  await writeSchemaMeta(db, GITHUB_ID_KEY, identity.id);
  await syncGithubDisplay(db, identity);
}

// Sign-in refreshes the display name and avatar only. The bound id changes
// solely through finishBind, so a login cannot take the binding over.
async function syncGithubDisplay(db: D1Database, identity: GithubIdentity): Promise<void> {
  await writeSchemaMeta(db, GITHUB_LOGIN_KEY, identity.login);
  await writeSchemaMeta(db, GITHUB_AVATAR_URL_KEY, identity.avatarUrl);
}

async function confirmCurrentPassword(
  env: Env,
  userId: string,
  password: string,
): Promise<"ok" | "bad" | "limited" | "missing"> {
  const now = Date.now();
  if (await accountPasswordLimited(env.DB, userId, now)) return "limited";
  const record = await findUserRecordById(env.DB, userId);
  if (!record) return "missing";
  if (!(await verifyPassword(password, record.password_hash))) {
    await recordAccountPasswordFailure(env.DB, userId, now);
    return "bad";
  }
  await clearAccountPasswordFailures(env.DB, userId, now);
  return "ok";
}

function passwordCheckResponse(status: "bad" | "limited" | "missing"): Response {
  if (status === "limited") {
    return json({ ok: false, error: "尝试过多，请稍后再试" }, 429, {
      "retry-after": String(loginRetryAfterSeconds(Date.now())),
    });
  }
  if (status === "missing") return json({ ok: false, error: "未登录" }, 401);
  return json({ ok: false, error: "当前密码不正确" }, 401);
}

function readCurrentPassword(value: Record<string, unknown>): string | { error: string } {
  if (typeof value.current_password !== "string" || value.current_password.length === 0) {
    return { error: "请填写当前密码" };
  }
  if (value.current_password.length > 256) return { error: "当前密码需要 1 到 256 个字符" };
  return value.current_password;
}



async function readAvatarBody(
  request: Request,
): Promise<{ ok: true; image: string } | { ok: false; response: Response }> {
  const bytes = await readLimitedBytes(request, AVATAR_BODY_MAX);
  if (bytes === null) return { ok: false, response: json({ ok: false, error: "图片过大，请控制在 400KB 以内" }, 400) };
  if (bytes.byteLength === 0) return { ok: false, response: json({ ok: false, error: "请求体为空" }, 400) };
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    return { ok: false, response: json({ ok: false, error: "JSON 无法解析" }, 400) };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, response: json({ ok: false, error: "请求体无效" }, 400) };
  }
  const image = (value as Record<string, unknown>).image;
  if (typeof image !== "string" || image.length === 0) {
    return { ok: false, response: json({ ok: false, error: "请上传图片" }, 400) };
  }
  const parsed = parseAvatarDataUrl(image);
  if (!parsed.ok) return { ok: false, response: json({ ok: false, error: parsed.error }, 400) };
  return { ok: true, image: parsed.dataUrl };
}

function readIntent(value: string | null): "login" | "bind" | null {
  if (value === "login" || value === "bind") return value;
  return null;
}

function callbackUrl(request: Request): string {
  return `${new URL(request.url).origin}/api/v1/auth/github/callback`;
}

function redirect(location: string, cookies: string[]): Response {
  const headers = new Headers();
  headers.set("location", location);
  headers.set("cache-control", "no-store");
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(null, { status: 302, headers });
}
