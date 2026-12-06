// SEC-02 guard against local D1 and the real migration files: the 0020
// migration must only enable protection for a history that already holds
// ciphertext, and the guarded insert must stay atomic after that.
import { readdirSync, readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Miniflare } from "miniflare";
import { insertMessage } from "../src/db";
import { CONTENT_ENCRYPTION_REQUIRED_KEY } from "../src/db";

const MIGRATION_DIR = "migrations";
const MIGRATION_0020 = "0020_content_encryption_required.sql";

let mf: Miniflare;
let db: D1Database;

function migrationFiles(until?: string): string[] {
  return readdirSync(MIGRATION_DIR)
    .filter((name) => name.endsWith(".sql"))
    .filter((name) => !until || name <= until)
    .sort();
}

function statementsIn(file: string): string[] {
  return readFileSync(`${MIGRATION_DIR}/${file}`, "utf8")
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

async function apply(files: string[]): Promise<void> {
  for (const file of files) {
    for (const statement of statementsIn(file)) await db.prepare(statement).run();
  }
}

const TABLES = ["api_tokens", "push_logs", "schema_meta", "totp_tickets", "totp_recovery_codes", "notify_channels", "messages", "rate_limits", "sessions", "device_groups", "devices", "users"];

async function resetTo(until?: string): Promise<void> {
  for (const table of TABLES) await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  await apply(migrationFiles(until));
}

async function marker(): Promise<string | null> {
  const row = await db
    .prepare("SELECT value FROM schema_meta WHERE key = ?")
    .bind(CONTENT_ENCRYPTION_REQUIRED_KEY)
    .first<{ value: string }>();
  return row?.value ?? null;
}

async function seedDevice(): Promise<void> {
  await db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, 'admin', ?)")
    .bind("user-sec02", "admin", "hash", 1)
    .run();
  await db.prepare("INSERT INTO devices (id, user_id, name, token_hash, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind("device-sec02", "user-sec02", "pixel", "token-hash-sec02", 1)
    .run();
}

async function seedMessage(id: string, encrypted: number, hash: string): Promise<void> {
  await db.prepare(
    `INSERT INTO messages (
       id, device_id, from_number, to_number, content, content_hash, raw_payload, received_at, created_at, encrypted
     ) VALUES (?, 'device-sec02', '10086', '', ?, ?, '{}', 1, 1, ?)`,
  )
    .bind(id, encrypted === 1 ? "enc1:aaaa.bbbb" : "明文", hash, encrypted)
    .run();
}

let sequence = 0;
function messageFor(encrypted: number): Parameters<typeof insertMessage>[1] {
  sequence += 1;
  return {
    id: `msg-${sequence}`,
    deviceId: "device-sec02",
    from: "10086",
    to: "",
    content: encrypted === 1 ? "enc1:cccc.dddd" : "明文",
    contentHash: `hash-${sequence}`,
    code: null,
    codeSource: null,
    rawPayload: "{}",
    receivedAt: 1,
    createdAt: 1,
    encrypted,
    translatedContent: null,
    sourceLang: null,
    sourceType: "device",
    sourceRef: "device-sec02",
    sourceExternalId: null,
  };
}

async function messageCount(): Promise<number> {
  const row = await db.prepare("SELECT COUNT(*) AS total FROM messages").first<{ total: number }>();
  return row?.total ?? 0;
}

beforeAll(async () => {
  mf = new Miniflare({
    logRequests: false,
    verbose: false,
    workers: [
      {
        config: {
          name: "smsinbox",
          compatibilityDate: "2026-10-30",
          compatibilityFlags: ["nodejs_compat"],
          env: { DB: { type: "d1", id: "smsinbox-sec02" } },
          manifest: {
            mainModule: "index.mjs",
            modulesRoot: "/tmp",
            modules: {
              "index.mjs": {
                type: "esm",
                contents: "export default { async fetch() { return new Response('ok') } }",
              },
            },
          },
        },
      },
    ],
  });
  db = (await mf.getD1Database("DB")) as unknown as D1Database;
}, 30_000);

afterAll(async () => {
  await mf.dispose();
});

describe("0020 content encryption migration", () => {
  it("leaves an empty database unprotected", async () => {
    await resetTo("0019_user_locale.sql");
    expect(await marker()).toBeNull();
    await apply([MIGRATION_0020]);
    expect(await marker()).toBeNull();
  });

  it("leaves a plaintext-only history unprotected", async () => {
    await resetTo("0019_user_locale.sql");
    await seedDevice();
    await seedMessage("plain-1", 0, "hash-plain-1");
    await seedMessage("plain-2", 0, "hash-plain-2");
    await apply([MIGRATION_0020]);
    expect(await marker()).toBeNull();
    expect(await messageCount()).toBe(2);
  });

  it("enables protection for a mixed or fully encrypted history without rewriting rows", async () => {
    await resetTo("0019_user_locale.sql");
    await seedDevice();
    await seedMessage("mixed-plain", 0, "hash-mixed-plain");
    await seedMessage("mixed-enc", 1, "hash-mixed-enc");
    await apply([MIGRATION_0020]);
    expect(await marker()).toBe("1");
    // Idempotent: a second apply keeps exactly one marker row.
    await apply([MIGRATION_0020]);
    const rows = await db
      .prepare("SELECT COUNT(*) AS total FROM schema_meta WHERE key = ?")
      .bind(CONTENT_ENCRYPTION_REQUIRED_KEY)
      .first<{ total: number }>();
    expect(rows?.total).toBe(1);

    const kept = await db
      .prepare("SELECT id, encrypted FROM messages ORDER BY id")
      .all<{ id: string; encrypted: number }>();
    expect(kept.results).toEqual([
      { id: "mixed-enc", encrypted: 1 },
      { id: "mixed-plain", encrypted: 0 },
    ]);
  });

  it("enables protection for a fully encrypted history", async () => {
    await resetTo("0019_user_locale.sql");
    await seedDevice();
    await seedMessage("enc-only", 1, "hash-enc-only");
    await apply([MIGRATION_0020]);
    expect(await marker()).toBe("1");
  });
});

describe("guarded insert against real D1", () => {
  beforeAll(async () => {
    // Full current schema (0026 added the source columns insertMessage writes);
    // the 0020-only migration tests above keep their isolated baseline.
    await resetTo();
    await seedDevice();
  });

  it("allows plaintext only while the marker is off", async () => {
    expect(await marker()).toBeNull();
    expect(await insertMessage(db, messageFor(0))).toBe(true);
    expect(await messageCount()).toBe(1);

    await db
      .prepare("INSERT INTO schema_meta (key, value) VALUES (?, '1')")
      .bind(CONTENT_ENCRYPTION_REQUIRED_KEY)
      .run();
    const before = await messageCount();
    expect(await insertMessage(db, messageFor(0))).toBe(false);
    expect(await messageCount()).toBe(before);
    expect(await insertMessage(db, messageFor(1))).toBe(true);
    expect(await messageCount()).toBe(before + 1);
  });

  it("keeps the marker through message cleanup and device deletion", async () => {
    await db.prepare("DELETE FROM messages").run();
    expect(await marker()).toBe("1");
    await db.prepare("DELETE FROM devices WHERE id = ?").bind("device-sec02").run();
    expect(await marker()).toBe("1");
  });

  it("still raises the unique violation the duplicate race path relies on", async () => {
    // The previous case deleted this device; restore it so the FK holds.
    await db.prepare("INSERT INTO devices (id, user_id, name, token_hash, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind("device-sec02", "user-sec02", "pixel", "token-hash-sec02", 1)
      .run();
    await db.prepare("DELETE FROM messages").run();
    const first = messageFor(1);
    expect(await insertMessage(db, first)).toBe(true);
    // Same content_hash through the guarded insert must throw, not silently skip.
    await expect(insertMessage(db, { ...first, id: "msg-dup" })).rejects.toThrow(/UNIQUE/);
  });
});
