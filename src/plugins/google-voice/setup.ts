// Setup/diagnostic sessions for the five-step wizard (§GV §5).
//
// A session ties a short-lived random marker to one address. The marker has a
// non-secret prefix and a random token; we store the token's digest for the
// record and the marker itself so a probe can be matched. The marker is a test
// probe, never a credential (it can only consume an open session on an address
// that already passed source authentication and address routing).
import { sha256Hex } from "../../auth";

export type SetupPurpose = "routing" | "sms_test" | "negative_test";

export interface SetupSession {
  id: string;
  device_id: string;
  address_id: string;
  purpose: SetupPurpose;
  challenge_marker: string;
  challenge_digest: string;
  encrypted_confirmation: string | null;
  expires_at: number;
  consumed_at: number | null;
  created_at: number;
}

export interface CreatedSession {
  session: SetupSession;
  /** The marker the admin must include in the external test message. */
  challenge: string;
}

export async function createSession(
  db: D1Database,
  input: { deviceId: string; addressId: string; purpose: SetupPurpose; ttlMinutes: number; now: number },
): Promise<CreatedSession> {
  const marker = challengeText(input.purpose);
  const ttl = Math.min(Math.max(input.ttlMinutes, 5), 60) * 60 * 1000;
  const session: SetupSession = {
    id: crypto.randomUUID(),
    device_id: input.deviceId,
    address_id: input.addressId,
    purpose: input.purpose,
    challenge_marker: marker,
    challenge_digest: await sha256Hex(marker),
    encrypted_confirmation: null,
    expires_at: input.now + ttl,
    consumed_at: null,
    created_at: input.now,
  };
  await db
    .prepare(
      `INSERT INTO gv_setup_sessions
       (id, device_id, address_id, purpose, challenge_marker, challenge_digest, encrypted_confirmation, expires_at, consumed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?)`,
    )
    .bind(
      session.id,
      session.device_id,
      session.address_id,
      session.purpose,
      session.challenge_marker,
      session.challenge_digest,
      session.expires_at,
      session.created_at,
    )
    .run();
  return { session, challenge: marker };
}

function challengeText(purpose: SetupPurpose): string {
  const bytes = crypto.getRandomValues(new Uint8Array(5));
  const token = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 8).toUpperCase();
  if (purpose === "negative_test") return `SMSinBox negative probe ${token}`;
  return `SMSinBox test ${token}`;
}

export async function findSession(db: D1Database, deviceId: string, sessionId: string): Promise<SetupSession | null> {
  return db
    .prepare("SELECT * FROM gv_setup_sessions WHERE id = ? AND device_id = ?")
    .bind(sessionId, deviceId)
    .first<SetupSession>();
}

export async function findOpenSessionForAddress(
  db: D1Database,
  addressId: string,
  now: number,
): Promise<SetupSession | null> {
  return db
    .prepare(
      "SELECT * FROM gv_setup_sessions WHERE address_id = ? AND consumed_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 1",
    )
    .bind(addressId, now)
    .first<SetupSession>();
}

/** All open sessions for an address (several purposes may run in parallel). */
export async function findOpenSessionsForAddress(
  db: D1Database,
  addressId: string,
  now: number,
): Promise<SetupSession[]> {
  const rows = await db
    .prepare(
      "SELECT * FROM gv_setup_sessions WHERE address_id = ? AND consumed_at IS NULL AND expires_at > ? ORDER BY created_at DESC",
    )
    .bind(addressId, now)
    .all<SetupSession>();
  return rows.results;
}

/** True only when the incoming text contains this session's exact marker. */
export function matchesChallenge(session: SetupSession, content: string): boolean {
  return session.challenge_marker.length > 0 && content.includes(session.challenge_marker);
}

export async function setConfirmation(db: D1Database, sessionId: string, encrypted: string): Promise<void> {
  await db
    .prepare("UPDATE gv_setup_sessions SET encrypted_confirmation = ? WHERE id = ? AND consumed_at IS NULL")
    .bind(encrypted, sessionId)
    .run();
}

export async function consumeSession(db: D1Database, sessionId: string, now: number): Promise<boolean> {
  const result = await db
    .prepare("UPDATE gv_setup_sessions SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL AND expires_at > ?")
    .bind(now, sessionId, now)
    .run();
  return Boolean(result.meta.changes);
}

export async function pruneSessions(db: D1Database, now: number): Promise<void> {
  // Keep nothing past expiry + a day, on either open or consumed rows.
  await db.prepare("DELETE FROM gv_setup_sessions WHERE expires_at < ?").bind(now - 24 * 60 * 60 * 1000).run();
}

/** Latest session per purpose for a device (GV §5.2 status model). */
export async function latestSessionsByPurpose(
  db: D1Database,
  deviceId: string,
  now: number,
): Promise<Record<SetupPurpose, SetupSession | null>> {
  const rows = await db
    .prepare(
      `SELECT * FROM gv_setup_sessions
       WHERE device_id = ? AND expires_at > ?
       ORDER BY created_at DESC`,
    )
    .bind(deviceId, now)
    .all<SetupSession>();
  const out: Record<SetupPurpose, SetupSession | null> = { routing: null, sms_test: null, negative_test: null };
  for (const row of rows.results) {
    if (out[row.purpose] === null) out[row.purpose] = row;
  }
  return out;
}

export interface DeviceSetupStatus {
  routing_status: "not_started" | "probe_passed" | "pending";
  forwarding_confirmation_status: "none" | "received" | "consumed";
  sms_test_status: "not_started" | "passed" | "pending";
  negative_test_status: "not_started" | "observed" | "clear" | "skipped";
  /** Derived overall state; never claims more than the evidence shows. */
  overall: "待配置" | "待验证" | "已验证可收件" | "存在警告";
}

/**
 * Derive the §5.2 evidence-based status. A consumed sms_test means a real,
 * authenticated SMS arrived and matched the challenge; a confirmation payload
 * on an open session means Gmail's confirmation mail was received (NOT that
 * the admin completed the confirmation in Gmail).
 */
export async function deriveSetupStatus(db: D1Database, deviceId: string, now: number): Promise<DeviceSetupStatus> {
  const sessions = await latestSessionsByPurpose(db, deviceId, now);
  const routing = sessions.routing;
  const smsTest = sessions.sms_test;
  const negative = sessions.negative_test;
  const status: DeviceSetupStatus = {
    routing_status: routing ? (routing.consumed_at ? "probe_passed" : "pending") : "not_started",
    forwarding_confirmation_status: "none",
    sms_test_status: smsTest ? (smsTest.consumed_at ? "passed" : "pending") : "not_started",
    negative_test_status: negative ? (negative.consumed_at ? "observed" : "skipped") : "not_started",
    overall: "待配置",
  };
  if (routing?.encrypted_confirmation) status.forwarding_confirmation_status = "received";
  if (routing?.consumed_at) status.forwarding_confirmation_status = "consumed";
  if (status.sms_test_status === "passed") status.overall = "已验证可收件";
  else if (status.routing_status === "probe_passed" || status.forwarding_confirmation_status !== "none") status.overall = "待验证";
  return status;
}

/** A minimal, verified-looking HTTPS confirmation hint (never fetched). */
export function isGoogleConfirmationLink(raw: string): boolean {
  // Only an exact Google mail-settings host + path is surfaced; anything else
  // is ignored so we never display an attacker-controlled URL as "the link".
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return false;
    if (url.hostname !== "mail.google.com") return false;
    return /^\/mail\/u\/\d+\/(?:mail_?forward|settings)/.test(url.pathname);
  } catch {
    return false;
  }
}
