// D1 conditional lease. Scheduled and polled work uses it so two overlapping
// invocations (cron + page poll, or two cron runs) never process the same task
// twice (§7). The lease is a single conditional UPDATE, so concurrency is
// resolved by the database, not by timing in the worker.
import type { LeaseHandle } from "./types";

export async function acquireLease(
  db: D1Database,
  key: string,
  ttlMs: number,
  now: number,
): Promise<LeaseHandle | null> {
  const id = crypto.randomUUID();
  const until = now + ttlMs;
  const result = await db
    .prepare(
      `INSERT INTO plugin_task_leases (task_key, lease_id, lease_until, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(task_key) DO UPDATE SET lease_id = excluded.lease_id,
         lease_until = excluded.lease_until, updated_at = excluded.updated_at
       WHERE plugin_task_leases.lease_until <= ?`,
    )
    .bind(key, id, until, now, now)
    .run();
  if (!result.meta.changes) return null;
  return {
    key,
    id,
    until,
    release: async () => {
      // Release only our own lease; another holder must keep theirs.
      await db
        .prepare("DELETE FROM plugin_task_leases WHERE task_key = ? AND lease_id = ?")
        .bind(key, id)
        .run();
    },
  };
}

/** Extend a held lease; false when it was lost to another holder. */
export async function renewLease(db: D1Database, handle: LeaseHandle, ttlMs: number, now: number): Promise<boolean> {
  const result = await db
    .prepare("UPDATE plugin_task_leases SET lease_until = ?, updated_at = ? WHERE task_key = ? AND lease_id = ?")
    .bind(now + ttlMs, now, handle.key, handle.id)
    .run();
  return Boolean(result.meta.changes);
}
