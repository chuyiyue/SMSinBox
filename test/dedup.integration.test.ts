import { readdirSync, readFileSync } from "node:fs";
import { Miniflare } from "miniflare";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bytesToBase64Url, sha256Hex } from "../src/auth";
import { resolveContentKey, sealMessage } from "../src/crypto";
import { backfillDedupBatch } from "../src/dedup-backfill";
import { dedupHash } from "../src/dedup";
import { DEDUP_STATE_KEY, getMessage } from "../src/db";
import { handleSms } from "../src/routes/sms";

const KEY = bytesToBase64Url(new Uint8Array(32).fill(23));
const NEXT = bytesToBase64Url(new Uint8Array(32).fill(24));
const TOKEN = "fixture_bearer_device_one";
const TOKEN_2 = "fixture_bearer_device_two";
const NOW = 1_740_000_000_000;
const BODY = "sample fixture body";
const CURSOR = "message_dedup_backfill_cursor";
let mf: Miniflare;
let db: D1Database;
let notifications: Promise<unknown>[];

function env(options: Partial<Env> = {}): Env {
  return { DB: db, DEDUP_KEY: KEY, ...options } as Env;
}

function send(fields: Record<string, unknown> = {}, options: Partial<Env> = {}, key?: string, token = TOKEN) {
  const headers = new Headers({ authorization: `Bearer ${token}`, "content-type": "application/json" });
  if (key !== undefined) headers.set("idempotency-key", key);
  return handleSms(new Request("https://fixture.example/api/v1/sms", {
    method: "POST", headers, body: JSON.stringify({ from: "fixture-sender", content: BODY, ...fields }),
  }), env(options), { waitUntil: (job) => { notifications.push(job); } });
}

function stored() {
  return db.prepare(
    "SELECT id, device_id, content, content_hash, dedup_hash_v2, dedup_key_version, client_message_id FROM messages ORDER BY id",
  ).all<{
    id: string; device_id: string; content: string; content_hash: string; dedup_hash_v2: string | null;
    dedup_key_version: number | null; client_message_id: string | null;
  }>();
}

async function history(id: string, body: string, encrypted = 0, storedBody = body) {
  const hash = await dedupHash({ deviceId: "one", from: "fixture-sender", content: body, receivedAt: NOW });
  await db.prepare(
    `INSERT INTO messages (id, device_id, from_number, to_number, content, content_hash,
       raw_payload, received_at, created_at, encrypted)
     VALUES (?, 'one', 'fixture-sender', '', ?, ?, '{}', ?, ?, ?)`,
  ).bind(id, storedBody, hash, NOW, NOW, encrypted).run();
}

beforeAll(async () => {
  mf = new Miniflare({
    workers: [{
      config: {
        name: "dedup",
        compatibilityDate: "2026-10-30",
        env: { DB: { type: "d1", id: "dedup-local-test" } },
        manifest: {
          mainModule: "index.mjs", modulesRoot: "/tmp",
          modules: { "index.mjs": { type: "esm", contents: "export default { fetch() { return new Response('ok') } }" } },
        },
      },
    }],
  });
  db = (await mf.getD1Database("DB")) as unknown as D1Database;
  const migrations = readdirSync("migrations").filter((name) => name.endsWith(".sql")).sort();
  for (const file of migrations) {
    const statements = readFileSync(`migrations/${file}`, "utf8")
      .replace(/^\s*--.*$/gm, "").split(";").map((sql) => sql.trim()).filter(Boolean);
    for (const sql of statements) await db.prepare(sql).run();
  }
  await db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('user','admin','hash','admin',1)").run();
  for (const [id, token] of [["one", TOKEN], ["two", TOKEN_2]]) {
    await db.prepare("INSERT INTO devices (id, user_id, name, token_hash, created_at) VALUES (?, 'user', ?, ?, 1)")
      .bind(id, id, await sha256Hex(token)).run();
  }
}, 30_000);

beforeEach(async () => {
  await db.prepare("DELETE FROM messages").run();
  await db.prepare("DELETE FROM rate_limits").run();
  await db.prepare("DELETE FROM schema_meta WHERE key IN (?, ?, 'content_encryption_required')")
    .bind(DEDUP_STATE_KEY, CURSOR).run();
  notifications = [];
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  await Promise.all(notifications ?? []);
  vi.restoreAllMocks();
});

afterAll(async () => {
  await mf?.dispose();
});

describe("D1 keyed dedup and idempotency", () => {
  it("replays across minutes and updates presence without scheduling another notification", async () => {
    const original = await send({ message_id: "receipt-1" });
    expect(original.status).toBe(200);
    const first = await original.json<{ id: string; code: string | null }>();
    vi.mocked(Date.now).mockReturnValue(NOW + 120_000);
    const replay = await send({}, {}, "receipt-1");
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ ...first, duplicate: true });
    expect((await stored()).results).toHaveLength(1);
    expect(notifications).toHaveLength(1);
    expect(await db.prepare("SELECT last_seen_at FROM devices WHERE id = 'one'").first("last_seen_at")).toBe(NOW + 120_000);
  });

  it("stores identical bodies with different identifiers and scopes identifiers to each device", async () => {
    expect((await send({ message_id: "first" })).status).toBe(200);
    expect((await send({ message_id: "second" }, {}, "second")).status).toBe(200);
    expect((await send({ message_id: "first" }, {}, undefined, TOKEN_2)).status).toBe(200);
    const { results } = await stored();
    expect(results).toHaveLength(3);
    expect(results.every((row) => row.content_hash.startsWith("v2:") && row.dedup_key_version === 1)).toBe(true);
    expect(new Set(results.map((row) => row.content_hash)).size).toBe(3);
  });

  it("rejects changed payloads and malformed IDs", async () => {
    expect((await send({ message_id: "one" })).status).toBe(200);
    expect((await send({ message_id: "one", content: "changed fixture" })).status).toBe(409);
    expect((await send({ message_id: "one", sim: "2" })).status).toBe(409);
    expect((await send({ message_id: "one", timestamp: NOW })).status).toBe(409);
    expect((await send({ message_id: "one" }, {}, "two")).status).toBe(400);
    expect((await send({ message_id: 1 })).status).toBe(400);
    expect((await send({ message_id: null })).status).toBe(400);
    expect((await send({}, {}, "a".repeat(129))).status).toBe(400);
    expect((await send({}, {}, "one, two")).status).toBe(400);
    expect((await stored()).results).toHaveLength(1);
  });

  it("keeps the unkeyed compatibility path before activation and promotes a historical match", async () => {
    const legacy = await send({}, { DEDUP_KEY: undefined });
    expect(legacy.status).toBe(200);
    const original = await legacy.json<{ id: string }>();
    const invalid = await send({ message_id: "requires-key" }, { DEDUP_KEY: undefined });
    expect(invalid.status).toBe(503);
    const old = (await stored()).results[0];
    expect(old.dedup_hash_v2).toBeNull();
    const replay = await send();
    expect(await replay.json()).toMatchObject({ duplicate: true, id: original.id });
    const migrated = (await stored()).results[0];
    expect(migrated).toMatchObject({ ...old, dedup_hash_v2: expect.stringMatching(/^[0-9a-f]{64}$/), dedup_key_version: 1 });
    vi.mocked(Date.now).mockReturnValue(NOW + 60_000);
    expect((await send()).status).toBe(200);
    expect((await stored()).results).toHaveLength(2);
  });

  it("serializes both concurrent same-ID and same-bucket writes", async () => {
    const sameId = await Promise.all(Array.from({ length: 8 }, () => send({ message_id: "parallel" })));
    const bucket = await Promise.all(Array.from({ length: 8 }, () => send()));
    for (const responses of [sameId, bucket]) {
      expect(responses.map((response) => response.status)).toEqual(Array(8).fill(200));
      const bodies = await Promise.all(responses.map((response) => response.json<{ id: string; duplicate?: boolean }>()));
      expect(new Set(bodies.map((body) => body.id)).size).toBe(1);
      expect(bodies.filter((body) => !body.duplicate)).toHaveLength(1);
    }
    expect((await stored()).results).toHaveLength(2);
    expect(notifications).toHaveLength(2);
  });

  it("refuses a wrong or missing independent key even with a valid content key", async () => {
    expect((await send({ message_id: "independent" }, { CONTENT_KEY: NEXT })).status).toBe(200);
    expect((await send({ message_id: "second" }, { CONTENT_KEY: NEXT, DEDUP_KEY: NEXT })).status).toBe(503);
    expect((await send({ message_id: "second" }, { CONTENT_KEY: NEXT, DEDUP_KEY: undefined })).status).toBe(503);
    expect((await stored()).results).toHaveLength(1);
  });

  it("pins key material and source and refuses failed configuration without logging the payload", async () => {
    expect((await send({}, { CONTENT_KEY: KEY, DEDUP_KEY: undefined })).status).toBe(200);
    const marker = await db.prepare("SELECT value FROM schema_meta WHERE key = ?").bind(DEDUP_STATE_KEY).first<string>("value");
    expect(JSON.parse(marker!).versions[1].source).toBe("content");
    const replay = await send({}, { CONTENT_KEY: KEY, DEDUP_KEY: NEXT });
    expect(await replay.json()).toMatchObject({ duplicate: true });
    expect((await send({ content: "redacted fixture" }, { CONTENT_KEY: NEXT })).status).toBe(503);
    expect((await send({ content: "redacted fixture" }, { CONTENT_KEY: KEY, DEDUP_KEY_VERSION: "2", DEDUP_KEY: "invalid" })).status).toBe(503);
    expect((await send({ content: "redacted fixture" })).status).toBe(503);
    const rows = (await stored()).results;
    expect(rows).toHaveLength(1);
    expect(rows[0].content_hash).toMatch(/^v2:/);
    const logs = JSON.stringify([...vi.mocked(console.log).mock.calls, ...vi.mocked(console.error).mock.calls]);
    expect(logs).toContain("dedup_key_unavailable");
    for (const secret of [KEY, NEXT, BODY, "redacted fixture", TOKEN]) expect(logs).not.toContain(secret);
  });

  it("uses retained keys after rotation for bucket and idempotency lookups", async () => {
    const previous = await send();
    const client = await send({ message_id: "versioned" });
    const rotated = { DEDUP_KEY: NEXT, DEDUP_KEY_VERSION: "2", DEDUP_PREVIOUS_KEYS: JSON.stringify({ 1: KEY }) };
    const oldBucket = await send({}, rotated);
    expect(await oldBucket.json()).toMatchObject({ duplicate: true, id: (await previous.json<{ id: string }>()).id });
    const oldClient = await send({ message_id: "versioned" }, rotated);
    expect(await oldClient.json()).toMatchObject({ duplicate: true, id: (await client.json<{ id: string }>()).id });
    expect((await send({ message_id: "versioned", content: "changed" }, rotated)).status).toBe(409);
    expect((await send({ message_id: "new" }, rotated)).status).toBe(200);
    expect((await send({ message_id: "wrong" }, { ...rotated, DEDUP_PREVIOUS_KEYS: undefined })).status).toBe(503);
    expect((await stored()).results.map((row) => row.dedup_key_version).sort()).toEqual([1, 1, 2]);
  });

  it("resumes an interrupted, bounded backfill and retains undecryptable history", async () => {
    const sealed = await sealMessage(resolveContentKey(KEY), { content: "sealed fixture", code: null, rawPayload: "{}" });
    if ("error" in sealed) throw new Error("invalid test key");
    await history("000-sealed", "sealed fixture", 1, sealed.content);
    for (let index = 1; index <= 50; index += 1) {
      await history(String(index).padStart(3, "0"), `history fixture ${index}`);
    }
    await history("zzz-bad", "unreadable fixture", 1, "enc1:invalid");
    let updates = 0;
    const failingDb = {
      prepare(sql: string) {
        if (sql.startsWith("UPDATE messages SET dedup_hash_v2") && ++updates === 2) {
          throw new Error("simulated backfill interruption");
        }
        return db.prepare(sql);
      },
    } as D1Database;
    const options = { CONTENT_KEY: KEY, DEDUP_BACKFILL: "true" };
    await expect(backfillDedupBatch(env({ ...options, DB: failingDb }))).rejects.toThrow("interruption");
    expect((await stored()).results.filter((row) => row.dedup_hash_v2)).toHaveLength(1);
    await backfillDedupBatch(env(options));
    expect((await stored()).results.filter((row) => row.dedup_hash_v2)).toHaveLength(51);
    await backfillDedupBatch(env(options));
    const rows = (await stored()).results;
    expect(rows).toHaveLength(52);
    expect(rows[0]).toMatchObject({ content: sealed.content, dedup_key_version: 1 });
    expect(await getMessage(db, "user", "000-sealed", resolveContentKey(KEY))).toMatchObject({ content: "sealed fixture" });
    expect(rows.at(-1)).toMatchObject({ content: "enc1:invalid", dedup_hash_v2: null });
    expect(vi.mocked(console.log).mock.calls.flat().join("")).toContain('"unreadable":1');
    const replay = await send({ content: "sealed fixture" }, { CONTENT_KEY: KEY });
    expect(await replay.json()).toMatchObject({ duplicate: true, id: "000-sealed" });
    expect(notifications).toHaveLength(0);
  });
});
