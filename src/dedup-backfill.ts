import { resolveContentKey } from "./crypto";
import { DEDUP_STATE_KEY, readSchemaMeta } from "./db";
import { resolveDedupKeys } from "./dedup-keys";
import { logInfo } from "./log";
import { fillHistoricalFingerprint, type HistoricalMessage } from "./message-dedup";

const CURSOR_KEY = "message_dedup_backfill_cursor";
const BATCH_SIZE = 50;

export async function backfillDedupBatch(env: Env): Promise<void> {
  if (env.DEDUP_BACKFILL !== "true") return;
  const contentKey = resolveContentKey(env.CONTENT_KEY);
  const keys = await resolveDedupKeys(env, contentKey);
  if (keys.state !== "protected") return;
  const cursor = await readSchemaMeta(env.DB, CURSOR_KEY);
  const marker = cursor === null ? { after: "", done: false } : JSON.parse(cursor) as { after: string; done: boolean };
  if (marker.done) return;

  const rows = await env.DB.prepare(
    `SELECT id, device_id, from_number, received_at, content, encrypted FROM messages
     WHERE id > ? AND dedup_hash_v2 IS NULL AND client_message_id IS NULL
     ORDER BY id LIMIT ?`,
  ).bind(marker.after, BATCH_SIZE).all<HistoricalMessage>();
  const counts = { updated: 0, unreadable: 0, skipped: 0 };
  for (const row of rows.results) {
    counts[await fillHistoricalFingerprint(env.DB, row, keys, contentKey)] += 1;
  }
  const next = JSON.stringify({
    after: rows.results.at(-1)?.id ?? marker.after,
    done: rows.results.length < BATCH_SIZE,
  });
  // Checkpoint only after the batch finishes. Repeating a partially completed
  // batch skips rows already filled. CAS prevents overlapping runs rewinding it.
  const checkpoint = await env.DB.prepare(
    `INSERT INTO schema_meta (key, value)
     SELECT ?1, ?2 WHERE (SELECT value FROM schema_meta WHERE key = ?3) = ?4
       AND (SELECT value FROM schema_meta WHERE key = ?1) IS ?5
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).bind(CURSOR_KEY, next, DEDUP_STATE_KEY, keys.marker, cursor).run();
  logInfo({ message: "dedup_backfill_batch", ...counts, checkpointed: Boolean(checkpoint.meta.changes) });
}
