import type { ContentKey } from "./crypto";
import { CONTENT_ENCRYPTION_REQUIRED_KEY, readContentEncryptionRequired, writeSchemaMeta } from "./db";
import { errorText, logError } from "./log";

declare global {
  interface Env {
    // Optional hard switch. It can turn protection on, never off.
    CONTENT_ENCRYPTION_REQUIRED?: string;
  }
}

export const ENCRYPTION_KEY_MISSING_ERROR = "内容加密已启用，缺少可用的加密密钥";
export const ENCRYPTION_KEY_INVALID_ERROR = "内容加密密钥无效";
export const ENCRYPTION_STATE_READ_ERROR = "内容加密状态读取失败";
export const ENCRYPTION_STATE_WRITE_ERROR = "内容加密状态保存失败";

export type ContentWriteDecision =
  | { action: "allow" }
  | {
      action: "reject";
      status: 500 | 503;
      error: string;
      reason: "invalid_key" | "key_missing";
    };

// Pure decision table: persistent protection state × resolved key.
// An invalid (non-empty but unusable) key always fails, matching the old 500.
export function decideContentWrite(
  key: ContentKey,
  required: boolean,
  forced: boolean,
): ContentWriteDecision {
  if (key.state === "invalid") {
    return { action: "reject", status: 500, error: ENCRYPTION_KEY_INVALID_ERROR, reason: "invalid_key" };
  }
  if ((required || forced) && key.state !== "on") {
    return { action: "reject", status: 503, error: ENCRYPTION_KEY_MISSING_ERROR, reason: "key_missing" };
  }
  return { action: "allow" };
}

export function contentEncryptionForced(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === "true";
}

export type ContentWriteGuard =
  | { ok: true }
  | { ok: false; status: 500 | 503; error: string };

// Fails closed: a read or write error on the protection marker refuses the SMS.
// The first usable key persists the marker so a later deploy without the key
// cannot fall back to plaintext. The write itself re-checks the marker (see
// insertMessage) to close the first-enable race.
export async function guardContentWrite(
  db: D1Database,
  key: ContentKey,
  forcedFlag: string | undefined,
): Promise<ContentWriteGuard> {
  let required: boolean;
  try {
    required = await readContentEncryptionRequired(db);
  } catch (error) {
    logError({ message: "content_guard_read_failed", error: errorText(error) });
    return { ok: false, status: 503, error: ENCRYPTION_STATE_READ_ERROR };
  }

  const decision = decideContentWrite(key, required, contentEncryptionForced(forcedFlag));
  if (decision.action === "reject") {
    logError({ message: "content_guard_rejected", reason: decision.reason });
    return { ok: false, status: decision.status, error: decision.error };
  }

  if (key.state === "on" && !required) {
    try {
      await writeSchemaMeta(db, CONTENT_ENCRYPTION_REQUIRED_KEY, "1");
    } catch (error) {
      logError({ message: "content_guard_write_failed", error: errorText(error) });
      return { ok: false, status: 503, error: ENCRYPTION_STATE_WRITE_ERROR };
    }
  }

  return { ok: true };
}
