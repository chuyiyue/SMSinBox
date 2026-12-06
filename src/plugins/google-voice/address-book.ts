// Domain and mailbox address book for Google Voice email intake.
//
// Security model: the envelope recipient (the mailbox address) is the routing
// authenticator. A random address is a `gv` prefix plus 8 base32 chars with no
// symbols (40 bits of entropy, about a trillion combinations), known only to the
// intended Gmail forwarder, so knowing it is what authorizes a send. Custom addresses are
// predictable and are NOT treated as a credential.
//
// Addresses are never re-used: revoking writes a tombstone that reserves the
// string forever, so a stale Gmail forward cannot leak into a different device.
import { errorText, logError } from "../../log";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
// Labels per RFC 1123 + the punycode form of IDNA labels (xn--...).
const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const DOMAIN_RE = new RegExp(`^(?:${LABEL}\\.)+(?:${LABEL}|xn--[a-z0-9-]{2,59})$`);
const CUSTOM_RE = /^[a-z0-9](?:[a-z0-9._-]{0,62})[a-z0-9]$/;
const RESERVED_PREFIXES = ["admin", "postmaster", "abuse", "root", "noreply", "no-reply"];
const MAX_ADDRESS_BYTES = 64;

export interface DomainRow {
  id: string;
  domain: string;
  enabled: number;
  created_at: number;
  updated_at: number;
  last_probe_at: number | null;
  mode: string;
  zone_id: string | null;
  is_default: number;
  dns_checked_at: number | null;
}

export interface AddressRow {
  id: string;
  device_id: string;
  domain_id: string;
  address: string;
  is_primary: number;
  enabled: number;
  revoked_at: number | null;
  created_at: number;
  updated_at: number;
  last_received_at: number | null;
}

export class AddressBookError extends Error {}

export type DomainMode = "per-address" | "catch-all";

/**
 * IDNA-normalize a domain (02 v4 §3): trim, lowercase, reject URL/path syntax,
 * then let the URL parser map any non-ASCII label to its punycode form.
 */
export function normalizeDomain(raw: string): string {
  const trimmed = raw.trim().toLowerCase().replace(/\u3002/g, ".");
  if (trimmed.length === 0) throw new AddressBookError("域名格式无效");
  if (/[/:?#@]/.test(trimmed)) throw new AddressBookError("域名不能包含 URL 或路径字符");
  let host: string;
  try {
    host = new URL(`http://${trimmed}`).hostname.replace(/\.$/, "");
  } catch {
    throw new AddressBookError("域名格式无效");
  }
  if (host.length === 0 || host.length > 253 || !DOMAIN_RE.test(host)) {
    throw new AddressBookError("域名格式无效");
  }
  return host;
}

export function normalizeDomainMode(raw: unknown): DomainMode {
  return raw === "catch-all" ? "catch-all" : "per-address";
}

/** Random local part: `gv` + 8 base32 chars, no symbols (40 bits from 5 random bytes). */
export function randomLocalPart(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(5));
  let output = "";
  let bits = 0;
  let acc = 0;
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return `gv${output.slice(0, 8)}`;
}

/** Custom local part: lowercase ASCII, no leading/trailing dot, no `..`. */
export function validateCustomLocalPart(raw: string): string {
  const value = raw.trim().toLowerCase();
  if (value.length === 0 || BufferByteLength(value) > MAX_ADDRESS_BYTES) {
    throw new AddressBookError("地址长度需要 1 到 64 字节");
  }
  if (value.startsWith(".") || value.endsWith(".") || value.includes("..")) {
    throw new AddressBookError("地址不能以点开头或结尾，也不能包含连续的点");
  }
  if (value.includes("+")) throw new AddressBookError("不支持加号别名");
  if (!CUSTOM_RE.test(value)) throw new AddressBookError("地址只能包含小写字母、数字、连字符、下划线和受限的点");
  if (RESERVED_PREFIXES.some((prefix) => value === prefix || value.startsWith(`${prefix}.`))) {
    throw new AddressBookError("该地址使用了保留前缀");
  }
  return value;
}

function BufferByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

export function addressFor(localPart: string, domain: string): string {
  return `${localPart}@${domain}`;
}

// ── Domains ────────────────────────────────────────────────────────────────

export async function listDomains(db: D1Database): Promise<DomainRow[]> {
  const result = await db
    .prepare(
      `SELECT id, domain, enabled, created_at, updated_at, last_probe_at, mode, zone_id, is_default, dns_checked_at
       FROM gv_email_domains ORDER BY created_at ASC`,
    )
    .all<DomainRow>();
  return result.results;
}

export async function addDomain(
  db: D1Database,
  domain: string,
  now: number,
  options: { mode?: DomainMode; zoneId?: string | null; isDefault?: boolean } = {},
): Promise<DomainRow> {
  const normalized = normalizeDomain(domain);
  const existing = await db.prepare("SELECT id FROM gv_email_domains WHERE domain = ?").bind(normalized).first<{ id: string }>();
  if (existing) throw new AddressBookError("域名已存在");
  const mode = options.mode ?? "per-address";
  const zoneId = typeof options.zoneId === "string" && options.zoneId.trim() ? options.zoneId.trim().slice(0, 128) : null;
  const row: DomainRow = {
    id: crypto.randomUUID(),
    domain: normalized,
    enabled: 1,
    created_at: now,
    updated_at: now,
    last_probe_at: null,
    mode,
    zone_id: zoneId,
    is_default: 0,
    dns_checked_at: null,
  };
  await db.batch([
    // Only one default domain at a time (02 v4 §3).
    options.isDefault
      ? db.prepare("UPDATE gv_email_domains SET is_default = 0, updated_at = ?").bind(now)
      : db.prepare("SELECT 1"),
    db
      .prepare(
        `INSERT INTO gv_email_domains
         (id, domain, enabled, created_at, updated_at, last_probe_at, mode, zone_id, is_default, dns_checked_at)
         VALUES (?, ?, 1, ?, ?, NULL, ?, ?, ?, NULL)`,
      )
      .bind(row.id, row.domain, now, now, mode, zoneId, options.isDefault ? 1 : 0),
  ]);
  // A first domain becomes the default by convenience, never silently after that.
  if (!options.isDefault) {
    const total = await db.prepare("SELECT COUNT(*) AS total FROM gv_email_domains").first<{ total: number }>();
    if ((total?.total ?? 0) === 1) {
      await db.prepare("UPDATE gv_email_domains SET is_default = 1 WHERE id = ?").bind(row.id).run();
      row.is_default = 1;
    }
  }
  return row;
}

export async function setDomainEnabled(db: D1Database, id: string, enabled: boolean, now: number): Promise<boolean> {
  const result = await db
    .prepare("UPDATE gv_email_domains SET enabled = ?, updated_at = ? WHERE id = ?")
    .bind(enabled ? 1 : 0, now, id)
    .run();
  return Boolean(result.meta.changes);
}

/** Update v4 §3 options: routing mode, optional zone id, default marker. */
export async function setDomainOptions(
  db: D1Database,
  id: string,
  options: { mode?: DomainMode; zoneId?: string | null; isDefault?: boolean; dnsCheckedAt?: number },
  now: number,
): Promise<DomainRow | null> {
  const existing = await findDomain(db, id);
  if (!existing) return null;
  const mode = options.mode ?? normalizeDomainMode(existing.mode);
  const zoneId = options.zoneId !== undefined
    ? (typeof options.zoneId === "string" && options.zoneId.trim() ? options.zoneId.trim().slice(0, 128) : null)
    : existing.zone_id;
  const isDefault = options.isDefault ?? existing.is_default === 1;
  const dnsCheckedAt = options.dnsCheckedAt !== undefined ? options.dnsCheckedAt : existing.dns_checked_at;
  await db.batch([
    isDefault ? db.prepare("UPDATE gv_email_domains SET is_default = 0, updated_at = ?").bind(now) : db.prepare("SELECT 1"),
    db
      .prepare(
        "UPDATE gv_email_domains SET mode = ?, zone_id = ?, is_default = ?, dns_checked_at = ?, updated_at = ? WHERE id = ?",
      )
      .bind(mode, zoneId, isDefault ? 1 : 0, dnsCheckedAt, now, id),
  ]);
  return findDomain(db, id);
}

/** Refuse deleting a domain that still has live addresses behind it. */
export async function deleteDomain(db: D1Database, id: string, now: number): Promise<{ ok: true } | { ok: false; bound: number }> {
  const bound = await db
    .prepare("SELECT COUNT(*) AS total FROM gv_device_addresses WHERE domain_id = ? AND revoked_at IS NULL")
    .bind(id)
    .first<{ total: number }>();
  if ((bound?.total ?? 0) > 0) return { ok: false, bound: bound?.total ?? 0 };
  await db.prepare("DELETE FROM gv_email_domains WHERE id = ?").bind(id).run();
  void now;
  return { ok: true };
}

export async function findDomain(db: D1Database, id: string): Promise<DomainRow | null> {
  return db
    .prepare(
      `SELECT id, domain, enabled, created_at, updated_at, last_probe_at, mode, zone_id, is_default, dns_checked_at
       FROM gv_email_domains WHERE id = ?`,
    )
    .bind(id)
    .first<DomainRow>();
}

// ── Addresses ──────────────────────────────────────────────────────────────

export interface CreateAddressInput {
  deviceId: string;
  domainId: string;
  mode: "random" | "custom";
  localPart?: string;
  isPrimary?: boolean;
  now: number;
}

export async function createAddress(db: D1Database, input: CreateAddressInput): Promise<AddressRow> {
  const domain = await findDomain(db, input.domainId);
  if (!domain) throw new AddressBookError("域名不存在");
  if (domain.enabled !== 1) throw new AddressBookError("域名已停用");

  const existingCount = await db
    .prepare("SELECT COUNT(*) AS total FROM gv_device_addresses WHERE device_id = ? AND revoked_at IS NULL")
    .bind(input.deviceId)
    .first<{ total: number }>();
  const isPrimary = input.isPrimary ?? (existingCount?.total ?? 0) === 0;

  // Up to 5 attempts for a random collision; custom collisions are permanent.
  const attempts = input.mode === "random" ? 5 : 1;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const localPart = input.mode === "random" ? randomLocalPart() : validateCustomLocalPart(input.localPart ?? "");
    const address = addressFor(localPart, domain.domain);
    if (await addressTaken(db, address)) {
      if (input.mode === "custom") throw new AddressBookError("该地址已被占用");
      continue;
    }
    const row: AddressRow = {
      id: crypto.randomUUID(),
      device_id: input.deviceId,
      domain_id: domain.id,
      address,
      is_primary: isPrimary ? 1 : 0,
      enabled: 1,
      revoked_at: null,
      created_at: input.now,
      updated_at: input.now,
      last_received_at: null,
    };
    try {
      await db.batch([
        // Only one live primary per device; demote any current primary atomically.
        isPrimary
          ? db
            .prepare("UPDATE gv_device_addresses SET is_primary = 0, updated_at = ? WHERE device_id = ? AND is_primary = 1 AND revoked_at IS NULL")
            .bind(input.now, input.deviceId)
          : db.prepare("SELECT 1"),
        db
          .prepare(
            `INSERT INTO gv_device_addresses
             (id, device_id, domain_id, address, is_primary, enabled, revoked_at, created_at, updated_at, last_received_at)
             VALUES (?, ?, ?, ?, ?, 1, NULL, ?, ?, NULL)`,
          )
          .bind(row.id, row.device_id, row.domain_id, row.address, row.is_primary, input.now, input.now),
      ]);
      return row;
    } catch (error) {
      if (isUniqueViolation(error) && input.mode === "random") continue;
      throw error;
    }
  }
  throw new AddressBookError("无法生成唯一地址，请重试");
}

export async function addressTaken(db: D1Database, address: string): Promise<boolean> {
  const live = await db.prepare("SELECT 1 FROM gv_device_addresses WHERE address = ?").bind(address).first();
  if (live) return true;
  const tomb = await db.prepare("SELECT 1 FROM gv_address_tombstones WHERE address = ?").bind(address).first();
  return Boolean(tomb);
}

export async function listAddressesForDevice(db: D1Database, deviceId: string): Promise<AddressRow[]> {
  const result = await db
    .prepare(
      "SELECT * FROM gv_device_addresses WHERE device_id = ? AND revoked_at IS NULL ORDER BY is_primary DESC, created_at ASC",
    )
    .bind(deviceId)
    .all<AddressRow>();
  return result.results;
}

export interface ResolvedAddress {
  address: AddressRow;
  domain: DomainRow;
}

/**
 * Envelope-recipient lookup: exact, case-insensitive, live rows only.
 * The account (v4 §9) must also be in an intake state: paused and archived
 * accounts refuse mail, drafts are setting up and must be able to receive
 * their own route probes.
 */
export async function resolveIncomingAddress(db: D1Database, recipient: string): Promise<ResolvedAddress | null> {
  const address = recipient.trim().toLowerCase();
  if (!address.includes("@")) return null;
  const row = await db
    .prepare(
      `SELECT a.* FROM gv_device_addresses a
       JOIN gv_accounts c ON c.device_id = a.device_id
       WHERE a.address = ? AND a.revoked_at IS NULL
         AND c.state IN ('draft', 'setting_up', 'active')`,
    )
    .bind(address)
    .first<AddressRow>();
  if (!row || row.enabled !== 1) return null;
  const domain = await findDomain(db, row.domain_id);
  if (!domain || domain.enabled !== 1) return null;
  return { address: row, domain };
}

export async function revokeAddress(db: D1Database, deviceId: string, addressId: string, now: number): Promise<boolean> {
  const row = await db
    .prepare("SELECT id, address, is_primary FROM gv_device_addresses WHERE id = ? AND device_id = ? AND revoked_at IS NULL")
    .bind(addressId, deviceId)
    .first<{ id: string; address: string; is_primary: number }>();
  if (!row) return false;
  // Tombstone first so the address can never be handed out between the two writes.
  await db.batch([
    db
      .prepare(
        "INSERT INTO gv_address_tombstones (address, device_id, revoked_at) VALUES (?, ?, ?) ON CONFLICT(address) DO NOTHING",
      )
      .bind(row.address, deviceId, now),
    db
      .prepare("UPDATE gv_device_addresses SET revoked_at = ?, enabled = 0, is_primary = 0, updated_at = ? WHERE id = ?")
      .bind(now, now, row.id),
  ]);
  return true;
}

/** Promote an existing live address to primary, demoting the others atomically. */
export async function setPrimaryAddress(db: D1Database, deviceId: string, addressId: string, now: number): Promise<boolean> {
  const row = await db
    .prepare("SELECT id FROM gv_device_addresses WHERE id = ? AND device_id = ? AND revoked_at IS NULL")
    .bind(addressId, deviceId)
    .first<{ id: string }>();
  if (!row) return false;
  await db.batch([
    db
      .prepare("UPDATE gv_device_addresses SET is_primary = 0, updated_at = ? WHERE device_id = ? AND is_primary = 1 AND revoked_at IS NULL")
      .bind(now, deviceId),
    db.prepare("UPDATE gv_device_addresses SET is_primary = 1, updated_at = ? WHERE id = ?").bind(now, row.id),
  ]);
  return true;
}

export async function touchAddressReceived(db: D1Database, addressId: string, now: number): Promise<void> {
  try {
    await db.prepare("UPDATE gv_device_addresses SET last_received_at = ? WHERE id = ?").bind(now, addressId).run();
  } catch (error) {
    logError({ message: "gv_address_touch_failed", error: errorText(error) });
  }
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && error.message.includes("UNIQUE constraint failed");
}
