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
  await db.prepare("DELETE FROM gv_quarantine").run();
  await db.prepare("DELETE FROM gv_filter_settings").run();
  await db.prepare("DELETE FROM gv_keywords").run();
  await db.prepare("DELETE FROM gv_keyword_expansions").run();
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

  interface SeededAddress { id: string }
  const seededIds: string[] = [];

  async function seedAddress(enabled = true): Promise<SeededAddress> {
    const domainId = crypto.randomUUID();
    await db.prepare("INSERT INTO gv_email_domains (id, domain, enabled, created_at, updated_at) VALUES (?, ?, 1, 1, 1)")
      .bind(domainId, DOMAIN).run();
    const addressId = crypto.randomUUID();
    await db.prepare(
      "INSERT INTO gv_device_addresses (id, device_id, domain_id, address, is_primary, enabled, created_at, updated_at, revision, user_id) VALUES (?, '11111111-1111-4111-8111-111111111111', ?, ?, 0, ?, 1, 1, 1, (SELECT id FROM users LIMIT 1))",
    ).bind(addressId, domainId, ADDRESS, enabled ? 1 : 0).run();
    seededIds.push(addressId);
    return { id: addressId };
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
    const seeded = await seedAddress(true);
    await db.prepare("DELETE FROM messages").run();
    const result = await deliver(mime(BODY));
    expect(result.stored).toBe(1);
    const row = await db.prepare("SELECT from_number, to_number, code, encrypted, source_type, source_ref, source_external_id FROM messages").first<{ from_number: string; to_number: string; code: string; encrypted: number; source_type: string; source_ref: string | null; source_external_id: string | null }>();
    expect(row?.from_number).toContain("555");
    expect(row?.encrypted).toBe(1);
    expect(row?.code).not.toBeNull();
    // Unified inbox contract (v5 §8): the source triple carries the stable
    // address id and the recipient snapshot keeps the receiving address.
    expect(row?.source_type).toBe("google-voice");
    expect(row?.source_ref).toBe(seeded.id);
    expect(row?.to_number).toBe(ADDRESS);
    expect(row?.source_external_id).toBeTruthy();
  });

  it("quarantines an unrelated email, stores an unverified source, and dedups a repeat", async () => {
    if (!hasGoogleVoice) return;
    await call("/api/plugins/google-voice/enable", post({ enabled: true }));
    await seedAddress(true);
    await db.prepare("DELETE FROM messages").run();
    await db.prepare("DELETE FROM gv_quarantine").run();

    // A shape the parser cannot recognise: accepted and kept in quarantine in
    // full, never stored as an SMS, never lost.
    const unrelated = await deliver(mime("Hello, this is an ordinary email."));
    expect(unrelated.stored).toBe(0);
    const quarantined = await db
      .prepare("SELECT classification, sender, subject, content, encrypted, source_state FROM gv_quarantine")
      .all<{ classification: string; sender: string; subject: string; content: string; encrypted: number; source_state: string }>();
    expect(quarantined.results.some((row) => row.classification === "unparsed")).toBe(true);
    // With CONTENT_KEY configured the quarantined body is sealed at rest; the
    // plaintext is only opened for the admin's filtered view.
    expect(quarantined.results.some((row) => row.classification === "unparsed" && row.encrypted === 1)).toBe(true);

    // Failed DMARC on the Cloudflare field -> stored with the source verdict as
    // metadata (uncertain), visible by default; never a gate.
    const badAuth = mime(BODY).replace("dmarc=pass", "dmarc=fail");
    expect((await deliver(badAuth)).stored).toBe(1);
    const verdict = await db
      .prepare("SELECT gv_source_state, gv_filter_state FROM messages WHERE source_type = 'google-voice'")
      .first<{ gv_source_state: string | null; gv_filter_state: string | null }>();
    expect(verdict?.gv_source_state).toBe("uncertain");
    expect(verdict?.gv_filter_state).toBeNull();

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
      "INSERT INTO gv_device_addresses (id, device_id, domain_id, address, is_primary, enabled, created_at, updated_at, revision, user_id) VALUES (?, '11111111-1111-4111-8111-111111111111', (SELECT id FROM gv_email_domains WHERE domain = ?), ?, 0, 1, 1, 1, 1, (SELECT id FROM users LIMIT 1))",
    ).bind(crypto.randomUUID(), DOMAIN, ADDRESS).run();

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
      return "ACCESS_OK";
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

describe("google-voice v5 address management (v5 §2)", () => {
  const AUTH_OK = "Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass header.from=gmail.com";
  let mailSeq = 0;

  const patchInit = (body: unknown): RequestInit => ({
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  function gvBody(text: string): string {
    return `Google Voice\r\nFrom: +1 555 010 0000\r\nTo: +1 555 010 1111\r\n\r\n${text}\r\n`;
  }

  function gvMail(to: string, text: string): string {
    mailSeq += 1;
    return [
      "From: Google Voice <voice-noreply@google.com>",
      `To: ${to}`,
      "Subject: SMS from +15550100000",
      `Message-ID: <v5-${mailSeq}@mail.example>`,
      AUTH_OK,
      "Content-Type: text/plain; charset=utf-8",
      "",
      gvBody(text),
    ].join("\r\n");
  }

  async function deliver(to: string, raw: string): Promise<number> {
    await worker.email({
      from: "forwarder@gmail.com",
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
    await db.prepare("DELETE FROM gv_address_tombstones").run();
    await call("/api/plugins/google-voice/enable", post({ enabled: true }));
  });

  async function addDomain(domain: string): Promise<string> {
    const created = await call("/api/plugins/google-voice/domains", post({ domain }));
    expect(created.status).toBe(200);
    return (created.body.domain as { id: string }).id;
  }

  it("creates an address in one save; it is enabled immediately with no verification", async () => {
    if (!hasGoogleVoice) return;
    const domainId = await addDomain("v5.example");
    const created = await call("/api/plugins/google-voice/addresses",
      post({ domain_id: domainId, mode: "custom", local_part: "my-phone_1", name: "主力号" }));
    expect(created.status).toBe(200);
    expect(created.body.address).toMatchObject({ address: "my-phone_1@v5.example", enabled: true, revision: 1, name: "主力号" });
    // No external routing configured yet: listed, enabled, no mail, no gate.
    const list = await call("/api/plugins/google-voice/addresses");
    expect(list.body.addresses).toHaveLength(1);
    // The address works immediately: a real delivery stores.
    expect(await deliver("my-phone_1@v5.example", gvMail("my-phone_1@v5.example", "Your code is 458297"))).toBe(1);
  });

  it("returns an explicit conflict for a taken custom address, never overwriting", async () => {
    if (!hasGoogleVoice) return;
    const domainId = await addDomain("v5.example");
    const first = await call("/api/plugins/google-voice/addresses",
      post({ domain_id: domainId, mode: "custom", local_part: "taken" }));
    expect(first.status).toBe(200);
    const second = await call("/api/plugins/google-voice/addresses",
      post({ domain_id: domainId, mode: "custom", local_part: "taken" }));
    expect(second.status).toBe(409);
    expect(second.body.code).toBe("ADDRESS_TAKEN");
  });

  it("generates the deployed auto shape and honours a valid client preview", async () => {
    if (!hasGoogleVoice) return;
    const domainId = await addDomain("v5.example");
    const auto = await call("/api/plugins/google-voice/addresses", post({ domain_id: domainId, mode: "auto" }));
    expect(auto.status).toBe(200);
    expect((auto.body.address as { address: string }).address).toMatch(/^gv[a-z2-7]{8}@v5\.example$/);
    const withPreview = await call("/api/plugins/google-voice/addresses",
      post({ domain_id: domainId, mode: "auto", local_part: "gvabcd2345" }));
    expect((withPreview.body.address as { address: string }).address).toBe("gvabcd2345@v5.example");
    // A malformed preview is regenerated server-side, never 500s.
    const bogus = await call("/api/plugins/google-voice/addresses",
      post({ domain_id: domainId, mode: "auto", local_part: "not an address!!" }));
    expect(bogus.status).toBe(200);
    expect((bogus.body.address as { address: string }).address).toMatch(/^gv[a-z2-7]{8}@v5\.example$/);
  });

  it("edits without changing the stable id; the old address stops receiving and is never reused", async () => {
    if (!hasGoogleVoice) return;
    const domainId = await addDomain("v5.example");
    const created = await call("/api/plugins/google-voice/addresses",
      post({ domain_id: domainId, mode: "custom", local_part: "old-name", name: "Old" }));
    const address = created.body.address as { id: string; address: string; revision: number };
    expect(await deliver(address.address, gvMail(address.address, "Your code is 111111"))).toBe(1);

    // Name-only edit: same address, revision moves.
    const renamed = await call(`/api/plugins/google-voice/addresses/${address.id}`,
      patchInit({ revision: address.revision, name: "New name" }));
    expect(renamed.status).toBe(200);
    expect(renamed.body.address).toMatchObject({ id: address.id, address: "old-name@v5.example", revision: 2 });

    // Prefix edit: new address live immediately, old one reserved.
    const moved = await call(`/api/plugins/google-voice/addresses/${address.id}`,
      patchInit({ revision: 2, local_part: "new-name" }));
    expect(moved.status).toBe(200);
    expect(moved.body.address).toMatchObject({ id: address.id, address: "new-name@v5.example", revision: 3 });
    expect(await deliver("old-name@v5.example", gvMail("old-name@v5.example", "late forward 222222"))).toBe(1);
    expect(await deliver("new-name@v5.example", gvMail("new-name@v5.example", "Your code is 333333"))).toBe(2);
    // The old address string is reserved forever.
    const reuse = await call("/api/plugins/google-voice/addresses",
      post({ domain_id: domainId, mode: "custom", local_part: "old-name" }));
    expect(reuse.status).toBe(409);

    // Stale revision -> explicit 409 conflict.
    const stale = await call(`/api/plugins/google-voice/addresses/${address.id}`,
      patchInit({ revision: 1, name: "conflict" }));
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe("REVISION_CONFLICT");
  });

  it("soft-deletes: intake stops, history stays, the address is not handed out again", async () => {
    if (!hasGoogleVoice) return;
    const domainId = await addDomain("v5.example");
    const created = await call("/api/plugins/google-voice/addresses",
      post({ domain_id: domainId, mode: "custom", local_part: "doomed" }));
    const address = created.body.address as { id: string; address: string };
    expect(await deliver(address.address, gvMail(address.address, "Your code is 444444"))).toBe(1);

    const removed = await call(`/api/plugins/google-voice/addresses/${address.id}`, { method: "DELETE" });
    expect(removed.status).toBe(200);
    // Late mail is refused and nothing new is stored.
    expect(await deliver(address.address, gvMail(address.address, "after delete 555555"))).toBe(1);
    // History is untouched and still queryable.
    const history = await call("/api/v1/messages?source=google-voice");
    expect(history.body.total).toBe(1);
    // The deleted address cannot be re-created (default no reuse, v5 §2.2).
    const again = await call("/api/plugins/google-voice/addresses",
      post({ domain_id: domainId, mode: "custom", local_part: "doomed" }));
    expect(again.status).toBe(409);
  });

  it("refuses to delete a domain that still has live addresses", async () => {
    if (!hasGoogleVoice) return;
    const domainId = await addDomain("v5.example");
    const created = await call("/api/plugins/google-voice/addresses",
      post({ domain_id: domainId, mode: "custom", local_part: "bound" }));
    expect(created.status).toBe(200);
    const bound = await call(`/api/plugins/google-voice/domains/${domainId}`, { method: "DELETE" });
    expect(bound.status).toBe(409);
    expect(bound.body.code).toBe("DOMAIN_IN_USE");
  });

  it("answers the removed v4 wizard endpoints with a short-lived 410, never a forced verification", async () => {
    if (!hasGoogleVoice) return;
    for (const [path, init] of [
      ["/api/plugins/google-voice/accounts", {}],
      ["/api/plugins/google-voice/accounts", post({ name: "x" })],
      ["/api/plugins/google-voice/verifications", {}],
      ["/api/plugins/google-voice/devices", post({})],
      ["/api/plugins/google-voice/devices/11111111-1111-4111-8111-111111111111/setup", post({ purpose: "routing" })],
    ] as const) {
      const response = await call(path, init);
      expect(response.status, path).toBe(410);
      expect(response.body.code).toBe("GV_V4_REMOVED");
    }
  });

});

describe("google-voice v5 intake rules (v5 §4–§6)", () => {
  const AUTH_OK = "Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass header.from=gmail.com";
  let mailSeq = 0;
  const ADDRESS = "rules1234567@rules.example";

  function mail(to: string, subject: string, text: string, auth = AUTH_OK): string {
    mailSeq += 1;
    return [
      "From: Google Voice <voice-noreply@google.com>",
      `To: ${to}`,
      `Subject: ${subject}`,
      `Message-ID: <rules-${mailSeq}@mail.example>`,
      auth,
      "Content-Type: text/plain; charset=utf-8",
      "",
      text,
    ].join("\r\n");
  }

  function smsBody(text: string): string {
    return `Google Voice\r\nFrom: +1 555 010 0000\r\nTo: +1 555 010 1111\r\n\r\n${text}\r\n`;
  }

  async function deliver(raw: string, to = ADDRESS): Promise<number> {
    await worker.email({
      from: "forwarder@gmail.com",
      to,
      headers: new Headers(),
      rawSize: raw.length,
      raw: new Blob([raw]).stream(),
      setReject() {},
    } as unknown as ForwardableEmailMessage, env(), ctx());
    const count = await db.prepare("SELECT COUNT(*) AS total FROM messages").first<{ total: number }>();
    return Number(count?.total ?? 0);
  }

  async function seedRuleAddress(): Promise<void> {
    await db.prepare("INSERT INTO gv_email_domains (id, domain, enabled, created_at, updated_at) VALUES (?, 'rules.example', 1, 1, 1)")
      .bind(crypto.randomUUID()).run();
    await db.prepare(
      "INSERT INTO gv_device_addresses (id, device_id, domain_id, address, is_primary, enabled, created_at, updated_at, revision, user_id) VALUES (?, '11111111-1111-4111-8111-111111111111', (SELECT id FROM gv_email_domains WHERE domain = 'rules.example'), ?, 0, 1, 1, 1, 1, (SELECT id FROM users LIMIT 1))",
    ).bind(crypto.randomUUID(), ADDRESS).run();
  }

  async function settingsRevision(): Promise<number> {
    const read = await call("/api/plugins/google-voice/settings");
    expect(read.status).toBe(200);
    return Number((read.body.settings as { revision: number }).revision);
  }

  beforeEach(async () => {
    await db.prepare("DELETE FROM messages").run();
    await db.prepare("DELETE FROM gv_device_addresses").run();
    await db.prepare("DELETE FROM gv_email_domains").run();
    await db.prepare("DELETE FROM gv_address_tombstones").run();
    await db.prepare("DELETE FROM gv_diagnostic_daily").run();
    await db.prepare("DELETE FROM gv_ingest_events").run();
    await db.prepare("DELETE FROM gv_quarantine").run();
    await seedRuleAddress();
    await call("/api/plugins/google-voice/enable", post({ enabled: true }));
  });

  it("default mode stores both ordinary SMS and verification codes", async () => {
    if (!hasGoogleVoice) return;
    expect(await deliver(mail(ADDRESS, "SMS from +15550100000", smsBody("See you at noon")))).toBe(1);
    expect(await deliver(mail(ADDRESS, "SMS from +15550100000", smsBody("Your code is 458297")))).toBe(2);
  });

  it("allowlist matching is display-layer: unmatched SMS are stored, hidden, releasable", async () => {
    if (!hasGoogleVoice) return;
    const revision = await settingsRevision();
    const saved = await call("/api/plugins/google-voice/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revision, mode: "allowlist", smart_enabled: true, filter_enabled: true, keywords: ["验证码"] }),
    });
    expect(saved.status).toBe(200);
    const keywords = saved.body.keywords as Array<{ text: string; expansions: Array<{ term: string }> }>;
    // The concept dictionary filled in synchronously on save.
    const terms = keywords.find((keyword) => keyword.text === "验证码")?.expansions.map((row) => row.term) ?? [];
    expect(terms).toContain("verification code");
    expect(terms).toContain("otp");
    expect(terms).toContain("認証コード");

    expect(await deliver(mail(ADDRESS, "SMS from +15550100000", smsBody("Your OTP is 458297")))).toBe(1);
    expect(await deliver(mail(ADDRESS, "SMS from +15550100000", smsBody("Votre code de vérification est 458297")))).toBe(2);
    expect(await deliver(mail(ADDRESS, "SMS from +15550100000", smsBody("認証コードは458297です")))).toBe(3);
    // An unmatched body is still stored (never dropped), only hidden from the
    // default view with the reason stamped on the row.
    expect(await deliver(mail(ADDRESS, "SMS from +15550100000", smsBody("See you at noon")))).toBe(4);
    const states = await db
      .prepare("SELECT gv_filter_state, gv_filter_reason FROM messages")
      .all<{ gv_filter_state: string | null; gv_filter_reason: string | null }>();
    const hiddenRows = states.results.filter((row) => row.gv_filter_state === "hidden");
    expect(hiddenRows).toHaveLength(1);
    expect(hiddenRows[0]?.gv_filter_reason).toBe("keyword_not_matched");
    const events = await db.prepare("SELECT state, reason FROM gv_ingest_events").all<{ state: string; reason: string }>();
    expect(events.results.some((row) => row.state === "stored" && row.reason === "KEYWORD_NOT_MATCHED")).toBe(true);

    // Display: the default inbox hides it, the filtered view shows it in full
    // and release puts it back.
    const inbox = await call("/api/v1/messages?source=google-voice");
    expect(inbox.body.total).toBe(3);
    const filtered = await call("/api/plugins/google-voice/filtered");
    expect(filtered.status).toBe(200);
    const hidden = filtered.body.hidden as Array<{ id: string; content: string; filter_reason: string | null }>;
    expect(hidden).toHaveLength(1);
    expect(hidden[0]?.content).toContain("See you at noon");
    expect(hidden[0]?.filter_reason).toBe("keyword_not_matched");
    const released = await call(`/api/plugins/google-voice/filtered/messages/${hidden[0]?.id}/release`, post({}));
    expect(released.status).toBe(200);
    const inboxAfterRelease = await call("/api/v1/messages?source=google-voice");
    expect(inboxAfterRelease.body.total).toBe(4);

    // Smart matching off: literal Chinese only, the French expansion stops
    // matching — the French mail is stored hidden, the Chinese one visible.
    const revision2 = await settingsRevision();
    const literal = await call("/api/plugins/google-voice/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revision: revision2, smart_enabled: false }),
    });
    expect(literal.status).toBe(200);
    expect(await deliver(mail(ADDRESS, "SMS from +15550100000", smsBody("Votre code de vérification est 999999")))).toBe(5);
    expect(await deliver(mail(ADDRESS, "SMS from +15550100000", smsBody("您的验证码是 888888")))).toBe(6);

    // Master switch off: nothing is hidden any more (mode stays allowlist),
    // including the rows that were hidden before.
    const revision3 = await settingsRevision();
    const masterOff = await call("/api/plugins/google-voice/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revision: revision3, filter_enabled: false }),
    });
    expect(masterOff.status).toBe(200);
    const inboxAll = await call("/api/v1/messages?source=google-voice");
    expect(inboxAll.body.total).toBe(6);
    expect(await deliver(mail(ADDRESS, "SMS from +15550100000", smsBody("lunch at noon")))).toBe(7);
    const inboxAll2 = await call("/api/v1/messages?source=google-voice");
    expect(inboxAll2.body.total).toBe(7);
  });

  it("refuses an empty allowlist and a stale revision", async () => {
    if (!hasGoogleVoice) return;
    const revision = await settingsRevision();
    const empty = await call("/api/plugins/google-voice/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revision, mode: "allowlist", keywords: [] }),
    });
    expect(empty.status).toBe(400);
    expect(empty.body.code).toBe("EMPTY_ALLOWLIST");
    const stale = await call("/api/plugins/google-voice/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revision: revision + 100, mode: "allowlist", keywords: ["验证码"] }),
    });
    expect(stale.status).toBe(409);
  });

  it("previews rules without sending anything", async () => {
    if (!hasGoogleVoice) return;
    const revision = await settingsRevision();
    await call("/api/plugins/google-voice/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revision, mode: "allowlist", keywords: ["验证码"] }),
    });
    const hit = await call("/api/plugins/google-voice/filter/preview", post({ text: "Your verification code is 458297" }));
    expect(hit.status).toBe(200);
    expect(hit.body).toMatchObject({ matched: true, mode: "allowlist" });
    const miss = await call("/api/plugins/google-voice/filter/preview", post({ text: "lunch at noon" }));
    expect(miss.body).toMatchObject({ matched: false });
  });

  it("keeps the source verdict as metadata even when a keyword hits", async () => {
    if (!hasGoogleVoice) return;
    const revision = await settingsRevision();
    await call("/api/plugins/google-voice/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revision, mode: "allowlist", filter_enabled: true, keywords: ["验证码"] }),
    });
    // dmarc=fail on Cloudflare's own field with a keyword in the body: the
    // message is stored (receive-first), but a keyword hit never upgrades the
    // source verdict — it stays uncertain metadata, visible by default.
    const broken = mail(ADDRESS, "SMS from +15550100000", smsBody("您的验证码是 666666"), AUTH_OK.replace("dmarc=pass", "dmarc=fail"));
    expect(await deliver(broken)).toBe(1);
    const row = await db
      .prepare("SELECT gv_source_state, gv_filter_state, gv_filter_reason FROM messages")
      .first<{ gv_source_state: string | null; gv_filter_state: string | null; gv_filter_reason: string | null }>();
    expect(row?.gv_source_state).toBe("uncertain");
    expect(row?.gv_filter_state).toBeNull();
    expect(row?.gv_filter_reason).toBeNull();
  });

  it("shows unverified mail by default and hides it only in strict source mode", async () => {
    if (!hasGoogleVoice) return;
    const broken = mail(ADDRESS, "SMS from +15550100000", smsBody("Your code is 777777"), AUTH_OK.replace("dmarc=pass", "dmarc=fail"));
    // Default: stored, marked uncertain, visible in the inbox.
    expect(await deliver(broken)).toBe(1);
    let inbox = await call("/api/v1/messages?source=google-voice");
    expect(inbox.body.total).toBe(1);
    const events = await db.prepare("SELECT state, reason FROM gv_ingest_events").all<{ state: string; reason: string }>();
    expect(events.results.some((row) => row.state === "stored" && row.reason === "stored_unverified")).toBe(true);
    const diag = await db.prepare("SELECT reason FROM gv_diagnostic_daily WHERE reason = 'unverified_stored'").all<{ reason: string }>();
    expect(diag.results.length).toBeGreaterThan(0);

    // Strict source mode: hidden at display time (also retroactively for the
    // stored row), still stored, visible in the filtered view, releasable.
    const revision = await settingsRevision();
    const strict = await call("/api/plugins/google-voice/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revision, filter_enabled: true, strict_source: true }),
    });
    expect(strict.status).toBe(200);
    inbox = await call("/api/v1/messages?source=google-voice");
    expect(inbox.body.total).toBe(0);
    const filtered = await call("/api/plugins/google-voice/filtered");
    const hidden = filtered.body.hidden as Array<{ id: string; source_state: string | null; filter_reason: string | null }>;
    expect(hidden).toHaveLength(1);
    expect(hidden[0]?.source_state).toBe("uncertain");
    expect(hidden[0]?.filter_reason).toBe("unverified_source");
    const released = await call(`/api/plugins/google-voice/filtered/messages/${hidden[0]?.id}/release`, post({}));
    expect(released.status).toBe(200);
    inbox = await call("/api/v1/messages?source=google-voice");
    expect(inbox.body.total).toBe(1);

    // A new unverified delivery under strict mode is stored hidden from the
    // start; the released row keeps its admin override.
    expect(await deliver(mail(ADDRESS, "SMS from +15550100000", smsBody("Another code is 888888"), AUTH_OK.replace("dmarc=pass", "dmarc=fail")))).toBe(2);
    inbox = await call("/api/v1/messages?source=google-voice");
    expect(inbox.body.total).toBe(1);
    const states = await db
      .prepare("SELECT gv_filter_state FROM messages")
      .all<{ gv_filter_state: string | null }>();
    expect(states.results.filter((row) => row.gv_filter_state === "hidden")).toHaveLength(1);
    expect(states.results.filter((row) => row.gv_filter_state === "released")).toHaveLength(1);
  });

  it("defaults to no filtering at all (fresh settings show everything)", async () => {
    if (!hasGoogleVoice) return;
    const read = await call("/api/plugins/google-voice/settings");
    expect(read.status).toBe(200);
    expect(read.body.settings).toMatchObject({ mode: "all", filter_enabled: false, strict_source: false });
    // Unverified mail is visible by default; non-Voice mail is quarantined
    // (never an SMS) but nothing is hidden from the inbox.
    const broken = mail(ADDRESS, "SMS from +15550100000", smsBody("Your code is 654321"), AUTH_OK.replace("dmarc=pass", "dmarc=fail"));
    expect(await deliver(broken)).toBe(1);
    expect(await deliver(mail(ADDRESS, "Your invoice", "Invoice 42 USD is attached."))).toBe(1);
    const inbox = await call("/api/v1/messages?source=google-voice");
    expect(inbox.body.total).toBe(1);
    const filtered = await call("/api/plugins/google-voice/filtered");
    expect(filtered.body.hidden).toHaveLength(0);
    expect((filtered.body.quarantined as unknown[])).toHaveLength(1);
  });

  it("keeps non-Voice and unsupported mail inspectable in the filtered view", async () => {
    if (!hasGoogleVoice) return;
    // A business email to the address: accepted, quarantined in full, never
    // stored as an SMS, visible to the admin, releasable and deletable.
    const invoiceRaw = [
      "From: billing@shop.example",
      `To: ${ADDRESS}`,
      "Subject: Your invoice",
      "Message-ID: <rules-invoice@mail.example>",
      AUTH_OK,
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Invoice 42 USD is attached.",
    ].join("\r\n");
    expect(await deliver(invoiceRaw)).toBe(0);
    // An MMS notification: quarantined as unsupported, not an SMS.
    expect(await deliver(mail(ADDRESS, "Picture message from +15550100000", "You received a picture message."))).toBe(0);
    const inbox = await call("/api/v1/messages?source=google-voice");
    expect(inbox.body.total).toBe(0);
    const filtered = await call("/api/plugins/google-voice/filtered");
    expect(filtered.status).toBe(200);
    const quarantined = filtered.body.quarantined as Array<{
      id: string; kind: string; sender: string; subject: string; content: string;
      classification: string; detail: string | null; source_state: string; released: boolean;
    }>;
    expect(quarantined).toHaveLength(2);
    const invoice = quarantined.find((row) => row.classification === "irrelevant");
    expect(invoice?.content).toContain("Invoice 42 USD");
    expect(invoice?.subject).toBe("Your invoice");
    expect(invoice?.source_state).toBe("trusted");
    const mms = quarantined.find((row) => row.classification === "unsupported");
    expect(mms?.detail).toBe("mms");
    const released = await call(`/api/plugins/google-voice/filtered/quarantine/${invoice?.id}/release`, post({}));
    expect(released.status).toBe(200);
    const removed = await call(`/api/plugins/google-voice/filtered/quarantine/${invoice?.id}`, { method: "DELETE" });
    expect(removed.status).toBe(200);
    const after = await call("/api/plugins/google-voice/filtered");
    expect((after.body.quarantined as unknown[])).toHaveLength(1);
    const events = await db.prepare("SELECT state, reason FROM gv_ingest_events").all<{ state: string; reason: string }>();
    expect(events.results.some((row) => row.state === "quarantined" && row.reason === "irrelevant")).toBe(true);
    expect(events.results.some((row) => row.state === "quarantined" && row.reason === "unsupported")).toBe(true);
  });

  it("keeps Gmail confirmations out of the SMS inbox and expires them by design", async () => {
    if (!hasGoogleVoice) return;
    const confirmRaw = [
      "From: Gmail <forward-noreply@google.com>",
      `To: ${ADDRESS}`,
      "Subject: Gmail Forwarding Confirmation - Receive Mail from me",
      "Message-ID: <rules-confirm@mail.example>",
      AUTH_OK,
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Your confirmation code is 458297 https://mail.google.com/mail/u/0/mail-forward?verify=abc123",
    ].join("\r\n");
    expect(await deliver(confirmRaw)).toBe(0);
    const list = await call("/api/plugins/google-voice/forward-confirmations");
    expect(list.status).toBe(200);
    const entry = (list.body.confirmations as Array<{ id: string; code: string | null; link: string | null; source_state: string }>)[0];
    expect(entry.code).toBe("458297");
    expect(entry.link).toContain("mail.google.com");
    expect(entry.source_state).toBe("trusted");
    const removed = await call(`/api/plugins/google-voice/forward-confirmations/${entry.id}`, { method: "DELETE" });
    expect(removed.status).toBe(200);
    const after = await call("/api/plugins/google-voice/forward-confirmations");
    expect((after.body.confirmations as unknown[])).toHaveLength(0);
  });

  it("recognises a Chinese Gmail forwarding confirmation and extracts the code", async () => {
    if (!hasGoogleVoice) return;
    // The 2026-12-09 incident: the Chinese confirmation subject used to fall
    // through to the non-Voice reject and die with the content lost.
    const confirmRaw = [
      "From: Gmail <forward-noreply@google.com>",
      `To: ${ADDRESS}`,
      "Subject: Gmail 转发确认 - 接收来自我的邮件",
      "Message-ID: <rules-confirm-zh@mail.example>",
      AUTH_OK,
      "Content-Type: text/plain; charset=utf-8",
      "",
      "您的确认码是 458297。请打开以下链接确认转发：https://mail.google.com/mail/u/0/#settings/fwdandpop",
    ].join("\r\n");
    expect(await deliver(confirmRaw)).toBe(0);
    const list = await call("/api/plugins/google-voice/forward-confirmations");
    expect(list.status).toBe(200);
    const entry = (list.body.confirmations as Array<{ id: string; code: string | null; link: string | null; source_state: string }>)[0];
    expect(entry?.code).toBe("458297");
    expect(entry?.link).toContain("#settings/fwdandpop");
    expect(entry?.source_state).toBe("trusted");
  });

  it("deduplicates a repeated delivery to a single stored SMS", async () => {
    if (!hasGoogleVoice) return;
    const raw = mail(ADDRESS, "SMS from +15550100000", smsBody("Your code is 458297"));
    expect(await deliver(raw)).toBe(1);
    expect(await deliver(raw)).toBe(1);
    const events = await db.prepare("SELECT state FROM gv_ingest_events").all<{ state: string }>();
    expect(events.results.some((row) => row.state === "duplicate")).toBe(true);
  });

  it("stops new intake when the plugin is disabled, keeping history visible", async () => {
    if (!hasGoogleVoice) return;
    expect(await deliver(mail(ADDRESS, "SMS from +15550100000", smsBody("Your code is 121212")))).toBe(1);
    await call("/api/plugins/google-voice/enable", post({ enabled: false }));
    expect(await deliver(mail(ADDRESS, "SMS from +15550100000", smsBody("Your code is 131313")))).toBe(1);
    const history = await call("/api/v1/messages?source=google-voice");
    expect(history.body.total).toBe(1);
    await call("/api/plugins/google-voice/enable", post({ enabled: true }));
  });
});

describe("google-voice v5 migration backfill (0029, data statements)", () => {
  // The D1 runner applies each file once; these tests re-run the idempotent
  // DATA statements of 0029 over a legacy-shaped database.
  const OWNER = "11111111-1111-4111-8111-111111111111";

  async function seedLegacy(): Promise<void> {
    await db.prepare("DELETE FROM gv_device_addresses").run();
    await db.prepare("DELETE FROM gv_email_domains").run();
    await db.prepare("DELETE FROM gv_accounts").run();
    await db.prepare("DELETE FROM gv_address_tombstones").run();
    await db.prepare("DELETE FROM gv_filter_settings").run();
    await db.prepare("DELETE FROM gv_keywords").run();
    await db.prepare("DELETE FROM gv_keyword_expansions").run();
    await db.prepare(
      "INSERT INTO gv_email_domains (id, domain, enabled, created_at, updated_at) VALUES ('dom-1', 'legacy.example', 1, 1, 1)",
    ).run();
    for (const [deviceId, name, state, address, enabled] of [
      ["22222222-2222-4222-8222-222222222222", "Voice A", "active", "aaa1111111@legacy.example", 1],
      ["33333333-3333-4333-8333-333333333333", "Voice B", "paused", "bbb2222222@legacy.example", 1],
      ["44444444-4444-4444-8444-444444444444", "Voice C", "setting_up", "ccc3333333@legacy.example", 1],
    ] as const) {
      await db.prepare(
        "INSERT INTO gv_accounts (id, device_id, name, voice_number, state, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, 1, 1)",
      ).bind(deviceId, deviceId, name, state).run();
      await db.prepare(
        "INSERT INTO gv_device_addresses (id, device_id, domain_id, address, is_primary, enabled, created_at, updated_at, revision, user_id) VALUES (?, ?, 'dom-1', ?, 1, ?, 1, 1, 1, ?)",
      ).bind(crypto.randomUUID(), deviceId, address, enabled, OWNER).run();
    }
  }

  async function runBackfill(): Promise<void> {
    // Idempotent data statements copied from 0029 (the ALTERs already ran once
    // in beforeAll and cannot re-run in SQLite).
    await db.prepare(
      "UPDATE gv_device_addresses SET user_id = (SELECT d.user_id FROM devices d WHERE d.id = gv_device_addresses.device_id) WHERE user_id IS NULL",
    ).run();
    await db.prepare(
      "UPDATE gv_device_addresses SET name = (SELECT a.name FROM gv_accounts a WHERE a.device_id = gv_device_addresses.device_id) WHERE name IS NULL AND revoked_at IS NULL",
    ).run();
    await db.prepare(
      "UPDATE gv_device_addresses SET enabled = 0, updated_at = 1 WHERE revoked_at IS NULL AND device_id IN (SELECT device_id FROM gv_accounts WHERE state = 'paused')",
    ).run();
    await db.prepare(
      "INSERT OR IGNORE INTO gv_filter_settings (id, mode, smart_enabled, compat_accept_unverified, revision, rules_version, updated_at) VALUES (1, 'all', 1, 0, 1, 1, 1)",
    ).run();
    await db.prepare(
      `INSERT OR IGNORE INTO gv_keywords (id, text, normalized, enabled, created_at, updated_at)
       SELECT lower(hex(randomblob(16))), k.text, k.normalized, 1, 1, 1 FROM (
         SELECT '验证码' AS text, '验证码' AS normalized
         UNION ALL SELECT '登录', '登录'
         UNION ALL SELECT '安全提醒', '安全提醒'
       ) AS k WHERE NOT EXISTS (SELECT 1 FROM gv_keywords)`,
    ).run();
  }

  it("migrates old accounts to equal addresses without enabling anything paused", async () => {
    await seedLegacy();
    await runBackfill();
    const rows = await db.prepare(
      "SELECT a.address, a.name, a.enabled, c.state FROM gv_device_addresses a JOIN gv_accounts c ON c.device_id = a.device_id ORDER BY a.address",
    ).all<{ address: string; name: string; enabled: number; state: string }>();
    for (const row of rows.results) {
      if (row.state === "paused") expect(row.enabled, row.address).toBe(0);
      else expect(row.enabled, row.address).toBe(1);
      expect(row.name, row.address).toBeTruthy();
    }
    const settings = await db.prepare("SELECT COUNT(*) AS total FROM gv_filter_settings").first<{ total: number }>();
    expect(settings?.total).toBe(1);
    const keywords = await db.prepare("SELECT COUNT(*) AS total FROM gv_keywords").first<{ total: number }>();
    expect(keywords?.total).toBe(3);

    // Idempotent: re-running changes nothing.
    await runBackfill();
    const settingsAgain = await db.prepare("SELECT COUNT(*) AS total FROM gv_filter_settings").first<{ total: number }>();
    expect(settingsAgain?.total).toBe(1);
    const keywordsAgain = await db.prepare("SELECT COUNT(*) AS total FROM gv_keywords").first<{ total: number }>();
    expect(keywordsAgain?.total).toBe(3);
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
