import { readdirSync, readFileSync } from "node:fs";
import { Miniflare } from "miniflare";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/auth";
import worker from "../src/index";

// Admin API coverage for domains, addresses, setup sessions and diagnostics.
// Runs against local D1 through the real worker fetch entry so routing,
// sensitive-write checks and device ownership are all exercised.

const ORIGIN = "https://sms.example";
const SESSION = "email_api_session_token";
const DEVICE = "11111111-1111-4111-8111-111111111111";
const NOW = 1_771_000_000_000;

let mf: Miniflare;
let db: D1Database;

function env(): Env {
  return {
    DB: db,
    CONTENT_KEY: "",
    RETENTION_DAYS: "90",
    DEDUP_KEY: "unused",
  } as unknown as Env;
}

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("cookie", `smsinbox_session=${SESSION}`);
  const ctx = { waitUntil() {} } as unknown as ExecutionContext;
  return (worker.fetch as unknown as (r: Request, e: Env, c: ExecutionContext) => Promise<Response>)(
    new Request(`${ORIGIN}${path}`, { ...init, headers }), env(), ctx,
  );
}

function json(body: unknown, method = "POST"): RequestInit {
  return { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

async function body(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

beforeAll(async () => {
  mf = new Miniflare({
    workers: [{
      config: {
        name: "email-api",
        compatibilityDate: "2026-10-30",
        env: { DB: { type: "d1", id: "email-api-test" } },
        manifest: {
          mainModule: "index.mjs", modulesRoot: "/tmp",
          modules: { "index.mjs": { type: "esm", contents: "export default { fetch() { return new Response('ok') } }" } },
        },
      },
    }],
  });
  db = (await mf.getD1Database("DB")) as unknown as D1Database;
  for (const file of readdirSync("migrations").filter((f) => f.endsWith(".sql")).sort()) {
    for (const statement of readFileSync(`migrations/${file}`, "utf8").replace(/^\s*--.*$/gm, "").split(";").map((s) => s.trim()).filter(Boolean)) {
      await db.prepare(statement).run();
    }
  }
}, 45_000);

beforeEach(async () => {
  for (const table of [
    "email_setup_sessions", "email_delivery_keys", "email_diagnostic_daily",
    "messages", "notify_outbox", "rate_limits", "device_email_addresses",
    "email_domains", "devices", "sessions", "schema_meta", "users",
  ]) {
    await db.prepare(`DELETE FROM ${table}`).run();
  }
  await db.prepare(
    "INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('user-1','admin','hash','admin',1)",
  ).run();
  await db.prepare(
    "INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, 'user-1', ?, 1)",
  ).bind(await sha256Hex(SESSION), NOW + 3_600_000).run();
  await db.prepare("INSERT INTO devices (id, user_id, name, token_hash, created_at) VALUES (?, 'user-1','Pixel', ?, 1)")
    .bind(DEVICE, await sha256Hex("token")).run();
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => vi.restoreAllMocks());
afterAll(async () => { await mf?.dispose(); });

describe("email settings and domains", () => {
  it("reads settings with intake disabled by default", async () => {
    const response = await call("/api/v1/email/settings");
    expect(response.status).toBe(200);
    expect(await body(response)).toMatchObject({ ok: true, enabled: false, domains: [] });
  });

  it("toggles the global switch and sets a default domain", async () => {
    const created = await call("/api/v1/email/domains", json({ domain: "Mail.Example.COM" }));
    const { domain } = await body(created) as { domain: { id: string; domain: string } };
    expect(domain.domain).toBe("mail.example.com");

    const patched = await call("/api/v1/email/settings", json({ enabled: true, default_domain_id: domain.id }, "PATCH"));
    expect(await body(patched)).toMatchObject({ ok: true, enabled: true, default_domain_id: domain.id });
    const marker = await db.prepare("SELECT value FROM schema_meta WHERE key = 'email_intake_enabled'").first<{ value: string }>();
    expect(marker?.value).toBe("1");
  });

  it("rejects an invalid and a duplicate domain", async () => {
    expect((await call("/api/v1/email/domains", json({ domain: "not a domain" }))).status).toBe(400);
    await call("/api/v1/email/domains", json({ domain: "ok.example" }));
    const dup = await call("/api/v1/email/domains", json({ domain: "OK.example" }));
    expect(dup.status).toBe(409);
  });

  it("blocks deleting a domain that still has bound addresses", async () => {
    const created = await call("/api/v1/email/domains", json({ domain: "bound.example" }));
    const { domain } = await body(created) as { domain: { id: string } };
    await call(`/api/v1/devices/${DEVICE}/email-addresses`, json({ mode: "random", domain_id: domain.id }));
    const removed = await call(`/api/v1/email/domains/${domain.id}`, { method: "DELETE" });
    expect(removed.status).toBe(409);
  });

  it("creates a domain probe session with a challenge", async () => {
    const created = await call("/api/v1/email/domains", json({ domain: "probe.example" }));
    const { domain } = await body(created) as { domain: { id: string } };
    const probe = await call(`/api/v1/email/domains/${domain.id}/probe`, json({}));
    expect(probe.status).toBe(200);
    const result = await body(probe) as { probe: { address: string; challenge: string } };
    expect(result.probe.address).toContain("@probe.example");
    expect(result.probe.challenge).toContain("SMSinBox probe");
  });
});

describe("device addresses", () => {
  async function domainId(host = "addr.example"): Promise<string> {
    const created = await call("/api/v1/email/domains", json({ domain: host }));
    return ((await body(created)) as { domain: { id: string } }).domain.id;
  }

  it("generates a random address with a gv- prefix and marks it primary", async () => {
    const id = await domainId();
    const created = await call(`/api/v1/devices/${DEVICE}/email-addresses`, json({ mode: "random", domain_id: id }));
    expect(created.status).toBe(200);
    const { address } = await body(created) as { address: { address: string; is_primary: boolean } };
    expect(address.address).toMatch(/^gv-[a-z2-7]{26}@addr\.example$/);
    expect(address.is_primary).toBe(true);
  });

  it("accepts a custom address and rejects a reserved one", async () => {
    const id = await domainId();
    const ok = await call(`/api/v1/devices/${DEVICE}/email-addresses`, json({ mode: "custom", local_part: "My.Box", domain_id: id }));
    expect(ok.status).toBe(200);
    expect((await body(ok) as { address: { address: string } }).address.address).toBe("my.box@addr.example");
    const reserved = await call(`/api/v1/devices/${DEVICE}/email-addresses`, json({ mode: "custom", local_part: "admin", domain_id: id }));
    expect(reserved.status).toBe(400);
  });

  it("enforces one primary at a time and revokes to a tombstone", async () => {
    const id = await domainId();
    const first = await body(await call(`/api/v1/devices/${DEVICE}/email-addresses`, json({ mode: "custom", local_part: "one", domain_id: id }))) as { address: { id: string } };
    const second = await body(await call(`/api/v1/devices/${DEVICE}/email-addresses`, json({ mode: "custom", local_part: "two", domain_id: id, is_primary: true }))) as { address: { id: string } };
    const primaries = await db.prepare("SELECT COUNT(*) AS n FROM device_email_addresses WHERE is_primary = 1 AND revoked_at IS NULL").first<{ n: number }>();
    expect(Number(primaries?.n)).toBe(1);

    const revoke = await call(`/api/v1/devices/${DEVICE}/email-addresses/${first.address.id}`, { method: "DELETE" });
    expect(revoke.status).toBe(200);
    const tomb = await db.prepare("SELECT revoked_at FROM device_email_addresses WHERE id = ?").bind(first.address.id).first<{ revoked_at: number | null }>();
    expect(tomb?.revoked_at).toBe(NOW);

    // The tombstoned address string cannot be re-created.
    const again = await call(`/api/v1/devices/${DEVICE}/email-addresses`, json({ mode: "custom", local_part: "one", domain_id: id }));
    expect(again.status).toBe(409);
    void second;
  });

  it("refuses address operations for a device the admin does not own", async () => {
    const id = await domainId();
    const stranger = "99999999-9999-4999-8999-999999999999";
    const listed = await call(`/api/v1/devices/${stranger}/email-addresses`);
    expect(listed.status).toBe(404);
    const created = await call(`/api/v1/devices/${stranger}/email-addresses`, json({ mode: "random", domain_id: id }));
    expect(created.status).toBe(404);
  });
});

describe("setup sessions and diagnostics", () => {
  async function withAddress(): Promise<string> {
    const created = await call("/api/v1/email/domains", json({ domain: "setup.example" }));
    const domain = ((await body(created)) as { domain: { id: string } }).domain.id;
    const addr = await body(await call(`/api/v1/devices/${DEVICE}/email-addresses`, json({ mode: "custom", local_part: "box", domain_id: domain }))) as { address: { id: string } };
    return addr.address.id;
  }

  it("creates an SMS test session with a challenge and diagnostics report", async () => {
    const addressId = await withAddress();
    const session = await call(`/api/v1/devices/${DEVICE}/email-setup`, json({ purpose: "sms_test", address_id: addressId }));
    expect(session.status).toBe(200);
    const created = await body(session) as { session: { id: string; challenge: string } };
    expect(created.session.challenge).toContain("SMSinBox test");

    await db.prepare(
      "INSERT INTO email_diagnostic_daily (device_id, address_id, day, reason, count, last_seen_at) VALUES (?, ?, ?, 'stored', 2, ?)",
    ).bind(DEVICE, addressId, "2026-06-01", NOW).run();
    const diagnostics = await call(`/api/v1/devices/${DEVICE}/email-diagnostics`);
    expect(diagnostics.status).toBe(200);
    const diag = await body(diagnostics) as { diagnostics: Array<{ reason: string; count: number }> };
    expect(diag.diagnostics.find((d) => d.reason === "stored")?.count).toBe(2);
  });

  it("never returns a forwarding confirmation payload on the normal list", async () => {
    const addressId = await withAddress();
    const session = await body(await call(`/api/v1/devices/${DEVICE}/email-setup`, json({ purpose: "forwarding_confirmation", address_id: addressId }))) as { session: { id: string } };
    await db.prepare(
      "UPDATE email_setup_sessions SET status = 'matched', encrypted_payload = ? WHERE id = ?",
    ).bind(JSON.stringify({ link: "https://mail.google.com/mail/vf-abc", code: "12345678" }), session.session.id).run();

    const detail = await call(`/api/v1/devices/${DEVICE}/email-setup/${session.session.id}`);
    expect(detail.status).toBe(200);
    expect(detail.headers.get("cache-control")).toBe("no-store");
    const payload = await body(detail) as { session: { payload: { link: string | null; code: string | null } } };
    expect(payload.session.payload).toMatchObject({ link: "https://mail.google.com/mail/vf-abc", code: "12345678" });

    // The list endpoint (diagnostics) never carries the payload.
    const diagnostics = await call(`/api/v1/devices/${DEVICE}/email-diagnostics`);
    expect(JSON.stringify(await body(diagnostics))).not.toContain("12345678");
  });

  it("rejects a cross-site sensitive write", async () => {
    const response = await call("/api/v1/email/domains", {
      method: "POST",
      headers: { "content-type": "application/json", "sec-fetch-site": "cross-site" },
      body: JSON.stringify({ domain: "evil.example" }),
    });
    expect(response.status).toBe(403);
  });

  it("requires a session for every email endpoint", async () => {
    const ctx = { waitUntil() {} } as unknown as ExecutionContext;
    const response = await (worker.fetch as unknown as (r: Request, e: Env, c: ExecutionContext) => Promise<Response>)(
      new Request(`${ORIGIN}/api/v1/email/settings`), env(), ctx,
    );
    expect(response.status).toBe(401);
  });
});
