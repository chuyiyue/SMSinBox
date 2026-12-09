// Google Voice virtual devices (GV §4). A virtual device is a normal devices
// row with platform 'google-voice': it reuses name/group/pin/notify/permission
// machinery but has NO heartbeat, NO JWT and NO push link. Its token_hash is a
// random never-issued value, so no credential can ever authenticate as it and
// the device ingest routes stay unreachable for it; only the plugin's email
// path writes to it, via the unified ingest with a source triple.
import { sha256Hex } from "../../auth";
import { insertDevice } from "../../db";

const GV_PLATFORM = "google-voice";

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
