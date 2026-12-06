// Isolated Gmail verification inbox (02 v4 §7). Confirmation mails land here
// instead of the SMS inbox: admin-only, per-account, short retention (24 h),
// never stored in a listable SMS view, never logged. The payload stays sealed
// with CONTENT_KEY and only ever decrypts for the admin detail response.
import type { PluginContext } from "../core/types";

export interface VerificationRow {
  id: string;
  account_id: string;
  address_id: string;
  encrypted_payload: string;
  source_state: string;
  expires_at: number;
  consumed_at: number | null;
  created_at: number;
}

export interface VerificationView {
  id: string;
  account_id: string;
  address_id: string;
  source_state: string;
  expires_at: number;
  consumed_at: number | null;
  created_at: number;
  /** Decrypted payload (code and/or validated Google link) — admin detail only. */
  code: string | null;
  link: string | null;
}

export const VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;

export async function recordVerification(
  db: D1Database,
  input: { accountId: string; addressId: string; encrypted: string; sourceTrusted: boolean },
  now: number,
): Promise<VerificationRow> {
  const row: VerificationRow = {
    id: crypto.randomUUID(),
    account_id: input.accountId,
    address_id: input.addressId,
    encrypted_payload: input.encrypted,
    source_state: input.sourceTrusted ? "trusted" : "unverified_source",
    expires_at: now + VERIFICATION_TTL_MS,
    consumed_at: null,
    created_at: now,
  };
  await db
    .prepare(
      `INSERT INTO gv_verifications (id, account_id, address_id, encrypted_payload, source_state, expires_at, consumed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
    )
    .bind(row.id, row.account_id, row.address_id, row.encrypted_payload, row.source_state, row.expires_at, row.created_at)
    .run();
  return row;
}

/** List the inbox for one account (or all accounts when accountId is empty). */
export async function listVerifications(ctx: PluginContext, accountId: string): Promise<VerificationView[]> {
  const rows = accountId
    ? await ctx.env.DB
      .prepare("SELECT * FROM gv_verifications WHERE account_id = ? ORDER BY created_at DESC LIMIT 50")
      .bind(accountId)
      .all<VerificationRow>()
    : await ctx.env.DB
      .prepare("SELECT * FROM gv_verifications ORDER BY created_at DESC LIMIT 50")
      .all<VerificationRow>();
  const views: VerificationView[] = [];
  for (const row of rows.results) {
    let code: string | null = null;
    let link: string | null = null;
    const opened = await ctx.openSecret(row.encrypted_payload);
    if (opened) {
      try {
        const payload = JSON.parse(opened) as { code?: string; link?: string };
        code = typeof payload.code === "string" ? payload.code : null;
        link = typeof payload.link === "string" ? payload.link : null;
      } catch {
        // A damaged payload shows as an unreadable entry, never as an error.
      }
    }
    views.push({
      id: row.id,
      account_id: row.account_id,
      address_id: row.address_id,
      source_state: row.source_state,
      expires_at: row.expires_at,
      consumed_at: row.consumed_at,
      created_at: row.created_at,
      code,
      link,
    });
  }
  return views;
}

/** Mark one entry consumed; returns false when already consumed or missing. */
export async function consumeVerification(
  db: D1Database,
  verificationId: string,
  now: number,
): Promise<boolean> {
  const result = await db
    .prepare("UPDATE gv_verifications SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL")
    .bind(now, verificationId)
    .run();
  return Boolean(result.meta.changes);
}

/** Prune expired entries (the scheduler calls this; retention stays short). */
export async function pruneVerifications(db: D1Database, now: number): Promise<void> {
  await db.prepare("DELETE FROM gv_verifications WHERE expires_at < ?").bind(now - 60 * 60 * 1000).run();
}
