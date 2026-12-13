import { contentEncryptionForced, decideContentWrite } from "./content-guard";
import { decryptString, resolveContentKey } from "./crypto";
import {
  CHANNEL_GUARD_CREDENTIAL_PAUSE_MS,
  CHANNEL_GUARD_COOLDOWN_CAP_MS,
  CHANNEL_GUARD_MAX_INFLIGHT,
  CONTENT_ENCRYPTION_REQUIRED_KEY,
  clearChannelGuard,
  messageRetentionCutoff,
  pauseChannel,
  setChannelCooldown,
  touchDevice,
} from "./db";
import { logError } from "./log";
import {
  channelFromRow, defaultDeps, deliverOutboxChannel, NOTIFY_RETRY_AFTER_CAP_MS, NOTIFY_TIMEOUT_MS, NotifyDeliveryError, renderNotification, scheduleNotify,
  type NotifyDeps,
} from "./notify";
import type { NotifyChannelRow } from "./types";

declare global {
  interface Env {
    NOTIFY_MAX_ATTEMPTS?: string;
  }
}

const LEASE_MS = 60_000;
/** B05: outbox tasks older than this are discarded, never delivered. */
const MAX_TASK_AGE_MS = 24 * 60 * 60 * 1000;

interface Candidate {
  id: string;
  attempts: number;
  channel_id: string;
  created_at: number;
  next_allowed_at: number | null;
  paused_until: number | null;
  guard_failures: number;
}

interface NotificationMessage {
  from_number: string;
  device_name: string;
  received_at: number;
  content: string;
  code: string | null;
  encrypted: number;
  translated_content: string | null;
  source_lang: string | null;
  encryption_required: number;
  locale: "zh-CN" | "en";
}

type Outcome =
  | { status: "sent"; code: null }
  | { status: "failed" | "canceled"; code: string }
  | { status: "pending"; code: string; nextAttemptAt: number };

export async function touchSmsDevice(env: Env, deviceId: string, now: number): Promise<void> {
  try {
    await touchDevice(env.DB, deviceId, now);
  } catch {
    console.warn(JSON.stringify({ level: "warn", message: "sms_device_presence_failed", device_id: deviceId }));
  }
}

export function scheduleSmsNotifications(
  ctx: { waitUntil(promise: Promise<unknown>): void },
  env: Env,
  messageId: string,
): void {
  scheduleNotify(ctx, () => dispatchNotifications(env, messageId));
}

export async function dispatchNotifications(
  env: Env,
  messageId: string | null = null,
  deps: NotifyDeps = defaultDeps(),
): Promise<void> {
  const maxAttempts = Number(env.NOTIFY_MAX_ATTEMPTS);
  const limit = Number.isInteger(maxAttempts) && maxAttempts >= 1 && maxAttempts <= 10 ? maxAttempts : 5;
  const now = Date.now();
  // B05: the candidate query joins the channel-level guard state, so the
  // cooldown / pause / concurrency decisions are shared across tasks and
  // inbound requests, not per task.
  const candidates = await env.DB.prepare(
    `SELECT o.id, o.attempts, o.channel_id, o.created_at,
            c.next_allowed_at, c.paused_until, c.guard_failures
     FROM notify_outbox o JOIN notify_channels c ON c.id = o.channel_id
     WHERE o.status = 'pending' AND o.next_attempt_at <= ?
     ${messageId === null ? "" : "AND o.message_id = ?"}
     ORDER BY o.next_attempt_at, o.id LIMIT ?`,
  ).bind(now, ...(messageId === null ? [10] : [messageId, 8])).all<Candidate>();
  const rows = candidates.results ?? [];

  // Per-channel in-flight count (tasks holding a live lease), shared across
  // everything this dispatch (and any concurrent cron tick) is doing.
  const channelIds = [...new Set(rows.map((row) => row.channel_id))];
  const inflight = new Map<string, number>();
  if (channelIds.length > 0) {
    const placeholders = channelIds.map(() => "?").join(", ");
    const counts = await env.DB.prepare(
      `SELECT channel_id, COUNT(*) AS n FROM notify_outbox
       WHERE status = 'pending' AND lease_until IS NOT NULL AND lease_until > ?
         AND channel_id IN (${placeholders}) GROUP BY channel_id`,
    ).bind(now, ...channelIds).all<{ channel_id: string; n: number }>();
    for (const row of counts.results ?? []) inflight.set(row.channel_id, row.n);
  }

  const runnable: Candidate[] = [];
  for (const candidate of rows) {
    // B05: discard over-age tasks instead of delivering stale notifications.
    if (candidate.created_at < now - MAX_TASK_AGE_MS) {
      await env.DB.prepare(
        "UPDATE notify_outbox SET status = 'canceled', last_error_code = 'stale', updated_at = ? WHERE id = ? AND status = 'pending'",
      ).bind(now, candidate.id).run();
      continue;
    }
    // Credential-paused channel: leave the task pending; a config update
    // clears the pause and the task becomes due again.
    if (candidate.paused_until !== null && candidate.paused_until > now) continue;
    // Channel-wide cooldown: push the task out to the shared next-allowed time.
    if (candidate.next_allowed_at !== null && candidate.next_allowed_at > now) {
      await env.DB.prepare(
        "UPDATE notify_outbox SET next_attempt_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'",
      ).bind(candidate.next_allowed_at, now, candidate.id).run();
      continue;
    }
    // Per-channel concurrency cap; while the channel still has failures only
    // one probe may be in flight (recovery放行少量探测).
    const cap = candidate.guard_failures > 0 ? 1 : CHANNEL_GUARD_MAX_INFLIGHT;
    if ((inflight.get(candidate.channel_id) ?? 0) >= cap) continue;
    inflight.set(candidate.channel_id, (inflight.get(candidate.channel_id) ?? 0) + 1);
    runnable.push(candidate);
  }

  // Limit concurrent connections and leave room in the request subrequest
  // budget for intake and recognition. Cron recovers any remaining channels.
  for (let offset = 0; offset < runnable.length; offset += 4) {
    await Promise.all(runnable.slice(offset, offset + 4).map(async (candidate) => {
      try {
        await dispatchOne(env, candidate, limit, deps);
      } catch {
        logError({ message: "notify_outbox_dispatch_failed", task_id: candidate.id });
      } finally {
        inflight.set(candidate.channel_id, Math.max(0, (inflight.get(candidate.channel_id) ?? 1) - 1));
      }
    }));
  }
}

async function dispatchOne(env: Env, candidate: Candidate, limit: number, deps: NotifyDeps): Promise<void> {
  const now = Date.now();
  const leaseId = crypto.randomUUID();
  const exhausted = candidate.attempts >= limit;
  const claim = env.DB.prepare(
    `UPDATE notify_outbox SET attempts = attempts + ?, updated_at = ?, lease_id = ?,
            lease_until = ?, next_attempt_at = ?
     WHERE id = ? AND attempts = ? AND status = 'pending'
       AND next_attempt_at <= ? AND (lease_until IS NULL OR lease_until <= ?)`,
  ).bind(exhausted ? 0 : 1, now, leaseId, now + LEASE_MS, now + LEASE_MS,
    candidate.id, candidate.attempts, now, now);
  if (exhausted) {
    if ((await claim.run()).meta.changes) {
      await finish(env.DB, candidate.id, leaseId, { status: "failed", code: "attempts_exhausted" });
    }
    return;
  }

  const read = env.DB.prepare(
    `SELECT m.from_number, d.name AS device_name, m.received_at, m.content, m.code, m.encrypted,
            m.translated_content, m.source_lang, o.locale,
            EXISTS (SELECT 1 FROM schema_meta WHERE key = ? AND value = '1') AS encryption_required
     FROM notify_outbox o JOIN messages m ON m.id = o.message_id JOIN devices d ON d.id = m.device_id
     WHERE o.id = ? AND o.lease_id = ? AND m.created_at >= ?`,
  ).bind(CONTENT_ENCRYPTION_REQUIRED_KEY, candidate.id, leaseId, messageRetentionCutoff(now, env.RETENTION_DAYS));
  const [claimed, readResult] = await env.DB.batch<NotificationMessage>([claim, read]);
  if (!claimed?.meta.changes) return;

  const message = readResult?.results[0];
  const outcome = message
    ? await attemptDelivery(env, candidate, leaseId, message, candidate.attempts + 1, limit, deps)
    : { status: "canceled", code: "message_unavailable" } as const;
  await finish(env.DB, candidate.id, leaseId, outcome);
}

async function attemptDelivery(
  env: Env, candidate: Candidate, leaseId: string, message: NotificationMessage, attempt: number, limit: number, deps: NotifyDeps,
): Promise<Outcome> {
  const id = candidate.id;
  const key = resolveContentKey(env.CONTENT_KEY);
  const decision = decideContentWrite(key, Boolean(message.encryption_required),
    contentEncryptionForced(env.CONTENT_ENCRYPTION_REQUIRED));
  if (decision.action === "reject" || (message.encrypted === 1 && key.state !== "on")) {
    return retry("content_key_unavailable", attempt, limit);
  }
  const open = (value: string | null) => value !== null && message.encrypted === 1 && key.state === "on"
    ? decryptString(key.raw, value)
    : value;
  const [content, code, translatedContent] = await Promise.all([
    open(message.content), open(message.code), open(message.translated_content),
  ]);
  if (content === null || (code === null && message.code !== null) ||
      (translatedContent === null && message.translated_content !== null)) {
    return retry("content_decryption_failed", attempt, limit);
  }

  const now = Date.now();
  // Revalidate after decryption, before opening an outbound connection.
  const row = await env.DB.prepare(
    `SELECT c.*, o.lease_until,
            EXISTS (SELECT 1 FROM schema_meta WHERE key = ? AND value = '1') AS encryption_required
     FROM notify_outbox o JOIN messages m ON m.id = o.message_id
     JOIN devices d ON d.id = m.device_id JOIN notify_channels c ON c.id = o.channel_id AND c.user_id = d.user_id
     WHERE o.id = ? AND o.lease_id = ? AND c.enabled != 0 AND m.created_at >= ?`,
  ).bind(CONTENT_ENCRYPTION_REQUIRED_KEY, id, leaseId, messageRetentionCutoff(now, env.RETENTION_DAYS))
    .first<NotifyChannelRow & { lease_until: number; encryption_required: number }>();
  if (!row) return { status: "canceled", code: "delivery_unavailable" };
  if (row.lease_until <= Date.now() + NOTIFY_TIMEOUT_MS) return retry("lease_expiring", attempt, limit);
  if (row.encryption_required && key.state !== "on") return retry("content_key_unavailable", attempt, limit);
  const channel = channelFromRow(row);
  if (!channel) return { status: "failed", code: "invalid_channel" };

  const payload = renderNotification({
    from: message.from_number,
    content,
    code,
    deviceName: message.device_name,
    receivedAt: message.received_at,
    translatedContent,
    sourceLang: message.source_lang,
    locale: message.locale,
  });
  try {
    await deliverOutboxChannel(channel, payload, id, deps);
    // B05: a success clears the channel guard — cooldown, pause and the probe
    // concurrency all reset, cross-task.
    await clearChannelGuard(env.DB, candidate.channel_id);
    return { status: "sent", code: null };
  } catch (error) {
    if (!(error instanceof NotifyDeliveryError)) throw error;
    const now = Date.now();
    if (error.code === "http_401" || error.code === "http_403") {
      // Credential-class failure: pause the whole channel (every task on it)
      // until the config is updated; the task stays pending for the probe.
      const until = now + CHANNEL_GUARD_CREDENTIAL_PAUSE_MS;
      await pauseChannel(env.DB, candidate.channel_id, until);
      return { status: "pending", code: error.code, nextAttemptAt: until };
    }
    if (error.retryable) {
      // 429 / transient: share a bounded cooldown across every destination on
      // this channel — Retry-After (already capped) wins, else exponential
      // backoff off the channel's failure streak, capped overall.
      const backoff = Math.min(
        30_000 * 2 ** Math.max(0, row.guard_failures ?? 0) * (1 + Math.random() * 0.5),
        CHANNEL_GUARD_COOLDOWN_CAP_MS,
      );
      const delay = Math.min(
        Math.max(Math.ceil(Math.max(backoff, error.retryAfterMs)), 1_000),
        CHANNEL_GUARD_COOLDOWN_CAP_MS,
      );
      await setChannelCooldown(env.DB, candidate.channel_id, now + delay);
      return retry(error.code, attempt, limit, Math.min(error.retryAfterMs || 0, NOTIFY_RETRY_AFTER_CAP_MS), delay);
    }
    return { status: "failed", code: error.code };
  }
}

function retry(code: string, attempt: number, limit: number, retryAfterMs = 0, channelDelayMs = 0): Outcome {
  if (attempt >= limit) return { status: "failed", code };
  const delay = Math.min(30_000 * 2 ** (attempt - 1) * (1 + Math.random() * 0.5), CHANNEL_GUARD_COOLDOWN_CAP_MS);
  const now = Date.now();
  return { status: "pending", code, nextAttemptAt: Math.min(Number.MAX_SAFE_INTEGER, now + Math.ceil(Math.max(delay, retryAfterMs, channelDelayMs))) };
}

async function finish(db: D1Database, id: string, leaseId: string, outcome: Outcome): Promise<void> {
  const now = Date.now();
  await db.batch([
    db.prepare(
      `INSERT INTO push_logs (id, user_id, channel_id, channel_name, channel_kind, source, message_id, preview, ok, error, created_at)
       SELECT ?, c.user_id, c.id, COALESCE(NULLIF(c.note, ''), c.kind), c.kind, 'sms', o.message_id,
              '', ?, ?, ?
       FROM notify_outbox o JOIN notify_channels c ON c.id = o.channel_id
       WHERE o.id = ? AND o.lease_id = ?`,
    ).bind(crypto.randomUUID(), outcome.status === "sent" ? 1 : 0, outcome.code, now, id, leaseId),
    db.prepare(
      `UPDATE notify_outbox SET status = ?, last_error_code = ?, next_attempt_at = ?, updated_at = ?,
              lease_id = NULL, lease_until = NULL WHERE id = ? AND lease_id = ?`,
    ).bind(outcome.status, outcome.code, outcome.status === "pending" ? outcome.nextAttemptAt : now, now, id, leaseId),
  ]);
}
