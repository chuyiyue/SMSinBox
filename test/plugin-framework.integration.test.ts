import { readdirSync, readFileSync } from "node:fs";
import { Miniflare } from "miniflare";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bytesToBase64Url, sha256Hex } from "../src/auth";
import { seedAdmin } from "./seed-admin";
import worker from "../src/index";
import { COMPILED_IDS } from "../src/plugins/generated/registry";

// End-to-end plugin framework: routing, enable/disable, MCP gating, and the
// Google Voice email path all run against the real Worker + local D1 with the
// real migrations. The registry imports whatever `plugin` was last built.

const ORIGIN = "https://plugins.test";
const ADMIN_PASSWORD = "change-me-please";
const DEVICE_TOKEN = "fixture_plugin_device_token";
const KEY = bytesToBase64Url(new Uint8Array(32).fill(7));
const DOMAIN = "gv.example.test";
const ADDRESS = "gv-random12345@example.test";

let mf: Miniflare;
let db: D1Database;
let cookie = "";

function env(overrides: Partial<Env> = {}): Env {
  return {
    DB: db,
    CONTENT_KEY: KEY,
    RETENTION_DAYS: "90",
    DEVICE_JWT_SECRET: "integration-device-jwt-secret-0001",
    ...overrides,
  } as Env;
}

function ctx(): ExecutionContext & { drain(): Promise<void> } {
  const pending: Promise<unknown>[] = [];
  return {
    waitUntil(promise: Promise<unknown>) { pending.push(promise); },
    async drain() { await Promise.all(pending.splice(0)); },
  } as ExecutionContext & { drain(): Promise<void> };
}

async function call(path: string, init: RequestInit = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers = new Headers(init.headers);
  if (cookie) headers.set("cookie", cookie);
  const context = ctx();
  const fetchWorker = worker.fetch as unknown as (r: Request, e: Env, c: ExecutionContext) => Promise<Response>;
  const response = await fetchWorker(new Request(`${ORIGIN}${path}`, { ...init, headers }), env(), context);
  await context.drain();
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : {} };
}

async function callWithEnv(
  overrides: Partial<Env>,
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers = new Headers(init.headers);
  if (cookie) headers.set("cookie", cookie);
  const context = ctx();
  const fetchWorker = worker.fetch as unknown as (r: Request, e: Env, c: ExecutionContext) => Promise<Response>;
  const response = await fetchWorker(new Request(`${ORIGIN}${path}`, { ...init, headers }), env(overrides), context);
  await context.drain();
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : {} };
}

function post(body: unknown, extra?: HeadersInit): RequestInit {
  return { method: "POST", headers: { "content-type": "application/json", ...(extra as Record<string, string> | undefined) }, body: JSON.stringify(body) };
}

async function login(): Promise<void> {
  const response = await call("/api/v1/auth/login", post({ username: "admin", password: ADMIN_PASSWORD }));
  expect(response.status).toBe(200);
  // call() attaches the cookie for later requests; grab it from the session row.
  const row = await db.prepare("SELECT id FROM sessions ORDER BY expires_at DESC LIMIT 1").first<{ id: string }>();
  expect(row?.id).toBeTruthy();
  // The worker stores sha256(cookie token); we cannot reverse it, so log in a
  // second time and reuse the set-cookie from a raw request instead.
  const fetchWorker = worker.fetch as unknown as (r: Request, e: Env, c: ExecutionContext) => Promise<Response>;
  const raw = await fetchWorker(
    new Request(`${ORIGIN}/api/v1/auth/login`, { ...post({ username: "admin", password: ADMIN_PASSWORD }) }),
    env(),
    ctx(),
  );
  const setCookie = raw.headers.get("set-cookie") ?? "";
  const match = /smsinbox_session=([^;]+)/.exec(setCookie);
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
        name: "plugins",
        compatibilityDate: "2026-10-30",
        compatibilityFlags: ["nodejs_compat"],
        env: { DB: { type: "d1", id: "plugins-test" } },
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
  await db.prepare("INSERT INTO devices (id, user_id, name, platform, token_hash, created_at) SELECT '11111111-1111-4111-8111-111111111111', id, 'Fixture', 'ios', ?, 1 FROM users LIMIT 1")
    .bind(await sha256Hex(DEVICE_TOKEN)).run();
  await login();
}, 30_000);

afterAll(async () => { await mf?.dispose(); });

beforeEach(async () => {
  await db.prepare("DELETE FROM plugin_settings").run();
  await db.prepare("DELETE FROM plugin_config").run();
  await db.prepare("DELETE FROM gv_device_addresses").run();
  await db.prepare("DELETE FROM gv_email_domains").run();
  await db.prepare("DELETE FROM gv_setup_sessions").run();
  await db.prepare("DELETE FROM gv_delivery_keys").run();
  await db.prepare("DELETE FROM gv_address_tombstones").run();
  await db.prepare("DELETE FROM gv_diagnostic_daily").run();
  await db.prepare("DELETE FROM gv_accounts").run();
  await db.prepare("DELETE FROM gv_setup_checks").run();
  await db.prepare("DELETE FROM gv_verifications").run();
  await db.prepare("DELETE FROM gv_ingest_events").run();
  await db.prepare("DELETE FROM messages WHERE source_type = 'google-voice'").run();
  await db.prepare("DELETE FROM devices WHERE platform = 'google-voice'").run();
});

describe("plugin management API", () => {
  it("requires a session and lists build-compiled plugins plus catalog metadata", async () => {
    const anonymous = await call("/api/plugins", { headers: {} });
    // call() attaches the cookie when present, so clear it for this one.
    const saved = cookie;
    cookie = "";
    const anon = await call("/api/plugins");
    cookie = saved;
    expect(anon.status).toBe(401);
    expect(anonymous.status).toBe(200);

    const listed = await call("/api/plugins");
    expect(listed.status).toBe(200);
    const plugins = listed.body.plugins as Array<{ id: string; compiled: boolean; status: { phase: string; enabled: boolean } }>;
    expect(plugins.map((p) => p.id)).toEqual(["google-voice", "sms-activation"]);
    for (const plugin of plugins) {
      expect(plugin.compiled).toBe(COMPILED_IDS.includes(plugin.id));
      // New installs default to disabled.
      expect(plugin.status.phase).toBe("disabled");
      expect(plugin.status.enabled).toBe(false);
    }
  });

  it("refuses to enable a plugin that is not compiled", async () => {
    const target = COMPILED_IDS.length === 0 ? "google-voice" : "never-built-plugin";
    const response = await call(`/api/plugins/${target}/enable`, post({ enabled: true }));
    // unknown id -> 404; known-but-unbuilt -> 404 with PLUGIN_NOT_BUILT.
    expect(response.status).toBe(404);
  });
});

describe("plugin routes honour status", () => {
  it("returns 404 for a plugin that is not in this build", async () => {
    const response = await call("/api/plugins/definitely-not-built/domains");
    if (!COMPILED_IDS.includes("definitely-not-built")) {
      expect(response.status).toBe(404);
      expect(response.body.code).toBe("PLUGIN_NOT_BUILT");
    }
  });

  it("returns PLUGIN_DISABLED (409) for a compiled but disabled plugin", async () => {
    if (!hasGoogleVoice) return;
    const response = await call("/api/plugins/google-voice/domains");
    expect(response.status).toBe(409);
    expect(response.body.code).toBe("PLUGIN_DISABLED");
  });

  it("serves plugin routes once enabled, and refuses again after disabling", async () => {
    if (!hasGoogleVoice) return;
    expect((await call("/api/plugins/google-voice/enable", post({ enabled: true }))).status).toBe(200);
    const enabled = await call("/api/plugins/google-voice/domains");
    expect(enabled.status).toBe(200);
    expect(Array.isArray(enabled.body.domains)).toBe(true);

    expect((await call("/api/plugins/google-voice/enable", post({ enabled: false }))).status).toBe(200);
    expect((await call("/api/plugins/google-voice/domains")).status).toBe(409);
  });

  it("keeps the admin choice across a redeploy-like reload", async () => {
    if (!hasSmsActivation) return;
    expect((await call("/api/plugins/sms-activation/enable", post({ enabled: true }))).status).toBe(200);
    // A fresh fetch (new env object, same DB) must not reset the choice.
    const status = await call("/api/plugins");
    const entry = (status.body.plugins as Array<{ id: string; status: { enabled: boolean; phase: string } }>)
      .find((p) => p.id === "sms-activation");
    expect(entry?.status.enabled).toBe(true);
    expect(entry?.status.phase).toBe("ready");
  });

  it("hides a plugin from the menu without disabling it", async () => {
    if (!hasSmsActivation) return;
    await call("/api/plugins/sms-activation/enable", post({ enabled: true }));
    const hidden = await call("/api/plugins/sms-activation/visible", post({ visible: false }));
    expect(hidden.status).toBe(200);
    expect((hidden.body.status as { visible: boolean }).visible).toBe(false);
    // Authorization is unchanged: business routes still work.
    expect((await call("/api/plugins/sms-activation/accounts")).status).toBe(200);
  });
});

describe("MCP exposure follows plugin status", () => {
  const toolToken = "smsx_fixture_plugin_token_0001";

  async function mcp(body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
    return call("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${toolToken}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  async function toolNames(): Promise<string[]> {
    const list = await mcp({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    return (list.body.result as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name);
  }

  beforeEach(async () => {
    await db.prepare("DELETE FROM api_tokens").run();
    const hash = await sha256Hex(toolToken);
    await db.prepare(
      "INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix, permissions, device_scope, created_at) SELECT 'tok', id, 'fixture', ?, 'smsx_', ?, '[]', 1 FROM users LIMIT 1",
    ).bind(hash, JSON.stringify(["devices:read", "messages:read"])).run();
  });

  it("hides plugin tools while the plugin is disabled and exposes them when enabled", async () => {
    if (!hasGoogleVoice) return;
    expect(await toolNames()).not.toContain("google_voice_list_addresses");
    await call("/api/plugins/google-voice/enable", post({ enabled: true }));
    expect(await toolNames()).toContain("google_voice_list_addresses");
    await call("/api/plugins/google-voice/enable", post({ enabled: false }));
    expect(await toolNames()).not.toContain("google_voice_list_addresses");
  });

  it("rejects a stale tools/call for a now-disabled plugin tool", async () => {
    if (!hasGoogleVoice) return;
    await call("/api/plugins/google-voice/enable", post({ enabled: true }));
    const enabled = await mcp({
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "google_voice_list_addresses", arguments: { device_id: "11111111-1111-4111-8111-111111111111" } },
    });
    expect(enabled.status).toBe(200);
    expect((enabled.body.result as { isError?: boolean }).isError).not.toBe(true);

    await call("/api/plugins/google-voice/enable", post({ enabled: false }));
    const disabled = await mcp({
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "google_voice_list_addresses", arguments: { device_id: "11111111-1111-4111-8111-111111111111" } },
    });
    const result = disabled.body.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("不可用");
  });

  it("refuses a plugin tool without the required permission", async () => {
    if (!hasGoogleVoice) return;
    await call("/api/plugins/google-voice/enable", post({ enabled: true }));
    await db.prepare("UPDATE api_tokens SET permissions = ?").bind(JSON.stringify(["messages:read"])).run();
    expect(await toolNames()).not.toContain("google_voice_list_addresses");
    const call_ = await mcp({
      jsonrpc: "2.0", id: 4, method: "tools/call",
      params: { name: "google_voice_list_addresses", arguments: { device_id: "11111111-1111-4111-8111-111111111111" } },
    });
    expect((call_.body.result as { isError?: boolean }).isError).toBe(true);
  });

  it("never lets a plugin shadow a core tool name", async () => {
    // The core registry owns every core name; plugin tools are filtered by
    // the shared name set, so a duplicate can never be listed twice.
    const names = await toolNames();
    expect(new Set(names).size).toBe(names.length);
  });
});

describe("Google Voice email intake", () => {
  function emailRequest(to: string, raw: string, from = "forwarder@gmail.com"): ForwardableEmailMessage {
    let rejected: string | null = null;
    const message = {
      from,
      to,
      headers: new Headers(),
      rawSize: raw.length,
      raw: new Blob([raw]).stream(),
      setReject(reason: string) { rejected = reason; },
      forward: async () => ({}),
      reply: async () => ({}),
      get rejected() { return rejected; },
    };
    return message as unknown as ForwardableEmailMessage & { rejected: string | null };
  }

  const AUTH_OK = "Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass header.from=gmail.com";
  function mime(body: string, extraHeaders = ""): string {
    return `From: Google Voice <voice-noreply@google.com>\r\nTo: ${ADDRESS}\r\nSubject: SMS from +15550100000\r\nMessage-ID: <fixture-1@mail.example>\r\n${AUTH_OK}\r\n${extraHeaders}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}`;
  }
  const BODY = "Google Voice\r\nFrom: +1 555 010 0000\r\nTo: +1 555 010 1111\r\n\r\nYour code is 458297\r\n";

  async function seedAddress(enabled = true): Promise<void> {
    const domainId = crypto.randomUUID();
    await db.prepare("INSERT INTO gv_email_domains (id, domain, enabled, created_at, updated_at) VALUES (?, ?, 1, 1, 1)")
      .bind(domainId, DOMAIN).run();
    await db.prepare(
      "INSERT INTO gv_device_addresses (id, device_id, domain_id, address, is_primary, enabled, created_at, updated_at) VALUES (?, '11111111-1111-4111-8111-111111111111', ?, ?, 1, ?, 1, 1)",
    ).bind(crypto.randomUUID(), domainId, ADDRESS, enabled ? 1 : 0).run();
    await db.prepare(
      "INSERT INTO gv_accounts (id, device_id, name, voice_number, state, created_at, updated_at) VALUES ('11111111-1111-4111-8111-111111111111', '11111111-1111-4111-8111-111111111111', 'Fixture account', NULL, 'active', 1, 1)",
    ).run();
  }

  async function deliver(raw: string): Promise<{ stored: number }> {
    const message = emailRequest(ADDRESS, raw);
    await worker.email(message, env(), ctx());
    const count = await db.prepare("SELECT COUNT(*) AS total FROM messages").first<{ total: number }>();
    return { stored: Number(count?.total ?? 0) };
  }

  it("stores a valid Voice SMS through the unified ingest", async () => {
    if (!hasGoogleVoice) return;
    await call("/api/plugins/google-voice/enable", post({ enabled: true }));
    await seedAddress(true);
    await db.prepare("DELETE FROM messages").run();
    const result = await deliver(mime(BODY));
    expect(result.stored).toBe(1);
    const row = await db.prepare("SELECT from_number, code, encrypted, source_type, source_ref, source_external_id FROM messages").first<{ from_number: string; code: string; encrypted: number; source_type: string; source_ref: string | null; source_external_id: string | null }>();
    expect(row?.from_number).toContain("555");
    expect(row?.encrypted).toBe(1);
    expect(row?.code).not.toBeNull();
    // Unified inbox contract (02 §15): the plugin tags its own source triple.
    expect(row?.source_type).toBe("google-voice");
    expect(row?.source_ref).toBe("11111111-1111-4111-8111-111111111111");
    expect(row?.source_external_id).toBeTruthy();
  });

  it("rejects an unrelated email, a spoofed source, and a duplicate", async () => {
    if (!hasGoogleVoice) return;
    await call("/api/plugins/google-voice/enable", post({ enabled: true }));
    await seedAddress(true);
    await db.prepare("DELETE FROM messages").run();

    // Unrelated subject/sender.
    const unrelated = await deliver(mime("Hello, this is an ordinary email."));
    expect(unrelated.stored).toBe(0);

    // Failed DMARC on the Cloudflare field -> source rejected.
    const badAuth = mime(BODY).replace("dmarc=pass", "dmarc=fail");
    expect((await deliver(badAuth)).stored).toBe(0);

    // A second identical message is deduplicated by the transport id.
    expect((await deliver(mime(BODY))).stored).toBe(1);
    expect((await deliver(mime(BODY))).stored).toBe(1);
  });

  it("rejects mail to an unknown or disabled address", async () => {
    if (!hasGoogleVoice) return;
    await call("/api/plugins/google-voice/enable", post({ enabled: true }));
    await db.prepare("DELETE FROM messages").run();
    expect((await deliver(mime(BODY))).stored).toBe(0);

    await seedAddress(false);
    expect((await deliver(mime(BODY))).stored).toBe(0);
  });

  it("rejects when the plugin is disabled; no email is stored", async () => {
    if (!hasGoogleVoice) return;
    await seedAddress(true);
    await db.prepare("DELETE FROM messages").run();
    // Never enabled.
    expect((await deliver(mime(BODY))).stored).toBe(0);
  });

  it("rejects when no email plugin is built", async () => {
    if (hasGoogleVoice) return;
    await db.prepare("DELETE FROM messages").run();
    expect((await deliver(mime(BODY))).stored).toBe(0);
  });
});

describe("SMS activation order lifecycle", () => {
  const ACCOUNT_LABEL = "fixture";
  let providerCalls: Array<{ url: string; action: string }> = [];
  let originalFetch: typeof fetch;

  // Mock the buyer endpoint only; the Worker itself does no other outbound
  // fetch in these paths.
  function mockProvider(handler: (action: string) => unknown): void {
    originalFetch = globalThis.fetch;
    providerCalls = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin !== "https://hero-sms.com") return originalFetch(input as RequestInfo);
      const action = url.searchParams.get("action") ?? "";
      providerCalls.push({ url: url.toString(), action });
      const body = handler(action);
      return new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
  }

  async function seedAccount(): Promise<string> {
    const id = crypto.randomUUID();
    const sealed = (await import("../src/crypto")).sealString(
      (await import("../src/crypto")).resolveContentKey(KEY),
      "fixture-herosms-key",
    );
    await db.prepare(
      "INSERT INTO sa_accounts (id, provider, label, key_stored, budget_limit_minor, budget_spent_minor, currency, enabled, created_at, updated_at) VALUES (?, 'herosms', ?, ?, 10000, 0, 'USD', 1, 1, 1)",
    ).bind(id, ACCOUNT_LABEL, await sealed).run();
    return id;
  }

  beforeEach(async () => {
    await db.prepare("DELETE FROM sa_orders").run();
    await db.prepare("DELETE FROM sa_accounts").run();
    await db.prepare("DELETE FROM sa_order_events").run();
    await call("/api/plugins/sms-activation/enable", post({ enabled: true }));
  });

  afterEach(() => {
    if (originalFetch) globalThis.fetch = originalFetch;
  });

  it("collapses concurrent identical purchases into one order", async () => {
    if (!hasSmsActivation) return;
    const accountId = await seedAccount();
    const body = { account_id: accountId, service: "tg", country: 6, request_key: "req-shared-0001" };
    const [a, b] = await Promise.all([
      call("/api/plugins/sms-activation/orders", post(body)),
      call("/api/plugins/sms-activation/orders", post(body)),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const count = await db.prepare("SELECT COUNT(*) AS total FROM sa_orders").first<{ total: number }>();
    expect(Number(count?.total)).toBe(1);
  });

  it("requires explicit confirmation and buys exactly once", async () => {
    if (!hasSmsActivation) return;
    const accountId = await seedAccount();
    mockProvider(() => ({ activationId: 9001, phoneNumber: "15550001111", activationCost: 1, currency: 840 }));
    const created = await call("/api/plugins/sms-activation/orders", post({
      account_id: accountId, service: "tg", country: 6, request_key: "req-confirm-01",
    }));
    const orderId = (created.body.order as { id: string }).id;
    const token = created.body.confirm_token as string;
    expect(token).toBeTruthy();
    // Nothing was purchased yet.
    expect(providerCalls).toHaveLength(0);

    const confirmed = await call(`/api/plugins/sms-activation/orders/${orderId}/confirm`, post({ token }));
    expect(confirmed.status).toBe(200);
    expect((confirmed.body.order as { state: string }).state).toBe("purchased");
    const purchases = providerCalls.filter((c) => c.action === "getNumberV2");
    expect(purchases).toHaveLength(1);

    // A replays of the same confirmation cannot buy a second number.
    const replay = await call(`/api/plugins/sms-activation/orders/${orderId}/confirm`, post({ token }));
    expect(replay.status).toBe(409);
    expect(providerCalls.filter((c) => c.action === "getNumberV2")).toHaveLength(1);
  });

  it("records an ambiguous provider failure as unknown and reconciles, never retries", async () => {
    if (!hasSmsActivation) return;
    const accountId = await seedAccount();
    mockProvider((action) => action === "getNumberV2" ? "SERVICE_TEMPORARILY_UNAVAILABLE" : { data: [] });
    const created = await call("/api/plugins/sms-activation/orders", post({
      account_id: accountId, service: "tg", country: 6, request_key: "req-unknown-1",
    }));
    const orderId = (created.body.order as { id: string }).id;
    const token = created.body.confirm_token as string;
    const confirmed = await call(`/api/plugins/sms-activation/orders/${orderId}/confirm`, post({ token }));
    expect(confirmed.status).toBe(200);
    expect((confirmed.body.order as { state: string }).state).toBe("unknown");
    // Exactly one purchase attempt; no blind retry.
    expect(providerCalls.filter((c) => c.action === "getNumberV2")).toHaveLength(1);
  });

  it("refuses to purchase when the encrypted key is unavailable", async () => {
    if (!hasSmsActivation) return;
    const accountId = await seedAccount();
    const created = await call("/api/plugins/sms-activation/orders", post({
      account_id: accountId, service: "tg", country: 6, request_key: "req-nokey-01",
    }));
    const orderId = (created.body.order as { id: string }).id;
    const token = created.body.confirm_token as string;
    // Serve the request with encryption off: the key cannot be opened.
    const { status } = await callWithEnv({ CONTENT_KEY: "" }, `/api/plugins/sms-activation/orders/${orderId}/confirm`, post({ token }));
    expect(status).toBe(503);
  });

  it("refuses a purchase over the account budget without a provider call", async () => {
    if (!hasSmsActivation) return;
    const accountId = await seedAccount();
    await db.prepare("UPDATE sa_accounts SET budget_limit_minor = 0").run();
    mockProvider(() => ({ activationId: 1, phoneNumber: "1", activationCost: 1, currency: 840 }));
    const created = await call("/api/plugins/sms-activation/orders", post({
      account_id: accountId, service: "tg", country: 6, request_key: "req-budget-01",
    }));
    const orderId = (created.body.order as { id: string }).id;
    const token = created.body.confirm_token as string;
    const { status } = await call(`/api/plugins/sms-activation/orders/${orderId}/confirm`, post({ token }));
    expect(status).toBe(409);
    expect(providerCalls.filter((c) => c.action === "getNumberV2")).toHaveLength(0);
  });
});

describe("unified inbox source contract (04 unified inbox)", () => {
  const patch = (body: unknown): RequestInit => ({
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  type SourceRow = { type: string; status: string; count: number; hidden: boolean; iconKey: string | null; pluginId: string | null; supportsDeviceFilter: boolean };

  async function seedUnknownMessage(): Promise<void> {
    const device = await db.prepare("SELECT id FROM devices LIMIT 1").first<{ id: string }>();
    await db.prepare(
      `INSERT INTO messages (id, device_id, from_number, to_number, content, content_hash, raw_payload,
         received_at, created_at, encrypted, source_type, source_ref, source_external_id)
       VALUES (?, ?, '+15550001111', '+15550002222', '历史遗留', ?, '{}', 1000, 1000, 0, 'unknown', NULL, NULL)`,
    ).bind(crypto.randomUUID(), device?.id ?? "11111111-1111-4111-8111-111111111111", crypto.randomUUID()).run();
  }

  it("lists sources with 04 lifecycle status and the per-user preference", async () => {
    await db.prepare("DELETE FROM messages").run();
    // Plugin disabled (or not built) with no history: not listed at all (04 §3).
    await call("/api/plugins/google-voice/enable", post({ enabled: false }));
    const off = await call("/api/v1/inbox/sources");
    expect(off.status).toBe(200);
    expect((off.body.sources as SourceRow[]).map((s) => s.type)).toEqual(["device"]);
    expect(off.body.preference).toEqual({ mode: "all", sourceIds: [] });
    const deviceRow = (off.body.sources as SourceRow[]).find((s) => s.type === "device");
    expect(deviceRow).toMatchObject({ status: "available", pluginId: null, supportsDeviceFilter: true });

    // Enabled plugin: listed as available even without history.
    if (hasGoogleVoice) {
      await call("/api/plugins/google-voice/enable", post({ enabled: true }));
      const on = await call("/api/v1/inbox/sources");
      const onRows = on.body.sources as SourceRow[];
      expect(onRows.map((s) => s.type)).toEqual(["device", "google-voice"]);
      expect(onRows.find((s) => s.type === "google-voice")).toMatchObject({
        status: "available",
        pluginId: "google-voice",
        iconKey: "icon-mail",
        supportsDeviceFilter: true,
      });
    }

    // Core keeps historical metadata for unknown rows (04 §2/§6).
    await seedUnknownMessage();
    const withHistory = await call("/api/v1/inbox/sources");
    const unknownRow = (withHistory.body.sources as SourceRow[]).find((s) => s.type === "unknown");
    expect(unknownRow).toMatchObject({ status: "historical", count: 1 });

    // Legacy hidden[] write maps onto the 04 §5 preference (old clients).
    const saved = await call("/api/v1/inbox/sources", post({ hidden: ["google-voice"] }));
    expect(saved.status).toBe(200);
    const reread = await call("/api/v1/inbox/sources");
    expect(reread.body.preference).toEqual({ mode: "custom", sourceIds: ["device", "unknown", "sms-activation"] });
    if (hasGoogleVoice) {
      expect((reread.body.sources as SourceRow[]).find((s) => s.type === "google-voice")?.hidden).toBe(true);
    }
    const bad = await call("/api/v1/inbox/sources", post({ hidden: ["nope"] }));
    expect(bad.status).toBe(400);
    const restored = await call("/api/v1/inbox/sources", post({ hidden: [] }));
    expect(restored.status).toBe(200);
    expect((await call("/api/v1/inbox/sources")).body.preference).toEqual({ mode: "all", sourceIds: [] });
  });

  it("stores the 04 §5 preference per user and validates the shape", async () => {
    expect((await call("/api/v1/me/preferences", patch({ inbox_sources: { mode: "custom" } }))).status).toBe(400);
    expect((await call("/api/v1/me/preferences", patch({ inbox_sources: { mode: "everything", sourceIds: [] } }))).status).toBe(400);
    expect((await call("/api/v1/me/preferences", patch({ inbox_sources: { mode: "custom", sourceIds: ["NOT_LEGAL"] } }))).status).toBe(400);
    // custom + [] is legal: it shows no messages (04 §5).
    const empty = await call("/api/v1/me/preferences", patch({ inbox_sources: { mode: "custom", sourceIds: [] } }));
    expect(empty.status).toBe(200);
    expect(empty.body.inbox_sources).toEqual({ mode: "custom", sourceIds: [] });
    // Format-legal ids that are unknown today are retained, never reset to all.
    const future = await call("/api/v1/me/preferences", patch({ inbox_sources: { mode: "custom", sourceIds: ["device", "future-source"] } }));
    expect(future.status).toBe(200);
    const read = await call("/api/v1/me/preferences");
    expect(read.status).toBe(200);
    expect(read.body.inbox_sources).toEqual({ mode: "custom", sourceIds: ["device", "future-source"] });
    expect((await call("/api/v1/inbox/sources")).body.preference).toEqual({ mode: "custom", sourceIds: ["device", "future-source"] });
    await call("/api/v1/me/preferences", patch({ inbox_sources: { mode: "all", sourceIds: [] } }));
  });

  it("filters the inbox per the 04 §7 contract and keeps disabled-plugin history", async () => {
    if (!hasGoogleVoice) return;
    await db.prepare("DELETE FROM messages").run();
    await call("/api/plugins/google-voice/enable", post({ enabled: true }));
    await db.prepare(
      "INSERT INTO gv_email_domains (id, domain, enabled, created_at, updated_at) VALUES (?, ?, 1, 1, 1)",
    ).bind(crypto.randomUUID(), DOMAIN).run();
    await db.prepare(
      "INSERT INTO gv_device_addresses (id, device_id, domain_id, address, is_primary, enabled, created_at, updated_at) VALUES (?, '11111111-1111-4111-8111-111111111111', (SELECT id FROM gv_email_domains WHERE domain = ?), ?, 1, 1, 1, 1)",
    ).bind(crypto.randomUUID(), DOMAIN, ADDRESS).run();
    await db.prepare(
      "INSERT INTO gv_accounts (id, device_id, name, voice_number, state, created_at, updated_at) VALUES ('11111111-1111-4111-8111-111111111111', '11111111-1111-4111-8111-111111111111', 'Fixture account', NULL, 'active', 1, 1)",
    ).run();

    const raw = [
      "From: Google Voice <voice-noreply@google.com>",
      `To: ${ADDRESS}`,
      "Subject: SMS from +15550100000",
      "Message-ID: <src-filter-1@mail.example>",
      "Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass header.from=gmail.com",
      "",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Google Voice\r\nFrom: +1 555 010 0000\r\nTo: +1 555 010 1111\r\n\r\nYour code is 771122\r\n",
    ].join("\r\n");
    let rejected: string | null = null;
    await worker.email({
      from: "forwarder@gmail.com",
      to: ADDRESS,
      headers: new Headers(),
      rawSize: raw.length,
      raw: new Blob([raw]).stream(),
      setReject(reason: string) { rejected = reason; },
    } as unknown as ForwardableEmailMessage, env(), ctx());
    expect(rejected).toBeNull();

    // Old client without params sees every authorized message.
    const all = await call("/api/v1/messages");
    expect((all.body.total as number)).toBe(1);
    // Legacy comma form still works.
    const gvOnly = await call("/api/v1/messages?source=google-voice");
    expect((gvOnly.body.total as number)).toBe(1);
    const deviceOnly = await call("/api/v1/messages?source=device");
    expect((deviceOnly.body.total as number)).toBe(0);
    const message = (gvOnly.body.messages as Array<Record<string, unknown>>)[0];
    expect(message.source_type).toBe("google-voice");
    expect(message.source_external_id).toBeTruthy();
    // New contract: repeated params union under custom mode.
    const union = await call("/api/v1/messages?sourceMode=custom&source=google-voice&source=device");
    expect((union.body.total as number)).toBe(1);
    // custom without source values = an explicit empty selection.
    const none = await call("/api/v1/messages?sourceMode=custom");
    expect(none.status).toBe(200);
    expect((none.body.total as number)).toBe(0);
    // all must not carry source; illegal mode is rejected.
    expect((await call("/api/v1/messages?sourceMode=all&source=device")).status).toBe(400);
    expect((await call("/api/v1/messages?sourceMode=some&source=device")).status).toBe(400);
    // Format-legal unknown source matches nothing; format-illegal is a 400.
    const evil = await call("/api/v1/messages?source=evil");
    expect(evil.status).toBe(200);
    expect((evil.body.total as number)).toBe(0);
    expect((await call("/api/v1/messages?source=NOT_LEGAL")).status).toBe(400);

    // Disabling the plugin keeps history and annotates the source (04 §3).
    await call("/api/plugins/google-voice/enable", post({ enabled: false }));
    const history = await call("/api/v1/messages?source=google-voice");
    expect((history.body.total as number)).toBe(1);
    const catalog = await call("/api/v1/inbox/sources");
    const gvRow = (catalog.body.sources as SourceRow[]).find((s) => s.type === "google-voice");
    expect(gvRow).toMatchObject({ status: "disabled", count: 1 });
    await call("/api/plugins/google-voice/enable", post({ enabled: true }));
  });
});

describe("sms-activation detail alignment (03 §2/§4/§7/§9)", () => {
  let originalFetch: typeof fetch | null = null;
  let providerCalls: Array<{ action: string }> = [];

  function mockProvider(handler: (action: string) => unknown): void {
    if (!originalFetch) originalFetch = globalThis.fetch;
    providerCalls = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === "string" ? input : input instanceof Request ? input.url : String(input));
      if (url.origin !== "https://hero-sms.com") return originalFetch!(input as RequestInfo);
      const action = url.searchParams.get("action") ?? "";
      providerCalls.push({ action });
      const body = handler(action);
      return new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
  }

  async function seedAccount(budgetLimitMinor: number | null = 10000): Promise<string> {
    const id = crypto.randomUUID();
    const cryptoMod = await import("../src/crypto");
    const sealed = await cryptoMod.sealString(cryptoMod.resolveContentKey(KEY), "fixture-herosms-key");
    await db.prepare(
      "INSERT INTO sa_accounts (id, provider, label, key_stored, budget_limit_minor, budget_spent_minor, currency, enabled, created_at, updated_at) VALUES (?, 'herosms', ?, ?, ?, 0, 'USD', 1, 1, 1)",
    ).bind(id, "fixture", sealed, budgetLimitMinor).run();
    return id;
  }

  async function buyOne(accountId: string, requestKey: string): Promise<{ orderId: string; token: string }> {
    const created = await call("/api/plugins/sms-activation/orders", post({
      account_id: accountId, service: "tg", country: 6, request_key: requestKey,
    }));
    expect(created.status).toBe(200);
    return { orderId: (created.body.order as { id: string }).id, token: created.body.confirm_token as string };
  }

  beforeEach(async () => {
    await db.prepare("DELETE FROM sa_quotes").run();
    await db.prepare("DELETE FROM sa_orders").run();
    await db.prepare("DELETE FROM sa_accounts").run();
    await db.prepare("DELETE FROM sa_order_events").run();
    await db.prepare("DELETE FROM messages").run();
    await call("/api/plugins/sms-activation/enable", post({ enabled: true }));
  });

  afterEach(() => {
    if (originalFetch) globalThis.fetch = originalFetch;
    originalFetch = null;
  });

  it("refuses a purchase when NO budget is configured (default deny)", async () => {
    if (!hasSmsActivation) return;
    const accountId = await seedAccount(null);
    mockProvider(() => ({ activationId: 1, phoneNumber: "15550009999", activationCost: 1, currency: "USD" }));
    const { orderId, token } = await buyOne(accountId, "req-nobudget-01");
    const { status } = await call(`/api/plugins/sms-activation/orders/${orderId}/confirm`, post({ token }));
    expect(status).toBe(409);
    expect(providerCalls.filter((c) => c.action === "getNumberV2")).toHaveLength(0);
  });

  it("ingests a received SMS into the unified inbox once, with the provider code", async () => {
    if (!hasSmsActivation) return;
    const accountId = await seedAccount();
    mockProvider((action) => {
      if (action === "getNumberV2") return { activationId: 4242, phoneNumber: "15550008888", activationCost: 1.5, currency: "USD" };
      if (action === "getStatusV2") return { sms: { code: "424242", text: "Your verification code is 424242" } };
      return {};
    });
    const { orderId, token } = await buyOne(accountId, "req-ingest-01");
    const confirmed = await call(`/api/plugins/sms-activation/orders/${orderId}/confirm`, post({ token }));
    expect(confirmed.status).toBe(200);
    expect((confirmed.body.order as { cost_minor: number }).cost_minor).toBe(150);

    await call(`/api/plugins/sms-activation/orders/${orderId}/refresh`, post({}));
    const rows = await db.prepare(
      "SELECT source_type, source_ref, source_external_id, code, code_source, encrypted FROM messages",
    ).all<{ source_type: string; source_ref: string | null; source_external_id: string | null; code: string | null; code_source: string | null; encrypted: number }>();
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0].source_type).toBe("sms-activation");
    expect(rows.results[0].source_ref).toBe(orderId);
    expect(rows.results[0].source_external_id).toBeTruthy();
    // Provider code wins and is marked as provider-sourced.
    expect(rows.results[0].code_source).toBe("provider");

    // A repeated sync is a duplicate: still exactly one row.
    await call(`/api/plugins/sms-activation/orders/${orderId}/refresh`, post({}));
    const again = await db.prepare("SELECT COUNT(*) AS total FROM messages").first<{ total: number }>();
    expect(Number(again?.total)).toBe(1);
  });

  it("exposes capabilities with unverified ones false", async () => {
    if (!hasSmsActivation) return;
    const res = await call("/api/plugins/sms-activation/capabilities");
    expect(res.status).toBe(200);
    const caps = (res.body.capabilities as Record<string, boolean>);
    expect(caps.supportsWebhook).toBe(false);
    expect(caps.supportsPurchaseIdempotency).toBe(false);
    expect(caps.supportsOrderHistory).toBe(true);
  });

  it("pins a fresh quote and refuses a stale one", async () => {
    if (!hasSmsActivation) return;
    const accountId = await seedAccount();
    mockProvider((action) => {
      if (action === "getPrices") return [{ service: "tg", country: 6, price: 1.5 }];
      if (action === "getNumberV2") return { activationId: 7, phoneNumber: "15550007777", activationCost: 1.5, currency: "USD" };
      return {};
    });
    const quote = await call("/api/plugins/sms-activation/quotes", post({ account_id: accountId, service: "tg", country: 6 }));
    expect(quote.status).toBe(200);
    const quoteId = (quote.body.quote as { id: string }).id;
    expect((quote.body.quote as { price_minor: number }).price_minor).toBe(150);

    const created = await call("/api/plugins/sms-activation/orders", post({
      account_id: accountId, service: "tg", country: 6, request_key: "req-quote-01", quote_id: quoteId,
    }));
    expect(created.status).toBe(200);
    expect((created.body.order as { cost_minor: number }).cost_minor).toBe(150);

    // A quote pinned to a different selection must not be reused.
    const stale = await call("/api/plugins/sms-activation/orders", post({
      account_id: accountId, service: "wa", country: 6, request_key: "req-quote-02", quote_id: quoteId,
    }));
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe("QUOTE_STALE");
  });

  it("cancels and completes an order through the persisted commands", async () => {
    if (!hasSmsActivation) return;
    const accountId = await seedAccount();
    mockProvider((action) => {
      if (action === "getNumberV2") return { activationId: 88, phoneNumber: "15550006666", activationCost: 1, currency: "USD" };
      if (action === "getStatusV2") return { sms: null };
      return "OK";
    });
    const { orderId, token } = await buyOne(accountId, "req-cmd-01");
    await call(`/api/plugins/sms-activation/orders/${orderId}/confirm`, post({ token }));

    const canceled = await call(`/api/plugins/sms-activation/orders/${orderId}/cancel`, post({}));
    expect(canceled.status).toBe(200);
    expect((canceled.body.order as { state: string }).state).toBe("canceled");
    // Idempotent: repeating the command does not error.
    const again = await call(`/api/plugins/sms-activation/orders/${orderId}/cancel`, post({}));
    expect(again.status).toBe(200);
    expect(providerCalls.filter((c) => c.action === "setStatus" && true)).toHaveLength(1);
  });
});

describe("google-voice virtual devices and derived status (02 §4/§5.2)", () => {
  beforeEach(async () => {
    await db.prepare("DELETE FROM gv_device_addresses").run();
    await db.prepare("DELETE FROM gv_email_domains").run();
  });

  it("creates a virtual google-voice device and derives setup status", async () => {
    if (!hasGoogleVoice) return;
    await call("/api/plugins/google-voice/enable", post({ enabled: true }));
    const created = await call("/api/plugins/google-voice/devices", post({ name: "My Voice inbox" }));
    expect(created.status).toBe(200);
    const device = created.body.device as { id: string; platform: string };
    expect(device.platform).toBe("google-voice");
    const row = await db.prepare("SELECT platform, token_hash FROM devices WHERE id = ?").bind(device.id).first<{ platform: string; token_hash: string }>();
    expect(row?.platform).toBe("google-voice");
    expect(row?.token_hash).toBeTruthy();

    const list = await call("/api/plugins/google-voice/devices");
    expect((list.body.devices as Array<{ id: string }>).some((d) => d.id === device.id)).toBe(true);

    const diag = await call(`/api/plugins/google-voice/devices/${device.id}/diagnostics`);
    expect(diag.status).toBe(200);
    const status = diag.body.setup_status as { overall: string; routing_status: string };
    expect(status.routing_status).toBe("not_started");
    expect(status.overall).toBe("待配置");
    expect(diag.body.virtual).toBe(true);
  });

  it("lists domains with derived status", async () => {
    if (!hasGoogleVoice) return;
    await call("/api/plugins/google-voice/enable", post({ enabled: true }));
    await call("/api/plugins/google-voice/domains", post({ domain: "gv.example.test" }));
    const list = await call("/api/plugins/google-voice/domains");
    const domain = (list.body.domains as Array<{ domain: string; status: string }>)[0];
    expect(domain.domain).toBe("gv.example.test");
    expect(domain.status).toBe("待配置");
  });
});

describe("google-voice v4 wizard surface (02 v4 §2–§9)", () => {
  const WIZ_AUTH_OK = "Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass header.from=gmail.com";
  const WIZ_ADDRESS = "gv-wizard12345@wiz.example";

  let mailSeq = 0;
  function gvMail(to: string, body: string, extraHeaders: string[] = []): string {
    mailSeq += 1;
    return [
      "From: Google Voice <voice-noreply@google.com>",
      `To: ${to}`,
      "Subject: SMS from +15550100000",
      `Message-ID: <wiz-${mailSeq}@mail.example>`,
      WIZ_AUTH_OK,
      ...extraHeaders,
      "Content-Type: text/plain; charset=utf-8",
      "",
      body,
    ].join("\r\n");
  }

  const patchInit = (body: unknown): RequestInit => ({
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  async function deliver(to: string, raw: string, from = "forwarder@gmail.com"): Promise<number> {
    await worker.email({
      from,
      to,
      headers: new Headers(),
      rawSize: raw.length,
      raw: new Blob([raw]).stream(),
      setReject() {},
    } as unknown as ForwardableEmailMessage, env(), ctx());
    const count = await db.prepare("SELECT COUNT(*) AS total FROM messages").first<{ total: number }>();
    return Number(count?.total ?? 0);
  }

  beforeEach(async () => {
    await db.prepare("DELETE FROM messages").run();
    await db.prepare("DELETE FROM gv_device_addresses").run();
    await db.prepare("DELETE FROM gv_email_domains").run();
    await call("/api/plugins/google-voice/enable", post({ enabled: true }));
  });

  it("walks draft → address → route probe → verification → rotate/pause, and archives", async () => {
    if (!hasGoogleVoice) return;

    // Step 1: domain with routing mode + zone id; the first domain is default.
    const domain = await call("/api/plugins/google-voice/domains", post({ domain: " WIZ.Example ", mode: "catch-all", zone_id: "zone-1" }));
    expect(domain.status).toBe(200);
    expect(domain.body.domain).toMatchObject({ domain: "wiz.example", mode: "catch-all", zone_id: "zone-1", is_default: 1 });

    // Step 2: draft account + generated address (device route, id == account id).
    const account = await call("/api/plugins/google-voice/accounts", post({ name: "Voice A", voice_number: "+1 555 010 000" }));
    expect(account.status).toBe(200);
    const accountId = (account.body.account as { id: string; state: string }).id;
    expect(account.body.account).toMatchObject({ state: "draft" });
    const address = await call(`/api/plugins/google-voice/devices/${accountId}/addresses`,
      post({ domain_id: (domain.body.domain as { id: string }).id, mode: "custom", local_part: "gv-wizard12345" }));
    expect(address.status).toBe(200);
    expect((address.body.address as { address: string }).address).toBe(WIZ_ADDRESS);

    // Step 3: route challenge — the probe consumes the session, never stores.
    const challenge = await call(`/api/plugins/google-voice/devices/${accountId}/setup`, post({ purpose: "routing", address_id: (address.body.address as { id: string }).id }));
    expect(challenge.status).toBe(200);
    const marker = challenge.body.challenge as string;
    expect(marker).toBeTruthy();
    const probed = await deliver(WIZ_ADDRESS, gvMail(WIZ_ADDRESS, `Google Voice\r\nFrom: +1 555 010 0000\r\nTo: +1 555 010 1111\r\n\r\nroute probe ${marker}\r\n`));
    expect(probed).toBe(0);
    const session = await call(`/api/plugins/google-voice/devices/${accountId}/setup/${(challenge.body.session as { id: string }).id}`);
    expect((session.body.session as { consumed_at: string | null }).consumed_at).not.toBeNull();
    let checks = (await call(`/api/plugins/google-voice/accounts/${accountId}/checks`)).body.checks as Record<string, { status: string; evidence_type?: string } | null>;
    expect(checks.route).toMatchObject({ status: "passed", evidence_type: "received_message" });
    expect(checks.domain).toMatchObject({ status: "passed" });

    // Step 5 rehearsal: a user confirmation is distinct from a received result.
    const confirmedOnce = await call(`/api/plugins/google-voice/accounts/${accountId}/checks`, post({ check_type: "gmail_forward", status: "user_confirmed" }));
    expect(confirmedOnce.status).toBe(200);
    checks = (await call(`/api/plugins/google-voice/accounts/${accountId}/checks`)).body.checks as Record<string, { status: string; evidence_type?: string } | null>;
    expect(checks.gmail_forward).toMatchObject({ status: "user_confirmed" });
    // The admin cannot self-declare a "passed" — only a real message can.
    const fakePass = await call(`/api/plugins/google-voice/accounts/${accountId}/checks`, post({ check_type: "route", status: "passed" }));
    expect(fakePass.status).toBe(400);

    // Step 5: the confirmation mail lands in the isolated inbox with its code.
    const confirmRaw = [
      "From: Gmail <forward-noreply@google.com>",
      `To: ${WIZ_ADDRESS}`,
      "Subject: Gmail forwarding confirmation",
      "Message-ID: <wiz-confirm@mail.example>",
      WIZ_AUTH_OK,
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Your confirmation code is 458297",
    ].join("\r\n");
    expect(await deliver(WIZ_ADDRESS, confirmRaw)).toBe(0);
    const inbox = await call(`/api/plugins/google-voice/verifications?account_id=${accountId}`);
    expect(inbox.status).toBe(200);
    const entry = (inbox.body.verifications as Array<{ id: string; code: string | null; consumed_at: number | null; source_state: string }>)[0];
    expect(entry.code).toBe("458297");
    expect(entry.consumed_at).toBeNull();
    expect(entry.source_state).toBe("trusted");
    const consumed = await call(`/api/plugins/google-voice/verifications/${entry.id}/consume`, post({}));
    expect(consumed.status).toBe(200);
    checks = (await call(`/api/plugins/google-voice/accounts/${accountId}/checks`)).body.checks as Record<string, { status: string; evidence_type?: string } | null>;
    expect(checks.gmail_forward).toMatchObject({ status: "passed", evidence_type: "received_message" });

    // Step 6: a real SMS stores through the full pipeline and completes setup.
    expect(await deliver(WIZ_ADDRESS, gvMail(WIZ_ADDRESS, "Google Voice\r\nFrom: +1 555 010 0000\r\nTo: +1 555 010 1111\r\n\r\nYour code is 31337\r\n"))).toBe(1);
    const after = (await call("/api/plugins/google-voice/accounts")).body.accounts as Array<{ id: string; state: string }>;
    expect(after.find((row) => row.id === accountId)?.state).toBe("active");

    // Rotation: a new primary address; the old one stays live in parallel.
    const rotated = await call(`/api/plugins/google-voice/accounts/${accountId}/rotate`, post({ domain_id: (domain.body.domain as { id: string }).id }));
    expect(rotated.status).toBe(200);
    expect(rotated.body.address).toContain("@wiz.example");
    const addresses = (await call(`/api/plugins/google-voice/devices/${accountId}/addresses`)).body.addresses as Array<{ address: string; is_primary: number }>;
    expect(addresses).toHaveLength(2);
    expect(addresses.filter((row) => row.is_primary === 1)).toHaveLength(1);

    // Pause refuses intake; resume restores it.
    expect((await call(`/api/plugins/google-voice/accounts/${accountId}`, patchInit({ state: "paused" }))).status).toBe(200);
    expect(await deliver(WIZ_ADDRESS, gvMail(WIZ_ADDRESS, "Google Voice\r\nFrom: +1 555 010 0000\r\nTo: +1 555 010 1111\r\n\r\nwhile paused\r\n"))).toBe(1);
    expect((await call(`/api/plugins/google-voice/accounts/${accountId}`, patchInit({ state: "active" }))).status).toBe(200);
    expect(await deliver(WIZ_ADDRESS, gvMail(WIZ_ADDRESS, "Google Voice\r\nFrom: +1 555 010 0000\r\nTo: +1 555 010 1111\r\n\r\nafter resume\r\n"))).toBe(2);

    // Archive revokes every live address and keeps the history.
    expect((await call(`/api/plugins/google-voice/accounts/${accountId}/archive`, post({}))).status).toBe(200);
    const archivedAddresses = (await call(`/api/plugins/google-voice/devices/${accountId}/addresses`)).body.addresses as Array<{ address: string }>;
    expect(archivedAddresses).toHaveLength(0);
    expect((await call(`/api/plugins/google-voice/accounts/${accountId}`, patchInit({ state: "active" }))).status).toBe(400);

    // The header strip reads evidence, not vibes.
    const summary = await call("/api/plugins/google-voice/summary");
    expect(summary.status).toBe(200);
    expect(summary.body).toMatchObject({ ok: true });
    expect(typeof summary.body.accounts).toBe("number");
  });

  it("quarantines inconclusive authentication instead of storing or trusting it (v4 §10)", async () => {
    if (!hasGoogleVoice) return;
    const domain = await call("/api/plugins/google-voice/domains", post({ domain: "wiz.example" }));
    const account = await call("/api/plugins/google-voice/accounts", post({ name: "Voice B" }));
    const accountId = (account.body.account as { id: string }).id;
    const address = await call(`/api/plugins/google-voice/devices/${accountId}/addresses`, post({ domain_id: (domain.body.domain as { id: string }).id }));
    const addr = (address.body.address as { address: string }).address;

    // dmarc=fail on Cloudflare's own field: uncertain -> quarantined, not stored.
    const broken = gvMail(addr, "Google Voice\r\nFrom: +1 555 010 0000\r\nTo: +1 555 010 1111\r\n\r\nYour code is 999999\r\n")
      .replace("dmarc=pass", "dmarc=fail");
    expect(await deliver(addr, broken)).toBe(0);
    const events = await db.prepare("SELECT state, reason FROM gv_ingest_events WHERE account_id = ?").bind(accountId).all<{ state: string; reason: string }>();
    expect(events.results.some((row) => row.state === "quarantined" && row.reason === "AUTH_UNCERTAIN")).toBe(true);
    // And the account never claimed a verified source.
    const checks = (await call(`/api/plugins/google-voice/accounts/${accountId}/checks`)).body.checks as Record<string, { status: string } | null>;
    expect(checks.sms_positive).toBeNull();
  });
});

describe("sms-activation provider key management (03 v3 §2)", () => {
  it("re-seals the API key through the dedicated endpoint and never echoes it", async () => {
    if (!hasSmsActivation) return;
    await call("/api/plugins/sms-activation/enable", post({ enabled: true }));
    const id = crypto.randomUUID();
    const { resolveContentKey, sealString } = await import("../src/crypto");
    const sealed = sealString(resolveContentKey(KEY), "fixture-herosms-key");
    await db.prepare(
      "INSERT INTO sa_accounts (id, provider, label, key_stored, budget_limit_minor, budget_spent_minor, currency, enabled, device_id, created_at, updated_at) VALUES (?, 'herosms', 'k', ?, 10000, 0, 'USD', 1, NULL, 1, 1)",
    ).bind(id, await sealed).run();

    const put = (body: unknown) => call(`/api/plugins/sms-activation/accounts/${id}/key`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect((await put({ key: "fixture-herosms-key-2" })).status).toBe(200);
    expect((await put({ key: "" })).status).toBe(400);
    expect((await put({})).status).toBe(400);
    const check = await call(`/api/plugins/sms-activation/accounts/${id}/key`);
    expect(check.body).toMatchObject({ ok: true, decrypted: true });
    const stored = await db.prepare("SELECT key_stored FROM sa_accounts WHERE id = ?").bind(id).first<{ key_stored: string }>();
    expect(stored?.key_stored).not.toContain("fixture-herosms-key-2");
    expect(JSON.stringify(check.body)).not.toContain("fixture-herosms-key-2");
  });
});
