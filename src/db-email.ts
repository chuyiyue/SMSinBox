// D1 persistence for the email intake tables (migration 0023).
// All queries are owner-scoped through the owning device's user_id.

export interface EmailDomainRow {
  id: string;
  domain: string;
  enabled: number;
  created_at: number;
  updated_at: number;
  last_probe_at: number | null;
}

export interface EmailAddressRow {
  id: string;
  device_id: string | null;
  domain_id: string;
  address: string;
  local_part: string;
  is_primary: number;
  enabled: number;
  revoked_at: number | null;
  created_at: number;
  updated_at: number;
  last_received_at: number | null;
}

export interface EmailSetupSessionRow {
  id: string;
  device_id: string | null;
  address_id: string | null;
  domain_id: string | null;
  purpose: string;
  probe_address: string | null;
  challenge_digest: string | null;
  encrypted_payload: string | null;
  status: string;
  expires_at: number;
  consumed_at: number | null;
  matched_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface DiagnosticCount {
  reason: string;
  count: number;
  last_seen_at: number;
}

export function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && error.message.includes("UNIQUE constraint failed");
}

// ─── Domains ────────────────────────────────────────────────────────────────

export async function listEmailDomains(db: D1Database): Promise<EmailDomainRow[]> {
  const result = await db
    .prepare(
      `SELECT id, domain, enabled, created_at, updated_at, last_probe_at
       FROM email_domains ORDER BY created_at ASC`,
    )
    .all<EmailDomainRow>();
  return result.results;
}

export async function findEmailDomain(db: D1Database, id: string): Promise<EmailDomainRow | null> {
  return db
    .prepare(
      `SELECT id, domain, enabled, created_at, updated_at, last_probe_at
       FROM email_domains WHERE id = ?`,
    )
    .bind(id)
    .first<EmailDomainRow>();
}

export async function findEmailDomainByName(db: D1Database, domain: string): Promise<EmailDomainRow | null> {
  return db
    .prepare(
      `SELECT id, domain, enabled, created_at, updated_at, last_probe_at
       FROM email_domains WHERE domain = ?`,
    )
    .bind(domain)
    .first<EmailDomainRow>();
}

export async function insertEmailDomain(
  db: D1Database,
  domain: { id: string; domain: string; enabled: boolean; now: number },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO email_domains (id, domain, enabled, created_at, updated_at, last_probe_at)
       VALUES (?, ?, ?, ?, ?, NULL)`,
    )
    .bind(domain.id, domain.domain, domain.enabled ? 1 : 0, domain.now, domain.now)
    .run();
}

export async function updateEmailDomain(
  db: D1Database,
  id: string,
  patch: { enabled?: boolean; lastProbeAt?: number | null },
): Promise<boolean> {
  const sets: string[] = ["updated_at = ?"];
  const binds: Array<string | number | null> = [Date.now()];
  if (patch.enabled !== undefined) {
    sets.push("enabled = ?");
    binds.push(patch.enabled ? 1 : 0);
  }
  if (patch.lastProbeAt !== undefined) {
    sets.push("last_probe_at = ?");
    binds.push(patch.lastProbeAt);
  }
  binds.push(id);
  const result = await db
    .prepare(`UPDATE email_domains SET ${sets.join(", ")} WHERE id = ?`)
    .bind(...binds)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function deleteEmailDomain(db: D1Database, id: string): Promise<boolean> {
  const result = await db.prepare("DELETE FROM email_domains WHERE id = ?").bind(id).run();
  return (result.meta.changes ?? 0) > 0;
}

export async function countDomainAddresses(db: D1Database, domainId: string): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS total FROM device_email_addresses
       WHERE domain_id = ? AND revoked_at IS NULL`,
    )
    .bind(domainId)
    .first<{ total: number }>();
  return row?.total ?? 0;
}

// ─── Addresses ──────────────────────────────────────────────────────────────

export async function listDeviceAddresses(db: D1Database, deviceId: string): Promise<EmailAddressRow[]> {
  const result = await db
    .prepare(
      `SELECT id, device_id, domain_id, address, local_part, is_primary, enabled, revoked_at,
              created_at, updated_at, last_received_at
       FROM device_email_addresses WHERE device_id = ?
       ORDER BY revoked_at IS NOT NULL, is_primary DESC, created_at ASC`,
    )
    .bind(deviceId)
    .all<EmailAddressRow>();
  return result.results;
}

// Routing lookup by exact lowercase address. Joins the device so the caller can
// confirm it is still enabled. A revoked address never matches.
export async function findRoutingAddress(
  db: D1Database,
  address: string,
): Promise<{ address: EmailAddressRow; domain: EmailDomainRow; deviceEnabled: boolean; deviceId: string | null } | null> {
  const row = await db
    .prepare(
      `SELECT a.id, a.device_id, a.domain_id, a.address, a.local_part, a.is_primary, a.enabled, a.revoked_at,
              a.created_at, a.updated_at, a.last_received_at,
              d.domain AS d_domain, d.enabled AS d_enabled, d.created_at AS d_created_at,
              d.updated_at AS d_updated_at, d.last_probe_at AS d_last_probe_at,
              (SELECT 1 FROM devices dv WHERE dv.id = a.device_id) AS device_exists
       FROM device_email_addresses a
       JOIN email_domains d ON d.id = a.domain_id
       WHERE a.address = ? AND a.revoked_at IS NULL`,
    )
    .bind(address)
    .first<
      EmailAddressRow & {
        d_domain: string;
        d_enabled: number;
        d_created_at: number;
        d_updated_at: number;
        d_last_probe_at: number | null;
        device_exists: number | null;
      }
    >();
  if (!row) return null;
  return {
    address: {
      id: row.id,
      device_id: row.device_id,
      domain_id: row.domain_id,
      address: row.address,
      local_part: row.local_part,
      is_primary: row.is_primary,
      enabled: row.enabled,
      revoked_at: row.revoked_at,
      created_at: row.created_at,
      updated_at: row.updated_at,
      last_received_at: row.last_received_at,
    },
    domain: {
      id: row.domain_id,
      domain: row.d_domain,
      enabled: row.d_enabled,
      created_at: row.d_created_at,
      updated_at: row.d_updated_at,
      last_probe_at: row.d_last_probe_at,
    },
    deviceEnabled: row.device_exists === 1,
    deviceId: row.device_id,
  };
}

export async function findDeviceAddress(
  db: D1Database,
  deviceId: string,
  addressId: string,
): Promise<EmailAddressRow | null> {
  return db
    .prepare(
      `SELECT id, device_id, domain_id, address, local_part, is_primary, enabled, revoked_at,
              created_at, updated_at, last_received_at
       FROM device_email_addresses WHERE id = ? AND device_id = ?`,
    )
    .bind(addressId, deviceId)
    .first<EmailAddressRow>();
}

export async function findAddressByString(db: D1Database, address: string): Promise<EmailAddressRow | null> {
  return db
    .prepare(
      `SELECT id, device_id, domain_id, address, local_part, is_primary, enabled, revoked_at,
              created_at, updated_at, last_received_at
       FROM device_email_addresses WHERE address = ?`,
    )
    .bind(address)
    .first<EmailAddressRow>();
}

// Insert a new address. When `primary`, the existing live primary (if any) is
// demoted in the same batch so the partial unique index never trips.
export async function insertDeviceAddress(
  db: D1Database,
  address: {
    id: string;
    deviceId: string;
    domainId: string;
    address: string;
    localPart: string;
    isPrimary: boolean;
    now: number;
  },
): Promise<void> {
  const statements: D1PreparedStatement[] = [];
  if (address.isPrimary) {
    statements.push(
      db
        .prepare(
          `UPDATE device_email_addresses SET is_primary = 0, updated_at = ?
           WHERE device_id = ? AND is_primary = 1 AND revoked_at IS NULL`,
        )
        .bind(address.now, address.deviceId),
    );
  }
  statements.push(
    db
      .prepare(
        `INSERT INTO device_email_addresses
           (id, device_id, domain_id, address, local_part, is_primary, enabled, revoked_at,
            created_at, updated_at, last_received_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, NULL, ?, ?, NULL)`,
      )
      .bind(
        address.id,
        address.deviceId,
        address.domainId,
        address.address,
        address.localPart,
        address.isPrimary ? 1 : 0,
        address.now,
        address.now,
      ),
  );
  await db.batch(statements);
}

// Revoke an address, writing a tombstone (row kept, revoked_at set, disabled).
// The unique address constraint keeps the string from ever being reused.
export async function revokeDeviceAddress(db: D1Database, deviceId: string, addressId: string, now: number): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE device_email_addresses
       SET revoked_at = ?, enabled = 0, is_primary = 0, updated_at = ?
       WHERE id = ? AND device_id = ? AND revoked_at IS NULL`,
    )
    .bind(now, now, addressId, deviceId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function promotePrimaryAddress(db: D1Database, deviceId: string, addressId: string, now: number): Promise<boolean> {
  const row = await findDeviceAddress(db, deviceId, addressId);
  if (!row || row.revoked_at !== null) return false;
  await db.batch([
    db
      .prepare(
        `UPDATE device_email_addresses SET is_primary = 0, updated_at = ?
         WHERE device_id = ? AND is_primary = 1 AND revoked_at IS NULL`,
      )
      .bind(now, deviceId),
    db
      .prepare("UPDATE device_email_addresses SET is_primary = 1, updated_at = ? WHERE id = ? AND device_id = ?")
      .bind(now, addressId, deviceId),
  ]);
  return true;
}

export async function setAddressEnabled(db: D1Database, deviceId: string, addressId: string, enabled: boolean): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE device_email_addresses SET enabled = ?, updated_at = ?
       WHERE id = ? AND device_id = ? AND revoked_at IS NULL`,
    )
    .bind(enabled ? 1 : 0, Date.now(), addressId, deviceId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function touchAddressReceived(db: D1Database, addressId: string, now: number): Promise<void> {
  await db
    .prepare("UPDATE device_email_addresses SET last_received_at = ? WHERE id = ?")
    .bind(now, addressId)
    .run();
}

// ─── Setup sessions ─────────────────────────────────────────────────────────

export async function insertSetupSession(
  db: D1Database,
  session: {
    id: string;
    deviceId: string | null;
    addressId: string | null;
    domainId: string | null;
    purpose: string;
    probeAddress: string | null;
    challengeDigest: string | null;
    encryptedPayload: string | null;
    expiresAt: number;
    now: number;
  },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO email_setup_sessions
         (id, device_id, address_id, domain_id, purpose, probe_address, challenge_digest,
          encrypted_payload, status, expires_at, consumed_at, matched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL, ?, ?)`,
    )
    .bind(
      session.id,
      session.deviceId,
      session.addressId,
      session.domainId,
      session.purpose,
      session.probeAddress,
      session.challengeDigest,
      session.encryptedPayload,
      session.expiresAt,
      session.now,
      session.now,
    )
    .run();
}

export async function findPendingSessionByAddress(
  db: D1Database,
  address: string,
  purposes: string[],
  now: number,
): Promise<EmailSetupSessionRow | null> {
  if (purposes.length === 0) return null;
  const placeholders = purposes.map(() => "?").join(", ");
  return db
    .prepare(
      `SELECT id, device_id, address_id, domain_id, purpose, probe_address, challenge_digest,
              encrypted_payload, status, expires_at, consumed_at, matched_at, created_at, updated_at
       FROM email_setup_sessions
       WHERE probe_address = ? AND purpose IN (${placeholders}) AND status = 'pending' AND expires_at > ?
       ORDER BY created_at DESC LIMIT 1`,
    )
    .bind(address, ...purposes, now)
    .first<EmailSetupSessionRow>();
}

export async function findSessionById(db: D1Database, id: string): Promise<EmailSetupSessionRow | null> {
  return db
    .prepare(
      `SELECT id, device_id, address_id, domain_id, purpose, probe_address, challenge_digest,
              encrypted_payload, status, expires_at, consumed_at, matched_at, created_at, updated_at
       FROM email_setup_sessions WHERE id = ?`,
    )
    .bind(id)
    .first<EmailSetupSessionRow>();
}

export async function listDeviceSessions(db: D1Database, deviceId: string): Promise<EmailSetupSessionRow[]> {
  const result = await db
    .prepare(
      `SELECT id, device_id, address_id, domain_id, purpose, probe_address, challenge_digest,
              encrypted_payload, status, expires_at, consumed_at, matched_at, created_at, updated_at
       FROM email_setup_sessions WHERE device_id = ?
       ORDER BY created_at DESC LIMIT 50`,
    )
    .bind(deviceId)
    .all<EmailSetupSessionRow>();
  return result.results;
}

export async function markSessionMatched(db: D1Database, id: string, now: number): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE email_setup_sessions SET status = 'matched', matched_at = ?, updated_at = ?
       WHERE id = ? AND status = 'pending'`,
    )
    .bind(now, now, id)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function consumeSession(db: D1Database, id: string, now: number): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE email_setup_sessions SET consumed_at = ?, updated_at = ?
       WHERE id = ? AND consumed_at IS NULL AND status = 'matched'`,
    )
    .bind(now, now, id)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function expireSessions(db: D1Database, now: number): Promise<void> {
  await db
    .prepare(
      `UPDATE email_setup_sessions SET status = 'expired', updated_at = ?
       WHERE status = 'pending' AND expires_at <= ?`,
    )
    .bind(now, now)
    .run();
}

// ─── Diagnostics ────────────────────────────────────────────────────────────

export async function recordDiagnostic(
  db: D1Database,
  deviceId: string,
  addressId: string | null,
  reason: string,
  now: number,
): Promise<void> {
  const day = new Date(now).toISOString().slice(0, 10);
  await db
    .prepare(
      `INSERT INTO email_diagnostic_daily (device_id, address_id, day, reason, count, last_seen_at)
       VALUES (?, ?, ?, ?, 1, ?)
       ON CONFLICT(device_id, day, reason)
       DO UPDATE SET count = count + 1, last_seen_at = excluded.last_seen_at`,
    )
    .bind(deviceId, addressId, day, reason, now)
    .run();
}

export async function listDiagnostics(db: D1Database, deviceId: string, sinceDay: string): Promise<DiagnosticCount[]> {
  const result = await db
    .prepare(
      `SELECT reason, SUM(count) AS count, MAX(last_seen_at) AS last_seen_at
       FROM email_diagnostic_daily
       WHERE device_id = ? AND day >= ?
       GROUP BY reason ORDER BY reason ASC`,
    )
    .bind(deviceId, sinceDay)
    .all<{ reason: string; count: number; last_seen_at: number }>();
  return result.results.map((row) => ({
    reason: row.reason,
    count: Number(row.count ?? 0),
    last_seen_at: Number(row.last_seen_at ?? 0),
  }));
}

export async function purgeOldDiagnostics(db: D1Database, beforeDay: string): Promise<void> {
  await db.prepare("DELETE FROM email_diagnostic_daily WHERE day < ?").bind(beforeDay).run();
}

export async function purgeDeliveryKeys(db: D1Database, before: number): Promise<void> {
  await db.prepare("DELETE FROM email_delivery_keys WHERE created_at < ?").bind(before).run();
}
