// Domain and mailbox address book for Google Voice email intake (v5 §2).
//
// Security model: the envelope recipient (the mailbox address) is the routing
// authenticator. A random address is a `gv` prefix plus 8 base32 chars with no
// symbols, known only to the intended Gmail forwarder, so knowing it is what
// authorizes a send. Custom addresses are predictable and are NOT treated as
// a credential.
//
// Addresses are never re-used: deleting or editing away an address writes a
// reservation (tombstone) in the same batch, so a stale Gmail forward can
// never leak into a different address (v5 §2.2).
import { errorText, logError } from "../../log";
import { createVirtualDevice } from "./virtual-device";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
// Labels per RFC 1123 + the punycode form of IDNA labels (xn--...).
const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const DOMAIN_RE = new RegExp(`^(?:${LABEL}\\.)+(?:${LABEL}|xn--[a-z0-9-]{2,59})$`);
const CUSTOM_RE = /^[a-z0-9](?:[a-z0-9._-]{0,62})[a-z0-9]$/;
const RANDOM_RE = /^gv[a-z2-7]{8}$/;
const RESERVED_PREFIXES = ["admin", "postmaster", "abuse", "root", "noreply", "no-reply"];
const MAX_ADDRESS_BYTES = 64;

export interface DomainRow {
  id: string;
  domain: string;
  enabled: number;
  created_at: number;
  updated_at: number;
  mode: string;
  is_default: number;
}

export interface AddressRow {
  id: string;
  device_id: string;
  domain_id: string;
  address: string;
  enabled: number;
  revoked_at: number | null;
  created_at: number;
  updated_at: number;
  last_received_at: number | null;
  /** Optional display name (v5 §2); never part of the address. */
  name: string | null;
  /** Optimistic concurrency for edits (v5 §8). */
  revision: number;
  /** Owner; used only to keep the virtual source device consistent. */
  user_id: string | null;
}

export class AddressBookError extends Error {
  constructor(message: string, readonly code = "ADDRESS_INVALID") {
    super(message);
  }
}

/** A stable conflict the admin can act on (v5 §2.1/§11): 409, never overwrite. */
export class AddressConflictError extends AddressBookError {
  constructor(message: string, code = "ADDRESS_TAKEN") {
    super(message, code);
  }
}

export type DomainMode = "per-address" | "catch-all";

/**
 * IDNA-normalize a domain: trim, lowercase, reject URL/path syntax, then let
 * the URL parser map any non-ASCII label to its punycode form.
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

/** A client-generated auto preview must have the exact deployed shape. */
export function isAutoLocalPart(value: string): boolean {
  return RANDOM_RE.test(value);
}

/** Custom local part: lowercase ASCII, no leading/trailing dot, no `..`. */
export function validateCustomLocalPart(raw: string): string {
  const value = raw.trim().toLowerCase();
  if (value.length === 0 || byteLength(value) > MAX_ADDRESS_BYTES) {
    throw new AddressBookError("地址长度需要 1 到 64 字节");
  }
  if (value.startsWith(".") || value.endsWith(".") || value.includes("..")) {
    throw new AddressBookError("地址不能以点开头或结尾，也不能包含连续的点");
  }
  if (value.includes("+")) throw new AddressBookError("不支持加号别名");
  if (!CUSTOM_RE.test(value)) {
    throw new AddressBookError("地址只能包含小写字母、数字、连字符、下划线和受限的点");
  }
  if (RESERVED_PREFIXES.some((prefix) => value === prefix || value.startsWith(`${prefix}.`))) {
    throw new AddressBookError("该地址使用了保留前缀");
  }
  return value;
}

/** Optional address display name (v5 §2): free text, 0–64 chars. */
export function validateAddressName(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw new AddressBookError("名称格式无效");
  const value = raw.trim();
  if (value.length === 0) return null;
  if (value.length > 64) throw new AddressBookError("名称最长 64 个字符");
  return value;
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

export function addressFor(localPart: string, domain: string): string {
  return `${localPart}@${domain}`;
}

// ── Domains ────────────────────────────────────────────────────────────────

export async function listDomains(db: D1Database): Promise<DomainRow[]> {
  const result = await db
    .prepare(
      "SELECT id, domain, enabled, created_at, updated_at, mode, is_default FROM gv_email_domains ORDER BY created_at ASC",
    )
    .all<DomainRow>();
  return result.results;
}

export async function addDomain(db: D1Database, domain: string, now: number): Promise<DomainRow> {
  const normalized = normalizeDomain(domain);
  const existing = await db.prepare("SELECT id FROM gv_email_domains WHERE domain = ?").bind(normalized).first<{ id: string }>();
  if (existing) throw new AddressConflictError("域名已存在", "DOMAIN_TAKEN");
  const row: DomainRow = {
    id: crypto.randomUUID(),
    domain: normalized,
    enabled: 1,
    created_at: now,
    updated_at: now,
    mode: "per-address",
    is_default: 0,
  };
  await db
    .prepare(
      "INSERT INTO gv_email_domains (id, domain, enabled, created_at, updated_at, mode, is_default) VALUES (?, ?, 1, ?, ?, 'per-address', 0)",
    )
    .bind(row.id, row.domain, now, now)
    .run();
  return row;
}

export async function setDomainEnabled(db: D1Database, id: string, enabled: boolean, now: number): Promise<boolean> {
  const result = await db
    .prepare("UPDATE gv_email_domains SET enabled = ?, updated_at = ? WHERE id = ?")
    .bind(enabled ? 1 : 0, now, id)
    .run();
  return Boolean(result.meta.changes);
}

/** Refuse deleting a domain that still has live addresses behind it (v5 §2.2). */
export async function deleteDomain(db: D1Database, id: string): Promise<{ ok: true } | { ok: false; bound: number }> {
  const bound = await db
    .prepare("SELECT COUNT(*) AS total FROM gv_device_addresses WHERE domain_id = ? AND revoked_at IS NULL")
    .bind(id)
    .first<{ total: number }>();
  if ((bound?.total ?? 0) > 0) return { ok: false, bound: bound?.total ?? 0 };
  await db.prepare("DELETE FROM gv_email_domains WHERE id = ?").bind(id).run();
  return { ok: true };
}

export async function findDomain(db: D1Database, id: string): Promise<DomainRow | null> {
  return db
    .prepare("SELECT id, domain, enabled, created_at, updated_at, mode, is_default FROM gv_email_domains WHERE id = ?")
    .bind(id)
    .first<DomainRow>();
}

// ── Addresses ──────────────────────────────────────────────────────────────

export interface CreateAddressInput {
  userId: string;
  domainId: string;
  mode: "auto" | "custom";
  /** The client-side preview for auto mode; regenerated server-side on conflict. */
  localPart?: string;
  name?: unknown;
  now: number;
}

/**
 * Create one address (v5 §2.1). The saved address is enabled immediately —
 * external routing is guidance, not a gate. The virtual source device is an
 * adapter detail: one stable device per new address, never exposed as a
 * management object.
 */
export async function createAddress(db: D1Database, input: CreateAddressInput): Promise<AddressRow> {
  const domain = await findDomain(db, input.domainId);
  if (!domain) throw new AddressBookError("域名不存在", "DOMAIN_NOT_FOUND");
  if (domain.enabled !== 1) throw new AddressBookError("域名已停用");

  const name = validateAddressName(input.name);
  // Up to 5 attempts for an auto collision; a custom conflict is permanent.
  const attempts = input.mode === "auto" ? 5 : 1;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    let localPart: string;
    if (input.mode === "auto") {
      const preview = attempt === 0 && input.localPart ? input.localPart.trim().toLowerCase() : "";
      localPart = preview && isAutoLocalPart(preview) && !(await addressTaken(db, addressFor(preview, domain.domain)))
        ? preview
        : randomLocalPart();
    } else {
      localPart = validateCustomLocalPart(input.localPart ?? "");
    }
    const address = addressFor(localPart, domain.domain);
    if (await addressTaken(db, address)) {
      if (input.mode === "custom") throw new AddressConflictError("该地址已被占用");
      continue;
    }
    const device = await createVirtualDevice(db, input.userId, name ?? localPart, input.now);
    const row: AddressRow = {
      id: crypto.randomUUID(),
      device_id: device.id,
      domain_id: domain.id,
      address,
      enabled: 1,
      revoked_at: null,
      created_at: input.now,
      updated_at: input.now,
      last_received_at: null,
      name,
      revision: 1,
      user_id: input.userId,
    };
    try {
      await db
        .prepare(
          `INSERT INTO gv_device_addresses
           (id, device_id, domain_id, address, is_primary, enabled, revoked_at, created_at, updated_at, last_received_at, name, revision, user_id)
           VALUES (?, ?, ?, ?, 0, 1, NULL, ?, ?, NULL, ?, 1, ?)`,
        )
        .bind(row.id, row.device_id, row.domain_id, row.address, input.now, input.now, row.name, input.userId)
        .run();
      return row;
    } catch (error) {
      if (isUniqueViolation(error) && input.mode === "auto") continue;
      throw error;
    }
  }
  throw new AddressBookError("无法生成唯一地址，请重试", "ADDRESS_EXHAUSTED");
}

export async function addressTaken(db: D1Database, address: string): Promise<boolean> {
  const live = await db.prepare("SELECT 1 FROM gv_device_addresses WHERE address = ?").bind(address).first();
  if (live) return true;
  const reserved = await db.prepare("SELECT 1 FROM gv_address_tombstones WHERE address = ?").bind(address).first();
  return Boolean(reserved);
}

export async function listAddresses(db: D1Database): Promise<AddressRow[]> {
  const result = await db
    .prepare(
      "SELECT id, device_id, domain_id, address, enabled, revoked_at, created_at, updated_at, last_received_at, name, revision, user_id FROM gv_device_addresses WHERE revoked_at IS NULL ORDER BY created_at ASC",
    )
    .all<AddressRow>();
  return result.results;
}

export async function findAddress(db: D1Database, id: string): Promise<AddressRow | null> {
  return db
    .prepare(
      "SELECT id, device_id, domain_id, address, enabled, revoked_at, created_at, updated_at, last_received_at, name, revision, user_id FROM gv_device_addresses WHERE id = ? AND revoked_at IS NULL",
    )
    .bind(id)
    .first<AddressRow>();
}

export interface ResolvedAddress {
  address: AddressRow;
  domain: DomainRow;
}

/**
 * Envelope-recipient lookup (v5 §5.3): exact, case-insensitive, live and
 * enabled rows only. The v4 account state gate is gone — an address is
 * usable the moment it is saved; deleting or disabling is the only stop.
 */
export async function resolveIncomingAddress(db: D1Database, recipient: string): Promise<ResolvedAddress | null> {
  const address = recipient.trim().toLowerCase();
  if (!address.includes("@")) return null;
  const row = await db
    .prepare(
      `SELECT id, device_id, domain_id, address, enabled, revoked_at, created_at, updated_at, last_received_at, name, revision, user_id
       FROM gv_device_addresses WHERE address = ? AND revoked_at IS NULL`,
    )
    .bind(address)
    .first<AddressRow>();
  if (!row || row.enabled !== 1) return null;
  const domain = await findDomain(db, row.domain_id);
  if (!domain || domain.enabled !== 1) return null;
  return { address: row, domain };
}

export interface EditAddressInput {
  addressId: string;
  expectedRevision: number;
  name?: unknown;
  localPart?: string;
  domainId?: string;
  enabled?: boolean;
  now: number;
}

/**
 * Edit one address (v5 §2.2). The stable address_id never changes. A prefix or
 * domain change reserves the OLD address in the same batch (atomic with the
 * update): the old address stops receiving immediately and can never be
 * handed to anyone else. Name-only edits never touch the address.
 */
export async function editAddress(db: D1Database, input: EditAddressInput): Promise<AddressRow | null> {
  const existing = await findAddress(db, input.addressId);
  if (!existing) return null;
  if (input.expectedRevision !== existing.revision) {
    throw new AddressConflictError("该地址已被其他操作修改，请刷新后重试", "REVISION_CONFLICT");
  }

  const name = input.name !== undefined ? validateAddressName(input.name) : existing.name;
  const enabled = input.enabled !== undefined ? (input.enabled ? 1 : 0) : existing.enabled;
  const domainId = input.domainId !== undefined ? input.domainId : existing.domain_id;

  let localPart = existing.address.slice(0, existing.address.lastIndexOf("@"));
  let domainChanged = false;
  if (input.localPart !== undefined && input.localPart.trim() !== "") {
    localPart = validateCustomLocalPart(input.localPart);
  }
  let targetDomain = existing.domain_id;
  if (domainId !== existing.domain_id) {
    const domain = await findDomain(db, domainId);
    if (!domain) throw new AddressBookError("域名不存在", "DOMAIN_NOT_FOUND");
    if (domain.enabled !== 1 && enabled === 1) throw new AddressBookError("域名已停用");
    targetDomain = domain.id;
    domainChanged = true;
  }
  const domainRow = await findDomain(db, targetDomain);
  if (!domainRow) throw new AddressBookError("域名不存在", "DOMAIN_NOT_FOUND");
  const newAddress = addressFor(localPart, domainRow.domain);
  const addressChanged = newAddress !== existing.address;

  if (addressChanged && (await addressTaken(db, newAddress))) {
    throw new AddressConflictError("该地址已被占用");
  }
  if (!addressChanged && !domainChanged && input.name === undefined && input.enabled === undefined) {
    throw new AddressBookError("没有要更新的内容");
  }

  const statements: D1PreparedStatement[] = [];
  if (addressChanged) {
    // Reserve the old address atomically with the swap (v5 §2.2): a late
    // forward to the old address must be refused, not re-routed.
    statements.push(
      db
        .prepare(
          "INSERT INTO gv_address_tombstones (address, device_id, revoked_at, address_id) VALUES (?, ?, ?, ?) ON CONFLICT(address) DO NOTHING",
        )
        .bind(existing.address, existing.device_id, input.now, existing.id),
    );
  }
  statements.push(
    db
      .prepare(
        `UPDATE gv_device_addresses
         SET name = ?, enabled = ?, domain_id = ?, address = ?, revision = revision + 1, updated_at = ?
         WHERE id = ? AND revision = ?`,
      )
      .bind(name, enabled, targetDomain, newAddress, input.now, existing.id, existing.revision),
  );
  await db.batch(statements);
  const updated = await findAddress(db, input.addressId);
  if (!updated) return null;
  return updated;
}

/**
 * Soft delete (v5 §2.2): one confirmation client-side, one batch here. The
 * address stops receiving, its reservation is kept forever, and history is
 * untouched. Restoring is an admin decision on the original row.
 */
export async function softDeleteAddress(db: D1Database, addressId: string, now: number): Promise<boolean> {
  const existing = await findAddress(db, addressId);
  if (!existing) return false;
  await db.batch([
    db
      .prepare(
        "INSERT INTO gv_address_tombstones (address, device_id, revoked_at, address_id) VALUES (?, ?, ?, ?) ON CONFLICT(address) DO NOTHING",
      )
      .bind(existing.address, existing.device_id, now, existing.id),
    db
      .prepare("UPDATE gv_device_addresses SET revoked_at = ?, enabled = 0, revision = revision + 1, updated_at = ? WHERE id = ?")
      .bind(now, now, addressId),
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
