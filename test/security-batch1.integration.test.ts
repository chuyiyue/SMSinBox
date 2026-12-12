// Security batch 1 (audit 2026-12-12): A01 scoped sms-activation MCP tools,
// A03 GV global filter permissions + atomic update, A10 hidden GV message
// detail. End-to-end against the real Worker + local D1 with real migrations.
import { readdirSync, readFileSync } from "node:fs";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bytesToBase64Url, sha256Hex } from "../src/auth";
import { resolveContentKey, sealString } from "../src/crypto";
import { seedAdmin } from "./seed-admin";
import worker from "../src/index";
import { COMPILED_IDS } from "../src/plugins/generated/registry";

const ORIGIN = "https://security-batch1.test";
const ADMIN_PASSWORD = "change-me-please";
const KEY = bytesToBase64Url(new Uint8Array(32).fill(9));

const DEVICE_A = "aaaaaaaa-0000-4000-8000-000000000001";
const DEVICE_B = "bbbbbbbb-0000-4000-8000-000000000002";
const GV_DEVICE = "cccccccc-0000-4000-8000-000000000003";
const ACCT_A = "a11ce000-0000-4000-8000-000000000001";
const ACCT_B = "a11ce000-0000-4000-8000-000000000002";
const ACCT_NONE = "a11ce000-0000-4000-8000-000000000003";
const ORDER_A = "0dde0000-0000-4000-8000-000000000001";
const ORDER_B = "0dde0000-0000-4000-8000-000000000002";
const HIDDEN_MSG = "00000000-0000-4000-8000-00000000000h".replace("h", "f");

const SCOPED_TOKEN = "smsx_batch1_scoped_token_0001";
const FULL_TOKEN = "smsx_batch1_full_token_000002";
const ADMIN_TOKEN = "smsx_batch1_admin_token_00003";

let mf: Miniflare;
let db: D1Database;
let cookie = "";

function env(): Env {
  return {
    DB: db,
    CONTENT_KEY: KEY,
    RETENTION_DAYS: "90",
    DEVICE_JWT_SECRET: "integration-device-jwt-secret-0001",
  } as Env;
}

function ctx(): ExecutionContext & { drain(): Promise<void> } {
  const pending: Promise<unknown>[] = [];
  return {
    waitUntil(promise: Promise<unknown>) { pending.push(promise); },
    async drain() { await Promise.all(pending.splice(0)); },
  } as ExecutionContext & { drain(): Promise<void> };
}

async function call(path: string, init: RequestInit = {}): Promise<{ status: number; body: Record<string, unknown>; raw: string }> {
  const headers = new Headers(init.headers);
  if (cookie) headers.set("cookie", cookie);
  const context = ctx();
  const fetchWorker = worker.fetch as unknown as (r: Request, e: Env, c: ExecutionContext) => Promise<Response>;
  const response = await fetchWorker(new Request(`${ORIGIN}${path}`, { ...init, headers }), env(), context);
  await context.drain();
  const raw = await response.text();
  return { status: response.status, body: raw ? JSON.parse(raw) : {}, raw };
}

function post(body: unknown, extra?: HeadersInit): RequestInit {
  return { method: "POST", headers: { "content-type": "application/json", ...(extra as Record<string, string> | undefined) }, body: JSON.stringify(body) };
}

async function mcp(token: string, name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string; structured: Record<string, unknown> | undefined }> {
  const response = await call("/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(response.status).toBe(200);
  const result = (response.body.result ?? {}) as Record<string, unknown>;
  const content = (result.content ?? []) as Array<{ text?: string }>;
  return {
    isError: result.isError === true,
    text: content.map((part) => part.text ?? "").join("\n"),
    structured: result.structuredContent as Record<string, unknown> | undefined,
  };
}

async function login(): Promise<void> {
  const fetchWorker = worker.fetch as unknown as (r: Request, e: Env, c: ExecutionContext) => Promise<Response>;
  const raw = await fetchWorker(
    new Request(`${ORIGIN}/api/v1/auth/login`, { ...post({ username: "admin", password: ADMIN_PASSWORD }) }),
    env(),
    ctx(),
  );
  const match = /smsinbox_session=([^;]+)/.exec(raw.headers.get("set-cookie") ?? "");
  expect(match?.[1]).toBeTruthy();
  cookie = `smsinbox_session=${match?.[1]}`;
}

const hasGoogleVoice = COMPILED_IDS.includes("google-voice");
const hasSmsActivation = COMPILED_IDS.includes("sms-activation");

beforeAll(async () => {
  mf = new Miniflare({
    logRequests: false,
    verbose: false,
    workers: [{
      config: {
        name: "security-batch1",
        compatibilityDate: "2026-10-30",
        compatibilityFlags: ["nodejs_compat"],
        env: { DB: { type: "d1", id: "security-batch1-test" } },
        manifest: {
          mainModule: "index.mjs", modulesRoot: "/tmp",
          modules: { "index.mjs": { type: "esm", contents: "export default { async fetch() { return new Response('ok') } }" } },
        },
      },
    }],
  });
  db = (await mf.getD1Database("DB")) as unknown as D1Database;
  for (const name of readdirSync("migrations").filter((file) => file.endsWith(".sql")).sort()) {
    const statements = readFileSync(`migrations/${name}`, "utf8")
      .replace(/^\s*--.*$/gm, "").split(";").map((statement) => statement.trim()).filter(Boolean);
    for (const statement of statements) await db.prepare(statement).run();
  }
  await seedAdmin(db, { username: "admin", password: ADMIN_PASSWORD });
  const userId = (await db.prepare("SELECT id FROM users LIMIT 1").first<{ id: string }>())?.id ?? "";
  for (const [id, platform] of [[DEVICE_A, "ios"], [DEVICE_B, "android"], [GV_DEVICE, "google-voice"]] as const) {
    await db
      .prepare("INSERT INTO devices (id, user_id, name, platform, token_hash, created_at) VALUES (?, ?, ?, ?, ?, 1)")
      .bind(id, userId, id, platform, await sha256Hex(`hash-${id}`))
      .run();
  }
  // Provider accounts: A and B are bound to different virtual devices,
  // ACCT_NONE has no device at all. key_stored is plaintext on purpose so the
  // balance path stops at the decrypt step instead of making a real outbound
  // call — enough to prove the permission/scope gates passed.
  for (const [id, deviceId] of [[ACCT_A, DEVICE_A], [ACCT_B, DEVICE_B], [ACCT_NONE, null]] as const) {
    await db
      .prepare(
        `INSERT INTO sa_accounts (id, provider, label, key_stored, budget_limit_minor, budget_spent_minor, currency, enabled, device_id, created_at, updated_at)
         VALUES (?, 'herosms', ?, 'plain-not-sealed', 100000, 0, 'USD', 1, ?, 1, 1)`,
      )
      .bind(id, id, deviceId)
      .run();
  }
  const contentKey = resolveContentKey(KEY);
  const codeA = await sealString(contentKey, "123456");
  const codeB = await sealString(contentKey, "654321");
  await db
    .prepare(
      `INSERT INTO sa_orders (id, account_id, provider, service, country, operator, phone_number, provider_activation_id, status, state,
        cost_minor, currency, request_key, confirm_token, confirmed_at, sms_code, sms_text, last_synced_at, settle_after, next_poll_at, created_at, updated_at)
       VALUES (?, ?, 'herosms', 'tg', 6, NULL, NULL, NULL, 'settled', 'settled', 100, 'USD', ?, NULL, NULL, ?, NULL, 1, NULL, NULL, 1, 1)`,
    )
    .bind(ORDER_A, ACCT_A, `${ORDER_A}-req`, codeA)
    .run();
  await db
    .prepare(
      `INSERT INTO sa_orders (id, account_id, provider, service, country, operator, phone_number, provider_activation_id, status, state,
        cost_minor, currency, request_key, confirm_token, confirmed_at, sms_code, sms_text, last_synced_at, settle_after, next_poll_at, created_at, updated_at)
       VALUES (?, ?, 'herosms', 'wa', 1, NULL, NULL, NULL, 'settled', 'settled', 200, 'USD', ?, NULL, NULL, ?, NULL, 1, NULL, NULL, 2, 2)`,
    )
    .bind(ORDER_B, ACCT_B, `${ORDER_B}-req`, codeB)
    .run();
  // One hidden GV message for A10.
  await db
    .prepare(
      `INSERT INTO messages (id, device_id, from_number, to_number, content, content_hash, code, raw_payload, received_at, created_at,
        source_type, gv_filter_state, gv_filter_reason, gv_source_state)
       VALUES (?, ?, '+15550001', 'gv@x.test', 'hidden body', ?, NULL, '{}', 1, 1, 'google-voice', 'hidden', 'unverified_source', 'unverified')`,
    )
    .bind(HIDDEN_MSG, GV_DEVICE, `hash-${HIDDEN_MSG}`)
    .run();
  await login();
}, 30_000);

afterAll(async () => { await mf?.dispose(); });

beforeEach(async () => {
  await db.prepare("DELETE FROM api_tokens").run();
  const userId = (await db.prepare("SELECT id FROM users LIMIT 1").first<{ id: string }>())?.id ?? "";
  const insert = async (id: string, token: string, permissions: string[], scope: string[]) => {
    await db
      .prepare(
        "INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix, permissions, device_scope, created_at) VALUES (?, ?, ?, ?, 'smsx_', ?, ?, 1)",
      )
      .bind(id, userId, id, await sha256Hex(token), JSON.stringify(permissions), JSON.stringify(scope))
      .run();
  };
  // Scoped token: broad legacy permissions but limited to DEVICE_A.
  await insert("tok-scoped", SCOPED_TOKEN, ["messages:read", "otp:read", "devices:read", "devices:create", "sa:balance", "sa:catalog"], [DEVICE_A]);
  // Full-scope token without the new dedicated permissions.
  await insert("tok-full", FULL_TOKEN, ["messages:read", "otp:read", "devices:read", "devices:create"], []);
  // Full-scope token with every new dedicated permission.
  await insert("tok-admin", ADMIN_TOKEN, ["messages:read", "otp:read", "devices:read", "devices:create", "sa:balance", "sa:catalog", "gv:admin"], []);
  if (hasSmsActivation) {
    await call("/api/plugins/sms-activation/enable", post({ enabled: true }));
  }
  if (hasGoogleVoice) {
    await call("/api/plugins/google-voice/enable", post({ enabled: true }));
  }
});

describe("A01: sms-activation MCP tools respect the token device scope", () => {
  it("refuses a scoped token reading another scope's order code (OTP)", async () => {
    if (!hasSmsActivation) return;
    const result = await mcp(SCOPED_TOKEN, "sms_activation_order_get", { order_id: ORDER_B, include_code: true });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("订单不存在");
    expect(result.structured?.code ?? null).toBeNull();
  });

  it("lists only in-scope orders for a scoped token, all orders for a full-scope token", async () => {
    if (!hasSmsActivation) return;
    const scoped = await mcp(SCOPED_TOKEN, "sms_activation_orders", { limit: 50 });
    const scopedIds = ((scoped.structured?.orders ?? []) as Array<{ id: string }>).map((order) => order.id);
    expect(scopedIds).toContain(ORDER_A);
    expect(scopedIds).not.toContain(ORDER_B);
    const full = await mcp(ADMIN_TOKEN, "sms_activation_orders", { limit: 50 });
    const fullIds = ((full.structured?.orders ?? []) as Array<{ id: string }>).map((order) => order.id);
    expect(fullIds).toEqual(expect.arrayContaining([ORDER_A, ORDER_B]));
  });

  it("lets a full-scope token read the in-scope order code", async () => {
    if (!hasSmsActivation) return;
    const result = await mcp(ADMIN_TOKEN, "sms_activation_order_get", { order_id: ORDER_B, include_code: true });
    expect(result.structured?.code).toBe("654321");
  });

  it("requires the dedicated sa:balance / sa:catalog permissions", async () => {
    if (!hasSmsActivation) return;
    const balance = await mcp(FULL_TOKEN, "sms_activation_balance", { account_id: ACCT_A });
    expect(balance.isError).toBe(true);
    expect(balance.text).toContain("sa:balance");
    const catalog = await mcp(FULL_TOKEN, "sms_activation_catalog", { account_id: ACCT_A, kind: "services" });
    expect(catalog.isError).toBe(true);
    expect(catalog.text).toContain("sa:catalog");
  });

  it("refuses balance/catalog for out-of-scope and device-less accounts on a scoped token", async () => {
    if (!hasSmsActivation) return;
    const outOfScope = await mcp(SCOPED_TOKEN, "sms_activation_balance", { account_id: ACCT_B });
    expect(outOfScope.text).toContain("账号不存在");
    const deviceLess = await mcp(SCOPED_TOKEN, "sms_activation_balance", { account_id: ACCT_NONE });
    expect(deviceLess.text).toContain("账号不存在");
    const catalogOut = await mcp(SCOPED_TOKEN, "sms_activation_catalog", { account_id: ACCT_B, kind: "services" });
    expect(catalogOut.text).toContain("账号不存在");
    // In-scope account passes the scope gate and stops at credential decrypt
    // (plaintext key_stored), never at the permission/scope checks.
    const inScope = await mcp(SCOPED_TOKEN, "sms_activation_balance", { account_id: ACCT_A });
    expect(inScope.text).toContain("凭证不可用");
    // Full-scope token reaches the same decrypt step for any account.
    const full = await mcp(ADMIN_TOKEN, "sms_activation_balance", { account_id: ACCT_B });
    expect(full.text).toContain("凭证不可用");
  });
});

describe("A03: GV global filter tools require gv:admin and refuse scoped tokens", () => {
  async function currentRevision(): Promise<number> {
    const row = await db
      .prepare("SELECT revision FROM gv_filter_settings WHERE id = 1")
      .first<{ revision: number }>();
    return row?.revision ?? 1;
  }

  it("rejects a device-scoped token even with devices:create", async () => {
    if (!hasGoogleVoice) return;
    const result = await mcp(SCOPED_TOKEN, "google_voice_set_filter", { revision: await currentRevision(), filter_enabled: true });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("gv:admin");
  });

  it("rejects a full-scope token without gv:admin", async () => {
    if (!hasGoogleVoice) return;
    const result = await mcp(FULL_TOKEN, "google_voice_set_filter", { revision: await currentRevision(), filter_enabled: true });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("gv:admin");
  });

  it("requires gv:admin to read the global rules", async () => {
    if (!hasGoogleVoice) return;
    const deniedRead = await mcp(FULL_TOKEN, "google_voice_filter_settings", {});
    expect(deniedRead.isError).toBe(true);
    expect(deniedRead.text).toContain("gv:admin");
    const allowed = await mcp(ADMIN_TOKEN, "google_voice_filter_settings", {});
    expect(allowed.isError).toBe(false);
    expect(allowed.structured).toHaveProperty("mode");
  });

  it("applies keywords + settings atomically for a gv:admin full-scope token", async () => {
    if (!hasGoogleVoice) return;
    const revision = await currentRevision();
    const result = await mcp(ADMIN_TOKEN, "google_voice_set_filter", {
      revision,
      filter_enabled: true,
      keywords: ["alpha", "beta"],
    });
    expect(result.isError).toBe(false);
    expect(result.text).toContain("已保存");
    expect(result.structured?.revision).toBe(revision + 1);
    const keywords = await db.prepare("SELECT text FROM gv_keywords ORDER BY text ASC").all<{ text: string }>();
    expect(keywords.results.map((row) => row.text)).toEqual(["alpha", "beta"]);
    const settings = await db.prepare("SELECT filter_enabled, revision FROM gv_filter_settings WHERE id = 1").first<{ filter_enabled: number; revision: number }>();
    expect(settings?.filter_enabled).toBe(1);
    expect(settings?.revision).toBe(revision + 1);
  });

  it("rolls the keyword replacement back on a revision conflict", async () => {
    if (!hasGoogleVoice) return;
    const revision = await currentRevision();
    const before = (await db.prepare("SELECT text FROM gv_keywords ORDER BY text ASC").all<{ text: string }>()).results.map((row) => row.text);
    const conflict = await mcp(ADMIN_TOKEN, "google_voice_set_filter", {
      revision: revision + 100,
      keywords: ["gamma-should-not-land"],
    });
    expect(conflict.text).toContain("设置已被更新");
    const after = (await db.prepare("SELECT text FROM gv_keywords ORDER BY text ASC").all<{ text: string }>()).results.map((row) => row.text);
    expect(after).toEqual(before);
    expect(after).not.toContain("gamma-should-not-land");
  });

  it("keeps the admin panel settings route working", async () => {
    if (!hasGoogleVoice) return;
    const settings = await call("/api/plugins/google-voice/settings");
    expect(settings.status).toBe(200);
    const revision = ((settings.body as { settings?: { revision?: number } }).settings?.revision) ?? 1;
    const updated = await call("/api/plugins/google-voice/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revision, strict_source: true }),
    });
    expect(updated.status).toBe(200);
  });
});

describe("A10: external message detail hides GV-hidden messages", () => {
  it("returns 404 on the external detail endpoint for a hidden GV message", async () => {
    const response = await call(`/api/ext/v1/messages/${HIDDEN_MSG}`, {
      headers: { authorization: `Bearer ${FULL_TOKEN}` },
    });
    expect(response.status).toBe(404);
  });

  it("keeps the hidden message out of the external list and in the admin filtered view", async () => {
    if (!hasGoogleVoice) return;
    const list = await call("/api/ext/v1/messages?limit=100", {
      headers: { authorization: `Bearer ${FULL_TOKEN}` },
    });
    expect(list.status).toBe(200);
    expect(list.raw).not.toContain(HIDDEN_MSG);
    const filtered = await call("/api/plugins/google-voice/filtered");
    expect(filtered.status).toBe(200);
    expect(filtered.raw).toContain(HIDDEN_MSG);
  });
});
