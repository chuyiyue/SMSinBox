// Email intake settings + diagnostics helpers.
//
// The global switch lives in schema_meta. Absent or "0" means the feature is
// OFF, which is the default: inbound mail is refused (not stored) until an
// administrator explicitly enables it.

import { readSchemaMeta, writeSchemaMeta } from "../../db";

export const EMAIL_INTAKE_ENABLED_KEY = "email_intake_enabled";
export const EMAIL_INTAKE_DOMAIN_KEY = "email_intake_default_domain_id";

export async function isEmailIntakeEnabled(env: Env): Promise<boolean> {
  try {
    return (await readSchemaMeta(env.DB, EMAIL_INTAKE_ENABLED_KEY)) === "1";
  } catch {
    // A read failure must not silently enable intake.
    return false;
  }
}

export async function setEmailIntakeEnabled(db: D1Database, enabled: boolean): Promise<void> {
  await writeSchemaMeta(db, EMAIL_INTAKE_ENABLED_KEY, enabled ? "1" : "0");
}

export async function getDefaultDomainId(db: D1Database): Promise<string | null> {
  try {
    return await readSchemaMeta(db, EMAIL_INTAKE_DOMAIN_KEY);
  } catch {
    return null;
  }
}

export async function setDefaultDomainId(db: D1Database, domainId: string | null): Promise<void> {
  if (domainId === null) {
    await db.prepare("DELETE FROM schema_meta WHERE key = ?").bind(EMAIL_INTAKE_DOMAIN_KEY).run();
    return;
  }
  await writeSchemaMeta(db, EMAIL_INTAKE_DOMAIN_KEY, domainId);
}

// Reasons recorded in email_diagnostic_daily. Every rejection maps to one, so
// operators see counts without ever seeing message content.
export type DiagnosticReason =
  | "stored"
  | "duplicate"
  | "unknown_address"
  | "revoked_address"
  | "address_disabled"
  | "domain_disabled"
  | "intake_disabled"
  | "auth_failed"
  | "auth_unverified"
  | "too_large"
  | "parse_failed"
  | "unrelated"
  | "mms_unsupported"
  | "voicemail_unsupported"
  | "rate_limited"
  | "elapsed_budget"
  | "db_error";

export const DIAGNOSTIC_REASONS: DiagnosticReason[] = [
  "stored",
  "duplicate",
  "unknown_address",
  "revoked_address",
  "address_disabled",
  "domain_disabled",
  "intake_disabled",
  "auth_failed",
  "auth_unverified",
  "too_large",
  "parse_failed",
  "unrelated",
  "mms_unsupported",
  "voicemail_unsupported",
  "rate_limited",
  "elapsed_budget",
  "db_error",
];
