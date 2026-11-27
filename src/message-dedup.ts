import { decryptString, type ContentKey } from "./crypto";
import { DEDUP_STATE_KEY, findMessageByHash, type MessageDedupWrite } from "./db";
import { dedupHash, dedupHashV2, dedupMac } from "./dedup";
import type { DedupKeys } from "./dedup-keys";

type Input = Parameters<typeof dedupHash>[0];
type ClientPayload = { id: string; to: string; sim: string; timestamp: number | string | null };
type StoredMessage = { id: string; code: string | null; encrypted: number };
type Match = StoredMessage | "conflict" | null;

export interface DedupPlan {
  contentHash: string;
  write: MessageDedupWrite;
  hashes: Map<number, string>;
}

export async function planMessageDedup(
  keys: Exclude<DedupKeys, { state: "unavailable" }>,
  input: Input,
  client?: ClientPayload,
): Promise<DedupPlan> {
  const legacyHash = client ? null : await dedupHash(input);
  const hashes = new Map<number, string>();
  if (keys.state === "protected") {
    await Promise.all(Array.from(keys.keys, async ([version, key]) => {
      const hash = client
        ? await dedupMac(key, [
          "sms-idempotency-v1", input.deviceId, client.id, input.from, client.to,
          input.content, client.sim, client.timestamp,
        ])
        : await dedupHashV2(key, input);
      hashes.set(version, hash);
    }));
  }
  return {
    contentHash: keys.state === "legacy" && legacyHash !== null ? legacyHash : `v2:${crypto.randomUUID()}`,
    write: {
      marker: keys.marker,
      hash: keys.state === "protected" ? hashes.get(keys.active)! : null,
      version: keys.state === "protected" ? keys.active : null,
      clientId: client?.id ?? null,
      bucketHashes: client ? [] : Array.from(hashes.values()),
      legacyHash,
    },
    hashes,
  };
}

export async function findDedupMatch(
  db: D1Database,
  plan: DedupPlan,
  deviceId: string,
  contentKey: ContentKey,
  keys: Exclude<DedupKeys, { state: "unavailable" }>,
): Promise<Match> {
  const { clientId, legacyHash, bucketHashes } = plan.write;
  if (clientId !== null) {
    const row = await db.prepare(
      `SELECT id, code, encrypted, dedup_hash_v2, dedup_key_version FROM messages
       WHERE device_id = ? AND client_message_id = ?`,
    ).bind(deviceId, clientId).first<StoredMessage & { dedup_hash_v2: string; dedup_key_version: number }>();
    if (!row) return null;
    return plan.hashes.get(row.dedup_key_version) === row.dedup_hash_v2 ? row : "conflict";
  }
  if (keys.state === "legacy") return legacyHash === null ? null : findMessageByHash(db, legacyHash);

  // One snapshot covers both lookups, even while a backfill moves a row
  // from the compatibility path to its keyed fingerprint.
  const row = await db.prepare(
    `SELECT id, code, encrypted, device_id, from_number, received_at, content, 0 AS legacy
       FROM messages WHERE client_message_id IS NULL AND dedup_hash_v2 IN (SELECT value FROM json_each(?))
     UNION ALL
     SELECT id, code, encrypted, device_id, from_number, received_at, content, 1 AS legacy
       FROM messages WHERE content_hash = ? AND dedup_hash_v2 IS NULL AND device_id = ?
     ORDER BY legacy LIMIT 1`,
  ).bind(JSON.stringify(bucketHashes), legacyHash, deviceId).first<HistoricalMessage & StoredMessage & { legacy: number }>();
  if (row?.legacy) await fillHistoricalFingerprint(db, row, keys, contentKey);
  return row;
}

export interface HistoricalMessage {
  id: string;
  device_id: string;
  from_number: string;
  received_at: number;
  content: string;
  encrypted: number;
}

export async function fillHistoricalFingerprint(
  db: D1Database,
  row: HistoricalMessage,
  keys: Extract<DedupKeys, { state: "protected" }>,
  contentKey: ContentKey,
): Promise<"updated" | "unreadable" | "skipped"> {
  let content: string | null = row.content;
  if (row.encrypted) {
    content = contentKey.state === "on" ? await decryptString(contentKey.raw, row.content) : null;
  }
  if (content === null) return "unreadable";
  const hash = await dedupHashV2(keys.keys.get(keys.active)!, {
    deviceId: row.device_id, from: row.from_number, content, receivedAt: row.received_at,
  });
  const result = await db.prepare(
    `UPDATE messages SET dedup_hash_v2 = ?1, dedup_key_version = ?2
     WHERE id = ?3 AND dedup_hash_v2 IS NULL AND client_message_id IS NULL
       AND (SELECT value FROM schema_meta WHERE key = ?4) = ?5
       AND NOT EXISTS (
         SELECT 1 FROM messages WHERE client_message_id IS NULL AND dedup_hash_v2 = ?1
       )`,
  ).bind(hash, keys.active, row.id, DEDUP_STATE_KEY, keys.marker).run();
  return result.meta.changes ? "updated" : "skipped";
}

export function isDedupConstraint(error: unknown, plan: DedupPlan): boolean {
  if (!(error instanceof Error)) return false;
  const columns = plan.write.clientId === null
    ? plan.write.hash === null ? "messages.content_hash" : "messages.dedup_hash_v2"
    : "messages.device_id, messages.client_message_id";
  return error.message.includes(`UNIQUE constraint failed: ${columns}`);
}
