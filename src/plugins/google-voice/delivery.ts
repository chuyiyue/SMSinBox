// Delivery keys (GV §8/§9, email_delivery_keys): the stable per-device
// dedup identifier for a forwarded message. Google Voice does not expose a
// verified stable message id in the public notification format, so the key is
// derived from the transport Message-ID when present, else from the sender +
// body; it is recorded in gv_delivery_keys AND used as source_external_id,
// whose unique index makes the dedup atomic at insert time.
import { sha256Hex } from "../../auth";
import { logError, errorText } from "../../log";

export async function deliveryKeyDigest(
  deviceId: string,
  messageId: string | null,
  from: string,
  content: string,
): Promise<string> {
  return sha256Hex(`gv1|${deviceId}|${messageId ?? ""}|${from}|${content}`);
}

/** Returns true when the key is fresh, false when it was already seen. */
export async function recordDeliveryKey(db: D1Database, deviceId: string, keyDigest: string, now: number): Promise<boolean> {
  try {
    await db
      .prepare("INSERT INTO gv_delivery_keys (device_id, key_digest, created_at) VALUES (?, ?, ?)")
      .bind(deviceId, keyDigest, now)
      .run();
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) return false;
    logError({ message: "gv_delivery_key_failed", error: errorText(error) });
    throw error;
  }
}

/** Housekeeping: follow the existing dedup retention (30 days). */
export async function pruneDeliveryKeys(db: D1Database, now: number): Promise<void> {
  try {
    await db.prepare("DELETE FROM gv_delivery_keys WHERE created_at < ?").bind(now - 30 * 24 * 60 * 60 * 1000).run();
  } catch (error) {
    logError({ message: "gv_delivery_key_prune_failed", error: errorText(error) });
  }
}
