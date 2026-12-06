// Per-dimension setup checks (02 v4 §9). The wizard and the email path both
// write here; a user confirmation and an actually received message are two
// different evidence types and never collapse into one boolean.
export type CheckType = "domain" | "route" | "gmail_forward" | "sms_positive" | "negative_observation";
export type CheckStatus = "pending" | "user_confirmed" | "passed" | "failed" | "observed" | "untested";
export type CheckEvidence = "user_confirmation" | "received_message";

export const CHECK_TYPES: readonly CheckType[] = ["domain", "route", "gmail_forward", "sms_positive", "negative_observation"];

export interface SetupCheckRow {
  account_id: string;
  check_type: CheckType;
  status: CheckStatus;
  evidence_type: string;
  error_code: string | null;
  checked_at: number;
}

export class CheckError extends Error {}

function validStatus(status: string): status is CheckStatus {
  return ["pending", "user_confirmed", "passed", "failed", "observed", "untested"].includes(status);
}

/**
 * Record one check. A real received message can always overwrite a user
 * confirmation (evidence upgrades); a user confirmation never downgrades a
 * passed check — "外部操作未经证实不得显示为已验证" cuts both ways.
 */
export async function recordCheck(
  db: D1Database,
  input: { accountId: string; checkType: CheckType; status: CheckStatus; evidence: CheckEvidence; errorCode?: string | null },
  now: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO gv_setup_checks (account_id, check_type, status, evidence_type, error_code, checked_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(account_id, check_type) DO UPDATE SET
         status = CASE
           WHEN excluded.evidence_type = 'received_message' THEN excluded.status
           WHEN gv_setup_checks.evidence_type = 'received_message' AND excluded.evidence_type = 'user_confirmation'
             THEN gv_setup_checks.status
           ELSE excluded.status
         END,
         evidence_type = CASE
           WHEN excluded.evidence_type = 'received_message' THEN 'received_message'
           WHEN gv_setup_checks.evidence_type = 'received_message' AND excluded.evidence_type = 'user_confirmation'
             THEN gv_setup_checks.evidence_type
           ELSE 'user_confirmation'
         END,
         error_code = excluded.error_code,
         checked_at = excluded.checked_at`,
    )
    .bind(input.accountId, input.checkType, input.status, input.evidence, input.errorCode ?? null, now)
    .run();
}

/** Parse a user-confirmation request body into a safe check update. */
export function parseUserConfirmation(body: Record<string, unknown>): { checkType: CheckType; status: CheckStatus } {
  const checkType = String(body.check_type ?? "");
  if (!(CHECK_TYPES as readonly string[]).includes(checkType)) throw new CheckError("检查项无效");
  const status = String(body.status ?? "");
  // A user can only ever record confirmations/observations, never "passed".
  if (status !== "user_confirmed" && status !== "observed" && status !== "untested") {
    throw new CheckError("该状态只能由实际接收结果记录");
  }
  return { checkType: checkType as CheckType, status: validStatus(status) ? status : "user_confirmed" };
}

/** Latest check per dimension; missing rows read as "untested". */
export async function readChecks(db: D1Database, accountId: string): Promise<Record<CheckType, SetupCheckRow | null>> {
  const rows = await db
    .prepare("SELECT account_id, check_type, status, evidence_type, error_code, checked_at FROM gv_setup_checks WHERE account_id = ?")
    .bind(accountId)
    .all<SetupCheckRow>();
  const out = {
    domain: null,
    route: null,
    gmail_forward: null,
    sms_positive: null,
    negative_observation: null,
  } as Record<CheckType, SetupCheckRow | null>;
  for (const row of rows.results) out[row.check_type] = row;
  return out;
}
