// Security batch 3 (audit 2026-12-12): A04 HeroSMS outbound stop-loss,
// A06 capped streaming reads, A05 webhook https + target validation.
// No test performs a real request to a third party: provider fetches are
// stubbed (global fetch / injected NotifyDeps) and asserted on.
import { readdirSync, readFileSync } from "node:fs";
import { Miniflare } from "miniflare";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { bytesToBase64Url } from "../src/auth";
import { resolveContentKey, sealString } from "../src/crypto";
import { readBodyCapped } from "../src/stream-read";
import { channelFromRow, deliverChannels, mergeChannelConfig, parseChannelInput, type StoredChannel, type WebhookConfig } from "../src/notify";
import type { NotifyChannelRow } from "../src/types";
import { buildPluginContext } from "../src/plugins/core/context";
import type { PluginContext, PluginStatus } from "../src/plugins/core/types";
import { heroSmsGet, HERO_RETRY_AFTER_CAP_MS } from "../src/plugins/sms-activation/herosms";
import { insertAccount, listOpenOrders, updateAccount, findOrder, type OrderRow } from "../src/plugins/sms-activation/store";
import { MAX_POLL_FAILURES, pollBackoffMs, syncOrder } from "../src/plugins/sms-activation/purchase";
import { runSettlement } from "../src/plugins/sms-activation/settle";

const CONTENT_KEY = bytesToBase64Url(new Uint8Array(32).fill(23));
const USER_ID = "user-b3-test";
const ACCOUNT_ID = "11111111-2222-4333-8444-555555555555";
const ORDER_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

// ── A06: shared capped body reader ──────────────────────────────────────────

function streamOf(chunks: string[], onCancel?: () => void): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
    cancel() {
      onCancel?.();
    },
  });
}

// readBodyCapped only touches response.headers / response.body, so a bare
// stream-backed object exercises the real reader + cancel path (Node's Response
// wrapper does not propagate cancel() to the source stream).
function fakeResponse(body: ReadableStream<Uint8Array> | null, headers: Record<string, string> = {}): Response {
  return { headers: new Headers(headers), body } as unknown as Response;
}

describe("A06: readBodyCapped", () => {
  it("cancels immediately when the declared Content-Length exceeds the cap", async () => {
    let cancelled = false;
    const response = fakeResponse(streamOf(["x".repeat(10_000)], () => { cancelled = true; }), { "content-length": "10000" });
    const body = await readBodyCapped(response, 4_000);
    expect(body.truncated).toBe(true);
    expect(body.text).toBe("");
    expect(body.bytesRead).toBe(0);
    expect(cancelled).toBe(true);
  });

  it("counts actual streamed bytes, keeps the first maxBytes and cancels the reader", async () => {
    let cancelled = false;
    const response = fakeResponse(streamOf(["ab", "cdef", "ghij"], () => { cancelled = true; }));
    const body = await readBodyCapped(response, 4);
    expect(body.truncated).toBe(true);
    expect(body.text).toBe("abcd");
    expect(body.bytesRead).toBe(6);
    expect(cancelled).toBe(true);
  });

  it("passes small and exact-fit bodies through untouched", async () => {
    const small = await readBodyCapped(fakeResponse(streamOf(["hello"])), 4_000);
    expect(small).toEqual({ text: "hello", truncated: false, bytesRead: 5 });
    const exact = await readBodyCapped(fakeResponse(streamOf(["abcd"])), 4);
    expect(exact).toEqual({ text: "abcd", truncated: false, bytesRead: 4 });
    const empty = await readBodyCapped(fakeResponse(null), 4_000);
    expect(empty).toEqual({ text: "", truncated: false, bytesRead: 0 });
  });
});

describe("A06: heroSmsGet caps the provider body and bounds Retry-After", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("streams at most 16 KiB of a huge provider response (truncation, no full buffer)", async () => {
    vi.stubGlobal("fetch", async () => new Response(streamOf(["x".repeat(20_000)])));
    const res = await heroSmsGet("k", "getStatusV2", { id: "1" });
    expect(new TextEncoder().encode(res.text).byteLength).toBeLessThanOrEqual(16 * 1024);
    expect(res.json).toBeNull();
  });

  it("parses Retry-After as a bounded millisecond hint", async () => {
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 429, headers: { "retry-after": "120" } }));
    expect((await heroSmsGet("k", "getStatus", {})).retryAfterMs).toBe(120_000);
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 429, headers: { "retry-after": "99999" } }));
    expect((await heroSmsGet("k", "getStatus", {})).retryAfterMs).toBe(HERO_RETRY_AFTER_CAP_MS);
  });
});

// ── A05: webhook https-only + target validation ─────────────────────────────

const PAYLOAD = { title: "t", text: "hello {{code}}", code: "123456" };

function fetchRecorder(handler?: (url: string) => Response) {
  const calls: string[] = [];
  const fetch = async (input: unknown) => {
    calls.push(String(input));
    return handler ? handler(String(input)) : Response.json({ ok: true });
  };
  return { calls, fetch, openSmtp: async () => { throw new Error("unused"); } };
}

function webhookChannel(config: WebhookConfig): StoredChannel {
  return { id: "22222222-2222-4222-8222-222222222222", userId: "u", kind: "webhook", config, enabled: true, createdAt: 1, note: "" };
}

describe("A05: webhook create/edit validation", () => {
  it("rejects plain http and non-http schemes for new channels, accepts https", () => {
    expect(parseChannelInput({ kind: "webhook", url: "http://example.com/hook" }).ok).toBe(false);
    expect(parseChannelInput({ kind: "webhook", url: "ftp://example.com/hook" }).ok).toBe(false);
    expect(parseChannelInput({ kind: "webhook", url: "https://example.com/hook" }).ok).toBe(true);
  });

  it("rejects template variables in the host/authority part, allows path/query", () => {
    expect(parseChannelInput({ kind: "webhook", url: "https://{{text}}.example.com/hook" }).ok).toBe(false);
    expect(parseChannelInput({ kind: "webhook", url: "https://user{{code}}@example.com/hook" }).ok).toBe(false);
    expect(parseChannelInput({ kind: "webhook", url: "https://example.com:8443{{x}}" }).ok).toBe(false);
    const okPath = parseChannelInput({ kind: "webhook", url: "https://example.com/hook/{{code}}?q={{text}}" });
    expect(okPath.ok).toBe(true);
    if (okPath.ok) expect(okPath.config).toMatchObject({ url: "https://example.com/hook/{{code}}?q={{text}}" });
  });

  it("loads a legacy stored http channel (marked legacy_http) instead of dropping it", () => {
    const row: NotifyChannelRow = {
      id: "22222222-2222-4222-8222-222222222222",
      user_id: "u",
      kind: "webhook",
      config: JSON.stringify({ url: "http://legacy.example/hook" }),
      enabled: 1,
      created_at: 1,
    };
    const channel = channelFromRow(row);
    expect(channel).not.toBeNull();
    expect((channel!.config as WebhookConfig).legacy_http).toBe(true);
    expect((channel!.config as WebhookConfig).url).toBe("http://legacy.example/hook");
  });

  it("keeps sending to the legacy http target (no sudden block) but refuses edits back to http", async () => {
    const row: NotifyChannelRow = {
      id: "22222222-2222-4222-8222-222222222222",
      user_id: "u",
      kind: "webhook",
      config: JSON.stringify({ url: "http://legacy.example/hook" }),
      enabled: 1,
      created_at: 1,
    };
    const channel = channelFromRow(row)!;
    const deps = fetchRecorder();
    const results = await deliverChannels([channel], PAYLOAD, deps);
    expect(results[0]?.ok).toBe(true);
    expect(deps.calls).toEqual(["http://legacy.example/hook"]);

    // Editing the channel to another http URL is rejected (https-only edit)...
    const editHttp = mergeChannelConfig(channel, { url: "http://other.example/hook" });
    expect(editHttp.ok).toBe(false);
    // ...while switching to https succeeds.
    const editHttps = mergeChannelConfig(channel, { url: "https://new.example/hook" });
    expect(editHttps.ok).toBe(true);
    if (editHttps.ok) {
      expect((editHttps.config as WebhookConfig).url).toBe("https://new.example/hook");
      expect((editHttps.config as WebhookConfig).legacy_http).toBeUndefined();
    }
  });

  it("re-validates the parsed target host at send time and never fetches a blocked host", async () => {
    for (const config of [
      { url: "https://127.0.0.1/hook" },
      { url: "https://localhost/hook" },
      { url: "http://example.com/hook" }, // no legacy_http flag: crafted/stale row
      { url: "https://[::1]/hook" },
    ] as WebhookConfig[]) {
      const deps = fetchRecorder();
      const results = await deliverChannels([webhookChannel(config)], PAYLOAD, deps);
      expect(results[0]?.ok, config.url).toBe(false);
      expect(deps.calls, config.url).toHaveLength(0);
    }
  });

  it("caps an oversized webhook response body at the 4 KiB parse limit (A06)", async () => {
    const deps = fetchRecorder(() => new Response(streamOf(["x".repeat(100_000)])));
    const results = await deliverChannels([webhookChannel({ url: "https://example.com/hook" })], PAYLOAD, deps);
    expect(results[0]?.ok).toBe(true);
    expect(deps.calls).toHaveLength(1);
  });
});

// ── A04: HeroSMS polling stop-loss (Miniflare D1 + real migrations) ────────

let mf: Miniflare;
let db: D1Database;

async function makeCtx(now: number, signal?: AbortSignal): Promise<PluginContext> {
  const status: PluginStatus = {
    id: "sms-activation",
    compiled: true,
    enabled: true,
    visible: true,
    ready: true,
    draining: false,
    phase: "ready",
    version: "0.2.49",
    configVersion: 0,
    updatedAt: null,
  };
  return buildPluginContext({
    id: "sms-activation",
    env: { DB: db, CONTENT_KEY } as Env,
    status,
    ctx: { waitUntil: () => undefined },
    now,
    signal,
  });
}

async function seedAccountAndOrder(now: number): Promise<void> {
  const key = resolveContentKey(CONTENT_KEY);
  const sealed = await sealString(key, "hero-test-key");
  if (!sealed) throw new Error("test setup: sealing the provider key failed");
  await insertAccount(db, {
    id: ACCOUNT_ID,
    label: "b3",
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
         'rk-b3', NULL, ?, NULL, NULL, NULL, NULL, ?, ?, ?)`,
    )
    .bind(ORDER_ID, ACCOUNT_ID, now, now, now, now)
    .run();
}

async function orderRow(): Promise<OrderRow> {
  return (await findOrder(db, ORDER_ID))!;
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

const TRANSIENT = () => new Response("upstream error", { status: 500 });

beforeAll(async () => {
  mf = new Miniflare({
    logRequests: false,
    verbose: false,
    workers: [{
      config: {
        name: "sa-batch3-test",
        compatibilityDate: "2026-10-30",
        compatibilityFlags: ["nodejs_compat"],
        env: { DB: { type: "d1", id: "sa-batch3-test" } },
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
  await db.prepare("INSERT INTO users (id, username, password_hash, created_at) VALUES (?, 'batch3', 'x', ?)")
    .bind(USER_ID, Date.now()).run();
});

afterAll(async () => {
  await mf.dispose();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("A04: pollBackoffMs (unit)", () => {
  it("is jittered exponential with a cap and respects bounded Retry-After", () => {
    // rand = 0.5 -> jitter factor exactly 1.0
    expect(pollBackoffMs(1, null, () => 0.5)).toBe(30_000);
    expect(pollBackoffMs(2, null, () => 0.5)).toBe(60_000);
    expect(pollBackoffMs(3, null, () => 0.5)).toBe(120_000);
    // jitter bounds: [0.75x, 1.25x)
    expect(pollBackoffMs(1, null, () => 0)).toBe(22_500);
    expect(pollBackoffMs(1, null, () => 0.999)).toBeLessThan(37_500);
    // huge failure counts hit the 30 min cap
    expect(pollBackoffMs(20, null, () => 0.5)).toBe(30 * 60 * 1000);
    // Retry-After wins and is capped
    expect(pollBackoffMs(5, 120_000, () => 0.5)).toBe(120_000);
    expect(pollBackoffMs(5, 99_999_999, () => 0.5)).toBe(HERO_RETRY_AFTER_CAP_MS);
  });
});

describe("A04: persisted failures, backoff and manual review", () => {
  it("backs off exponentially with jitter and goes manual at the failure limit", async () => {
    const base = Date.now();
    await seedAccountAndOrder(base);
    vi.spyOn(Math, "random").mockReturnValue(0.5); // jitter factor = 1.0
    stubProvider(() => TRANSIENT());

    const expectedDelays = [30_000, 60_000, 120_000];
    for (let i = 0; i < 3; i++) {
      const now = base + i * 2_000; // fresh 1s rate window per call
      const ctx = await makeCtx(now);
      await expect(syncOrder(ctx, await orderRow())).rejects.toThrow();
      const order = await orderRow();
      expect(order.poll_failures).toBe(i + 1);
      expect(order.poll_first_failure_at).toBe(base);
      expect(order.next_poll_at! - now).toBe(expectedDelays[i]);
      expect(order.manual_review).toBe(0);
      // clear only the account's shared gate so the next iteration can poll
      // again; the failure streaks stay persisted
      await db.prepare("UPDATE sa_accounts SET poll_retry_after = NULL WHERE id = ?").bind(ACCOUNT_ID).run();
    }
    // account-level streak persisted (gate was set by the last failure)
    const account = await db.prepare("SELECT poll_failures FROM sa_accounts WHERE id = ?").bind(ACCOUNT_ID).first<{ poll_failures: number }>();
    expect(account!.poll_failures).toBe(3);

    // Jump the streak to the limit: the next failure flags manual_review.
    await db.prepare("UPDATE sa_orders SET poll_failures = ? WHERE id = ?").bind(MAX_POLL_FAILURES - 1, ORDER_ID).run();
    const now = base + 10_000;
    const ctx = await makeCtx(now);
    await expect(syncOrder(ctx, await orderRow())).rejects.toThrow();
    const order = await orderRow();
    expect(order.poll_failures).toBe(MAX_POLL_FAILURES);
    expect(order.manual_review).toBe(1);
    // no longer picked up by the automatic poller
    expect((await listOpenOrders(db, now + 60_000, 20)).map((row) => row.id)).not.toContain(ORDER_ID);
    // and syncOrder itself refuses to poll a manual-review order (no fetch)
    vi.stubGlobal("fetch", async () => { throw new Error("must not be called"); });
    const ctxManual = await makeCtx(now + 2_000);
    const manual = await syncOrder(ctxManual, await orderRow());
    expect(manual.manual_review).toBe(1);
  });

  it("treats the failure window as a second stop-loss limit", async () => {
    const base = Date.now() + 60_000;
    await db.prepare("DELETE FROM sa_orders").run();
    await db.prepare("DELETE FROM sa_accounts").run();
    await seedAccountAndOrder(base);
    // first failure long ago, inside the window only because of the timestamp
    await db
      .prepare("UPDATE sa_orders SET poll_failures = 1, poll_first_failure_at = ? WHERE id = ?")
      .bind(base - 31 * 60 * 1000, ORDER_ID)
      .run();
    vi.stubGlobal("fetch", async () => TRANSIENT());
    const ctx = await makeCtx(base);
    await expect(syncOrder(ctx, await orderRow())).rejects.toThrow();
    const order = await orderRow();
    expect(order.manual_review).toBe(1);
  });

  it("respects a bounded Retry-After from the provider (429)", async () => {
    const base = Date.now() + 120_000;
    await db.prepare("DELETE FROM sa_orders").run();
    await db.prepare("DELETE FROM sa_accounts").run();
    await seedAccountAndOrder(base);
    vi.stubGlobal("fetch", async () => new Response("slow down", { status: 429, headers: { "retry-after": "120" } }));
    const ctx = await makeCtx(base);
    await expect(syncOrder(ctx, await orderRow())).rejects.toThrow();
    let order = await orderRow();
    expect(order.next_poll_at! - base).toBe(120_000);

    // an absurd Retry-After is capped, not honored verbatim
    await db.prepare("DELETE FROM sa_orders").run();
    await db.prepare("DELETE FROM sa_accounts").run();
    await seedAccountAndOrder(base + 2_000);
    vi.stubGlobal("fetch", async () => new Response("slow down", { status: 429, headers: { "retry-after": "99999" } }));
    const ctx2 = await makeCtx(base + 2_000);
    await expect(syncOrder(ctx2, await orderRow())).rejects.toThrow();
    order = await orderRow();
    expect(order.next_poll_at! - (base + 2_000)).toBe(HERO_RETRY_AFTER_CAP_MS);
  });
});

describe("A04: bad-key circuit breaker and cancellation", () => {
  it("circuit-breaks the whole account on BAD_KEY and stops all outbound calls", async () => {
    const base = Date.now() + 240_000;
    await db.prepare("DELETE FROM sa_orders").run();
    await db.prepare("DELETE FROM sa_accounts").run();
    await seedAccountAndOrder(base);
    const { calls } = stubProvider(() => Response.json({ title: "BAD_KEY", details: "Unauthorized" }));
    const ctx = await makeCtx(base);
    await expect(syncOrder(ctx, await orderRow())).rejects.toThrow();
    expect(calls).toEqual(["getStatusV2"]);
    const account = await db.prepare("SELECT circuit_broken_at FROM sa_accounts WHERE id = ?").bind(ACCOUNT_ID).first<{ circuit_broken_at: number | null }>();
    expect(account!.circuit_broken_at).toBe(base);

    // Next poll: no new provider request at all.
    const ctx2 = await makeCtx(base + 2_000);
    const before = calls.length;
    const order = await syncOrder(ctx2, await orderRow());
    expect(calls.length).toBe(before);
    expect(order.state).toBe("purchased");
  });

  it("does not start a provider request when the propagated signal is aborted", async () => {
    const base = Date.now() + 360_000;
    await db.prepare("DELETE FROM sa_orders").run();
    await db.prepare("DELETE FROM sa_accounts").run();
    await seedAccountAndOrder(base);
    const { calls } = stubProvider(() => TRANSIENT());
    const controller = new AbortController();
    controller.abort();
    const ctx = await makeCtx(base, controller.signal);
    const order = await syncOrder(ctx, await orderRow());
    expect(calls).toHaveLength(0);
    expect(order.state).toBe("purchased");
  });

  it("runSettlement stops immediately on an aborted signal and releases the lease", async () => {
    const base = Date.now() + 480_000;
    await db.prepare("DELETE FROM sa_orders").run();
    await db.prepare("DELETE FROM sa_accounts").run();
    await seedAccountAndOrder(base);
    const { calls } = stubProvider(() => TRANSIENT());
    const controller = new AbortController();
    controller.abort();
    const ctx = await makeCtx(base, controller.signal);
    await runSettlement(ctx);
    expect(calls).toHaveLength(0);
    const lease = await db.prepare("SELECT COUNT(*) AS total FROM plugin_task_leases").first<{ total: number }>();
    expect(lease!.total).toBe(0);
  });
});

describe("A04: SMS_SENT confirmation budget", () => {
  it("sends SET_STATUS.SMS_SENT exactly once and records the success", async () => {
    const base = Date.now() + 600_000;
    await db.prepare("DELETE FROM sa_orders").run();
    await db.prepare("DELETE FROM sa_accounts").run();
    await seedAccountAndOrder(base);
    const { calls } = stubProvider((action) =>
      action === "getStatusV2"
        ? Response.json({ sms: { code: "8899", text: "your code" } })
        : Response.json({ ok: true }),
    );
    const ctx = await makeCtx(base);
    await syncOrder(ctx, await orderRow());
    let order = await orderRow();
    expect(order.sms_sent_confirmed).toBe(1);
    expect(order.sms_code).not.toBeNull();
    expect(calls.filter((action) => action === "setStatus")).toHaveLength(1);

    // Second poll with the same code: no second setStatus.
    const ctx2 = await makeCtx(base + 2_000);
    await syncOrder(ctx2, await orderRow());
    order = await orderRow();
    expect(calls.filter((action) => action === "setStatus")).toHaveLength(1);
    expect(order.sms_sent_confirmed).toBe(1);
  });

  it("a failed confirmation draws from the failure budget and is not marked sent", async () => {
    const base = Date.now() + 720_000;
    await db.prepare("DELETE FROM sa_orders").run();
    await db.prepare("DELETE FROM sa_accounts").run();
    await seedAccountAndOrder(base);
    vi.stubGlobal("fetch", async (input: unknown) => {
      const action = new URL(String(input)).searchParams.get("action") ?? "";
      return action === "getStatusV2" ? Response.json({ sms: { code: "1234", text: null } }) : TRANSIENT();
    });
    const ctx = await makeCtx(base);
    await syncOrder(ctx, await orderRow());
    const order = await orderRow();
    expect(order.sms_sent_confirmed).toBe(0);
    expect(order.poll_failures).toBe(1);
    expect(order.sms_code).not.toBeNull();
  });
});
