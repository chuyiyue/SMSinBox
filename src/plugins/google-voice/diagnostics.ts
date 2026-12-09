// Anonymous passive diagnostics (v5 §6): reasons and counts only, never
// bodies, senders, subjects or MIME. Aggregated per address per day,
// retained 7 days. The visible states derive from these counts plus the
// address rows — the absence of mail never means "offline" or "route broken".
import { errorText, logError } from "../../log";

export type DiagnosticReason =
  | "valid_sms"
  | "duplicate"
  | "keyword_filtered"
  | "source_filtered"
  | "gmail_confirmation"
  | "irrelevant"
  | "auth_failed"
  | "unverified_stored"
  | "unparsed"
  | "rate_limited"
  | "unsupported"
  | "too_large";

export const DIAGNOSTIC_RETENTION_DAYS = 7;

export async function bumpDiagnostic(
  db: D1Database,
  addressId: string,
  reason: DiagnosticReason,
  now: number,
): Promise<void> {
  const day = new Date(now).toISOString().slice(0, 10);
  try {
    await db
      .prepare(
        `INSERT INTO gv_diagnostic_daily (address_id, day, reason, count, last_seen_at)
         VALUES (?, ?, ?, 1, ?)
         ON CONFLICT(address_id, day, reason) DO UPDATE SET count = count + 1, last_seen_at = excluded.last_seen_at`,
      )
      .bind(addressId, day, reason, now)
      .run();
  } catch (error) {
    // Diagnostics must never break intake.
    logError({ message: "gv_diagnostic_failed", error: errorText(error) });
  }
}

export interface DiagnosticSummary {
  address_id: string;
  counts: Record<string, number>;
  last_seen_at: number | null;
}

export async function readDiagnostics(db: D1Database, addressId: string): Promise<DiagnosticSummary> {
  const result = await db
    .prepare("SELECT reason, SUM(count) AS total, MAX(last_seen_at) AS last_seen_at FROM gv_diagnostic_daily WHERE address_id = ?")
    .bind(addressId)
    .all<{ reason: string; total: number; last_seen_at: number | null }>();
  const counts: Record<string, number> = {};
  let lastSeen: number | null = null;
  for (const row of result.results) {
    counts[row.reason] = Number(row.total ?? 0);
    if (row.last_seen_at !== null && (lastSeen === null || row.last_seen_at > lastSeen)) lastSeen = row.last_seen_at;
  }
  return { address_id: addressId, counts, last_seen_at: lastSeen };
}

export async function pruneDiagnostics(db: D1Database, now: number): Promise<void> {
  const cutoff = new Date(now - DIAGNOSTIC_RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  try {
    await db.prepare("DELETE FROM gv_diagnostic_daily WHERE day < ?").bind(cutoff).run();
  } catch (error) {
    logError({ message: "gv_diagnostic_prune_failed", error: errorText(error) });
  }
}
