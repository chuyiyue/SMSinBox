// Google Voice virtual devices (GV §4). A virtual device is a normal devices
// row with platform 'google-voice': it reuses name/group/pin/notify/permission
// machinery but has NO heartbeat, NO JWT and NO push link. Its token_hash is a
// random never-issued value, so no credential can ever authenticate as it and
// the device ingest routes stay unreachable for it; only the plugin's email
// path writes to it, via the unified ingest with a source triple.
import { sha256Hex } from "../../auth";
import { insertDevice } from "../../db";

export const GV_PLATFORM = "google-voice";

const NAME_RE = /^[^\u0000-\u001f]{1,64}$/;

export class VirtualDeviceError extends Error {}

export function validateVirtualDeviceName(raw: unknown): string {
  if (typeof raw !== "string") throw new VirtualDeviceError("请填写设备名称");
  const name = raw.trim();
  if (!NAME_RE.test(name)) throw new VirtualDeviceError("设备名称需要 1 到 64 个字符");
  return name;
}

export async function createVirtualDevice(
  db: D1Database,
  userId: string,
  name: string,
  now: number,
): Promise<{ id: string; name: string; platform: string; created_at: number }> {
  const id = crypto.randomUUID();
  // Random, never issued: no client can present a matching credential.
  const tokenHash = await sha256Hex(`virtual:${id}:${crypto.randomUUID()}`);
  await insertDevice(db, { id, userId, name, platform: GV_PLATFORM, tokenHash, tokenVersion: 0, createdAt: now });
  return { id, name, platform: GV_PLATFORM, created_at: now };
}

export async function listVirtualDevices(
  db: D1Database,
  userId: string,
): Promise<Array<{ id: string; name: string; platform: string; created_at: number; last_seen_at: number | null }>> {
  const result = await db
    .prepare(
      "SELECT id, name, platform, created_at, last_seen_at FROM devices WHERE user_id = ? AND platform = ? ORDER BY created_at ASC",
    )
    .bind(userId, GV_PLATFORM)
    .all<{ id: string; name: string; platform: string; created_at: number; last_seen_at: number | null }>();
  return result.results;
}

export async function ownedVirtualDevice(
  db: D1Database,
  userId: string,
  deviceId: string,
): Promise<{ id: string; name: string; platform: string } | null> {
  return db
    .prepare("SELECT id, name, platform FROM devices WHERE id = ? AND user_id = ? AND platform = ?")
    .bind(deviceId, userId, GV_PLATFORM)
    .first<{ id: string; name: string; platform: string }>();
}
