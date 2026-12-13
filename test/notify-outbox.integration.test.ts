import { readdirSync, readFileSync } from "node:fs";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, beforeEach, afterEach, expect, it, vi } from "vitest";
import { bytesToBase64Url, sha256Hex } from "../src/auth";
import { setNotifyChannelEnabled, setNotifyOutboxRecovery, writeSchemaMeta } from "../src/db";
import worker from "../src/index";
import { dispatchNotifications } from "../src/notify-outbox";

const TOKEN = "fixture_outbox_device_token";
const KEY = bytesToBase64Url(new Uint8Array(32).fill(41));
const WRONG_KEY = bytesToBase64Url(new Uint8Array(32).fill(42));
const FIXTURE = "synthetic verification code 458297";
const NOW = 1_760_000_000_000;
const URL = "https://fixture.example/api/v1/sms";
let mf: Miniflare;
let db: D1Database;
let jobs: Promise<unknown>[];

function env(overrides: Partial<Env> = {}): Env {
  return { DB: db, CONTENT_KEY: "", RETENTION_DAYS: "90", DEDUP_KEY: KEY, ...overrides } as Env;
}

function sql(query: string) {
  return db.prepare(query);
}

function ctx(keepJobs: boolean): ExecutionContext {
  return { waitUntil: (job: Promise<unknown>) => { if (keepJobs) jobs.push(job); } } as ExecutionContext;
}

function send(overrides: Partial<Env> = {}, keepJobs = true) {
  return worker.fetch(new Request(URL, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ from: "fixture", content: FIXTURE, message_id: "fixture-1" }),
  }), env(overrides), ctx(keepJobs));
}

async function cron(overrides: Partial<Env> = {}, recovery = true) {
  if (recovery) await setNotifyOutboxRecovery(db, true);
  await worker.scheduled({ cron: "*/5 * * * *", scheduledTime: Date.now() } as ScheduledController, env(overrides), ctx(true));
  await Promise.all(jobs);
}

function task(channelId = "a") {
  return sql(`SELECT id, status, attempts, next_attempt_at, last_error_code
              FROM notify_outbox WHERE channel_id = ?`).bind(channelId).first<{
    id: string; status: string; attempts: number; next_attempt_at: number; last_error_code: string | null;
  }>();
}

async function channel(id: string, enabled = 1) {
  await sql(`INSERT INTO notify_channels (id, user_id, kind, config, enabled, created_at)
             VALUES (?, 'user', 'webhook', ?, ?, 1)`)
    .bind(id, JSON.stringify({ url: `https://outbox.example/${id}` }), enabled).run();
}

function mockFetch(implementation: typeof fetch = async () => Response.json({ ok: true })) {
  const fetch = vi.fn(implementation);
  const originalFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    return url.startsWith("https://outbox.example/") ? fetch(input, init) : originalFetch(input, init);
  });
  return fetch;
}

async function enqueueWithoutDispatch(overrides: Partial<Env> = {}) {
  // Simulate a Worker being terminated exactly after D1 commits and before it
  // gets the batch result or can register waitUntil.
  const stopAfterCommit = {
    prepare: db.prepare.bind(db),
    async batch(statements: D1PreparedStatement[]) {
      await db.batch(statements);
      throw new Error("fixture: worker stopped after commit");
    },
  } as unknown as D1Database;
  expect((await send({ ...overrides, DB: stopAfterCommit }, false)).status).toBe(500);
}

beforeAll(async () => {
  mf = new Miniflare({
    workers: [{
      config: {
        name: "outbox",
        compatibilityDate: "2026-10-30",
        env: { DB: { type: "d1", id: "outbox-test" } },
        manifest: {
          mainModule: "index.mjs", modulesRoot: "/tmp",
          modules: { "index.mjs": { type: "esm", contents: "export default { fetch() { return new Response('ok') } }" } },
        },
      },
    }],
  });
  db = (await mf.getD1Database("DB")) as unknown as D1Database;
  for (const name of readdirSync("migrations").filter((file) => file.endsWith(".sql")).sort()) {
    const statements = readFileSync(`migrations/${name}`, "utf8")
      .replace(/^\s*--.*$/gm, "").split(";").map((statement) => statement.trim()).filter(Boolean);
    for (const statement of statements) await sql(statement).run();
  }
  await sql("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('user','admin','hash','admin',1)").run();
  await sql("INSERT INTO devices (id, user_id, name, token_hash, created_at) VALUES ('device', 'user', 'Fixture', ?, 1)")
    .bind(await sha256Hex(TOKEN)).run();
}, 30_000);

beforeEach(async () => {
  for (const table of ["messages", "notify_channels", "push_logs", "rate_limits", "schema_meta"]) {
    await sql(`DELETE FROM ${table}`).run();
  }
  await sql("UPDATE devices SET last_seen_at = NULL").run();
  await channel("a");
  jobs = [];
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  await Promise.all(jobs ?? []);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

afterAll(async () => { await mf?.dispose(); });

it.each(["messages", "notify_outbox"])("rolls back both tables when insertion into %s fails", async (table) => {
  await sql(`CREATE TRIGGER inject_insert BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'fixture insert failure'); END`).run();
  try {
    expect((await send()).status).toBe(500);
    expect(await sql("SELECT count(*) AS n FROM messages").first("n")).toBe(0);
    expect(await sql("SELECT count(*) AS n FROM notify_outbox").first("n")).toBe(0);
    expect(jobs).toHaveLength(0);
  } finally {
    await sql("DROP TRIGGER inject_insert").run();
  }
});

it("returns success and sends immediately when the presence update fails", async () => {
  const fetch = mockFetch();
  await sql("CREATE TRIGGER inject_touch BEFORE UPDATE OF last_seen_at ON devices BEGIN SELECT RAISE(ABORT, 'fixture update failure'); END").run();
  try {
    expect((await send()).status).toBe(200);
    await Promise.all(jobs);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await task()).toMatchObject({ status: "sent", attempts: 1 });
    expect(await sql("SELECT last_seen_at FROM devices").first("last_seen_at")).toBeNull();
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("sms_device_presence_failed"));
  } finally {
    await sql("DROP TRIGGER inject_touch").run();
  }
});

it.each([false, true])("runs daily cleanup with recovery off (explicit setting: %s)", async (explicit) => {
  const fetch = mockFetch(async () => new Response(null, { status: 503 }));
  if (explicit) await setNotifyOutboxRecovery(db, false);
  expect((await send()).status).toBe(200);
  await Promise.all(jobs);
  expect(await task()).toMatchObject({ status: "pending", attempts: 1 });
  const insertExpiredRate = (key: string) =>
    sql("INSERT INTO rate_limits (token_hash, window_start, count) VALUES (?, ?, 1)")
      .bind(key, NOW - 3 * 86_400_000).run();
  const expiredRates = () => sql("SELECT count(*) AS n FROM rate_limits WHERE token_hash LIKE 'expired-%'").first("n");
  await insertExpiredRate("expired-first");
  vi.mocked(Date.now).mockReturnValue(NOW + 300_000);
  await cron({}, false);
  expect(await expiredRates()).toBe(0);
  await insertExpiredRate("expired-second");
  vi.mocked(Date.now).mockReturnValue(NOW + 600_000);
  await cron({}, false);
  expect(await expiredRates()).toBe(1);
  vi.mocked(Date.now).mockReturnValue(NOW + 300_000 + 86_400_000);
  await cron({}, false);
  expect(await expiredRates()).toBe(0);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(await task()).toMatchObject({ status: "pending", attempts: 1 });
});

it("recovers on Cron when the Worker stops after commit and captures only channels enabled at receipt", async () => {
  const fetch = mockFetch();
  await channel("disabled", 0);
  await enqueueWithoutDispatch();
  expect(jobs).toHaveLength(0);
  expect(await task()).toMatchObject({ status: "pending", attempts: 0 });
  await channel("added-later");
  await setNotifyChannelEnabled(db, "user", "disabled", true);
  await cron();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0]?.[0]).toBe("https://outbox.example/a");
  expect(await task()).toMatchObject({ status: "sent", attempts: 1 });
  expect(await task("added-later")).toBeNull();
  expect(await task("disabled")).toBeNull();
});

it("creates no task with zero enabled channels and never backfills the stored SMS", async () => {
  const fetch = mockFetch();
  await setNotifyChannelEnabled(db, "user", "a", false);
  const response = await send();
  expect(response.status).toBe(200);
  await Promise.all(jobs);
  expect(await sql("SELECT count(*) AS n FROM messages").first("n")).toBe(1);
  expect(await task()).toBeNull();
  await setNotifyChannelEnabled(db, "user", "a", true);
  expect((await (await send()).json())).toMatchObject({ duplicate: true });
  await cron();
  expect(await task()).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it("replays the original SMS without creating or sending duplicate tasks", async () => {
  const fetch = mockFetch();
  const first = await (await send()).json<{ id: string }>();
  const replay = await (await send()).json<{ id: string }>();
  await Promise.all(jobs);
  expect(replay).toMatchObject({ id: first.id, duplicate: true });
  expect(await sql("SELECT count(*) AS n FROM messages").first("n")).toBe(1);
  expect(await sql("SELECT count(*) AS n FROM notify_outbox").first("n")).toBe(1);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("lets only one concurrent Worker send a task", async () => {
  const fetch = mockFetch();
  await enqueueWithoutDispatch();
  await Promise.all([dispatchNotifications(env()), dispatchNotifications(env()), dispatchNotifications(env())]);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(await task()).toMatchObject({ status: "sent", attempts: 1 });
});

it("honors Retry-After and retries only the failed channel", async () => {
  await channel("b");
  const fetch = mockFetch(async (input) => input === "https://outbox.example/b"
    ? new Response(null, { status: 429, headers: { "Retry-After": "180" } })
    : Response.json({ ok: true }));
  expect((await send()).status).toBe(200);
  await Promise.all(jobs);
  const pending = await task("b");
  expect(pending).toMatchObject({ status: "pending", attempts: 1, last_error_code: "http_429", next_attempt_at: NOW + 180_000 });
  vi.mocked(Date.now).mockReturnValue(NOW + 179_999);
  await cron();
  expect(fetch).toHaveBeenCalledTimes(2);
  fetch.mockResolvedValueOnce(Response.json({ ok: true }));
  vi.mocked(Date.now).mockReturnValue(NOW + 180_000);
  await cron();
  expect(fetch.mock.calls.filter(([url]) => url === "https://outbox.example/a")).toHaveLength(1);
  expect(fetch.mock.calls.filter(([url]) => url === "https://outbox.example/b")).toHaveLength(2);
  expect(await task("b")).toMatchObject({ status: "sent", attempts: 2 });
  expect(await sql("SELECT count(*) AS n FROM push_logs WHERE preview != '' OR sender IS NOT NULL").first("n")).toBe(0);
});

it.each(["delete-message", "disable-channel", "delete-channel", "retention"])("suppresses delivery after %s", async (reason) => {
  const fetch = mockFetch();
  await enqueueWithoutDispatch();
  if (reason === "delete-message") await sql("DELETE FROM messages").run();
  if (reason === "delete-channel") await sql("DELETE FROM notify_channels").run();
  if (reason === "disable-channel") {
    await setNotifyChannelEnabled(db, "user", "a", false);
    await setNotifyChannelEnabled(db, "user", "a", true);
  }
  if (reason === "retention") {
    const now = NOW + 91 * 86_400_000;
    vi.mocked(Date.now).mockReturnValue(now);
    await writeSchemaMeta(db, "last_cleanup_at", String(now));
  }
  await cron();
  expect(fetch).not.toHaveBeenCalled();
  if (reason.startsWith("delete")) expect(await task()).toBeNull();
  else expect(await task()).toMatchObject({ status: "canceled" });
});

it.each(["missing", "invalid", "wrong", "protected-plaintext"])("suppresses delivery with %s content key", async (mode) => {
  const fetch = mockFetch();
  await enqueueWithoutDispatch({ CONTENT_KEY: mode === "protected-plaintext" ? "" : KEY });
  if (mode === "protected-plaintext") {
    await sql("INSERT INTO schema_meta (key, value) VALUES ('content_encryption_required', '1')").run();
  }
  await cron({ CONTENT_KEY: mode === "invalid" ? "bad-key" : mode === "wrong" ? WRONG_KEY : "" });
  expect(fetch).not.toHaveBeenCalled();
  expect(await task()).toMatchObject({
    status: "pending", last_error_code: mode === "wrong" ? "content_decryption_failed" : "content_key_unavailable",
  });
  vi.mocked(Date.now).mockReturnValue(NOW + 60_000);
  await cron({ CONTENT_KEY: KEY });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0]?.[1]?.body).toContain(FIXTURE);
});

it("reuses the stable task ID when remote success is followed by a failed D1 confirmation", async () => {
  const fetch = mockFetch();
  await enqueueWithoutDispatch();
  await sql("CREATE TRIGGER inject_ack BEFORE UPDATE OF status ON notify_outbox WHEN NEW.status = 'sent' BEGIN SELECT RAISE(ABORT, 'fixture ack failure'); END").run();
  try {
    await cron();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await task()).toMatchObject({ status: "pending", attempts: 1 });
    expect(await sql("SELECT count(*) AS n FROM push_logs").first("n")).toBe(0);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("notify_outbox_dispatch_failed"));
  } finally {
    await sql("DROP TRIGGER inject_ack").run();
  }
  vi.mocked(Date.now).mockReturnValue(NOW + 59_999);
  await cron();
  expect(fetch).toHaveBeenCalledTimes(1);
  vi.mocked(Date.now).mockReturnValue(NOW + 60_000);
  await cron();
  expect(fetch).toHaveBeenCalledTimes(2);
  const delivered = await task();
  expect(delivered).toMatchObject({ status: "sent", attempts: 2 });
  expect(fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get("Idempotency-Key")))
    .toEqual([delivered?.id, delivered?.id]);
  expect(await sql("SELECT count(*) AS n FROM push_logs WHERE ok = 1").first("n")).toBe(1);
});

it("prevents the stale Worker from writing its result after a new claim", async () => {
  let start!: () => void;
  let unblock!: (response: Response) => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  const release = new Promise<Response>((resolve) => { unblock = resolve; });
  const fetch = mockFetch();
  fetch.mockImplementationOnce(async () => {
    start();
    return release;
  });
  await enqueueWithoutDispatch();
  const stale = dispatchNotifications(env());
  try {
    await Promise.race([started, stale.then(() => { throw new Error("fixture: first send did not start"); })]);
    vi.mocked(Date.now).mockReturnValue(NOW + 60_000);
    await cron();
  } finally {
    unblock(new Response(null, { status: 400 }));
    await stale;
  }
  expect(await task()).toMatchObject({ status: "sent", attempts: 2, last_error_code: null });
  expect(await sql("SELECT count(*) AS n FROM push_logs").first("n")).toBe(1);
});

it("stops on permanent errors and on the configured retry limit", async () => {
  await channel("b");
  const fetch = mockFetch(async (input) => input === "https://outbox.example/a"
    ? new Response(null, { status: 403 }) : new Response(null, { status: 503 }));
  const overrides = { NOTIFY_MAX_ATTEMPTS: "2" };
  await enqueueWithoutDispatch(overrides);
  await cron(overrides);
  // B05: a credential-class failure (403) pauses the whole channel; the task
  // stays pending for the post-config-update probe instead of failing.
  expect(await task()).toMatchObject({ status: "pending", attempts: 1, last_error_code: "http_403" });
  const paused = await sql("SELECT paused_until FROM notify_channels WHERE id = 'a'").first<{ paused_until: number | null }>();
  expect(paused!.paused_until).toBeGreaterThan(NOW);
  expect(await task("b")).toMatchObject({ status: "pending", attempts: 1 });
  vi.mocked(Date.now).mockReturnValue(NOW + 60_000);
  await cron(overrides);
  // channel a is still paused at NOW+60s, so only channel b is retried
  expect(await task("b")).toMatchObject({ status: "failed", attempts: 2, last_error_code: "http_503" });
  expect(fetch).toHaveBeenCalledTimes(3);
});
