import { sha256Hex } from "./auth";
import { readInboxSourcePrefJson, type InboxSourcePref } from "./inbox-sources";
import { decryptString, ENCRYPTED_PREFIX, revealCode, revealRaw, revealText, type ContentKey } from "./crypto";
import { logInfo } from "./log";
import { readRawMeta } from "./parse";
import { messageMatchesQuery } from "./search";
import type {
  ApiTokenRecord,
  CodeSource,
  DeviceRecord,
  DeviceGroupView,
  DeviceView,
  ListedSession,
  MessageRecord,
  MessageView,
  NotifyChannelRow,
  PushState,
  SessionUser,
  TotpTicketRecord,
  TotpUserRecord,
  UserRecord,
} from "./types";

export const RATE_LIMIT_PER_MINUTE = 60;
export const MAX_DEVICES = 50;
export const ENCRYPTED_SEARCH_LIMIT = 500;
/** Minimum interval between last_used_at writes for an external API token. */
export const API_TOKEN_LAST_USED_UPDATE_INTERVAL_MS = 60_000;

const MESSAGE_COLUMNS = `m.id, m.device_id, d.name AS device_name, m.from_number, m.to_number,
              m.content, m.code, m.code_source, m.raw_payload, m.received_at, m.created_at, m.encrypted,
              m.translated_content, m.source_lang, m.source_type, m.source_ref, m.source_external_id,
              m.gv_filter_state, m.gv_filter_reason, m.gv_source_state`;

/**
 * Receive-first display filter (Google Voice): a message the admin's rules
 * hid (gv_filter_state = 'hidden') stays out of the inbox, the unified
 * inbox, search, SSE and the OTP endpoints. 'released' and NULL both show.
 * Device-sourced messages have NULL state and always pass.
 */
export const GV_NOT_HIDDEN_SQL = "(m.gv_filter_state IS NULL OR m.gv_filter_state <> 'hidden')";

export function retentionDays(value: string | undefined): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 3650) return 90;
  return parsed;
}

export function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && error.message.includes("UNIQUE constraint failed");
}

export async function findUserRecordById(db: D1Database, userId: string): Promise<UserRecord | null> {
  return db
    .prepare(
      "SELECT id, username, password_hash, role, disabled_at, created_at FROM users WHERE id = ?",
    )
    .bind(userId)
    .first<UserRecord>();
}

// Login resolves the single administrator from this list. The password hash is
// needed because there is no username to look up any more.
export async function listUserRecords(db: D1Database): Promise<UserRecord[]> {
  const result = await db
    .prepare(
      "SELECT id, username, password_hash, role, disabled_at, created_at FROM users ORDER BY created_at ASC",
    )
    .all<UserRecord>();
  return result.results;
}

export async function updatePasswordHash(db: D1Database, userId: string, passwordHash: string): Promise<void> {
  await db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").bind(passwordHash, userId).run();
}

export const SINGLE_USER_MERGED_KEY = "single_user_merged_at";
export const PROFILE_USERNAME_KEY = "profile_username";
export const GITHUB_ID_KEY = "github_id";
export const GITHUB_LOGIN_KEY = "github_login";
export const GITHUB_AVATAR_URL_KEY = "github_avatar_url";
export const AVATAR_DATA_KEY = "avatar_data";
// "1" means message content must be encrypted. Once set it is never cleared by
// message cleanup, device deletion, or preference writes.
export const CONTENT_ENCRYPTION_REQUIRED_KEY = "content_encryption_required";
export const DEDUP_STATE_KEY = "message_dedup_keys";

// The one admin may set a display-only username (a nickname). It lives in
// schema_meta, never on the users row: the login stays password-only and the
// stored login username is not a profile field.
export async function getProfileUsername(db: D1Database): Promise<string> {
  try {
    const row = await db
      .prepare("SELECT value FROM schema_meta WHERE key = ?")
      .bind(PROFILE_USERNAME_KEY)
      .first<{ value: string }>();
    return row?.value ?? "";
  } catch (error) {
    if (isMissingSchemaMeta(error)) return "";
    throw error;
  }
}

export async function setProfileUsername(db: D1Database, username: string): Promise<void> {
  if (username.length === 0) {
    await deleteSchemaMeta(db, PROFILE_USERNAME_KEY);
    return;
  }
  await writeSchemaMeta(db, PROFILE_USERNAME_KEY, username);
}

export async function readSchemaMeta(db: D1Database, key: string): Promise<string | null> {
  try {
    const row = await db
      .prepare("SELECT value FROM schema_meta WHERE key = ?")
      .bind(key)
      .first<{ value: string }>();
    if (!row || row.value.length === 0) return null;
    return row.value;
  } catch (error) {
    if (isMissingSchemaMeta(error)) return null;
    throw error;
  }
}

export async function writeSchemaMeta(db: D1Database, key: string, value: string): Promise<void> {
  await db
    .prepare(
      "INSERT INTO schema_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .bind(key, value)
    .run();
}

const NOTIFY_OUTBOX_RECOVERY_KEY = "notify_outbox_recovery";

export async function readNotifyOutboxRecovery(db: D1Database): Promise<boolean> {
  return (await readSchemaMeta(db, NOTIFY_OUTBOX_RECOVERY_KEY)) === "1";
}

export async function setNotifyOutboxRecovery(db: D1Database, enabled: boolean): Promise<void> {
  await writeSchemaMeta(db, NOTIFY_OUTBOX_RECOVERY_KEY, enabled ? "1" : "0");
}

export async function deleteSchemaMeta(db: D1Database, key: string): Promise<void> {
  await db.prepare("DELETE FROM schema_meta WHERE key = ?").bind(key).run();
}

// Strict read: a missing schema_meta table throws instead of silently reading
// as "not required", so a broken deployment refuses SMS rather than downgrading
// to plaintext.
export async function readContentEncryptionRequired(db: D1Database): Promise<boolean> {
  const row = await db
    .prepare("SELECT value FROM schema_meta WHERE key = ?")
    .bind(CONTENT_ENCRYPTION_REQUIRED_KEY)
    .first<{ value: string }>();
  return row?.value === "1";
}

export type SingleUserMergeResult = "merged" | "already" | "skipped" | "aborted";

function isMissingSchemaMeta(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such table:?\s*schema_meta/i.test(message);
}

// Move other people's devices and notify channels onto the configured admin,
// then drop their sessions and user rows. Never call deleteUserCascade: that
// path deletes messages. Tokens and push hashes are left unchanged.
export async function mergeIntoAdmin(
  db: D1Database,
  target: { id: string; role: string },
): Promise<SingleUserMergeResult> {
  if (target.role !== "admin" || target.id.length === 0) return "aborted";
  let marker: { value: string } | null;
  try {
    marker = await db
      .prepare("SELECT value FROM schema_meta WHERE key = ?")
      .bind(SINGLE_USER_MERGED_KEY)
      .first<{ value: string }>();
  } catch (error) {
    if (isMissingSchemaMeta(error)) return "skipped";
    throw error;
  }
  if (marker?.value) return "already";
  try {
    await db.batch([
      db.prepare("UPDATE devices SET user_id = ? WHERE user_id <> ?").bind(target.id, target.id),
      db.prepare("UPDATE notify_channels SET user_id = ? WHERE user_id <> ?").bind(target.id, target.id),
      db.prepare("DELETE FROM sessions WHERE user_id <> ?").bind(target.id),
      db.prepare("DELETE FROM users WHERE id <> ?").bind(target.id),
      db.prepare("INSERT INTO schema_meta (key, value) VALUES (?, ?)").bind(SINGLE_USER_MERGED_KEY, String(Date.now())),
    ]);
  } catch (error) {
    if (isMissingSchemaMeta(error)) return "skipped";
    if (isUniqueViolation(error)) return "already";
    throw error;
  }
  logInfo({ message: "single_user_merged", user_id: target.id });
  return "merged";
}

export async function deleteUserSessions(db: D1Database, userId: string): Promise<void> {
  await db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(userId).run();
}

// Removes this user's messages and devices. The single-user merge must not call it.
export async function deleteUserCascade(db: D1Database, userId: string): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM rate_limits WHERE token_hash IN (SELECT token_hash FROM devices WHERE user_id = ?)").bind(userId),
    db.prepare(
      "DELETE FROM rate_limits WHERE token_hash IN (SELECT push_token_hash FROM devices WHERE user_id = ? AND push_token_hash IS NOT NULL)",
    ).bind(userId),
    db.prepare("DELETE FROM messages WHERE device_id IN (SELECT id FROM devices WHERE user_id = ?)").bind(userId),
    db.prepare("DELETE FROM devices WHERE user_id = ?").bind(userId),
    db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(userId),
    db.prepare("DELETE FROM notify_channels WHERE user_id = ?").bind(userId),
    db.prepare("DELETE FROM users WHERE id = ?").bind(userId),
  ]);
}

export async function createSession(
  db: D1Database,
  session: {
    id: string;
    userId: string;
    expiresAt: number;
    createdAt: number;
    userAgent?: string | null;
    ip?: string | null;
  },
): Promise<void> {
  await db
    .prepare("INSERT INTO sessions (id, user_id, expires_at, created_at, user_agent, ip) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(session.id, session.userId, session.expiresAt, session.createdAt, session.userAgent ?? null, session.ip ?? null)
    .run();
}

export async function findSessionUser(db: D1Database, sessionHash: string): Promise<SessionUser | null> {
  return db
    .prepare(
      `SELECT u.id AS id, u.username AS username, u.role AS role, u.disabled_at AS disabled_at,
              u.totp_enabled_at AS totp_enabled_at, u.translate_enabled AS translate_enabled,
              u.locale AS locale,
              s.expires_at AS expires_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.id = ?`,
    )
    .bind(sessionHash)
    .first<SessionUser>();
}

export async function deleteSession(db: D1Database, sessionHash: string): Promise<void> {
  await db.prepare("DELETE FROM sessions WHERE id = ?").bind(sessionHash).run();
}

export async function listUserSessions(db: D1Database, userId: string, now: number): Promise<ListedSession[]> {
  const result = await db
    .prepare(
      `SELECT id, created_at, expires_at, user_agent, ip
       FROM sessions
       WHERE user_id = ? AND expires_at > ?
       ORDER BY created_at DESC, id ASC`,
    )
    .bind(userId, now)
    .all<ListedSession>();
  return result.results;
}

export async function deleteUserSessionById(db: D1Database, userId: string, sessionId: string): Promise<boolean> {
  const result = await db
    .prepare("DELETE FROM sessions WHERE user_id = ? AND id = ?")
    .bind(userId, sessionId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function deleteOtherUserSessions(db: D1Database, userId: string, keepSessionId: string): Promise<void> {
  await db.prepare("DELETE FROM sessions WHERE user_id = ? AND id <> ?").bind(userId, keepSessionId).run();
}

// Same statement as deleteOtherUserSessions. TOTP disable keeps the session
// that just proved the second factor and drops every other one.
export async function deleteUserSessionsExcept(db: D1Database, userId: string, keepHash: string): Promise<void> {
  await deleteOtherUserSessions(db, userId, keepHash);
}

export async function findTotpUser(db: D1Database, userId: string): Promise<TotpUserRecord | null> {
  return db
    .prepare(
      `SELECT id, username, role, disabled_at, password_hash,
              totp_secret, totp_pending_secret, totp_pending_created_at, totp_enabled_at, totp_last_counter
       FROM users WHERE id = ?`,
    )
    .bind(userId)
    .first<TotpUserRecord>();
}

export async function setTotpPending(
  db: D1Database,
  userId: string,
  sealedSecret: string,
  createdAt: number,
): Promise<void> {
  await db
    .prepare("UPDATE users SET totp_pending_secret = ?, totp_pending_created_at = ? WHERE id = ?")
    .bind(sealedSecret, createdAt, userId)
    .run();
}

// Promotes the pending secret. The enrollment code is deliberately not stored
// as totp_last_counter: the operator may log in again inside the same 30s step.
export async function enableTotp(db: D1Database, userId: string, enabledAt: number): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE users
       SET totp_secret = totp_pending_secret,
           totp_enabled_at = ?,
           totp_last_counter = NULL,
           totp_pending_secret = NULL,
           totp_pending_created_at = NULL
       WHERE id = ? AND totp_pending_secret IS NOT NULL`,
    )
    .bind(enabledAt, userId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function clearTotp(db: D1Database, userId: string): Promise<void> {
  await db.batch([
    db
      .prepare(
        `UPDATE users
         SET totp_secret = NULL, totp_pending_secret = NULL, totp_pending_created_at = NULL,
             totp_enabled_at = NULL, totp_last_counter = NULL
         WHERE id = ?`,
      )
      .bind(userId),
    db.prepare("DELETE FROM totp_recovery_codes WHERE user_id = ?").bind(userId),
    db.prepare("DELETE FROM totp_tickets WHERE user_id = ?").bind(userId),
  ]);
}

// Rejects a code that maps to an already accepted (or older) step.
export async function advanceTotpCounter(db: D1Database, userId: string, counter: number): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE users SET totp_last_counter = ?
       WHERE id = ? AND (totp_last_counter IS NULL OR totp_last_counter < ?)`,
    )
    .bind(counter, userId, counter)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function replaceRecoveryCodes(
  db: D1Database,
  userId: string,
  hashes: string[],
  createdAt: number,
): Promise<void> {
  const statements = [db.prepare("DELETE FROM totp_recovery_codes WHERE user_id = ?").bind(userId)];
  for (const hash of hashes) {
    statements.push(
      db
        .prepare(
          `INSERT INTO totp_recovery_codes (id, user_id, code_hash, created_at, used_at)
           VALUES (?, ?, ?, ?, NULL)`,
        )
        .bind(crypto.randomUUID(), userId, hash, createdAt),
    );
  }
  await db.batch(statements);
}

export async function consumeRecoveryCode(
  db: D1Database,
  userId: string,
  codeHash: string,
  usedAt: number,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE totp_recovery_codes SET used_at = ?
       WHERE user_id = ? AND code_hash = ? AND used_at IS NULL`,
    )
    .bind(usedAt, userId, codeHash)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function countRecoveryCodes(db: D1Database, userId: string): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS total FROM totp_recovery_codes WHERE user_id = ? AND used_at IS NULL")
    .bind(userId)
    .first<{ total: number }>();
  return row?.total ?? 0;
}

export async function createTotpTicket(
  db: D1Database,
  ticket: { id: string; userId: string; expiresAt: number; createdAt: number },
): Promise<void> {
  await db
    .prepare(
      "INSERT INTO totp_tickets (id, user_id, expires_at, attempts, created_at) VALUES (?, ?, ?, 0, ?)",
    )
    .bind(ticket.id, ticket.userId, ticket.expiresAt, ticket.createdAt)
    .run();
}

export async function findTotpTicket(db: D1Database, ticketHash: string): Promise<TotpTicketRecord | null> {
  return db
    .prepare(
      `SELECT t.id AS id, t.user_id AS user_id, t.expires_at AS expires_at, t.attempts AS attempts,
              t.created_at AS created_at, u.username AS username, u.role AS role,
              u.disabled_at AS disabled_at, u.totp_secret AS totp_secret,
              u.totp_enabled_at AS totp_enabled_at, u.totp_last_counter AS totp_last_counter
       FROM totp_tickets t
       JOIN users u ON u.id = t.user_id
       WHERE t.id = ?`,
    )
    .bind(ticketHash)
    .first<TotpTicketRecord>();
}

export async function recordTotpAttempt(db: D1Database, ticketHash: string): Promise<number> {
  const row = await db
    .prepare("UPDATE totp_tickets SET attempts = attempts + 1 WHERE id = ? RETURNING attempts")
    .bind(ticketHash)
    .first<{ attempts: number }>();
  return row?.attempts ?? 1;
}

export async function deleteTotpTicket(db: D1Database, ticketHash: string): Promise<void> {
  await db.prepare("DELETE FROM totp_tickets WHERE id = ?").bind(ticketHash).run();
}

export async function deleteUserTotpTickets(db: D1Database, userId: string): Promise<void> {
  await db.prepare("DELETE FROM totp_tickets WHERE user_id = ?").bind(userId).run();
}

export function pushState(hash: string | null | undefined, revokedAt: number | null | undefined): PushState {
  if (hash == null || hash === "") return "none";
  if (revokedAt != null) return "revoked";
  return "active";
}

export async function findDeviceByTokenHash(db: D1Database, tokenHash: string): Promise<DeviceRecord | null> {
  return db
    .prepare(
      `SELECT id, user_id, name, platform, token_hash, token_version, last_seen_at, created_at
       FROM devices WHERE token_hash = ?`,
    )
    .bind(tokenHash)
    .first<DeviceRecord>();
}

export async function findDeviceById(db: D1Database, deviceId: string): Promise<DeviceRecord | null> {
  return db
    .prepare(
      `SELECT id, user_id, name, platform, token_hash, token_version, last_seen_at, created_at,
              push_token_hash, push_revoked_at
       FROM devices WHERE id = ?`,
    )
    .bind(deviceId)
    .first<DeviceRecord>();
}

export async function findDeviceByPushTokenHash(db: D1Database, pushTokenHash: string): Promise<DeviceRecord | null> {
  return db
    .prepare(
      `SELECT id, user_id, name, platform, token_hash, token_version, last_seen_at, created_at,
              push_token_hash, push_revoked_at
       FROM devices WHERE push_token_hash = ?`,
    )
    .bind(pushTokenHash)
    .first<DeviceRecord>();
}

export async function touchDevice(db: D1Database, deviceId: string, seenAt: number): Promise<void> {
  await db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").bind(seenAt, deviceId).run();
}

export async function consumeRateLimit(db: D1Database, tokenHash: string, now: number): Promise<number> {
  return consumeRateLimitWindow(db, tokenHash, now, 60_000);
}

// Same table, but callers that need a long window (login failures, second
// factor guesses) pass it explicitly instead of resetting every minute.
export async function consumeRateLimitWindow(
  db: D1Database,
  tokenHash: string,
  now: number,
  windowMs: number,
): Promise<number> {
  const windowStart = rateLimitWindowStart(now, windowMs);
  const row = await db
    .prepare(
      `INSERT INTO rate_limits (token_hash, window_start, count)
       VALUES (?, ?, 1)
       ON CONFLICT(token_hash, window_start) DO UPDATE SET count = count + 1
       RETURNING count`,
    )
    .bind(tokenHash, windowStart)
    .first<{ count: number }>();
  return row?.count ?? 1;
}

// Login and current-password failures share rate_limits with ingest.
// Keys are `login:pair|account:` plus a SHA-256, so they cannot collide
// with a device token hash. The window is 15 minutes, not one minute.
export const LOGIN_FAILURE_LIMIT = 8;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;

// A07: bounded entry budgets for the login route, consumed atomically BEFORE
// the password derivation. The per-IP budget caps how much PBKDF2 work one
// source can buy in a window no matter how many usernames it sprays; the
// per-route budget is the backstop when no client IP is available. Both are
// soft (window-bounded) backoffs, not a global account lock: the per-pair
// budget below still governs the correct account, so a single admin can
// always sign in from a pair that has not exhausted its own budget.
export const LOGIN_ENTRY_IP_LIMIT = 60;
export const LOGIN_ENTRY_ROUTE_LIMIT = 240;

export function rateLimitWindowStart(now: number, windowMs: number): number {
  return Math.floor(now / windowMs) * windowMs;
}

export function rateLimitRetryAfterSeconds(now: number, windowMs: number): number {
  const end = rateLimitWindowStart(now, windowMs) + windowMs;
  return Math.max(1, Math.ceil((end - now) / 1000));
}

export function loginWindowStart(now: number): number {
  return rateLimitWindowStart(now, LOGIN_WINDOW_MS);
}

export function loginRetryAfterSeconds(now: number): number {
  return rateLimitRetryAfterSeconds(now, LOGIN_WINDOW_MS);
}

export async function loginRateKey(kind: "pair" | "account" | "ip" | "route", value: string): Promise<string> {
  return `login:${kind}:${await sha256Hex(value)}`;
}

// The login budget is keyed by the (username, client IP) pair, so failures
// against one pair never lock another pair out, and one source cannot spray
// guesses across usernames to reset the window. Without a client IP the
// budget degrades to the username alone.
export async function loginPairKey(username: string, ip: string | null): Promise<string> {
  const name = username.toLowerCase();
  return loginRateKey("pair", ip ? `${name}\n${ip}` : name);
}

export async function loginAttemptCount(db: D1Database, key: string, now: number): Promise<number> {
  const row = await db
    .prepare("SELECT count FROM rate_limits WHERE token_hash = ? AND window_start = ?")
    .bind(key, loginWindowStart(now))
    .first<{ count: number }>();
  return row?.count ?? 0;
}

export async function recordLoginFailure(db: D1Database, key: string, now: number): Promise<number> {
  const row = await db
    .prepare(
      `INSERT INTO rate_limits (token_hash, window_start, count)
       VALUES (?, ?, 1)
       ON CONFLICT(token_hash, window_start) DO UPDATE SET count = count + 1
       RETURNING count`,
    )
    .bind(key, loginWindowStart(now))
    .first<{ count: number }>();
  return row?.count ?? 1;
}

export async function clearRateLimitWindow(
  db: D1Database,
  key: string,
  now: number,
  windowMs: number,
): Promise<void> {
  await db
    .prepare("DELETE FROM rate_limits WHERE token_hash = ? AND window_start = ?")
    .bind(key, rateLimitWindowStart(now, windowMs))
    .run();
}

export async function clearLoginFailures(db: D1Database, key: string, now: number): Promise<void> {
  await clearRateLimitWindow(db, key, now, LOGIN_WINDOW_MS);
}

// Every endpoint that re-checks the current password (rename, password change,
// turning two-factor off, new recovery codes) shares one `login:account:`
// budget. The key is separate from the `login:pair:` login budget, so a stolen
// session cannot lock the owner out of the login form.
export async function accountPasswordLimited(db: D1Database, userId: string, now: number): Promise<boolean> {
  return (await loginAttemptCount(db, await loginRateKey("account", userId), now)) >= LOGIN_FAILURE_LIMIT;
}

export async function recordAccountPasswordFailure(db: D1Database, userId: string, now: number): Promise<number> {
  return recordLoginFailure(db, await loginRateKey("account", userId), now);
}

export async function clearAccountPasswordFailures(db: D1Database, userId: string, now: number): Promise<void> {
  await clearLoginFailures(db, await loginRateKey("account", userId), now);
}

// Reads the counter without incrementing it, so a caller can refuse the
// attempt before it checks a password or TOTP code.
export async function readRateLimitWindow(
  db: D1Database,
  tokenHash: string,
  now: number,
  windowMs: number,
): Promise<number> {
  const windowStart = rateLimitWindowStart(now, windowMs);
  const row = await db
    .prepare(
      `SELECT "count" AS total FROM rate_limits WHERE token_hash = ? AND window_start = ?`,
    )
    .bind(tokenHash, windowStart)
    .first<{ total: number }>();
  return row?.total ?? 0;
}

export async function countDevices(db: D1Database, userId: string): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS total FROM devices WHERE user_id = ?")
    .bind(userId)
    .first<{ total: number }>();
  return row?.total ?? 0;
}

// The stored push secret is sealed with CONTENT_KEY when one is
// configured and kept as-is otherwise; an enc1: value that cannot be
// decrypted (key rotated away) simply yields no URL, like legacy rows
// that predate the column.
async function revealPushSecret(contentKey: ContentKey | undefined, stored: string): Promise<string | null> {
  if (!stored.startsWith(ENCRYPTED_PREFIX)) return stored;
  if (!contentKey || contentKey.state !== "on") return null;
  return decryptString(contentKey.raw, stored);
}

export async function listDevices(
  db: D1Database,
  userId: string,
  contentKey?: ContentKey,
): Promise<DeviceView[]> {
  const result = await db
    .prepare(
      `SELECT id, name, platform, created_at, last_seen_at, push_token_hash, push_revoked_at, push_token_enc, pinned_at, group_id
       FROM devices WHERE user_id = ?
       ORDER BY created_at DESC`,
    )
    .bind(userId)
    .all<{
      id: string;
      name: string;
      platform: string | null;
      created_at: number;
      last_seen_at: number | null;
      push_token_hash: string | null;
      push_revoked_at: number | null;
      push_token_enc: string | null;
      pinned_at: number | null;
      group_id: string | null;
    }>();
  return Promise.all(
    result.results.map(async (row) => {
      const push = pushState(row.push_token_hash, row.push_revoked_at);
      let pushUrl: string | null = null;
      if (push === "active" && row.push_token_enc) {
        const token = await revealPushSecret(contentKey, row.push_token_enc);
        if (token) pushUrl = `/api/v1/ingest/${token}`;
      }
      return {
        id: row.id,
        name: row.name,
        platform: row.platform,
        created_at: row.created_at,
        last_seen_at: row.last_seen_at,
        pinned_at: row.pinned_at ?? null,
        group_id: row.group_id ?? null,
        push,
        push_url: pushUrl,
      };
    }),
  );
}

export async function insertDevice(
  db: D1Database,
  device: {
    id: string;
    userId: string;
    name: string;
    platform?: string | null;
    tokenHash: string;
    tokenVersion?: number;
    createdAt: number;
    pushTokenHash?: string | null;
    pushSecretStored?: string | null;
  },
): Promise<void> {
  // `devices.secret` is intentionally not written any more: per-device HMAC
  // signing is gone, and the column is kept only for backward compatibility.
  await db
    .prepare(
      `INSERT INTO devices (
         id, user_id, name, platform, token_hash, token_version, last_seen_at, created_at,
         push_token_hash, push_revoked_at, push_token_enc
       ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?)`,
    )
    .bind(
      device.id,
      device.userId,
      device.name,
      device.platform ?? "other",
      device.tokenHash,
      device.tokenVersion ?? 0,
      device.createdAt,
      device.pushTokenHash ?? null,
      device.pushSecretStored ?? null,
    )
    .run();
}

export async function findOwnedDevice(
  db: D1Database,
  userId: string,
  deviceId: string,
): Promise<{
  id: string;
  name: string;
  push_token_hash: string | null;
  push_revoked_at: number | null;
} | null> {
  return db
    .prepare(
      `SELECT id, name, push_token_hash, push_revoked_at
       FROM devices WHERE id = ? AND user_id = ?`,
    )
    .bind(deviceId, userId)
    .first<{
      id: string;
      name: string;
      push_token_hash: string | null;
      push_revoked_at: number | null;
    }>();
}

export async function replaceDevicePushToken(
  db: D1Database,
  userId: string,
  deviceId: string,
  pushTokenHash: string,
  action: "issue" | "rotate",
  pushSecretStored?: string | null,
): Promise<boolean> {
  const guard =
    action === "issue"
      ? "AND (push_token_hash IS NULL OR push_revoked_at IS NOT NULL)"
      : "AND push_token_hash IS NOT NULL";
  const result = await db
    .prepare(
      `UPDATE devices
       SET push_token_hash = ?, push_revoked_at = NULL, push_token_enc = ?
       WHERE id = ? AND user_id = ?
       ${guard}`,
    )
    .bind(pushTokenHash, pushSecretStored ?? null, deviceId, userId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function revokeDevicePush(
  db: D1Database,
  userId: string,
  deviceId: string,
  revokedAt: number,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE devices SET push_revoked_at = ?, push_token_enc = NULL
       WHERE id = ? AND user_id = ? AND push_token_hash IS NOT NULL AND push_revoked_at IS NULL`,
    )
    .bind(revokedAt, deviceId, userId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function findDeviceForUser(
  db: D1Database,
  userId: string,
  deviceId: string,
): Promise<{ id: string; name: string } | null> {
  return db
    .prepare("SELECT id, name FROM devices WHERE id = ? AND user_id = ?")
    .bind(deviceId, userId)
    .first<{ id: string; name: string }>();
}

export async function updateDeviceName(
  db: D1Database,
  userId: string,
  deviceId: string,
  name: string,
): Promise<boolean> {
  const owned = await findDeviceForUser(db, userId, deviceId);
  if (!owned) return false;
  await db
    .prepare("UPDATE devices SET name = ? WHERE id = ? AND user_id = ?")
    .bind(name, deviceId, userId)
    .run();
  return true;
}

// The sidebar shows at most this many pinned devices.
export const MAX_PINNED_DEVICES = 5;

export async function countPinnedDevices(db: D1Database, userId: string): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS total FROM devices WHERE user_id = ? AND pinned_at IS NOT NULL")
    .bind(userId)
    .first<{ total: number }>();
  return Number(row?.total ?? 0);
}

// Returns false when the device is not the user's.
export async function setDevicePinned(
  db: D1Database,
  userId: string,
  deviceId: string,
  pinnedAt: number | null,
): Promise<boolean> {
  const owned = await findDeviceForUser(db, userId, deviceId);
  if (!owned) return false;
  await db
    .prepare("UPDATE devices SET pinned_at = ? WHERE id = ? AND user_id = ?")
    .bind(pinnedAt, deviceId, userId)
    .run();
  return true;
}

export async function isDevicePinned(db: D1Database, userId: string, deviceId: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT pinned_at FROM devices WHERE id = ? AND user_id = ?")
    .bind(deviceId, userId)
    .first<{ pinned_at: number | null }>();
  return row != null && row.pinned_at != null;
}

export async function listDeviceGroups(db: D1Database, userId: string): Promise<DeviceGroupView[]> {
  const result = await db
    .prepare(
      `SELECT g.id, g.name, g.created_at, g.sort_order, COUNT(d.id) AS device_count
       FROM device_groups g
       LEFT JOIN devices d ON d.group_id = g.id AND d.user_id = g.user_id
       WHERE g.user_id = ?
       GROUP BY g.id
       ORDER BY g.sort_order ASC, g.created_at ASC`,
    )
    .bind(userId)
    .all<{ id: string; name: string; created_at: number; sort_order: number; device_count: number }>();
  return result.results.map((row) => ({
    id: row.id,
    name: row.name,
    sort_order: row.sort_order,
    created_at: row.created_at,
    device_count: Number(row.device_count ?? 0),
  }));
}

export async function createDeviceGroup(
  db: D1Database,
  group: { id: string; userId: string; name: string; createdAt: number },
): Promise<void> {
  // New groups go last: one past the current maximum sort_order.
  const max = await db
    .prepare("SELECT MAX(sort_order) AS max_order FROM device_groups WHERE user_id = ?")
    .bind(group.userId)
    .first<{ max_order: number | null }>();
  await db
    .prepare("INSERT INTO device_groups (id, user_id, name, created_at, sort_order) VALUES (?, ?, ?, ?, ?)")
    .bind(group.id, group.userId, group.name, group.createdAt, (max?.max_order ?? -1) + 1)
    .run();
}

// Swaps a group with its neighbour in the owner's ordering. Returns false
// when the group is unknown or already at that end of the list.
export async function moveDeviceGroup(
  db: D1Database,
  userId: string,
  groupId: string,
  direction: "up" | "down",
): Promise<boolean> {
  const groups = await listDeviceGroups(db, userId);
  const index = groups.findIndex((group) => group.id === groupId);
  if (index < 0) return false;
  const otherIndex = direction === "up" ? index - 1 : index + 1;
  if (otherIndex < 0 || otherIndex >= groups.length) return false;
  const reordered = groups.slice();
  const [moved] = reordered.splice(index, 1);
  reordered.splice(otherIndex, 0, moved!);
  // Renumber the whole list by position: small N, and it also repairs
  // ties left by rows that predate the ordering column.
  await db.batch(
    reordered.map((group, position) =>
      db
        .prepare("UPDATE device_groups SET sort_order = ? WHERE id = ? AND user_id = ?")
        .bind(position, group.id, userId),
    ),
  );
  return true;
}

export async function updateDevicePlatform(
  db: D1Database,
  userId: string,
  deviceId: string,
  platform: string,
): Promise<boolean> {
  const owned = await findDeviceForUser(db, userId, deviceId);
  if (!owned) return false;
  await db
    .prepare("UPDATE devices SET platform = ? WHERE id = ? AND user_id = ?")
    .bind(platform, deviceId, userId)
    .run();
  return true;
}

export async function findDeviceGroup(
  db: D1Database,
  userId: string,
  groupId: string,
): Promise<{ id: string; name: string } | null> {
  return db
    .prepare("SELECT id, name FROM device_groups WHERE id = ? AND user_id = ?")
    .bind(groupId, userId)
    .first<{ id: string; name: string }>();
}

export async function renameDeviceGroup(
  db: D1Database,
  userId: string,
  groupId: string,
  name: string,
): Promise<boolean> {
  const owned = await findDeviceGroup(db, userId, groupId);
  if (!owned) return false;
  await db
    .prepare("UPDATE device_groups SET name = ? WHERE id = ? AND user_id = ?")
    .bind(name, groupId, userId)
    .run();
  return true;
}

// Deleting a group ungroups its devices; it never deletes devices.
export async function deleteDeviceGroup(db: D1Database, userId: string, groupId: string): Promise<boolean> {
  const owned = await findDeviceGroup(db, userId, groupId);
  if (!owned) return false;
  await db.batch([
    db.prepare("UPDATE devices SET group_id = NULL WHERE group_id = ? AND user_id = ?").bind(groupId, userId),
    db.prepare("DELETE FROM device_groups WHERE id = ? AND user_id = ?").bind(groupId, userId),
  ]);
  return true;
}

// groupId null files the device under "ungrouped". Returns false when the
// device (or a non-null group) is not the user's.
export async function setDeviceGroup(
  db: D1Database,
  userId: string,
  deviceId: string,
  groupId: string | null,
): Promise<boolean> {
  const owned = await findDeviceForUser(db, userId, deviceId);
  if (!owned) return false;
  if (groupId !== null) {
    const group = await findDeviceGroup(db, userId, groupId);
    if (!group) return false;
  }
  await db
    .prepare("UPDATE devices SET group_id = ? WHERE id = ? AND user_id = ?")
    .bind(groupId, deviceId, userId)
    .run();
  return true;
}

export async function deleteDevice(db: D1Database, userId: string, deviceId: string): Promise<boolean> {
  const owned = await db
    .prepare("SELECT id, token_hash, push_token_hash FROM devices WHERE id = ? AND user_id = ?")
    .bind(deviceId, userId)
    .first<{ id: string; token_hash: string; push_token_hash: string | null }>();
  if (!owned) return false;
  await db.batch([
    db.prepare("DELETE FROM messages WHERE device_id = ?").bind(deviceId),
    db.prepare("DELETE FROM rate_limits WHERE token_hash = ? OR token_hash = ?").bind(owned.token_hash, owned.push_token_hash),
    db.prepare("UPDATE devices SET token_version = token_version + 1 WHERE id = ? AND user_id = ?").bind(deviceId, userId),
    db.prepare("DELETE FROM devices WHERE id = ? AND user_id = ?").bind(deviceId, userId),
  ]);
  return true;
}

export async function countNotifyChannels(db: D1Database, userId: string): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS total FROM notify_channels WHERE user_id = ?")
    .bind(userId)
    .first<{ total: number }>();
  return row?.total ?? 0;
}

export async function listNotifyChannels(db: D1Database, userId: string): Promise<NotifyChannelRow[]> {
  const result = await db
    .prepare(
      `SELECT id, user_id, kind, config, enabled, created_at, note
       FROM notify_channels
       WHERE user_id = ?
       ORDER BY created_at DESC`,
    )
    .bind(userId)
    .all<NotifyChannelRow>();
  return result.results;
}

export async function findNotifyChannel(
  db: D1Database,
  userId: string,
  channelId: string,
): Promise<NotifyChannelRow | null> {
  return db
    .prepare(
      `SELECT id, user_id, kind, config, enabled, created_at, note
       FROM notify_channels WHERE id = ? AND user_id = ?`,
    )
    .bind(channelId, userId)
    .first<NotifyChannelRow>();
}

export async function insertNotifyChannel(
  db: D1Database,
  channel: { id: string; userId: string; kind: string; config: string; enabled: number; createdAt: number; note: string },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO notify_channels (id, user_id, kind, config, enabled, created_at, note)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(channel.id, channel.userId, channel.kind, channel.config, channel.enabled, channel.createdAt, channel.note)
    .run();
}

export async function updateNotifyChannelNote(
  db: D1Database,
  userId: string,
  channelId: string,
  note: string,
): Promise<boolean> {
  const result = await db
    .prepare("UPDATE notify_channels SET note = ? WHERE id = ? AND user_id = ?")
    .bind(note, channelId, userId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function updateNotifyChannelConfig(
  db: D1Database,
  userId: string,
  channelId: string,
  config: string,
): Promise<boolean> {
  // B05: new credentials clear a credential pause (401/403) so the channel
  // gets its probe deliveries after the config update; pending tasks pushed
  // out by the pause become due again immediately.
  const result = await db
    .prepare("UPDATE notify_channels SET config = ?, paused_until = NULL, guard_failures = 0 WHERE id = ? AND user_id = ?")
    .bind(config, channelId, userId)
    .run();
  await db
    .prepare(
      `UPDATE notify_outbox SET next_attempt_at = MIN(next_attempt_at, ?), updated_at = ?
       WHERE status = 'pending' AND channel_id = ?`,
    )
    .bind(Date.now(), Date.now(), channelId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

// ── B05: channel-level delivery guard, shared across all outbox tasks ──────
// next_allowed_at: channel-wide cooldown after 429/transient failures (a
// bounded Retry-After is shared by every destination on the channel).
// paused_until: credential-class failures (401/403) pause the channel until
// the config is updated. guard_failures drives the backoff and lowers the
// in-flight cap to one probe until a success resets it.

/** Per-channel in-flight cap while the channel is healthy. */
export const CHANNEL_GUARD_MAX_INFLIGHT = 2;
/** Upper bound for any channel cooldown (Retry-After included). */
export const CHANNEL_GUARD_COOLDOWN_CAP_MS = 30 * 60 * 1000;
/** Credential pause length; a config update clears it earlier. */
export const CHANNEL_GUARD_CREDENTIAL_PAUSE_MS = 24 * 60 * 60 * 1000;

export interface ChannelGuardState {
  next_allowed_at: number | null;
  paused_until: number | null;
  guard_failures: number;
}

export async function channelGuardState(db: D1Database, channelId: string): Promise<ChannelGuardState | null> {
  return db
    .prepare("SELECT next_allowed_at, paused_until, guard_failures FROM notify_channels WHERE id = ?")
    .bind(channelId)
    .first<ChannelGuardState>();
}

/** Channel-wide cooldown: never shortens an existing longer cooldown. */
export async function setChannelCooldown(db: D1Database, channelId: string, until: number): Promise<void> {
  await db
    .prepare(
      "UPDATE notify_channels SET guard_failures = guard_failures + 1, next_allowed_at = MAX(COALESCE(next_allowed_at, 0), ?) WHERE id = ?",
    )
    .bind(until, channelId)
    .run();
}

/** Credential pause: blocks the channel until the config is updated. */
export async function pauseChannel(db: D1Database, channelId: string, until: number): Promise<void> {
  await db
    .prepare("UPDATE notify_channels SET paused_until = ?, guard_failures = guard_failures + 1 WHERE id = ?")
    .bind(until, channelId)
    .run();
}

/** A successful delivery clears cooldown and pause (probe succeeded). */
export async function clearChannelGuard(db: D1Database, channelId: string): Promise<void> {
  await db
    .prepare("UPDATE notify_channels SET next_allowed_at = NULL, paused_until = NULL, guard_failures = 0 WHERE id = ?")
    .bind(channelId)
    .run();
}

export async function deleteNotifyChannel(db: D1Database, userId: string, channelId: string): Promise<boolean> {
  const result = await db
    .prepare("DELETE FROM notify_channels WHERE id = ? AND user_id = ?")
    .bind(channelId, userId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function setNotifyChannelEnabled(
  db: D1Database,
  userId: string,
  channelId: string,
  enabled: boolean,
): Promise<boolean> {
  // B05: re-enabling clears a credential pause as well.
  const update = db.prepare("UPDATE notify_channels SET enabled = ?, paused_until = NULL WHERE id = ? AND user_id = ?")
    .bind(enabled ? 1 : 0, channelId, userId);
  if (enabled) {
    // B05: re-enabling also makes paused-channel tasks due again.
    await db
      .prepare("UPDATE notify_outbox SET next_attempt_at = MIN(next_attempt_at, ?), updated_at = ? WHERE status = 'pending' AND channel_id = ?")
      .bind(Date.now(), Date.now(), channelId)
      .run();
    return (await update.run()).meta.changes > 0;
  }
  const [result] = await db.batch([
    update,
    db.prepare(`UPDATE notify_outbox SET status = 'canceled', lease_id = NULL, lease_until = NULL,
                last_error_code = 'channel_disabled', updated_at = ?
                WHERE status = 'pending' AND channel_id = (
                  SELECT id FROM notify_channels WHERE id = ? AND user_id = ?
                )`).bind(Date.now(), channelId, userId),
  ]);
  return (result?.meta.changes ?? 0) > 0;
}

// The single administrator's translation preferences: the on/off switch
// and the UI locale, which is also the translation target language.
// Callers treat a throw (missing column, D1 error) as off so ingest still
// stores the SMS. Anything other than "en" normalizes to "zh-CN".
export async function readAdminTranslatePrefs(
  db: D1Database,
): Promise<{ enabled: boolean; locale: "zh-CN" | "en" }> {
  const row = await db
    .prepare(
      `SELECT translate_enabled, locale FROM users
       WHERE role = 'admin' AND disabled_at IS NULL
       ORDER BY created_at ASC
       LIMIT 1`,
    )
    .first<{ translate_enabled: number | null; locale: string | null }>();
  return {
    enabled: row?.translate_enabled === 1,
    locale: row?.locale === "en" ? "en" : "zh-CN",
  };
}

export async function setUserTranslateEnabled(db: D1Database, userId: string, enabled: boolean): Promise<void> {
  await db.prepare("UPDATE users SET translate_enabled = ? WHERE id = ?").bind(enabled ? 1 : 0, userId).run();
}

export async function setUserLocale(db: D1Database, userId: string, locale: "zh-CN" | "en"): Promise<void> {
  await db.prepare("UPDATE users SET locale = ? WHERE id = ?").bind(locale, userId).run();
}

// Per-user unified-inbox source preference (04 §5), stored as JSON on the
// users row next to the other per-user preferences. Anything unreadable or
// malformed falls back to the default (all sources) on read.
export async function getUserInboxSourcePref(db: D1Database, userId: string): Promise<InboxSourcePref> {
  const row = await db
    .prepare("SELECT inbox_source_pref FROM users WHERE id = ?")
    .bind(userId)
    .first<{ inbox_source_pref: string | null }>();
  return readInboxSourcePrefJson(row?.inbox_source_pref ?? null);
}

export async function setUserInboxSourcePref(db: D1Database, userId: string, pref: InboxSourcePref): Promise<void> {
  await db
    .prepare("UPDATE users SET inbox_source_pref = ? WHERE id = ?")
    .bind(JSON.stringify(pref), userId)
    .run();
}

/** Message counts per source_type for one user (inbox source availability, 04 §3). */
export async function countMessagesBySource(db: D1Database, userId: string): Promise<Record<string, number>> {
  const listed = await db
    .prepare(
      `SELECT m.source_type AS source_type, COUNT(*) AS total
       FROM messages m
       JOIN devices d ON d.id = m.device_id
       WHERE d.user_id = ?
       GROUP BY m.source_type`,
    )
    .bind(userId)
    .all<{ source_type: string; total: number }>();
  const counts: Record<string, number> = {};
  for (const row of listed.results) counts[row.source_type] = row.total;
  return counts;
}

export interface PushLogInput {
  id: string;
  userId: string;
  channelId: string;
  channelName: string;
  channelKind: string;
  source: "sms" | "test";
  messageId: string | null;
  sender: string | null;
  preview: string;
  ok: boolean;
  error: string | null;
  createdAt: number;
}

export interface PushLogRow {
  id: string;
  created_at: number;
  channel_name: string;
  channel_kind: string;
  source: "sms" | "test";
  message_id: string | null;
  sender: string | null;
  preview: string;
  ok: number;
  error: string | null;
}

export async function insertPushLogs(db: D1Database, logs: PushLogInput[]): Promise<void> {
  for (const log of logs) {
    await db
      .prepare(
        `INSERT INTO push_logs (
           id, user_id, channel_id, channel_name, channel_kind, source, message_id, sender,
           preview, ok, error, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        log.id,
        log.userId,
        log.channelId,
        log.channelName,
        log.channelKind,
        log.source,
        log.messageId,
        log.sender,
        log.preview,
        log.ok ? 1 : 0,
        log.error,
        log.createdAt,
      )
      .run();
  }
}

export async function listPushLogs(
  db: D1Database,
  userId: string,
  limit: number,
  offset: number,
): Promise<{ items: PushLogRow[]; total: number }> {
  const count = await db
    .prepare("SELECT COUNT(*) AS total FROM push_logs WHERE user_id = ?")
    .bind(userId)
    .first<{ total: number }>();
  const result = await db
    .prepare(
      `SELECT id, created_at, channel_name, channel_kind, source, message_id, sender, preview, ok, error
       FROM push_logs
       WHERE user_id = ?
       ORDER BY created_at DESC, id DESC
       LIMIT ? OFFSET ?`,
    )
    .bind(userId, limit, offset)
    .all<PushLogRow>();
  return { items: result.results, total: count?.total ?? 0 };
}

export async function findMessageByHash(
  db: D1Database,
  contentHash: string,
): Promise<{ id: string; code: string | null; encrypted: number } | null> {
  return db
    .prepare("SELECT id, code, encrypted FROM messages WHERE content_hash = ?")
    .bind(contentHash)
    .first<{ id: string; code: string | null; encrypted: number }>();
}

export interface MessageDedupWrite {
  marker: string | null;
  hash: string | null;
  version: number | null;
  clientId: string | null;
  bucketHashes: string[];
  legacyHash: string | null;
}

// The insert checks both protection markers and matching bucket fingerprints
// atomically. A false result means the caller should look for a concurrent
// winner before reporting that a protection marker changed.
export async function insertMessage(
  db: D1Database,
  message: {
    id: string;
    deviceId: string;
    from: string;
    to: string;
    content: string;
    contentHash: string;
    code: string | null;
    codeSource: CodeSource | null;
    rawPayload: string;
    receivedAt: number;
    createdAt: number;
    encrypted: number;
    translatedContent: string | null;
    sourceLang: string | null;
    sourceType: string;
    sourceRef: string | null;
    sourceExternalId: string | null;
    /** Google Voice intake metadata (receive-first); null for other sources. */
    gv?: {
      filterState: string | null;
      filterReason: string | null;
      sourceState: string | null;
    } | null;
  },
  dedup?: MessageDedupWrite,
  notificationLocale?: "zh-CN" | "en",
): Promise<boolean> {
  // The source triple only dedups when both ref and external id are present.
  const sourceExternalId = message.sourceExternalId && message.sourceRef ? message.sourceExternalId : null;
  const insert = db
    .prepare(
      `INSERT INTO messages (
         id, device_id, from_number, to_number, content, content_hash, code, code_source, raw_payload,
         received_at, created_at, encrypted, translated_content, source_lang,
         source_type, source_ref, source_external_id, gv_filter_state, gv_filter_reason, gv_source_state
         ${dedup ? ", dedup_hash_v2, dedup_key_version, client_message_id" : ""}
       )
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         ${dedup ? ", ?, ?, ?" : ""}
       WHERE (? = 1 OR NOT EXISTS (
            SELECT 1 FROM schema_meta WHERE key = ? AND value = '1'
          ))
       AND (SELECT value FROM schema_meta WHERE key = ?) IS ?
       AND (? IS NULL OR NOT EXISTS (
            SELECT 1 FROM messages
            WHERE source_type = ? AND source_ref = ? AND source_external_id = ?
          ))
       ${dedup ? `AND NOT EXISTS (
           SELECT 1 FROM messages
           WHERE client_message_id IS NULL AND dedup_hash_v2 IN (SELECT value FROM json_each(?))
         )
         AND NOT EXISTS (
           SELECT 1 FROM messages WHERE content_hash = ? AND dedup_hash_v2 IS NULL
         )` : ""}`,
    )
    .bind(
      message.id,
      message.deviceId,
      message.from,
      message.to,
      message.content,
      message.contentHash,
      message.code,
      message.codeSource,
      message.rawPayload,
      message.receivedAt,
      message.createdAt,
      message.encrypted,
      message.translatedContent,
      message.sourceLang,
      message.sourceType,
      message.sourceRef,
      sourceExternalId,
      message.gv?.filterState ?? null,
      message.gv?.filterReason ?? null,
      message.gv?.sourceState ?? null,
      ...(dedup ? [dedup.hash, dedup.version, dedup.clientId] : []),
      message.encrypted,
      CONTENT_ENCRYPTION_REQUIRED_KEY,
      DEDUP_STATE_KEY,
      dedup?.marker ?? null,
      sourceExternalId,
      message.sourceType,
      message.sourceRef,
      sourceExternalId,
      ...(dedup ? [JSON.stringify(dedup.bucketHashes), dedup.legacyHash] : []),
    );
  if (!notificationLocale) return (await insert.run()).meta.changes > 0;
  // Use the channels enabled at commit time and the ID of this insert only.
  const [result] = await db.batch([
    insert,
    db.prepare(`INSERT INTO notify_outbox (id, message_id, channel_id, locale, next_attempt_at, created_at, updated_at)
                SELECT lower(hex(randomblob(16))), m.id, c.id, ?, ?, ?, ?
                FROM messages m JOIN devices d ON d.id = m.device_id
                JOIN notify_channels c ON c.user_id = d.user_id AND c.enabled != 0
                WHERE m.id = ?
                  -- B05: never enqueue work for a credential-paused channel.
                  AND COALESCE(c.paused_until, 0) <= ?`)
      .bind(notificationLocale, message.createdAt, message.createdAt, message.createdAt, message.id, message.createdAt),
  ]);
  return (result?.meta.changes ?? 0) > 0;
}

export async function listMessages(
  db: D1Database,
  query: {
    userId: string;
    deviceId: string | null;
    from: string | null;
    since: number | null;
    like: string | null;
    text: string | null;
    limit: number;
    offset: number;
    contentKey: ContentKey;
    /** Null/undefined = all sources (the default); an empty array = no sources
     *  at all (04 §5/§7: an explicit empty custom selection shows zero
     *  messages and never falls back to all). */
    sources?: string[] | null;
  },
): Promise<{ total: number; messages: MessageView[]; searchTruncated: boolean }> {
  const where = ["d.user_id = ?", GV_NOT_HIDDEN_SQL];
  const binds: Array<string | number> = [query.userId];
  if (Array.isArray(query.sources)) {
    if (query.sources.length > 0) {
      where.push(`m.source_type IN (${query.sources.map(() => "?").join(", ")})`);
      binds.push(...query.sources);
    } else {
      where.push("0 = 1");
    }
  }
  if (query.deviceId) {
    where.push("m.device_id = ?");
    binds.push(query.deviceId);
  }
  if (query.from) {
    where.push("m.from_number = ?");
    binds.push(query.from);
  }
  if (query.since != null) {
    where.push("m.received_at >= ?");
    binds.push(query.since);
  }
  // Ciphertext cannot be matched with SQL LIKE. Scan a bounded recent window and filter after decrypt.
  if (query.contentKey.state === "on" && query.text) {
    const scanned = await db
      .prepare(
        `SELECT ${MESSAGE_COLUMNS}
         FROM messages m
         JOIN devices d ON d.id = m.device_id
         WHERE ${where.join(" AND ")}
         ORDER BY m.received_at DESC, m.created_at DESC
         LIMIT ?`,
      )
      .bind(...binds, ENCRYPTED_SEARCH_LIMIT)
      .all<MessageRecord>();
    const revealed = await revealRows(scanned.results, query.contentKey);
    const matched = revealed.filter((message) => messageMatchesQuery(message, query.text ?? ""));
    return {
      total: matched.length,
      messages: matched.slice(query.offset, query.offset + query.limit),
      searchTruncated: scanned.results.length >= ENCRYPTED_SEARCH_LIMIT,
    };
  }
  if (query.like) {
    where.push(
      "(m.content LIKE ? ESCAPE ? OR m.from_number LIKE ? ESCAPE ? OR IFNULL(m.code, '') LIKE ? ESCAPE ?)",
    );
    binds.push(query.like, "\\", query.like, "\\", query.like, "\\");
  }
  const whereSql = where.join(" AND ");
  const totalRow = await db
    .prepare(
      `SELECT COUNT(*) AS total
       FROM messages m
       JOIN devices d ON d.id = m.device_id
       WHERE ${whereSql}`,
    )
    .bind(...binds)
    .first<{ total: number }>();
  const listed = await db
    .prepare(
      `SELECT ${MESSAGE_COLUMNS}
       FROM messages m
       JOIN devices d ON d.id = m.device_id
       WHERE ${whereSql}
       ORDER BY m.received_at DESC, m.created_at DESC
       LIMIT ? OFFSET ?`,
    )
    .bind(...binds, query.limit, query.offset)
    .all<MessageRecord>();
  return {
    total: totalRow?.total ?? 0,
    messages: await revealRows(listed.results, query.contentKey),
    searchTruncated: false,
  };
}

export async function listMessagesSince(
  db: D1Database,
  query: { userId: string; createdAt: number; id: string; limit: number; contentKey: ContentKey },
): Promise<MessageView[]> {
  // Same ordering contract as isAfterCursor: created_at, then id.
  const listed = await db
    .prepare(
      `SELECT ${MESSAGE_COLUMNS}
       FROM messages m
       JOIN devices d ON d.id = m.device_id
       WHERE d.user_id = ? AND ${GV_NOT_HIDDEN_SQL}
         AND (m.created_at > ? OR (m.created_at = ? AND m.id > ?))
       ORDER BY m.created_at ASC, m.id ASC
       LIMIT ?`,
    )
    .bind(query.userId, query.createdAt, query.createdAt, query.id, query.limit)
    .all<MessageRecord>();
  return revealRows(listed.results, query.contentKey);
}

export async function getMessage(
  db: D1Database,
  userId: string,
  messageId: string,
  contentKey: ContentKey,
): Promise<MessageView | null> {
  const row = await db
    .prepare(
      `SELECT ${MESSAGE_COLUMNS}
       FROM messages m
       JOIN devices d ON d.id = m.device_id
       WHERE m.id = ? AND d.user_id = ?`,
    )
    .bind(messageId, userId)
    .first<MessageRecord>();
  return row ? revealMessage(row, contentKey) : null;
}

export async function deleteMessages(db: D1Database, userId: string, ids: string[]): Promise<number> {
  let deleted = 0;
  // Chunked so a maximal request stays well under D1's bound-parameter
  // limit per statement.
  for (let start = 0; start < ids.length; start += 50) {
    const chunk = ids.slice(start, start + 50);
    const placeholders = chunk.map(() => "?").join(", ");
    const result = await db
      .prepare(
        `DELETE FROM messages
         WHERE id IN (${placeholders})
           AND device_id IN (SELECT id FROM devices WHERE user_id = ?)`,
      )
      .bind(...chunk, userId)
      .run();
    deleted += result.meta.changes ?? 0;
  }
  return deleted;
}

export function messageRetentionCutoff(now: number, retention: string): number {
  return now - retentionDays(retention) * 24 * 60 * 60 * 1000;
}

const LAST_CLEANUP_KEY = "last_cleanup_at";
const CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;

export async function purgeExpired(db: D1Database, now: number, retention: string): Promise<boolean> {
  const dueBefore = now - CLEANUP_INTERVAL_MS;
  const lastCleanup = await readSchemaMeta(db, LAST_CLEANUP_KEY);
  if (lastCleanup !== null && Number(lastCleanup) > dueBefore) return false;

  const days = retentionDays(retention);
  const messageCutoff = messageRetentionCutoff(now, retention);
  const rateCutoff = now - 2 * CLEANUP_INTERVAL_MS;
  // Recheck inside the atomic batch in case another tick already cleaned up.
  const due = "NOT EXISTS (SELECT 1 FROM schema_meta WHERE key = ? AND CAST(value AS INTEGER) > ?)";
  const [messages, pushLogs, sessions, rates, tickets, marker] = await db.batch([
    db.prepare(`DELETE FROM messages WHERE created_at < ? AND ${due}`).bind(messageCutoff, LAST_CLEANUP_KEY, dueBefore),
    db.prepare(`DELETE FROM push_logs WHERE created_at < ? AND ${due}`).bind(messageCutoff, LAST_CLEANUP_KEY, dueBefore),
    db.prepare(`DELETE FROM sessions WHERE expires_at < ? AND ${due}`).bind(now, LAST_CLEANUP_KEY, dueBefore),
    db.prepare(`DELETE FROM rate_limits WHERE window_start < ? AND ${due}`).bind(rateCutoff, LAST_CLEANUP_KEY, dueBefore),
    db.prepare(`DELETE FROM totp_tickets WHERE expires_at < ? AND ${due}`).bind(now, LAST_CLEANUP_KEY, dueBefore),
    db.prepare(`INSERT INTO schema_meta (key, value) SELECT ?, ? WHERE ${due}
                ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .bind(LAST_CLEANUP_KEY, String(now), LAST_CLEANUP_KEY, dueBefore),
  ]);
  if (marker.meta.changes === 0) return false;
  logInfo({
    message: "retention_complete",
    retention_days: days,
    messages: messages.meta.changes,
    push_logs: pushLogs.meta.changes,
    sessions: sessions.meta.changes,
    rate_limits: rates.meta.changes,
    totp_tickets: tickets.meta.changes,
  });
  return true;
}

async function revealRows(rows: MessageRecord[], key: ContentKey): Promise<MessageView[]> {
  const views: MessageView[] = [];
  for (const row of rows) views.push(await revealMessage(row, key));
  return views;
}

async function revealMessage(row: MessageRecord, key: ContentKey): Promise<MessageView> {
  const encrypted = row.encrypted === 1;
  const raw = await revealRaw(key, row.raw_payload, encrypted);
  const meta = readRawMeta(raw);
  return {
    id: row.id,
    device_id: row.device_id,
    device_name: row.device_name,
    from_number: row.from_number,
    to_number: row.to_number,
    content: await revealText(key, row.content, encrypted),
    code: await revealCode(key, row.code, encrypted),
    code_source: row.code === null ? null : row.code_source,
    sim: meta.sim,
    received_at: row.received_at,
    received_at_source: meta.receivedAtSource,
    created_at: row.created_at,
    translated_content:
      row.translated_content == null ? null : await revealText(key, row.translated_content, encrypted),
    source_lang: row.source_lang || null,
    source_type: row.source_type,
    source_ref: row.source_ref ?? null,
    source_external_id: row.source_external_id ?? null,
    gv_filter_state: row.gv_filter_state ?? null,
    gv_filter_reason: row.gv_filter_reason ?? null,
    gv_source_state: row.gv_source_state ?? null,
  };
}

/** Find a message by its (source_type, source_ref, source_external_id) triple. */
export async function findMessageBySourceExternalId(
  db: D1Database,
  sourceType: string,
  sourceRef: string,
  sourceExternalId: string,
): Promise<{ id: string; code: string | null; encrypted: number } | null> {
  return db
    .prepare(
      `SELECT id, code, encrypted FROM messages
       WHERE source_type = ? AND source_ref = ? AND source_external_id = ?`,
    )
    .bind(sourceType, sourceRef, sourceExternalId)
    .first<{ id: string; code: string | null; encrypted: number }>();
}

// ─── API Tokens ──────────────────────────────────────────────────────────────

export async function insertApiToken(
  db: D1Database,
  token: {
    id: string;
    userId: string;
    name: string;
    tokenHash: string;
    tokenPrefix: string;
    tokenEnc?: string | null;
    permissions: string; // JSON
    deviceScope: string; // JSON
    expiresAt: number;
    createdAt: number;
  },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix, token_enc, permissions, device_scope, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(token.id, token.userId, token.name, token.tokenHash, token.tokenPrefix, token.tokenEnc ?? null, token.permissions, token.deviceScope, token.expiresAt, token.createdAt)
    .run();
}

export async function findApiTokenByHash(db: D1Database, tokenHash: string): Promise<ApiTokenRecord | null> {
  return db
    .prepare(
      `SELECT id, user_id, name, token_hash, token_prefix, token_enc, permissions, device_scope, expires_at,
              disabled_at, revoked_at, created_at, last_used_at
       FROM api_tokens WHERE token_hash = ?`,
    )
    .bind(tokenHash)
    .first<ApiTokenRecord>();
}

export async function listApiTokens(db: D1Database, userId: string): Promise<ApiTokenRecord[]> {
  const result = await db
    .prepare(
      `SELECT id, user_id, name, token_hash, token_prefix, token_enc, permissions, device_scope, expires_at,
              disabled_at, revoked_at, created_at, last_used_at
       FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC`,
    )
    .bind(userId)
    .all<ApiTokenRecord>();
  return result.results;
}

export async function renameApiToken(
  db: D1Database,
  userId: string,
  tokenId: string,
  name: string,
): Promise<boolean> {
  const result = await db
    .prepare("UPDATE api_tokens SET name = ? WHERE id = ? AND user_id = ?")
    .bind(name, tokenId, userId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function updateApiTokenDisabled(db: D1Database, userId: string, tokenId: string, disabledAt: number | null): Promise<boolean> {
  const result = await db
    .prepare("UPDATE api_tokens SET disabled_at = ? WHERE id = ? AND user_id = ?")
    .bind(disabledAt, tokenId, userId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function updateApiTokenRevoked(db: D1Database, userId: string, tokenId: string, revokedAt: number): Promise<boolean> {
  const result = await db
    .prepare("UPDATE api_tokens SET revoked_at = ?, token_enc = NULL WHERE id = ? AND user_id = ? AND revoked_at IS NULL")
    .bind(revokedAt, tokenId, userId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

// Rotation replaces the secret in place: same id, name, permissions and
// scope; the old secret stops working immediately. A revoked token is
// revived (revoked_at cleared); a disabled token stays disabled.
export async function rotateApiToken(
  db: D1Database,
  userId: string,
  tokenId: string,
  values: { tokenHash: string; tokenPrefix: string; tokenEnc: string | null },
): Promise<boolean> {
  const result = await db
    .prepare(
      "UPDATE api_tokens SET token_hash = ?, token_prefix = ?, token_enc = ?, revoked_at = NULL WHERE id = ? AND user_id = ?",
    )
    .bind(values.tokenHash, values.tokenPrefix, values.tokenEnc, tokenId, userId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function deleteApiToken(db: D1Database, userId: string, tokenId: string): Promise<boolean> {
  const result = await db
    .prepare("DELETE FROM api_tokens WHERE id = ? AND user_id = ?")
    .bind(tokenId, userId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function touchApiTokenLastUsed(db: D1Database, tokenId: string, lastUsedAt: number): Promise<boolean> {
  // The staleness check and the write happen in a single conditional UPDATE so
  // concurrent requests cannot both pass an application-level check and race to
  // overwrite each other. The predicate matches the caller's strict ">" throttle
  // (last_used_at < now - interval) and keeps timestamps monotonic: once a newer
  // value is written, requests carrying an older threshold no longer match.
  const staleBefore = lastUsedAt - API_TOKEN_LAST_USED_UPDATE_INTERVAL_MS;
  const result = await db
    .prepare("UPDATE api_tokens SET last_used_at = ?1 WHERE id = ?2 AND (last_used_at IS NULL OR last_used_at < ?3)")
    .bind(lastUsedAt, tokenId, staleBefore)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

// External API queries with device_scope filtering at SQL level.
// device_scope: empty array = all devices allowed; non-empty = only those IDs.
// When scopeDeviceIds is non-empty, SQL IN clause is built dynamically (D1 doesn't support array bindings).

const EXT_MESSAGE_COLUMNS = MESSAGE_COLUMNS;

// Keyset cursor ordered by (created_at, id). A null cursor keeps the legacy
// offset pagination, so REST callers are unaffected.
export interface ExtPageCursor {
  createdAt: number;
  id: string;
}

function isBeforeCursor(message: { created_at: number; id: string }, cursor: ExtPageCursor): boolean {
  if (message.created_at < cursor.createdAt) return true;
  if (message.created_at > cursor.createdAt) return false;
  return message.id < cursor.id;
}

function byCreatedAtDesc(a: { created_at: number; id: string }, b: { created_at: number; id: string }): number {
  if (a.created_at !== b.created_at) return b.created_at - a.created_at;
  if (a.id === b.id) return 0;
  return a.id < b.id ? 1 : -1;
}

export async function listExtMessages(
  db: D1Database,
  query: {
    userId: string;
    scopeDeviceIds: string[]; // empty = all devices
    deviceId: string | null;
    from: string | null;
    since: number | null;
    until: number | null;
    like: string | null;
    text?: string | null;
    limit: number;
    offset: number;
    contentKey: ContentKey;
    cursor?: ExtPageCursor | null;
    /** Null/undefined = all sources (the default); an empty array = no sources
     *  at all (04 §5/§7: an explicit empty custom selection shows zero
     *  messages and never falls back to all). */
    sources?: string[] | null;
  },
): Promise<{ total: number; messages: MessageView[]; hasMore: boolean }> {
  const where = ["d.user_id = ?", GV_NOT_HIDDEN_SQL];
  const binds: Array<string | number> = [query.userId];

  if (Array.isArray(query.sources)) {
    if (query.sources.length > 0) {
      where.push(`m.source_type IN (${query.sources.map(() => "?").join(", ")})`);
      binds.push(...query.sources);
    } else {
      where.push("0 = 1");
    }
  }

  // Device scope: restrict to authorized devices at SQL level
  if (query.scopeDeviceIds.length > 0) {
    const placeholders = query.scopeDeviceIds.map(() => "?").join(", ");
    where.push(`m.device_id IN (${placeholders})`);
    binds.push(...query.scopeDeviceIds);
  }
  if (query.deviceId) {
    where.push("m.device_id = ?");
    binds.push(query.deviceId);
  }
  if (query.from) {
    where.push("m.from_number = ?");
    binds.push(query.from);
  }
  if (query.since != null) {
    where.push("m.received_at >= ?");
    binds.push(query.since);
  }
  if (query.until != null) {
    where.push("m.received_at <= ?");
    binds.push(query.until);
  }

  const cursor = query.cursor ?? null;
  const encryptedSearch = query.contentKey.state === "on" && Boolean(query.text);
  if (encryptedSearch) {
    const scanned = await db
      .prepare(
        `SELECT ${EXT_MESSAGE_COLUMNS}
         FROM messages m
         JOIN devices d ON d.id = m.device_id
         WHERE ${where.join(" AND ")}
         ORDER BY m.received_at DESC, m.created_at DESC
         LIMIT ?`,
      )
      .bind(...binds, ENCRYPTED_SEARCH_LIMIT)
      .all<MessageRecord>();
    const revealed = await revealRows(scanned.results, query.contentKey);
    const matched = revealed.filter((message) => messageMatchesQuery(message, query.text ?? ""));
    if (cursor) {
      const remaining = matched
        .filter((message) => isBeforeCursor(message, cursor))
        .sort(byCreatedAtDesc);
      const page = remaining.slice(0, query.limit);
      return { total: matched.length, messages: page, hasMore: remaining.length > page.length };
    }
    return {
      total: matched.length,
      messages: matched.slice(query.offset, query.offset + query.limit),
      hasMore: query.offset + query.limit < matched.length,
    };
  }

  if (query.like) {
    where.push("(m.content LIKE ? ESCAPE ? OR m.from_number LIKE ? ESCAPE ? OR IFNULL(m.code, '') LIKE ? ESCAPE ?)");
    binds.push(query.like, "\\", query.like, "\\", query.like, "\\");
  }
  const whereSql = where.join(" AND ");
  const totalRow = await db
    .prepare(`SELECT COUNT(*) AS total FROM messages m JOIN devices d ON d.id = m.device_id WHERE ${whereSql}`)
    .bind(...binds)
    .first<{ total: number }>();
  const total = totalRow?.total ?? 0;

  if (cursor) {
    const listed = await db
      .prepare(
        `SELECT ${EXT_MESSAGE_COLUMNS}
         FROM messages m
         JOIN devices d ON d.id = m.device_id
         WHERE ${whereSql} AND (m.created_at < ? OR (m.created_at = ? AND m.id < ?))
         ORDER BY m.created_at DESC, m.id DESC
         LIMIT ?`,
      )
      .bind(...binds, cursor.createdAt, cursor.createdAt, cursor.id, query.limit + 1)
      .all<MessageRecord>();
    const rows = listed.results;
    return {
      total,
      messages: await revealRows(rows.slice(0, query.limit), query.contentKey),
      hasMore: rows.length > query.limit,
    };
  }

  const listed = await db
    .prepare(
      `SELECT ${EXT_MESSAGE_COLUMNS}
       FROM messages m
       JOIN devices d ON d.id = m.device_id
       WHERE ${whereSql}
       ORDER BY m.received_at DESC, m.created_at DESC
       LIMIT ? OFFSET ?`,
    )
    .bind(...binds, query.limit, query.offset)
    .all<MessageRecord>();
  return {
    total,
    messages: await revealRows(listed.results, query.contentKey),
    hasMore: query.offset + listed.results.length < total,
  };
}

export async function getExtMessage(
  db: D1Database,
  userId: string,
  messageId: string,
  scopeDeviceIds: string[], // empty = all devices
  contentKey: ContentKey,
): Promise<MessageView | null> {
  // A10: hidden GV messages stay hidden on the external detail path too —
  // same condition as the list/OTP queries, so a known ID returns 404.
  // The admin filtered view uses its own query and is unaffected.
  const where = ["m.id = ?", "d.user_id = ?", GV_NOT_HIDDEN_SQL];
  const binds: Array<string | number> = [messageId, userId];
  if (scopeDeviceIds.length > 0) {
    const placeholders = scopeDeviceIds.map(() => "?").join(", ");
    where.push(`m.device_id IN (${placeholders})`);
    binds.push(...scopeDeviceIds);
  }
  const row = await db
    .prepare(
      `SELECT ${EXT_MESSAGE_COLUMNS}
       FROM messages m
       JOIN devices d ON d.id = m.device_id
       WHERE ${where.join(" AND ")}`,
    )
    .bind(...binds)
    .first<MessageRecord>();
  return row ? revealMessage(row, contentKey) : null;
}

export async function getLatestExtOtp(
  db: D1Database,
  query: {
    userId: string;
    scopeDeviceIds: string[];
    deviceId: string | null;
    from: string | null;
    since: number | null;
    contentKey: ContentKey;
  },
): Promise<MessageView | null> {
  const where = ["d.user_id = ?", "m.code IS NOT NULL", "m.code != ''", GV_NOT_HIDDEN_SQL];
  const binds: Array<string | number> = [query.userId];
  if (query.scopeDeviceIds.length > 0) {
    const placeholders = query.scopeDeviceIds.map(() => "?").join(", ");
    where.push(`m.device_id IN (${placeholders})`);
    binds.push(...query.scopeDeviceIds);
  }
  if (query.deviceId) {
    where.push("m.device_id = ?");
    binds.push(query.deviceId);
  }
  if (query.from) {
    where.push("m.from_number = ?");
    binds.push(query.from);
  }
  if (query.since != null) {
    where.push("m.received_at >= ?");
    binds.push(query.since);
  }
  const row = await db
    .prepare(
      `SELECT ${EXT_MESSAGE_COLUMNS}
       FROM messages m
       JOIN devices d ON d.id = m.device_id
       WHERE ${where.join(" AND ")}
       ORDER BY m.received_at DESC, m.created_at DESC
       LIMIT 1`,
    )
    .bind(...binds)
    .first<MessageRecord>();
  return row ? revealMessage(row, query.contentKey) : null;
}

export async function listExtOtp(
  db: D1Database,
  query: {
    userId: string;
    scopeDeviceIds: string[];
    deviceId: string | null;
    from: string | null;
    since: number | null;
    until: number | null;
    limit: number;
    offset: number;
    contentKey: ContentKey;
    cursor?: ExtPageCursor | null;
    /** Null/undefined = all sources (the default); an empty array = none (04 §9). */
    sources?: string[] | null;
  },
): Promise<{ total: number; messages: MessageView[]; hasMore: boolean }> {
  const where = ["d.user_id = ?", "m.code IS NOT NULL", "m.code != ''", GV_NOT_HIDDEN_SQL];
  const binds: Array<string | number> = [query.userId];
  if (Array.isArray(query.sources)) {
    if (query.sources.length > 0) {
      where.push(`m.source_type IN (${query.sources.map(() => "?").join(", ")})`);
      binds.push(...query.sources);
    } else {
      where.push("0 = 1");
    }
  }
  if (query.scopeDeviceIds.length > 0) {
    const placeholders = query.scopeDeviceIds.map(() => "?").join(", ");
    where.push(`m.device_id IN (${placeholders})`);
    binds.push(...query.scopeDeviceIds);
  }
  if (query.deviceId) {
    where.push("m.device_id = ?");
    binds.push(query.deviceId);
  }
  if (query.from) {
    where.push("m.from_number = ?");
    binds.push(query.from);
  }
  if (query.since != null) {
    where.push("m.received_at >= ?");
    binds.push(query.since);
  }
  if (query.until != null) {
    where.push("m.received_at <= ?");
    binds.push(query.until);
  }
  const whereSql = where.join(" AND ");
  const totalRow = await db
    .prepare(`SELECT COUNT(*) AS total FROM messages m JOIN devices d ON d.id = m.device_id WHERE ${whereSql}`)
    .bind(...binds)
    .first<{ total: number }>();
  const total = totalRow?.total ?? 0;
  const cursor = query.cursor ?? null;

  if (cursor) {
    const listed = await db
      .prepare(
        `SELECT ${EXT_MESSAGE_COLUMNS}
         FROM messages m
         JOIN devices d ON d.id = m.device_id
         WHERE ${whereSql} AND (m.created_at < ? OR (m.created_at = ? AND m.id < ?))
         ORDER BY m.created_at DESC, m.id DESC
         LIMIT ?`,
      )
      .bind(...binds, cursor.createdAt, cursor.createdAt, cursor.id, query.limit + 1)
      .all<MessageRecord>();
    const rows = listed.results;
    return {
      total,
      messages: await revealRows(rows.slice(0, query.limit), query.contentKey),
      hasMore: rows.length > query.limit,
    };
  }

  const listed = await db
    .prepare(
      `SELECT ${EXT_MESSAGE_COLUMNS}
       FROM messages m
       JOIN devices d ON d.id = m.device_id
       WHERE ${whereSql}
       ORDER BY m.received_at DESC, m.created_at DESC
       LIMIT ? OFFSET ?`,
    )
    .bind(...binds, query.limit, query.offset)
    .all<MessageRecord>();
  return {
    total,
    messages: await revealRows(listed.results, query.contentKey),
    hasMore: query.offset + listed.results.length < total,
  };
}

export async function listExtDevices(
  db: D1Database,
  userId: string,
  scopeDeviceIds: string[], // empty = all devices
): Promise<DeviceRecord[]> {
  if (scopeDeviceIds.length > 0) {
    const placeholders = scopeDeviceIds.map(() => "?").join(", ");
    const result = await db
      .prepare(
        `SELECT id, user_id, name, platform, token_hash, token_version, last_seen_at, created_at
         FROM devices WHERE user_id = ? AND id IN (${placeholders})
         ORDER BY created_at DESC`,
      )
      .bind(userId, ...scopeDeviceIds)
      .all<DeviceRecord>();
    return result.results;
  }
  const result = await db
    .prepare(
      `SELECT id, user_id, name, platform, token_hash, token_version, last_seen_at, created_at
       FROM devices WHERE user_id = ? ORDER BY created_at DESC`,
    )
    .bind(userId)
    .all<DeviceRecord>();
  return result.results;
}

export async function getExtDevice(
  db: D1Database,
  userId: string,
  deviceId: string,
  scopeDeviceIds: string[], // empty = all devices
): Promise<DeviceRecord | null> {
  if (scopeDeviceIds.length > 0 && !scopeDeviceIds.includes(deviceId)) {
    return null;
  }
  return db
    .prepare(
      `SELECT id, user_id, name, platform, token_hash, token_version, last_seen_at, created_at
       FROM devices WHERE id = ? AND user_id = ?`,
    )
    .bind(deviceId, userId)
    .first<DeviceRecord>();
}

/**
 * Push-link view of one device for the external API: same scope semantics
 * as getExtDevice (out-of-scope reads as "not found"), plus the push state
 * and the stored-secret URL rebuilt exactly like listDevices does. The
 * pushUrl is a path only; callers prefix the request origin. An active
 * device whose secret was never stored (legacy rows) yields pushUrl null.
 */
export async function getExtDevicePush(
  db: D1Database,
  userId: string,
  deviceId: string,
  scopeDeviceIds: string[], // empty = all devices
  contentKey?: ContentKey,
): Promise<{ id: string; name: string; push: PushState; pushUrl: string | null } | null> {
  if (scopeDeviceIds.length > 0 && !scopeDeviceIds.includes(deviceId)) {
    return null;
  }
  const row = await db
    .prepare(
      `SELECT id, name, push_token_hash, push_revoked_at, push_token_enc
       FROM devices WHERE id = ? AND user_id = ?`,
    )
    .bind(deviceId, userId)
    .first<{
      id: string;
      name: string;
      push_token_hash: string | null;
      push_revoked_at: number | null;
      push_token_enc: string | null;
    }>();
  if (!row) return null;
  const push = pushState(row.push_token_hash, row.push_revoked_at);
  let pushUrl: string | null = null;
  if (push === "active" && row.push_token_enc) {
    const token = await revealPushSecret(contentKey, row.push_token_enc);
    if (token) pushUrl = `/api/v1/ingest/${token}`;
  }
  return { id: row.id, name: row.name, push, pushUrl };
}

// External (push-link/API/MCP) view only: the latest-message aggregate must
// ignore GV-hidden messages exactly like the external message detail and list
// queries, so a `devices:status`/`devices:read` token cannot infer hidden
// message arrival times. Admin views do not use this function. Device
// online/last-seen semantics (devices.last_seen_at) are independent and
// unchanged.
export async function getLastMessageTimeForDevice(db: D1Database, deviceId: string): Promise<number | null> {
  const row = await db
    .prepare(`SELECT MAX(m.received_at) AS last_at FROM messages m WHERE m.device_id = ? AND ${GV_NOT_HIDDEN_SQL}`)
    .bind(deviceId)
    .first<{ last_at: number | null }>();
  return row?.last_at ?? null;
}
