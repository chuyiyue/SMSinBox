// Google Voice access accounts (02 v4 §2/§9/§11). An account is a virtual
// device plus its gv_accounts row; the account id IS the device id so the
// existing device-scoped address and setup routes keep working unchanged.
import { json } from "../../http";
import { errorText, logError } from "../../log";
import type { PluginContext } from "../core/types";
import { createAddress, listAddressesForDevice, revokeAddress } from "./address-book";
import { createVirtualDevice, validateVirtualDeviceName, VirtualDeviceError } from "./virtual-device";

export type AccountState = "draft" | "setting_up" | "active" | "paused" | "archived";

export interface AccountRow {
  id: string;
  device_id: string;
  name: string;
  voice_number: string | null;
  state: AccountState;
  created_at: number;
  updated_at: number;
}

export class AccountError extends Error {}

const VOICE_NUMBER_RE = /^[+0-9][0-9 ()*-]{1,31}$/;

export function validateVoiceNumber(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw new AccountError("Google Voice 号码格式无效");
  const value = raw.trim();
  if (value.length === 0) return null;
  if (!VOICE_NUMBER_RE.test(value)) throw new AccountError("Google Voice 号码格式无效");
  return value;
}

/** v4 §9 state machine: draft → setting_up → active ⇄ paused; any → archived. */
export function validateTransition(from: AccountState, to: AccountState): AccountState {
  if (from === to) return from;
  if (to === "archived") return to;
  if (from === "draft" && to === "setting_up") return to;
  if (from === "setting_up" && to === "active") return to;
  if (from === "active" && to === "paused") return to;
  if (from === "paused" && to === "active") return to;
  throw new AccountError("该状态变更不被允许");
}

export async function findAccount(db: D1Database, accountId: string): Promise<AccountRow | null> {
  return db
    .prepare("SELECT id, device_id, name, voice_number, state, created_at, updated_at FROM gv_accounts WHERE id = ?")
    .bind(accountId)
    .first<AccountRow>();
}

export async function createAccount(
  db: D1Database,
  userId: string,
  input: { name: unknown; voiceNumber: unknown },
  now: number,
): Promise<AccountRow> {
  let name: string;
  try {
    name = validateVirtualDeviceName(input.name);
  } catch (error) {
    if (error instanceof VirtualDeviceError) throw new AccountError(error.message);
    throw error;
  }
  const voiceNumber = validateVoiceNumber(input.voiceNumber);
  const device = await createVirtualDevice(db, userId, name, now);
  const row: AccountRow = {
    id: device.id,
    device_id: device.id,
    name,
    voice_number: voiceNumber,
    state: "draft",
    created_at: now,
    updated_at: now,
  };
  await db
    .prepare(
      "INSERT INTO gv_accounts (id, device_id, name, voice_number, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'draft', ?, ?)",
    )
    .bind(row.id, row.device_id, row.name, row.voice_number, now, now)
    .run();
  return row;
}

export async function updateAccountRow(
  db: D1Database,
  accountId: string,
  patch: { name?: string; voiceNumber?: string | null; state?: AccountState },
  now: number,
): Promise<AccountRow | null> {
  const existing = await findAccount(db, accountId);
  if (!existing) return null;
  const state = patch.state ? validateTransition(existing.state, patch.state) : existing.state;
  const name = patch.name !== undefined ? patch.name : existing.name;
  const voiceNumber = patch.voiceNumber !== undefined ? patch.voiceNumber : existing.voice_number;
  await db
    .prepare("UPDATE gv_accounts SET name = ?, voice_number = ?, state = ?, updated_at = ? WHERE id = ?")
    .bind(name, voiceNumber, state, now, accountId)
    .run();
  return findAccount(db, accountId);
}

export interface AccountSummary extends AccountRow {
  addresses: Array<{ id: string; address: string; is_primary: number; domain_id: string; last_received_at: number | null }>;
  last_received_at: number | null;
}

export async function listAccountSummaries(db: D1Database): Promise<AccountSummary[]> {
  const rows = await db
    .prepare("SELECT id, device_id, name, voice_number, state, created_at, updated_at FROM gv_accounts ORDER BY created_at ASC")
    .all<AccountRow>();
  const summaries: AccountSummary[] = [];
  for (const row of rows.results) {
    const addresses = await listAddressesForDevice(db, row.device_id);
    const last = addresses.reduce((max, address) => (address.last_received_at && (!max || address.last_received_at > max) ? address.last_received_at : max), null as number | null);
    summaries.push({
      ...row,
      addresses: addresses.map((address) => ({
        id: address.id,
        address: address.address,
        is_primary: address.is_primary,
        domain_id: address.domain_id,
        last_received_at: address.last_received_at,
      })),
      last_received_at: last,
    });
  }
  return summaries;
}

/**
 * Rotation (v4 §4): create a fresh primary address on the given domain. The
 * previous primary is demoted but stays LIVE (parallel window); the admin
 * revokes it explicitly after the new address passes its route test.
 */
export async function rotateAccountAddress(
  ctx: PluginContext,
  account: AccountRow,
  domainId: string,
): Promise<{ addressId: string; address: string }> {
  if (account.state === "archived") throw new AccountError("已归档账户不能轮换地址");
  const address = await createAddress(ctx.env.DB, {
    deviceId: account.device_id,
    domainId,
    mode: "random",
    isPrimary: true,
    now: ctx.now,
  });
  return { addressId: address.id, address: address.address };
}

/** Archive (v4 §14): revoke every live address, keep all history. */
export async function archiveAccount(ctx: PluginContext, account: AccountRow): Promise<void> {
  const addresses = await listAddressesForDevice(ctx.env.DB, account.device_id);
  for (const address of addresses) {
    await revokeAddress(ctx.env.DB, account.device_id, address.id, ctx.now);
  }
  await ctx.env.DB
    .prepare("UPDATE gv_accounts SET state = 'archived', updated_at = ? WHERE id = ?")
    .bind(ctx.now, account.id)
    .run();
}

/** HTTP wrapper shared by the account routes. */
export function accountErrorResponse(error: unknown): Response {
  if (error instanceof AccountError) return json({ ok: false, error: error.message }, 400);
  logError({ message: "gv_account_failed", error: errorText(error) });
  return json({ ok: false, error: "服务器错误" }, 500);
}
