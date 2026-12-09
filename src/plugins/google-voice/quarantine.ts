// Quarantined mail storage (receive-first intake, Roye 2026-12-09). Accepted
// mail that is not a Voice SMS shape — non-Voice mail, MMS, voicemail,
// unparsable or bodyless MIME — is kept here in full for the admin: sender,
// subject, body, classification, source verdict and time. It is never stored
// as an SMS and never masquerades as one; the admin can read, release or
// delete each entry. Content follows the messages encryption policy: sealed
// with CONTENT_KEY when it is configured, plaintext otherwise.
import { errorText, logError } from "../../log";

export type QuarantineClassification = "irrelevant" | "unsupported" | "unparsed" | "no_body" | "malformed";
export type SourceState = "trusted" | "unverified" | "uncertain";

/** Generous: quarantined mail must never be the thing that got lost. */
const MAX_CONTENT_CHARS = 16 * 1024;
export const QUARANTINE_RETENTION_DAYS = 30;

export interface QuarantineInput {
  addressId: string;
  sender: string;
  subject: string;
  content: string;
  classification: QuarantineClassification;
  detail: string | null;
  sourceState: SourceState;
}

export async function storeQuarantined(ctx: {
  env: Env;
  now: number;
  sealSecret(plaintext: string): Promise<string | null>;
}, input: QuarantineInput): Promise<void> {
  const bounded = input.content.slice(0, MAX_CONTENT_CHARS);
  const sealed = await ctx.sealSecret(bounded);
  try {
    await ctx.env.DB
      .prepare(
        `INSERT INTO gv_quarantine (id, address_id, sender, subject, content, encrypted, classification, detail, source_state, released, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      )
      .bind(
        crypto.randomUUID(),
        input.addressId,
        input.sender,
        input.subject,
        sealed ?? bounded,
        sealed ? 1 : 0,
        input.classification,
        input.detail,
        input.sourceState,
        ctx.now,
      )
      .run();
  } catch (error) {
    logError({ message: "gv_quarantine_store_failed", error: errorText(error) });
  }
}

interface QuarantineRow {
  id: string;
  address_id: string;
  sender: string;
  subject: string;
  content: string;
  encrypted: number;
  classification: string;
  detail: string | null;
  source_state: string;
  released: number;
  created_at: number;
}

export interface QuarantineView {
  id: string;
  address_id: string;
  sender: string;
  subject: string;
  content: string;
  classification: string;
  detail: string | null;
  source_state: string;
  released: boolean;
  created_at: number;
}

export async function listQuarantine(
  db: D1Database,
  open: (stored: string) => Promise<string | null>,
  addressId: string,
): Promise<QuarantineView[]> {
  const rows = addressId
    ? await db
      .prepare(
        "SELECT id, address_id, sender, subject, content, encrypted, classification, detail, source_state, released, created_at FROM gv_quarantine WHERE address_id = ? ORDER BY created_at DESC LIMIT 100",
      )
      .bind(addressId)
      .all<QuarantineRow>()
    : await db
      .prepare(
        "SELECT id, address_id, sender, subject, content, encrypted, classification, detail, source_state, released, created_at FROM gv_quarantine ORDER BY created_at DESC LIMIT 100",
      )
      .all<QuarantineRow>();
  const views: QuarantineView[] = [];
  for (const row of rows.results) {
    let content = row.content;
    if (row.encrypted === 1) {
      const opened = await open(row.content);
      if (opened !== null) content = opened;
    }
    views.push({
      id: row.id,
      address_id: row.address_id,
      sender: row.sender,
      subject: row.subject,
      content,
      classification: row.classification,
      detail: row.detail,
      source_state: row.source_state,
      released: row.released === 1,
      created_at: row.created_at,
    });
  }
  return views;
}

/** Mark one quarantined mail as reviewed by the admin (kept, never deleted). */
export async function releaseQuarantine(db: D1Database, id: string): Promise<boolean> {
  const result = await db
    .prepare("UPDATE gv_quarantine SET released = 1 WHERE id = ? AND released = 0")
    .bind(id)
    .run();
  return Boolean(result.meta.changes);
}

export async function deleteQuarantine(db: D1Database, id: string): Promise<boolean> {
  const result = await db.prepare("DELETE FROM gv_quarantine WHERE id = ?").bind(id).run();
  return Boolean(result.meta.changes);
}

/** Retention; pruned from the plugin's scheduled housekeeping. */
export async function pruneQuarantine(db: D1Database, now: number): Promise<void> {
  try {
    await db
      .prepare("DELETE FROM gv_quarantine WHERE created_at < ?")
      .bind(now - QUARANTINE_RETENTION_DAYS * 24 * 60 * 60 * 1000)
      .run();
  } catch (error) {
    logError({ message: "gv_quarantine_prune_failed", error: errorText(error) });
  }
}
