// Security residual low batch (re-audit 2026-12-13): B06-B10.
// B06/B10 drive the real GitHub OAuth routes against a real local D1 with the
// GitHub endpoints stubbed via global fetch; no test performs a real request
// to a third party.
import { readdirSync, readFileSync } from "node:fs";
import { Miniflare } from "miniflare";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bytesToBase64Url } from "../src/auth";
import { getLastMessageTimeForDevice } from "../src/db";
import {
  GH_CALLBACK_SOURCE_LIMIT,
  GH_OAUTH_PENDING_PREFIX,
  GH_REBIND_GRANT_PREFIX,
  recordGithubOauthState,
} from "../src/github-oauth";
import worker from "../src/index";
import { deliverChannels, type NotifyDeps } from "../src/notify";
import { createLineSocket, sendSmtp, SmtpError, type LineSocket } from "../src/smtp";
import { seedAdmin } from "./seed-admin";

const CONTENT_KEY = bytesToBase64Url(new Uint8Array(32).fill(31));
const ORIGIN = "http://smsinbox.test";
const ADMIN_USER = "lowadmin";
const ADMIN_PASSWORD = "low-batch-password";
const DEVICE_JWT_SECRET = "integration-device-jwt-secret-low-0001";

let mf: Miniflare;
let db: D1Database;
let env: Env;
let adminCookie = "";
let adminUserId = "";

function statementsIn(file: string): string[] {
  return readFileSync(`migrations/${file}`, "utf8")
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

type TestContext = ExecutionContext & { drain(): Promise<void> };

function executionContext(): TestContext {
  const pending: Promise<unknown>[] = [];
  return {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
    async drain() {
      await Promise.all(pending.splice(0));
    },
  } as TestContext;
}

async function call(path: string, init: RequestInit = {}, cookie?: string, bearer?: string): Promise<Response> {
  const headers = new Headers(init.headers);
  if (cookie) headers.set("cookie", cookie);
  if (bearer) headers.set("authorization", `Bearer ${bearer}`);
  const ctx = executionContext();
  const fetchWorker = worker.fetch as unknown as (request: Request, env: Env, ctx: ExecutionContext) => Promise<Response>;
  const response = await fetchWorker(new Request(`${ORIGIN}${path}`, { ...init, headers }), env, ctx);
  await ctx.drain();
  return response;
}

function jsonInit(body: unknown, extra?: HeadersInit): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json", ...(extra ? Object.fromEntries(new Headers(extra).entries()) : {}) },
    body: JSON.stringify(body),
  };
}

async function expectStatus(response: Response, status: number): Promise<Record<string, any>> {
  const text = await response.text();
  expect(response.status, text).toBe(status);
  return text ? (JSON.parse(text) as Record<string, any>) : {};
}

function sessionCookie(response: Response): string {
  const raw = response.headers.get("set-cookie") ?? "";
  const match = /smsinbox_session=([^;]+)/.exec(raw);
  expect(match?.[1]).toBeTruthy();
  return `smsinbox_session=${match?.[1] ?? ""}`;
}

function cookiePairs(response: Response): Record<string, string> {
  const pairs: Record<string, string> = {};
  for (const header of response.headers.getSetCookie()) {
    const first = header.split(";")[0] ?? "";
    const eq = first.indexOf("=");
    pairs[first.slice(0, eq)] = decodeURIComponent(first.slice(eq + 1));
  }
  return pairs;
}

async function seedBoundGithubId(id = "42"): Promise<void> {
  await db
    .prepare("INSERT INTO schema_meta (key, value) VALUES ('github_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(id)
    .run();
}

async function metaValue(key: string): Promise<string | null> {
  const row = await db.prepare("SELECT value FROM schema_meta WHERE key = ?").bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

function installGithub(user: { id: number; login: string }, tokenBody?: unknown, tokenStatus = 200) {
  const calls: Array<{ input: unknown; init: RequestInit }> = [];
  vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
    calls.push({ input, init: init ?? {} });
    const url = String(input);
    if (url.startsWith("https://github.com/login/oauth/access_token")) {
      if (tokenStatus !== 200) return new Response("nope", { status: tokenStatus });
      return Response.json(tokenBody ?? { access_token: "gho_low_batch_token", token_type: "bearer" });
    }
    if (url === "https://api.github.com/user") {
      return Response.json({ id: user.id, login: user.login, avatar_url: `https://avatars.githubusercontent.com/u/${user.id}` });
    }
    return new Response("missing", { status: 404 });
  });
  return calls;
}

async function startOauth(intent: "login" | "bind", cookie = adminCookie): Promise<Response> {
  return call(`/api/v1/auth/github/start?intent=${intent}`, {}, cookie);
}

async function callbackWith(state: string, intent: "login" | "bind", cookie?: string, extraHeaders?: HeadersInit): Promise<Response> {
  const headers = new Headers(extraHeaders);
  headers.set("cookie", `gh_oauth_state=${state}; gh_oauth_intent=${intent}${cookie ? `; ${cookie}` : ""}`);
  return call(`/api/v1/auth/github/callback?code=abc&state=${state}`, { headers }, undefined);
}

beforeAll(async () => {
  mf = new Miniflare({
    logRequests: false,
    verbose: false,
    workers: [
      {
        config: {
          name: "smsinbox-low",
          compatibilityDate: "2026-10-30",
          compatibilityFlags: ["nodejs_compat"],
          env: { DB: { type: "d1", id: "smsinbox-low" } },
          manifest: {
            mainModule: "index.mjs",
            modulesRoot: "/tmp",
            modules: { "index.mjs": { type: "esm", contents: "export default { async fetch() { return new Response('ok') } }" } },
          },
        },
      },
    ],
  });
  db = (await mf.getD1Database("DB")) as unknown as D1Database;
  for (const name of readdirSync("migrations").filter((file) => file.endsWith(".sql")).sort()) {
    for (const statement of statementsIn(name)) await db.prepare(statement).run();
  }
  const seeded = await seedAdmin(db, { username: ADMIN_USER, password: ADMIN_PASSWORD });
  adminUserId = seeded.id;
  env = {
    DB: db,
    ASSETS: { fetch: async () => new Response("asset", { status: 200 }) },
    RETENTION_DAYS: "90",
    CONTENT_KEY,
    DEVICE_JWT_SECRET,
    GH_CLIENT_ID: "low-client-id",
    GH_CLIENT_SECRET: "low-client-secret",
  } as unknown as Env;

  const loginRes = await call("/api/v1/auth/login", jsonInit({ username: ADMIN_USER, password: ADMIN_PASSWORD }));
  expect(loginRes.status).toBe(200);
  adminCookie = sessionCookie(loginRes);
}, 30_000);

afterAll(async () => {
  await mf.dispose();
});

beforeEach(async () => {
  for (const table of ["schema_meta", "rate_limits", "messages", "devices", "api_tokens", "push_logs"]) {
    await db.prepare(`DELETE FROM ${table}`).run();
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("B06 github callback outbound budget, one-time state, limits, timeout", () => {
  it("rejects a state that was never recorded server-side, without any outbound request", async () => {
    const calls = installGithub({ id: 42, login: "octocat" });
    await seedBoundGithubId("42");
    const response = await callbackWith("forged-state", "login", undefined, { "cf-connecting-ip": "203.0.113.10" });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/login?error=github_state");
    expect(calls).toHaveLength(0);
  });

  it("consumes the server-side state exactly once and shares one deadline across both GitHub requests", async () => {
    await seedBoundGithubId("42");
    const calls = installGithub({ id: 42, login: "octocat" });
    const started = await startOauth("login");
    expect(started.status).toBe(302);
    const state = cookiePairs(started).gh_oauth_state ?? "";
    expect(state.length).toBeGreaterThanOrEqual(32);

    const first = await callbackWith(state, "login", undefined, { "cf-connecting-ip": "203.0.113.11" });
    expect(first.status).toBe(302);
    expect(first.headers.get("location")).toBe("/");
    expect(sessionCookie(first)).toBeTruthy();
    expect(calls).toHaveLength(2);
    for (const ghCall of calls) {
      expect(ghCall.init.signal).toBeInstanceOf(AbortSignal);
      expect(ghCall.init.redirect).toBe("manual");
    }
    expect(String(calls[0]?.input)).toBe("https://github.com/login/oauth/access_token");
    expect(String(calls[1]?.input)).toBe("https://api.github.com/user");

    // The pending row is gone and a replay of the same state fails closed.
    const pendingLeft = await db
      .prepare("SELECT count(*) AS n FROM schema_meta WHERE key = ?")
      .bind(GH_OAUTH_PENDING_PREFIX + state)
      .first<{ n: number }>();
    expect(pendingLeft?.n ?? 0).toBe(0);
    const replay = await callbackWith(state, "login", undefined, { "cf-connecting-ip": "203.0.113.11" });
    expect(replay.headers.get("location")).toBe("/login?error=github_state");
    expect(calls).toHaveLength(2);
  });

  it("expires pending states and sweeps them on the next start", async () => {
    await recordGithubOauthState(db, "expired-state", { intent: "login", sessionId: null, authorized: false }, Date.now() - 60_000 - 1);
    // Force the stored expiry into the past by writing an already-expired row.
    await db
      .prepare("UPDATE schema_meta SET value = ? WHERE key = ?")
      .bind(JSON.stringify({ intent: "login", sessionId: null, authorized: false, exp: Date.now() - 1 }), GH_OAUTH_PENDING_PREFIX + "expired-state")
      .run();
    const consumed = await (await import("../src/github-oauth")).consumeGithubOauthState(db, "expired-state", Date.now());
    expect(consumed).toBeNull();
    // A fresh start sweeps expired rows.
    await startOauth("login");
    const row = await db
      .prepare("SELECT count(*) AS n FROM schema_meta WHERE key LIKE ?")
      .bind(`${GH_OAUTH_PENDING_PREFIX}%`)
      .first<{ n: number }>();
    // Only the new start's own (unexpired) row remains.
    expect((row?.n ?? 0)).toBe(1);
  });

  it("caps the per-source callback budget before any state check", async () => {
    installGithub({ id: 42, login: "octocat" });
    const ip = { "cf-connecting-ip": "198.51.100.77" };
    let last: Response | null = null;
    for (let i = 0; i < GH_CALLBACK_SOURCE_LIMIT; i++) {
      last = await callbackWith("nope", "login", undefined, ip);
      expect(last.status).toBe(302);
    }
    last = await callbackWith("nope", "login", undefined, ip);
    expect(last!.status).toBe(429);
    expect(last!.headers.get("retry-after")).toMatch(/^\d+$/);
    const body = (await last!.json()) as Record<string, unknown>;
    expect(body.ok).toBe(false);
  });

  it("treats an oversized GitHub response body as a failed exchange", async () => {
    await seedBoundGithubId("42");
    vi.stubGlobal("fetch", async (input: unknown) => {
      const url = String(input);
      if (url.startsWith("https://github.com/login/oauth/access_token")) {
        const big = JSON.stringify({ access_token: "gho_x".padEnd(200 * 1024, "a") });
        return new Response(big, { status: 200, headers: { "content-type": "application/json" } });
      }
      return Response.json({ id: 42, login: "octocat" });
    });
    const started = await startOauth("login");
    const state = cookiePairs(started).gh_oauth_state ?? "";
    const response = await callbackWith(state, "login", undefined, { "cf-connecting-ip": "203.0.113.12" });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/login?error=github_exchange");
  });
});

describe("B07 smtp reply limits and whole-process deadline", () => {
  function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    return new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
  }

  it("caps a single SMTP line by bytes", async () => {
    const socket = createLineSocket(streamOf(["x".repeat(8_192)]), new WritableStream());
    await expect(socket.readLine()).rejects.toThrow("SMTP 响应行过长");
  });

  it("caps multi-line reply bytes and line count, and closes the socket on failure", async () => {
    let closed = 0;
    const endless: LineSocket = {
      readLine: async () => "250-" + "y".repeat(100),
      write: async () => undefined,
      close: async () => {
        closed += 1;
      },
    };
    await expect(
      sendSmtp(endless, { username: "u", password: "p", from: "a@b.c", to: "d@e.f", subject: "s", text: "t" }),
    ).rejects.toThrow(SmtpError);
    expect(closed).toBe(1);

    let lines = 0;
    const manyLines: LineSocket = {
      readLine: async () => {
        lines += 1;
        return lines === 1 ? "220 hello" : lines < 200 ? "250-more" : "250 done";
      },
      write: async () => undefined,
      close: async () => {
        closed += 1;
      },
    };
    await expect(
      sendSmtp(manyLines, { username: "u", password: "p", from: "a@b.c", to: "d@e.f", subject: "s", text: "t" }),
    ).rejects.toThrow("SMTP 响应过大");
    expect(closed).toBe(2);
    expect(lines).toBeLessThan(200);
  });

  it("passes one whole-process timeout signal to SMTP on the admin test path", async () => {
    const seen: Array<AbortSignal | undefined> = [];
    const deps: NotifyDeps = {
      fetch: (async () => new Response("{}")) as typeof fetch,
      openSmtp: async (_host, _port, signal) => {
        seen.push(signal);
        return {
          readLine: async () => {
            throw new Error("boom");
          },
          write: async () => undefined,
          close: async () => undefined,
        };
      },
    };
    const channel = {
      id: "ch-smtp",
      userId: adminUserId,
      kind: "email" as const,
      config: {
        to: "ops@example.com",
        from: "sms@example.com",
        smtp_host: "smtp.example.com",
        smtp_port: 465,
        smtp_username: "u",
        smtp_password: "p",
      },
      enabled: false,
      createdAt: Date.now(),
      note: "",
    };
    const results = await deliverChannels([channel], { title: "t", text: "x" }, deps, { includeDisabled: true });
    expect(results).toHaveLength(1);
    expect(results[0]?.ok).toBe(false);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeInstanceOf(AbortSignal);
    expect(seen[0]?.aborted).toBe(false);
  });
});

describe("B08 external create device body limits", () => {
  async function makeToken(permissions: string[]): Promise<string> {
    const created = await expectStatus(
      await call("/api/v1/api-tokens", jsonInit({ name: "low-ext", permissions, device_scope: [], expires_in_days: 30 }), adminCookie),
      200,
    );
    return created.token as string;
  }

  it("rejects unauthenticated, oversized, and unknown-field bodies, and accepts a small valid body", async () => {
    const token = await makeToken(["devices:create"]);

    const anonymous = await call("/api/ext/v1/devices", jsonInit({ name: "x" }));
    expect(anonymous.status).toBe(401);

    const unknown = await expectStatus(
      await call("/api/ext/v1/devices", jsonInit({ name: "x", platform: "android", admin: true }), undefined, token),
      400,
    );
    expect(unknown.error.code).toBe("BAD_REQUEST");

    const huge = await call(
      "/api/ext/v1/devices",
      jsonInit({ name: "x".repeat(20 * 1024) }),
      undefined,
      token,
    );
    expect(huge.status).toBe(413);
    expect(((await huge.json()) as any).error.code).toBe("PAYLOAD_TOO_LARGE");

    const ok = await expectStatus(
      await call("/api/ext/v1/devices", jsonInit({ name: "Pixel", platform: "android" }), undefined, token),
      200,
    );
    expect(ok.ok).toBe(true);
    expect(ok.data.device.name).toBe("Pixel");
    expect(typeof ok.data.token).toBe("string");
  });
});

describe("B09 external device status hides GV-hidden message times", () => {
  it("aggregates latest message time over non-hidden messages only", async () => {
    const deviceId = "low-device-1";
    await db
      .prepare("INSERT INTO devices (id, user_id, name, token_hash, created_at) VALUES (?, ?, 'LowDev', ?, 1)")
      .bind(deviceId, adminUserId, "hash-low-dev")
      .run();
    const now = Date.now();
    const insertMsg = (id: string, hash: string, receivedAt: number, gv: string | null) =>
      db
        .prepare(
          `INSERT INTO messages (id, device_id, from_number, to_number, content, content_hash, code, raw_payload, received_at, created_at, gv_filter_state)
           VALUES (?, ?, '10086', '13800000000', 'c', ?, NULL, '{}', ?, ?, ?)`,
        )
        .bind(id, deviceId, hash, receivedAt, receivedAt, gv)
        .run();
    await insertMsg("low-msg-visible", "hash-visible", now - 10_000, null);
    await insertMsg("low-msg-hidden", "hash-hidden", now - 1_000, "hidden");

    expect(await getLastMessageTimeForDevice(db, deviceId)).toBe(now - 10_000);

    const tokenRes = await expectStatus(
      await call(
        "/api/v1/api-tokens",
        jsonInit({ name: "low-status", permissions: ["devices:status"], device_scope: [], expires_in_days: 30 }),
        adminCookie,
      ),
      200,
    );
    const token = tokenRes.token as string;
    const status = await expectStatus(
      await call(`/api/ext/v1/devices/${deviceId}/status`, {}, undefined, token),
      200,
    );
    expect(status.data.last_message_at).toBe(now - 10_000);
    expect(status.data.status).toBeDefined();

    const mcp = await expectStatus(
      await call(
        "/mcp",
        jsonInit({ jsonrpc: "2.0", method: "tools/call", id: 9, params: { name: "get_device_status", arguments: { id: deviceId } } }),
        undefined,
        token,
      ),
      200,
    );
    expect(mcp.result.structuredContent.last_message_at).toBe(now - 10_000);
  });
});

describe("B10 github unbind/rebind unified re-authentication", () => {
  it("requires the current password for unbind, and blocks re-bind after unbind without a new confirmation", async () => {
    await seedBoundGithubId("7");

    // Unbind requires the password.
    const noPassword = await call(
      "/api/v1/auth/github/unbind",
      jsonInit({}, { cookie: adminCookie }),
      undefined,
    );
    expect(noPassword.status).toBe(400);
    expect(await metaValue("github_id")).toBe("7");

    const wrong = await call(
      "/api/v1/auth/github/unbind",
      jsonInit({ current_password: "not-it" }, { cookie: adminCookie }),
    );
    expect(wrong.status).toBe(401);
    expect(await metaValue("github_id")).toBe("7");

    const unbound = await call(
      "/api/v1/auth/github/unbind",
      jsonInit({ current_password: ADMIN_PASSWORD }, { cookie: adminCookie }),
    );
    expect(unbound.status).toBe(200);
    expect(await metaValue("github_id")).toBeNull();

    // After unbind the same session cannot start a bind without a fresh
    // password confirmation: no grant exists anymore.
    const startAfterUnbind = await startOauth("bind");
    expect(startAfterUnbind.status).toBe(403);

    // A fresh confirmation issues a one-time, session-bound grant.
    const confirm = await call(
      "/api/v1/auth/github/rebind",
      jsonInit({ current_password: ADMIN_PASSWORD }, { cookie: adminCookie }),
    );
    expect(confirm.status).toBe(200);
    const grantRow = await db
      .prepare("SELECT key FROM schema_meta WHERE key LIKE ?")
      .bind(`${GH_REBIND_GRANT_PREFIX}%`)
      .first<{ key: string }>();
    expect(grantRow?.key.startsWith(GH_REBIND_GRANT_PREFIX)).toBe(true);
    const grantKey = grantRow!.key;

    installGithub({ id: 99, login: "new-dev" });
    const started = await startOauth("bind");
    expect(started.status).toBe(302);
    // The grant was consumed atomically by the start.
    expect(await metaValue(grantKey)).toBeNull();
    const state = cookiePairs(started).gh_oauth_state ?? "";

    const bound = await callbackWith(state, "bind", adminCookie, { "cf-connecting-ip": "203.0.113.20" });
    expect(bound.status).toBe(302);
    expect(bound.headers.get("location")).toBe("/users?github=bound");
    expect(await metaValue("github_id")).toBe("99");

    // A second start in the same session is refused: the grant is one-time.
    const secondStart = await startOauth("bind");
    expect(secondStart.status).toBe(403);

    // Unbind again with the password, then a re-bind attempt in the same
    // session must fail at start: the unbind cannot be used to bypass the
    // password step.
    const unbound2 = await call(
      "/api/v1/auth/github/unbind",
      jsonInit({ current_password: ADMIN_PASSWORD }, { cookie: adminCookie }),
    );
    expect(unbound2.status).toBe(200);
    expect(await metaValue("github_id")).toBeNull();
    const rebindAfterUnbind = await startOauth("bind");
    expect(rebindAfterUnbind.status).toBe(403);
  });

  it("rejects a bind callback whose state is not tied to an authorized grant for the session", async () => {
    installGithub({ id: 55, login: "sneaky" });
    // Forge a pending state that claims authorization for a different session.
    await recordGithubOauthState(db, "forged-bind", { intent: "bind", sessionId: "0".repeat(64), authorized: true }, Date.now());
    const response = await callbackWith("forged-bind", "bind", adminCookie, { "cf-connecting-ip": "203.0.113.21" });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/users?github=error");
    expect(await metaValue("github_id")).toBeNull();
  });
});
