// Security residual medium batch (re-audit 2026-12-13): B01-B05.
// No test performs a real request to a third party: the HeroSMS provider
// endpoint and the notify webhooks are stubbed via global fetch and asserted on.
import { readdirSync, readFileSync } from "node:fs";
import { Miniflare } from "miniflare";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bytesToBase64Url, hashPassword, sha256Hex } from "../src/auth";
import { resolveContentKey, sealString } from "../src/crypto";
import {
  LOGIN_ENTRY_IP_LIMIT,
  loginRateKey,
  loginWindowStart,
  updateNotifyChannelConfig,
} from "../src/db";
import worker from "../src/index";
import { handleApi } from "../src/routes/api";
import { dispatchNotifications } from "../src/notify-outbox";
import { buildPluginContext } from "../src/plugins/core/context";
import type { PluginContext, PluginStatus } from "../src/plugins/core/types";
import {
  assertProviderContract,
  heroSmsGet,
  ProviderError,
} from "../src/plugins/sms-activation/herosms";
import { purchaseConfirmedOrder, reconcileUnknownOrder } from "../src/plugins/sms-activation/purchase";
import {
  findOrder,
  insertAccount,
  insertQuote,
  updateAccount,
  type OrderRow,
} from "../src/plugins/sms-activation/store";

const CONTENT_KEY = bytesToBase64Url(new Uint8Array(32).fill(23));
const USER_ID = "user-bmid-test";
const ACCOUNT_ID = "11111111-2222-4333-8444-555555555555";
const ORDER_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const ORDER2_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const QUOTE_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const ADMIN_USER = "bmidadmin";
const ADMIN_PASSWORD = "correct-horse-pass";
const DEVICE_TOKEN = "fixture_bmid_device_token";
const NOW = 1_760_000_000_000;

let mf: Miniflare;
let db: D1Database;

function envFor(overrides: Record<string, unknown> = {}): Env {
  return {
    DB: db,
    ASSETS: { fetch: async () => new Response("") },
    RETENTION_DAYS: "90",
    CONTENT_KEY,
    DEDUP_KEY: CONTENT_KEY,
    ...overrides,
  } as unknown as Env;
}

function ctx(keepJobs: boolean): ExecutionContext {
  return { waitUntil: (job: Promise<unknown>) => { if (keepJobs) jobs.push(job); } } as ExecutionContext;
}
let jobs: Promise<unknown>[];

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
    version: "0.2.52",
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

async function seedAccount(now: number): Promise<void> {
  const key = resolveContentKey(CONTENT_KEY);
  const sealed = await sealString(key, "hero-test-key");
  if (!sealed) throw new Error("test setup: sealing the provider key failed");
  await insertAccount(db, {
    id: ACCOUNT_ID,
    label: "bmid",
    keyStored: sealed,
    budgetLimitMinor: 100_000,
    currency: "USD",
    deviceId: null,
    now,
  });
  await updateAccount(db, ACCOUNT_ID, { enabled: true }, now);
}

/** An `unknown` order with a reserved budget of 100 minor. */
async function seedUnknownOrder(now: number, id = ORDER_ID, requestKey = "rk-bmid-1"): Promise<void> {
  await db
    .prepare(
      `INSERT INTO sa_orders (id, account_id, provider, service, country, operator, phone_number,
         provider_activation_id, status, state, cost_minor, currency, request_key, confirm_token, confirmed_at,
         sms_code, sms_text, last_synced_at, settle_after, next_poll_at, created_at, updated_at)
       VALUES (?, ?, 'herosms', 'svc', 1, NULL, NULL, NULL, 'unknown', 'unknown', 100, 'USD',
         ?, NULL, ?, NULL, NULL, NULL, NULL, ?, ?, ?)`,
    )
    .bind(id, ACCOUNT_ID, requestKey, now, now, now, now)
    .run();
  await db
    .prepare("UPDATE sa_accounts SET budget_spent_minor = 100, updated_at = ? WHERE id = ?")
    .bind(now, ACCOUNT_ID)
    .run();
}

async function seedPendingOrder(now: number, quoteId: string | null = null): Promise<void> {
  await db
    .prepare(
      `INSERT INTO sa_orders (id, account_id, provider, service, country, operator, phone_number,
         provider_activation_id, status, state, cost_minor, currency, request_key, confirm_token, confirmed_at,
         sms_code, sms_text, last_synced_at, settle_after, next_poll_at, quote_id, created_at, updated_at)
       VALUES (?, ?, 'herosms', 'svc', 1, NULL, NULL, NULL, 'pending', 'pending', 150, 'USD',
         'rk-bmid-2', NULL, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, ?)`,
    )
    .bind(ORDER_ID, ACCOUNT_ID, now, quoteId, now, now)
    .run();
}

async function orderRow(id = ORDER_ID): Promise<OrderRow> {
  return (await findOrder(db, id))!;
}

async function accountSpent(): Promise<number> {
  const row = await db.prepare("SELECT budget_spent_minor AS n FROM sa_accounts WHERE id = ?").bind(ACCOUNT_ID).first<{ n: number }>();
  return row!.n;
}

async function eventsFor(id = ORDER_ID): Promise<Array<{ kind: string; detail: string | null }>> {
  const rows = await db
    .prepare("SELECT kind, detail FROM sa_order_events WHERE order_id = ? ORDER BY created_at, id")
    .bind(id)
    .all<{ kind: string; detail: string | null }>();
  return rows.results ?? [];
}

/** Stub the provider endpoint; handler receives the action query param. */
function stubProvider(handler: (action: string, url: URL) => Response): { calls: string[] } {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: unknown) => {
    const url = new URL(String(input));
    calls.push(url.searchParams.get("action") ?? "");
    return handler(url.searchParams.get("action") ?? "", url);
  });
  return { calls };
}

beforeAll(async () => {
  mf = new Miniflare({
    logRequests: false,
    verbose: false,
    workers: [{
      config: {
        name: "sa-bmid-test",
        compatibilityDate: "2026-10-30",
        compatibilityFlags: ["nodejs_compat"],
        env: { DB: { type: "d1", id: "sa-bmid-test" } },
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
  await db
    .prepare("INSERT INTO devices (id, user_id, name, token_hash, created_at) VALUES ('bmid-device', ?, 'Fixture', ?, 1)")
    .bind(USER_ID, await sha256Hex(DEVICE_TOKEN))
    .run();
}, 30_000);

afterAll(async () => {
  await mf.dispose();
});

beforeEach(async () => {
  for (const table of ["sa_order_events", "sa_orders", "sa_accounts", "sa_quotes", "rate_limits", "messages", "notify_outbox", "notify_channels", "push_logs", "sessions"]) {
    await db.prepare(`DELETE FROM ${table}`).run();
  }
  jobs = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ── B01: redirect refusal + per-action success contracts ────────────────────

describe("B01: HeroSMS fetch refuses redirects", () => {
  it("sends redirect:'manual' and refuses a 3xx answer without reading a body", async () => {
    let seenInit: RequestInit | undefined;
    let cancelled = false;
    vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
      seenInit = init;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode("Moved")); controller.close(); },
        cancel() { cancelled = true; },
      });
      return new Response(stream, { status: 302, headers: { location: "https://evil.example/steal" } });
    });
    await expect(heroSmsGet("secret-key", "getBalance", {})).rejects.toMatchObject({ kind: "invalid" });
    expect(seenInit?.redirect).toBe("manual");
    expect(cancelled).toBe(true);
  });

  it("rejects a response flagged as redirected as invalid too", async () => {
    const res = new Response("ok");
    Object.defineProperty(res, "redirected", { value: true });
    vi.stubGlobal("fetch", async () => res);
    await expect(heroSmsGet("k", "getStatus", {})).rejects.toBeInstanceOf(ProviderError);
  });

  it("validates the success contract per action", () => {
    expect(assertProviderContract("getBalance", { status: 200, text: "ACCESS_BALANCE:12.34", json: null })).toBeNull();
    expect(assertProviderContract("getBalance", { status: 200, text: "garbage", json: null })?.kind).toBe("invalid");
    expect(assertProviderContract("getNumberV2", { status: 200, text: "", json: { activationId: 5, phoneNumber: "123" } })).toBeNull();
    expect(assertProviderContract("getNumberV2", { status: 200, text: "{}", json: {} })?.kind).toBe("invalid");
    expect(assertProviderContract("getStatusV2", { status: 200, text: "STATUS_WAIT_CODE", json: null })).toBeNull();
    expect(assertProviderContract("getStatusV2", { status: 200, text: "  ", json: null })?.kind).toBe("invalid");
    expect(assertProviderContract("setStatus", { status: 200, text: "ACCESS_OK", json: null })).toBeNull();
    expect(assertProviderContract("setStatus", { status: 200, text: "???", json: null })?.kind).toBe("invalid");
    expect(assertProviderContract("getActiveActivations", { status: 200, text: "[]", json: [] })).toBeNull();
    expect(assertProviderContract("getActiveActivations", { status: 200, text: '{"data":[]}', json: { data: [] } })).toBeNull();
    expect(assertProviderContract("getActiveActivations", { status: 200, text: '{"x":1}', json: { x: 1 } })?.kind).toBe("invalid");
    expect(assertProviderContract("getPrices", { status: 200, text: '{"a":1}', json: { a: 1 } })).toBeNull();
    expect(assertProviderContract("getPrices", { status: 500, text: "", json: null })?.kind).toBe("permanent");
  });

  it("does not clear the failure streak when a 2xx purchase body violates the contract", async () => {
    const now = NOW;
    await seedAccount(now);
    await seedPendingOrder(now);
    await db.prepare("UPDATE sa_accounts SET poll_failures = 2 WHERE id = ?").bind(ACCOUNT_ID).run();
    stubProvider(() => new Response("totally not an activation", { status: 200 }));
    const ctx = await makeCtx(now);
    const order = await purchaseConfirmedOrder(ctx, await orderRow());
    expect(order.state).toBe("unknown");
    expect((await eventsFor()).some((event) => event.kind === "unknown_shape")).toBe(true);
    const account = await db.prepare("SELECT poll_failures FROM sa_accounts WHERE id = ?").bind(ACCOUNT_ID).first<{ poll_failures: number }>();
    expect(account!.poll_failures).toBe(2);
  });
});

// ── B02: source-bucket rejection never drains the global route bucket ────────

describe("B02: login entry budgets", () => {
  it("returns 429 at the IP budget without consuming the global route bucket or deriving", async () => {
    const now = Date.now();
    await db.prepare("DELETE FROM rate_limits").run();
    await db
      .prepare("INSERT INTO rate_limits (token_hash, window_start, count) VALUES (?, ?, ?)")
      .bind(await loginRateKey("ip", "203.0.113.77"), loginWindowStart(now), LOGIN_ENTRY_IP_LIMIT)
      .run();
    const deriveSpy = vi.spyOn(crypto.subtle, "deriveBits");
    const response = await handleApi(
      loginRequest(ADMIN_USER, ADMIN_PASSWORD, { "cf-connecting-ip": "203.0.113.77" }),
      envFor(),
    );
    expect(response.status).toBe(429);
    expect(deriveSpy).not.toHaveBeenCalled();
    const route = await db
      .prepare("SELECT count FROM rate_limits WHERE token_hash = ? AND window_start = ?")
      .bind(await loginRateKey("route", "auth/login"), loginWindowStart(now))
      .first<{ count: number }>();
    expect(route).toBeNull();
  });

  it("a limited IP stops draining the route bucket on every further attempt", async () => {
    const now = Date.now();
    await db.prepare("DELETE FROM rate_limits").run();
    const ip = "203.0.113.78";
    for (let i = 0; i < LOGIN_ENTRY_IP_LIMIT + 5; i++) {
      const response = await handleApi(loginRequest("x", "y", { "cf-connecting-ip": ip }), envFor());
      expect([401, 429]).toContain(response.status);
    }
    const route = await db
      .prepare("SELECT count FROM rate_limits WHERE token_hash = ? AND window_start = ?")
      .bind(await loginRateKey("route", "auth/login"), loginWindowStart(now))
      .first<{ count: number }>();
    // Only the first LOGIN_ENTRY_IP_LIMIT attempts reached the global bucket.
    expect(route?.count).toBe(LOGIN_ENTRY_IP_LIMIT);
  });
});

// ── B03: unknown-purchase reconciliation claims only unique provable ones ────

describe("B03: reconcileUnknownOrder", () => {
  const activation = (id: number, service = "svc", country = 1) =>
    ({ activationId: id, phoneNumber: `1555000${id}`, serviceCode: service, countryCode: country, cost: 1.5, currency: "USD" });

  it("claims the single unclaimed matching activation and settles the actual cost", async () => {
    const now = NOW;
    await seedAccount(now);
    await seedUnknownOrder(now);
    // Another local order already owns activation 111.
    await db
      .prepare(
        `INSERT INTO sa_orders (id, account_id, provider, service, country, operator, phone_number,
           provider_activation_id, status, state, cost_minor, currency, request_key, confirm_token, confirmed_at,
           sms_code, sms_text, last_synced_at, settle_after, next_poll_at, created_at, updated_at)
         VALUES (?, ?, 'herosms', 'svc', 1, NULL, NULL, '111', 'purchased', 'purchased', 100, 'USD',
           'rk-other', NULL, ?, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
      )
      .bind(ORDER2_ID, ACCOUNT_ID, now, now, now)
      .run();
    stubProvider(() => Response.json([activation(111), activation(222)]));
    const ctx = await makeCtx(now);
    const order = await reconcileUnknownOrder(ctx, await orderRow());
    expect(order.state).toBe("purchased");
    expect(order.provider_activation_id).toBe("222");
    expect((await eventsFor()).some((event) => event.kind === "reconciled" && event.detail === "222")).toBe(true);
    // B04: reserved 100, actual 150 -> spent 150.
    expect(await accountSpent()).toBe(150);
    expect((await eventsFor()).some((event) => event.kind === "cost_settled" && event.detail === "reserved=100;actual=150;delta=50")).toBe(true);
  });

  it("refuses to claim when two unclaimed candidates match: reservation kept, manual review", async () => {
    const now = NOW;
    await seedAccount(now);
    await seedUnknownOrder(now);
    stubProvider(() => Response.json([activation(222), activation(333)]));
    const ctx = await makeCtx(now);
    const order = await reconcileUnknownOrder(ctx, await orderRow());
    expect(order.state).toBe("unknown");
    expect(order.manual_review).toBe(1);
    expect(order.provider_activation_id).toBeNull();
    expect(await accountSpent()).toBe(100); // reservation NOT released
    const events = await eventsFor();
    expect(events.some((event) => event.kind === "reconcile_ambiguous")).toBe(true);
  });

  it("keeps the reservation on an incomplete page (no absence evidence)", async () => {
    const now = NOW;
    await seedAccount(now);
    await seedUnknownOrder(now);
    const fullPage = Array.from({ length: 100 }, (_, i) => activation(1000 + i, "other", 99));
    stubProvider(() => Response.json(fullPage));
    const ctx = await makeCtx(now);
    const order = await reconcileUnknownOrder(ctx, await orderRow());
    expect(order.state).toBe("unknown");
    expect(order.manual_review).toBe(1);
    expect(await accountSpent()).toBe(100);
    expect((await eventsFor()).some((event) => event.kind === "reconcile_incomplete")).toBe(true);
  });

  it("keeps the reservation on an abnormal list response", async () => {
    const now = NOW;
    await seedAccount(now);
    await seedUnknownOrder(now);
    stubProvider(() => Response.json({ unexpected: true }));
    const ctx = await makeCtx(now);
    const order = await reconcileUnknownOrder(ctx, await orderRow());
    expect(order.state).toBe("unknown");
    expect(order.manual_review).toBe(1);
    expect(await accountSpent()).toBe(100);
    expect((await eventsFor()).some((event) => event.kind === "reconcile_bad_response")).toBe(true);
  });

  it("releases the reservation only on a complete list with zero candidates", async () => {
    const now = NOW;
    await seedAccount(now);
    await seedUnknownOrder(now);
    stubProvider(() => Response.json([activation(1000, "other", 99)]));
    const ctx = await makeCtx(now);
    const order = await reconcileUnknownOrder(ctx, await orderRow());
    expect(order.state).toBe("failed");
    expect(await accountSpent()).toBe(0);
    expect((await eventsFor()).some((event) => event.kind === "reconciled_absent")).toBe(true);
  });

  it("enforces the (account, activation) uniqueness at the schema level", async () => {
    const now = NOW;
    await seedAccount(now);
    await seedUnknownOrder(now);
    await db
      .prepare(
        `INSERT INTO sa_orders (id, account_id, provider, service, country, operator, phone_number,
           provider_activation_id, status, state, cost_minor, currency, request_key, confirm_token, confirmed_at,
           sms_code, sms_text, last_synced_at, settle_after, next_poll_at, created_at, updated_at)
         VALUES (?, ?, 'herosms', 'svc', 1, NULL, NULL, '222', 'purchased', 'purchased', 100, 'USD',
           'rk-other-2', NULL, ?, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
      )
      .bind(ORDER2_ID, ACCOUNT_ID, now, now, now)
      .run();
    await expect(
      db
        .prepare("UPDATE sa_orders SET provider_activation_id = '222' WHERE id = ?")
        .bind(ORDER_ID)
        .run(),
    ).rejects.toThrow();
  });
});

// ── B04: purchase budget settles on the actual charge ────────────────────────

describe("B04: actual-cost budget settlement", () => {
  it("trues up the spent budget with the real price and writes an auditable event", async () => {
    const now = NOW;
    await seedAccount(now);
    await seedPendingOrder(now);
    stubProvider(() => Response.json({ activationId: 42, phoneNumber: "15550004242", activationCost: 2.0, currency: "USD" }));
    const ctx = await makeCtx(now);
    const order = await purchaseConfirmedOrder(ctx, await orderRow());
    expect(order.state).toBe("purchased");
    expect(order.cost_minor).toBe(200);
    // reserved 150, actual 200 -> spent 200 (not 150)
    expect(await accountSpent()).toBe(200);
    const events = await eventsFor();
    expect(events.some((event) => event.kind === "cost_settled" && event.detail === "reserved=150;actual=200;delta=50")).toBe(true);
  });

  it("keeps the reservation when the provider reports no price (funds ambiguity)", async () => {
    const now = NOW;
    await seedAccount(now);
    await seedPendingOrder(now);
    stubProvider(() => Response.json({ activationId: 43, phoneNumber: "15550004343" }));
    const ctx = await makeCtx(now);
    const order = await purchaseConfirmedOrder(ctx, await orderRow());
    expect(order.state).toBe("purchased");
    expect(await accountSpent()).toBe(150); // unchanged reservation
    expect((await eventsFor()).some((event) => event.kind === "cost_unknown")).toBe(true);
  });

  it("re-validates a pinned quote at confirm time and refuses a stale one", async () => {
    const now = NOW;
    await seedAccount(now);
    await insertQuote(db, {
      id: QUOTE_ID,
      account_id: ACCOUNT_ID,
      service: "svc",
      country: 1,
      operator: null,
      price_minor: 150,
      currency: "USD",
      expires_at: now - 1, // already expired
      selection_hash: await sha256Hex(`${ACCOUNT_ID}|svc|1||150`),
      created_at: now - 60_000,
    });
    await seedPendingOrder(now, QUOTE_ID);
    stubProvider(() => Response.json({ activationId: 44, phoneNumber: "15550004444", activationCost: 1.5 }));
    const ctx = await makeCtx(now);
    await expect(purchaseConfirmedOrder(ctx, await orderRow())).rejects.toMatchObject({ status: 409 });
    expect(await accountSpent()).toBe(0); // nothing reserved, nothing charged
  });

  it("accepts a fresh pinned quote at confirm time", async () => {
    const now = NOW;
    await seedAccount(now);
    await insertQuote(db, {
      id: QUOTE_ID,
      account_id: ACCOUNT_ID,
      service: "svc",
      country: 1,
      operator: null,
      price_minor: 150,
      currency: "USD",
      expires_at: now + 30_000,
      selection_hash: await sha256Hex(`${ACCOUNT_ID}|svc|1||150`),
      created_at: now,
    });
    await seedPendingOrder(now, QUOTE_ID);
    stubProvider(() => Response.json({ activationId: 45, phoneNumber: "15550004545", activationCost: 1.5 }));
    const ctx = await makeCtx(now);
    const order = await purchaseConfirmedOrder(ctx, await orderRow());
    expect(order.state).toBe("purchased");
    expect(await accountSpent()).toBe(150);
  });
});

// ── B05: channel-level cooldown / circuit breaker for notifications ─────────

const SMS_URL = "https://fixture.example/api/v1/sms";

async function sendSms(messageId: string): Promise<Response> {
  return sendSmsWithDb(db, messageId);
}

async function sendSmsWithDb(database: D1Database, messageId: string): Promise<Response> {
  return worker.fetch(
    new Request(SMS_URL, {
      method: "POST",
      headers: { authorization: `Bearer ${DEVICE_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ from: "fixture", content: `code for ${messageId}`, message_id: messageId }),
    }),
    envFor({ DB: database }),
    ctx(true),
  );
}

async function addChannel(id: string, enabled = 1): Promise<void> {
  await db
    .prepare(`INSERT INTO notify_channels (id, user_id, kind, config, enabled, created_at)
              VALUES (?, ?, 'webhook', ?, ?, 1)`)
    .bind(id, USER_ID, JSON.stringify({ url: `https://outbox.example/${id}` }), enabled)
    .run();
}

function mockOutboxFetch(implementation: (url: string) => Response) {
  const calls: string[] = [];
  const originalFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://outbox.example/")) {
      calls.push(url);
      return Promise.resolve(implementation(url));
    }
    return originalFetch(input, init);
  });
  return calls;
}

async function channelGuard(id: string) {
  return db
    .prepare("SELECT next_allowed_at, paused_until, guard_failures FROM notify_channels WHERE id = ?")
    .bind(id)
    .first<{ next_allowed_at: number | null; paused_until: number | null; guard_failures: number }>();
}

async function outboxRows(channelId: string) {
  const rows = await db
    .prepare("SELECT id, status, attempts, next_attempt_at, last_error_code, created_at FROM notify_outbox WHERE channel_id = ? ORDER BY created_at")
    .bind(channelId)
    .all<{ id: string; status: string; attempts: number; next_attempt_at: number; last_error_code: string | null; created_at: number }>();
  return rows.results ?? [];
}

describe("B05: notify channel guard", () => {
  beforeEach(async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    await addChannel("a");
  });

  it("shares a bounded Retry-After cooldown across tasks on the same channel", async () => {
    const calls = mockOutboxFetch(() => new Response("slow down", { status: 429, headers: { "retry-after": "120" } }));
    expect((await sendSms("m1")).status).toBe(200);
    await Promise.all(jobs);
    await dispatchNotifications(envFor());
    let rows = await outboxRows("a");
    expect(rows[0]).toMatchObject({ status: "pending", attempts: 1, last_error_code: "http_429" });
    const guard = await channelGuard("a");
    expect(guard!.guard_failures).toBe(1);
    expect(guard!.next_allowed_at).toBe(NOW + 120_000);

    // A second inbound SMS must not produce another provider call while cooling.
    expect((await sendSms("m2")).status).toBe(200);
    await Promise.all(jobs);
    await dispatchNotifications(envFor());
    expect(calls).toHaveLength(1);
    rows = await outboxRows("a");
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.status === "pending")).toBe(true);
    // the newer task is pushed out to the shared next-allowed time
    expect(rows[1]!.next_attempt_at).toBe(NOW + 120_000);
  });

  it("caps an absurd Retry-After instead of honoring it", async () => {
    mockOutboxFetch(() => new Response("slow down", { status: 429, headers: { "retry-after": "99999999" } }));
    await sendSms("m1");
    await Promise.all(jobs);
    await dispatchNotifications(envFor());
    const guard = await channelGuard("a");
    expect(guard!.next_allowed_at).toBeLessThanOrEqual(NOW + 5 * 60 * 1000 + 1000);
  });

  it("pauses the channel on credential errors until the config is updated", async () => {
    const calls = mockOutboxFetch(() => new Response("no", { status: 401 }));
    await sendSms("m1");
    await Promise.all(jobs);
    await dispatchNotifications(envFor());
    let guard = await channelGuard("a");
    expect(guard!.paused_until).toBeGreaterThan(NOW + 23 * 60 * 60 * 1000);
    const rows = await outboxRows("a");
    expect(rows[0]!.status).toBe("pending"); // kept for the probe, not failed

    // New messages are not even enqueued for a paused channel.
    await sendSms("m2");
    await Promise.all(jobs);
    expect(await outboxRows("a")).toHaveLength(1);

    // While paused, dispatch makes no outbound call.
    await dispatchNotifications(envFor());
    expect(calls).toHaveLength(1);

    // A config update clears the pause; the next dispatch is a single probe.
    await updateNotifyChannelConfig(db, USER_ID, "a", JSON.stringify({ url: "https://outbox.example/a" }));
    guard = await channelGuard("a");
    expect(guard!.paused_until).toBeNull();
    mockOutboxFetch(() => Response.json({ ok: true }));
    await dispatchNotifications(envFor());
    const after = await outboxRows("a");
    expect(after.every((row) => row.status === "sent")).toBe(true);
    guard = await channelGuard("a");
    expect(guard!.guard_failures).toBe(0);
    expect(guard!.next_allowed_at).toBeNull();
  });

  it("discards over-age tasks instead of delivering them", async () => {
    const calls = mockOutboxFetch(() => Response.json({ ok: true }));
    // Enqueue without dispatching (worker "stopped" right after the commit),
    // then age the task before any dispatch runs.
    const stopAfterCommit = {
      prepare: db.prepare.bind(db),
      async batch(statements: D1PreparedStatement[]) {
        await db.batch(statements);
        throw new Error("fixture: worker stopped after commit");
      },
    } as unknown as D1Database;
    expect((await sendSmsWithDb(stopAfterCommit, "m1")).status).toBe(500);
    await db
      .prepare("UPDATE notify_outbox SET created_at = ? WHERE channel_id = 'a'")
      .bind(NOW - 25 * 60 * 60 * 1000)
      .run();
    await dispatchNotifications(envFor());
    const rows = await outboxRows("a");
    expect(rows[0]).toMatchObject({ status: "canceled", last_error_code: "stale" });
    expect(calls).toHaveLength(0);
  });

  it("gives the test button its own light budget", async () => {
    const channelId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    await db.prepare("UPDATE notify_channels SET id = ? WHERE id = 'a'").bind(channelId).run();
    await db.prepare("UPDATE notify_outbox SET channel_id = ? WHERE channel_id = 'a'").bind(channelId).run();
    mockOutboxFetch(() => Response.json({ ok: true }));
    const login = await handleApi(loginRequest(ADMIN_USER, ADMIN_PASSWORD, { "cf-connecting-ip": "192.0.2.90" }), envFor());
    expect(login.status).toBe(200);
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    const testReq = () =>
      new Request(`https://sms.example/api/v1/notifications/${channelId}/test`, {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: "{}",
      });
    expect((await handleApi(testReq(), envFor())).status).toBe(200);
    expect((await handleApi(testReq(), envFor())).status).toBe(200);
    expect((await handleApi(testReq(), envFor())).status).toBe(200);
    expect((await handleApi(testReq(), envFor())).status).toBe(429);
    // the test budget is separate from the channel guard
    const guard = await channelGuard(channelId);
    expect(guard!.next_allowed_at).toBeNull();
    expect(guard!.paused_until).toBeNull();
  });
});
