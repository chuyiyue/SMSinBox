// Security batch 4 (audit 2026-12-12): A09 settlement events enum-only,
// A07 login entry budgets, A14 device JWT fail-closed.
// No test performs a real request to a third party: the HeroSMS provider
// endpoint is stubbed via global fetch and asserted on.
import { readdirSync, readFileSync } from "node:fs";
import { Miniflare } from "miniflare";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { bytesToBase64Url, hashPassword } from "../src/auth";
import { resolveContentKey, sealString } from "../src/crypto";
import {
  LOGIN_ENTRY_IP_LIMIT,
  LOGIN_ENTRY_ROUTE_LIMIT,
  LOGIN_FAILURE_LIMIT,
  loginPairKey,
  loginRateKey,
  loginWindowStart,
  recordLoginFailure,
} from "../src/db";
import {
  DEVICE_JWT_META_KEY,
  deviceJwtDevFallbackEnabled,
  resolveDeviceJwtSecret,
  signDeviceToken,
  verifyDeviceToken,
} from "../src/device-jwt";
import { handleApi } from "../src/routes/api";
import { buildPluginContext } from "../src/plugins/core/context";
import type { PluginContext, PluginStatus } from "../src/plugins/core/types";
import { parseStatus, settlementEventDetail } from "../src/plugins/sms-activation/herosms";
import { purchaseConfirmedOrder, syncOrder } from "../src/plugins/sms-activation/purchase";
import { findOrder, insertAccount, updateAccount, type OrderRow } from "../src/plugins/sms-activation/store";

const CONTENT_KEY = bytesToBase64Url(new Uint8Array(32).fill(23));
const USER_ID = "user-b4-test";
const ACCOUNT_ID = "11111111-2222-4333-8444-555555555555";
const ORDER_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const ADMIN_USER = "batch4admin";
const ADMIN_PASSWORD = "correct-horse-pass";

let mf: Miniflare;
let db: D1Database;

function envFor(overrides: Record<string, unknown> = {}): Env {
  return {
    DB: db,
    ASSETS: { fetch: async () => new Response("") },
    RETENTION_DAYS: "90",
    CONTENT_KEY,
    ADMIN_USERNAME: ADMIN_USER,
    ADMIN_PASSWORD: ADMIN_PASSWORD,
    ...overrides,
  } as unknown as Env;
}

function loginRequest(username: string, password: string, headers?: Record<string, string>) {
  return new Request("https://sms.example/api/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ username, password }),
  });
}

async function makeCtx(now: number): Promise<PluginContext> {
  const status: PluginStatus = {
    id: "sms-activation",
    compiled: true,
    enabled: true,
    visible: true,
    ready: true,
    draining: false,
    phase: "ready",
    version: "0.2.50",
    configVersion: 0,
    updatedAt: null,
  };
  return buildPluginContext({
    id: "sms-activation",
    env: { DB: db, CONTENT_KEY } as Env,
    status,
    ctx: { waitUntil: () => undefined },
    now,
    signal: new AbortController().signal,
  });
}

async function seedAccountAndOrder(now: number, settleAfter: number | null = null): Promise<void> {
  const key = resolveContentKey(CONTENT_KEY);
  const sealed = await sealString(key, "hero-test-key");
  if (!sealed) throw new Error("test setup: sealing the provider key failed");
  await db
    .prepare("DELETE FROM sa_order_events")
    .run();
  await db.prepare("DELETE FROM sa_orders").run();
  await db.prepare("DELETE FROM sa_accounts").run();
  await insertAccount(db, {
    id: ACCOUNT_ID,
    label: "b4",
    keyStored: sealed,
    budgetLimitMinor: 100_000,
    currency: "USD",
    deviceId: null,
    now,
  });
  await updateAccount(db, ACCOUNT_ID, { enabled: true }, now);
  await db
    .prepare(
      `INSERT INTO sa_orders (id, account_id, provider, service, country, operator, phone_number,
         provider_activation_id, status, state, cost_minor, currency, request_key, confirm_token, confirmed_at,
         sms_code, sms_text, last_synced_at, settle_after, next_poll_at, created_at, updated_at)
       VALUES (?, ?, 'herosms', 'svc', 1, NULL, NULL, '424242', 'purchased', 'purchased', 100, 'USD',
         'rk-b4', NULL, ?, NULL, NULL, NULL, ?, ?, ?, ?)`,
    )
    .bind(ORDER_ID, ACCOUNT_ID, now, settleAfter, now, now, now)
    .run();
}

async function orderRow(): Promise<OrderRow> {
  return (await findOrder(db, ORDER_ID))!;
}

async function eventsForOrder(): Promise<Array<{ kind: string; detail: string | null }>> {
  const rows = await db
    .prepare("SELECT kind, detail FROM sa_order_events WHERE order_id = ? ORDER BY created_at")
    .bind(ORDER_ID)
    .all<{ kind: string; detail: string | null }>();
  return rows.results ?? [];
}

beforeAll(async () => {
  mf = new Miniflare({
    logRequests: false,
    verbose: false,
    workers: [{
      config: {
        name: "sa-batch4-test",
        compatibilityDate: "2026-10-30",
        compatibilityFlags: ["nodejs_compat"],
        env: { DB: { type: "d1", id: "sa-batch4-test" } },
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
  await db
    .prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, 'admin', ?)")
    .bind(USER_ID, ADMIN_USER, await hashPassword(ADMIN_PASSWORD), Date.now())
    .run();
});

afterAll(async () => {
  await mf.dispose();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ── A09: settlement events carry enums only, never the OTP or vendor raw ────

describe("A09: settlementEventDetail (unit)", () => {
  it("maps snapshots to fixed enum tokens", () => {
    expect(settlementEventDetail(parseStatus(null, "STATUS_OK:987654"), false)).toBe("status_ok");
    expect(settlementEventDetail(parseStatus(null, "STATUS_CANCEL"), false)).toBe("status_cancel");
    expect(settlementEventDetail(parseStatus(null, "STATUS_WAIT_CODE"), true)).toBe("settle_deadline");
    expect(settlementEventDetail(parseStatus(null, "STATUS_WAIT_CODE"), false)).toBe("status_other");
  });
});

describe("A09: syncOrder never writes the provider raw status or the code into D1", () => {
  it("records status_ok (not STATUS_OK:<code>) when the legacy text status carries the code", async () => {
    const now = Date.now();
    await seedAccountAndOrder(now);
    vi.stubGlobal("fetch", async () => new Response("STATUS_OK:987654", { status: 200 }));
    const ctx = await makeCtx(now);
    await syncOrder(ctx, await orderRow());
    const events = await eventsForOrder();
    const settled = events.find((event) => event.kind === "settled");
    expect(settled).toBeTruthy();
    expect(settled!.detail).toBe("status_ok");
    const raw = JSON.stringify(events);
    expect(raw).not.toContain("987654");
    expect(raw).not.toContain("STATUS_OK");
    // The order itself keeps the sealed code (sealing logic untouched)...
    const order = await orderRow();
    expect(order.state).toBe("settled");
    expect(order.sms_code).toMatch(/^enc1:/);
    // ...and the plaintext code appears nowhere in the events table.
    const allEvents = await db.prepare("SELECT detail FROM sa_order_events").all<{ detail: string | null }>();
    expect(JSON.stringify(allEvents.results ?? [])).not.toContain("987654");
  });

  it("records status_cancel for a canceled activation", async () => {
    const now = Date.now();
    await seedAccountAndOrder(now);
    vi.stubGlobal("fetch", async () => new Response("STATUS_CANCEL", { status: 200 }));
    const ctx = await makeCtx(now);
    await syncOrder(ctx, await orderRow());
    const settled = (await eventsForOrder()).find((event) => event.kind === "settled");
    expect(settled?.detail).toBe("status_cancel");
    expect(await orderRow()).toMatchObject({ state: "canceled" });
  });

  it("records settle_deadline when the deadline force-settles a still-waiting order", async () => {
    const now = Date.now();
    await seedAccountAndOrder(now - 30 * 60 * 1000, now - 1_000); // settle_after already passed
    vi.stubGlobal("fetch", async () => new Response("STATUS_WAIT_CODE", { status: 200 }));
    const ctx = await makeCtx(now);
    await syncOrder(ctx, await orderRow());
    const settled = (await eventsForOrder()).find((event) => event.kind === "settled");
    expect(settled?.detail).toBe("settle_deadline");
  });

  it("keeps failure events on fixed error codes and never persists the raw body", async () => {
    const now = Date.now();
    await seedAccountAndOrder(now);
    // A purchase response whose raw body mimics a code-carrying status.
    vi.stubGlobal("fetch", async () => new Response("STATUS_OK:111222 something", { status: 200 }));
    await db
      .prepare(
        `INSERT INTO sa_orders (id, account_id, provider, service, country, operator, phone_number,
           provider_activation_id, status, state, cost_minor, currency, request_key, confirm_token, confirmed_at,
           sms_code, sms_text, last_synced_at, settle_after, next_poll_at, created_at, updated_at)
         VALUES ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', ?, 'herosms', 'svc', 1, NULL, NULL,
           NULL, 'pending', 'pending', 100, 'USD', 'rk-b4b', NULL, ?, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
      )
      .bind(ACCOUNT_ID, now, now, now)
      .run();
    const pending = (await db
      .prepare("SELECT * FROM sa_orders WHERE id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'")
      .first()) as OrderRow;
    const ctx = await makeCtx(now);
    await purchaseConfirmedOrder(ctx, pending);
    const row = await db
      .prepare("SELECT kind, detail FROM sa_order_events WHERE order_id = ?")
      .bind(pending.id)
      .all<{ kind: string; detail: string | null }>();
    const events = row.results ?? [];
    expect(events.some((event) => event.kind === "unknown_shape")).toBe(true);
    const raw = JSON.stringify(events);
    expect(raw).not.toContain("111222");
    expect(raw).not.toContain("STATUS_OK");
    expect(events.find((event) => event.kind === "unknown_shape")!.detail).toBe("unparsed_body");
  });
});

// ── A07: bounded login entry budgets consumed before the password derivation ───

describe("A07: login entry budgets", () => {
  it("caps password derivations per client IP no matter how many usernames are sprayed", async () => {
    await db.prepare("DELETE FROM rate_limits").run();
    const deriveSpy = vi.spyOn(crypto.subtle, "deriveBits");
    const ip = "198.51.100.7";
    let saw401 = 0;
    let saw429 = 0;
    for (let i = 0; i < LOGIN_ENTRY_IP_LIMIT + 10; i++) {
      const response = await handleApi(
        loginRequest(`spray-${i}`, "wrong-pass", { "cf-connecting-ip": ip }),
        envFor(),
      );
      if (response.status === 401) saw401 += 1;
      else if (response.status === 429) saw429 += 1;
      else throw new Error(`unexpected status ${response.status}`);
    }
    expect(saw401).toBe(LOGIN_ENTRY_IP_LIMIT);
    expect(saw429).toBe(10);
    // The derivation never ran for requests rejected at the entry budget.
    expect(deriveSpy).toHaveBeenCalledTimes(LOGIN_ENTRY_IP_LIMIT);
  });

  it("consumes the counters atomically: concurrent increments never lose a write", async () => {
    await db.prepare("DELETE FROM rate_limits").run();
    const now = Date.now();
    const key = await loginRateKey("ip", "203.0.113.200");
    const results = await Promise.all(Array.from({ length: 20 }, () => recordLoginFailure(db, key, now)));
    expect(Math.max(...results)).toBe(20);
    const row = await db
      .prepare("SELECT count FROM rate_limits WHERE token_hash = ? AND window_start = ?")
      .bind(key, loginWindowStart(now))
      .first<{ count: number }>();
    expect(row?.count).toBe(20);
  });

  it("refuses at the route budget even from a fresh IP, before any derivation", async () => {
    await db.prepare("DELETE FROM rate_limits").run();
    const now = Date.now();
    await db
      .prepare("INSERT INTO rate_limits (token_hash, window_start, count) VALUES (?, ?, ?)")
      .bind(await loginRateKey("route", "auth/login"), loginWindowStart(now), LOGIN_ENTRY_ROUTE_LIMIT)
      .run();
    const deriveSpy = vi.spyOn(crypto.subtle, "deriveBits");
    const response = await handleApi(
      loginRequest(ADMIN_USER, ADMIN_PASSWORD, { "cf-connecting-ip": "192.0.2.55" }),
      envFor(),
    );
    expect(response.status).toBe(429);
    expect(deriveSpy).not.toHaveBeenCalled();
  });

  it("keeps the per-pair budget as the gate for the correct account (soft, not global)", async () => {
    await db.prepare("DELETE FROM rate_limits").run();
    const now = Date.now();
    const ip = "198.51.100.99";
    const pairKey = await loginPairKey(ADMIN_USER, ip);
    await db
      .prepare("INSERT INTO rate_limits (token_hash, window_start, count) VALUES (?, ?, ?)")
      .bind(pairKey, loginWindowStart(now), LOGIN_FAILURE_LIMIT)
      .run();
    const deriveSpy = vi.spyOn(crypto.subtle, "deriveBits");
    const locked = await handleApi(loginRequest(ADMIN_USER, ADMIN_PASSWORD, { "cf-connecting-ip": ip }), envFor());
    expect(locked.status).toBe(429);
    expect(deriveSpy).not.toHaveBeenCalled();
    // A different pair (other username, same IP; or same username, other IP)
    // is unaffected — no global hard lock.
    const otherPair = await handleApi(loginRequest(ADMIN_USER, "wrong", { "cf-connecting-ip": "198.51.100.100" }), envFor());
    expect(otherPair.status).toBe(401);
  });

  it("normal login still succeeds and a wrong username gets the same failure message", async () => {
    await db.prepare("DELETE FROM rate_limits").run();
    await db.prepare("DELETE FROM sessions").run();
    const ok = await handleApi(loginRequest(ADMIN_USER, ADMIN_PASSWORD, { "cf-connecting-ip": "192.0.2.10" }), envFor());
    expect(ok.status).toBe(200);
    expect(ok.headers.get("set-cookie")).toContain("smsinbox_session=");
    const wrongName = await handleApi(loginRequest("not-the-admin", ADMIN_PASSWORD, { "cf-connecting-ip": "192.0.2.11" }), envFor());
    expect(wrongName.status).toBe(401);
    expect(await wrongName.json()).toMatchObject({ error: "密码错误" });
    const wrongPass = await handleApi(loginRequest(ADMIN_USER, "nope", { "cf-connecting-ip": "192.0.2.12" }), envFor());
    expect(wrongPass.status).toBe(401);
    expect(await wrongPass.json()).toMatchObject({ error: "密码错误" });
  });
});

// ── A14: device JWT secret is fail-closed ───────────────────────────────────────

describe("A14: resolveDeviceJwtSecret fail-closed", () => {
  it("returns an explicit secret of at least 16 chars without touching D1", async () => {
    await db.prepare("DELETE FROM schema_meta").run();
    const secret = await resolveDeviceJwtSecret(envFor({ DEVICE_JWT_SECRET: "0123456789abcdef-prod" }));
    expect(secret).toBe("0123456789abcdef-prod");
    const row = await db.prepare("SELECT value FROM schema_meta WHERE key = ?").bind(DEVICE_JWT_META_KEY).first();
    expect(row).toBeNull();
  });

  it("rejects a missing or too-short explicit secret instead of falling back to D1", async () => {
    await db.prepare("DELETE FROM schema_meta").run();
    expect(await resolveDeviceJwtSecret(envFor({ DEVICE_JWT_SECRET: "" }))).toBeNull();
    expect(await resolveDeviceJwtSecret(envFor({ DEVICE_JWT_SECRET: "short" }))).toBeNull();
    expect(await resolveDeviceJwtSecret(envFor({}))).toBeNull();
    const row = await db.prepare("SELECT value FROM schema_meta WHERE key = ?").bind(DEVICE_JWT_META_KEY).first();
    expect(row).toBeNull();
  });

  it("ignores a stored D1 fallback key unless the dev switch is explicitly enabled", async () => {
    await db.prepare("DELETE FROM schema_meta").run();
    await db.prepare("INSERT INTO schema_meta (key, value) VALUES (?, ?)").bind(DEVICE_JWT_META_KEY, "stored-fallback-key-0123456789").run();
    expect(await resolveDeviceJwtSecret(envFor({ DEVICE_JWT_SECRET: "" }))).toBeNull();
    expect(await resolveDeviceJwtSecret(envFor({ DEVICE_JWT_SECRET: "", DEVICE_JWT_DEV_FALLBACK: "0" }))).toBeNull();
    // Explicit opt-in: the stored fallback key is used (local dev only).
    expect(await resolveDeviceJwtSecret(envFor({ DEVICE_JWT_SECRET: "", DEVICE_JWT_DEV_FALLBACK: "true" }))).toBe(
      "stored-fallback-key-0123456789",
    );
  });

  it("generates and persists a fallback key only with the dev switch on", async () => {
    await db.prepare("DELETE FROM schema_meta").run();
    expect(deviceJwtDevFallbackEnabled(envFor({}))).toBe(false);
    expect(deviceJwtDevFallbackEnabled(envFor({ DEVICE_JWT_DEV_FALLBACK: "yes" }))).toBe(true);
    const first = await resolveDeviceJwtSecret(envFor({ DEVICE_JWT_DEV_FALLBACK: "1" }));
    expect(first).toBeTruthy();
    expect(first!.length).toBeGreaterThanOrEqual(16);
    const second = await resolveDeviceJwtSecret(envFor({ DEVICE_JWT_DEV_FALLBACK: "1" }));
    expect(second).toBe(first);
  });

  it("sign/verify round-trips with an explicit secret (existing devices keep authenticating)", async () => {
    const secret = await resolveDeviceJwtSecret(envFor({ DEVICE_JWT_SECRET: "0123456789abcdef-prod" }));
    expect(secret).toBe("0123456789abcdef-prod");
    const now = Date.now();
    const issued = await signDeviceToken({ secret: secret!, deviceId: "device-1", version: 0, tokenId: "jti-1", now });
    const verified = await verifyDeviceToken(issued.token, secret!, now + 1_000);
    expect(verified).toEqual({ ok: true, claims: expect.objectContaining({ sub: "device-1", ver: 0, jti: "jti-1" }) });
    // A different key (e.g. the old D1 fallback) must not verify the token.
    const wrong = await verifyDeviceToken(issued.token, "some-other-secret-0123456789", now + 1_000);
    expect(wrong.ok).toBe(false);
    // Expired tokens are still rejected.
    const expired = await verifyDeviceToken(issued.token, secret!, issued.expiresAt + 1_000);
    expect(expired.ok).toBe(false);
  });
});
