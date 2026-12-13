import { bytesToHex } from "./auth";
import { cancelBody, readBodyCapped } from "./stream-read";

// Optional Worker secrets. Missing either disables GitHub login entirely.
// Who may sign in is the numeric GitHub id bound in settings, not a username.
declare global {
  interface Env {
    GH_CLIENT_ID?: string;
    GH_CLIENT_SECRET?: string;
  }
}

export const GH_STATE_COOKIE = "gh_oauth_state";
export const GH_INTENT_COOKIE = "gh_oauth_intent";
export const GH_COOKIE_PATH = "/api/v1/auth/github";
export const GH_COOKIE_TTL_SECONDS = 600;

export type GithubSettings = { clientId: string; clientSecret: string };

export function githubSettings(env: Env): GithubSettings | null {
  const clientId = env.GH_CLIENT_ID?.trim() ?? "";
  const clientSecret = env.GH_CLIENT_SECRET?.trim() ?? "";
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

export type GithubAccess = { ok: true; reason: "bound_id" } | { ok: false; reason: "not_authorized" };

// Login allow-list. Only the numeric id stored by the settings bind is accepted.
// The GitHub login name is display-only and never grants access.
export function decideGithubAccess(
  github: { login: string; id: string },
  policy: { boundId: string | null },
): GithubAccess {
  const bound = policy.boundId?.trim() ?? "";
  const id = github.id.trim();
  if (bound.length > 0 && id === bound) return { ok: true, reason: "bound_id" };
  return { ok: false, reason: "not_authorized" };
}

export function newOauthState(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

// B06/B10: the OAuth state is not just a cookie pair — every started flow is
// recorded server-side as a one-time, expiring row in schema_meta, and a
// bind additionally requires a one-time rebind grant issued after the admin
// re-confirmed the local password. Both are consumed atomically so a replayed
// or racing callback can never spend them twice.
export const GH_OAUTH_PENDING_PREFIX = "gh_oauth_pending:";
export const GH_OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
export const GH_REBIND_GRANT_PREFIX = "github_rebind_grant:";
export const GH_REBIND_GRANT_TTL_MS = 10 * 60 * 1000;
// B06: outbound discipline for the two fixed GitHub calls — one shared
// deadline for the whole callback, plus a hard byte cap on each response.
export const GH_CALLBACK_TIMEOUT_MS = 10_000;
export const GH_RESPONSE_MAX_BYTES = 64 * 1024;
// B06: per-source and per-route budgets for the callback, consumed before
// any state validation or outbound request.
export const GH_CALLBACK_SOURCE_LIMIT = 10;
export const GH_CALLBACK_ROUTE_LIMIT = 60;
export const GH_CALLBACK_WINDOW_MS = 60_000;

export type GithubOauthPending = {
  intent: "login" | "bind";
  sessionId: string | null;
  authorized: boolean;
};

export async function recordGithubOauthState(
  db: D1Database,
  state: string,
  pending: GithubOauthPending,
  now: number,
): Promise<void> {
  await db
    .prepare("INSERT INTO schema_meta (key, value) VALUES (?, ?)")
    .bind(GH_OAUTH_PENDING_PREFIX + state, JSON.stringify({ ...pending, exp: now + GH_OAUTH_STATE_TTL_MS }))
    .run();
  await clearExpiredGithubOauthStates(db, now);
}

// Expired pending states are inert once consumed-check rejects them, but rows
// should not accumulate: sweep them on every new start.
async function clearExpiredGithubOauthStates(db: D1Database, now: number): Promise<void> {
  await db
    .prepare(
      `DELETE FROM schema_meta
       WHERE key LIKE ? ESCAPE '\\' AND CAST(json_extract(value, '$.exp') AS INTEGER) <= ?`,
    )
    .bind(GH_OAUTH_PENDING_PREFIX.replace(/_/g, "\\_") + "%", now)
    .run();
}

// Atomically consumes the pending state: the conditional DELETE succeeds for
// exactly one caller, so a replayed state finds no row and fails closed.
export async function consumeGithubOauthState(
  db: D1Database,
  state: string,
  now: number,
): Promise<GithubOauthPending | null> {
  const key = GH_OAUTH_PENDING_PREFIX + state;
  const row = await db.prepare("SELECT value FROM schema_meta WHERE key = ?").bind(key).first<{ value: string }>();
  if (!row) return null;
  const removed = await db
    .prepare("DELETE FROM schema_meta WHERE key = ? AND value = ?")
    .bind(key, row.value)
    .run();
  if ((removed.meta?.changes ?? 0) !== 1) return null;
  let parsed: { exp?: unknown; intent?: unknown; sessionId?: unknown; authorized?: unknown };
  try {
    parsed = JSON.parse(row.value) as typeof parsed;
  } catch {
    return null;
  }
  if (typeof parsed.exp !== "number" || parsed.exp <= now) return null;
  if (parsed.intent !== "login" && parsed.intent !== "bind") return null;
  return {
    intent: parsed.intent,
    sessionId: typeof parsed.sessionId === "string" && parsed.sessionId ? parsed.sessionId : null,
    authorized: parsed.authorized === true,
  };
}

// B10: a password confirmation issues a short-lived grant bound to the current
// session. Binding (first bind or replacing the bound id) consumes it
// exactly once, so an unbind-then-rebind in the same session cannot skip the
// password step.
export async function issueGithubRebindGrant(db: D1Database, sessionId: string, now: number): Promise<void> {
  await db
    .prepare("INSERT INTO schema_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(GH_REBIND_GRANT_PREFIX + sessionId, String(now + GH_REBIND_GRANT_TTL_MS))
    .run();
}

export async function consumeGithubRebindGrant(db: D1Database, sessionId: string, now: number): Promise<boolean> {
  const key = GH_REBIND_GRANT_PREFIX + sessionId;
  const row = await db.prepare("SELECT value FROM schema_meta WHERE key = ?").bind(key).first<{ value: string }>();
  if (!row) return false;
  const removed = await db
    .prepare("DELETE FROM schema_meta WHERE key = ? AND value = ?")
    .bind(key, row.value)
    .run();
  if ((removed.meta?.changes ?? 0) !== 1) return false;
  const until = Number(row.value);
  return Number.isFinite(until) && until > now;
}

export function githubOAuthCookie(name: string, value: string, secure: boolean, maxAge = GH_COOKIE_TTL_SECONDS): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "HttpOnly",
    `Path=${GH_COOKIE_PATH}`,
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function clearGithubOAuthCookies(secure: boolean): string[] {
  return [
    githubOAuthCookie(GH_STATE_COOKIE, "", secure, 0),
    githubOAuthCookie(GH_INTENT_COOKIE, "", secure, 0),
  ];
}

export type GithubIdentity = {
  id: string;
  login: string;
  avatarUrl: string;
  name: string | null;
};

// Code exchange plus the user profile. Both requests share the caller's
// signal (one deadline for the whole callback) and every response body is
// read through the byte-capped reader; bodies of failed responses are
// cancelled immediately. Redirects stay manual. Returns null on any failure
// so the callback can redirect instead of surfacing a 500. Tests replace
// global fetch.
export async function fetchGithubIdentity(
  input: {
    clientId: string;
    clientSecret: string;
    code: string;
    redirectUri: string;
  },
  signal?: AbortSignal,
): Promise<GithubIdentity | null> {
  try {
    const tokenResponse = await globalThis.fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      redirect: "manual",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": "SMSinBox",
      },
      body: new URLSearchParams({
        client_id: input.clientId,
        client_secret: input.clientSecret,
        code: input.code,
        redirect_uri: input.redirectUri,
      }),
      signal,
    });
    if (!isHttpOk(tokenResponse)) {
      await cancelBody(tokenResponse);
      return null;
    }
    const tokenBody = await readJson(tokenResponse, signal);
    const accessToken = readAccessToken(tokenBody);
    if (!accessToken) return null;

    const userResponse = await globalThis.fetch("https://api.github.com/user", {
      method: "GET",
      redirect: "manual",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${accessToken}`,
        "user-agent": "SMSinBox",
      },
      signal,
    });
    if (!isHttpOk(userResponse)) {
      await cancelBody(userResponse);
      return null;
    }
    return readIdentity(await readJson(userResponse, signal));
  } catch {
    return null;
  }
}

function isHttpOk(response: Response): boolean {
  return response.status >= 200 && response.status < 300;
}

// B06: never buffer a GitHub response in full; a truncated or oversized body
// is a failed exchange, and the capped reader already cancelled the stream.
async function readJson(response: Response, signal?: AbortSignal): Promise<unknown> {
  const body = await readBodyCapped(response, GH_RESPONSE_MAX_BYTES, signal);
  if (body.truncated || !body.text) return null;
  try {
    return JSON.parse(body.text) as unknown;
  } catch {
    return null;
  }
}

function readAccessToken(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const token = value.access_token;
  if (typeof token !== "string" || token.length < 8 || token.length > 2048 || /\s/.test(token)) return null;
  return token;
}

function readIdentity(value: unknown): GithubIdentity | null {
  if (!isRecord(value)) return null;
  const id = readGithubId(value.id);
  if (!id || typeof value.login !== "string") return null;
  const login = value.login.trim();
  if (login.length < 1 || login.length > 39 || /[\u0000-\u001f\s]/.test(login)) return null;
  let avatarUrl = "";
  if (typeof value.avatar_url === "string" && value.avatar_url.length <= 2048 && /^https:\/\/\S+$/.test(value.avatar_url)) {
    avatarUrl = value.avatar_url;
  }
  const name = typeof value.name === "string" && value.name.length <= 128 ? value.name : null;
  return { id, login, avatarUrl, name };
}

function readGithubId(value: unknown): string | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^[1-9][0-9]{0,18}$/.test(value)) return value;
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
