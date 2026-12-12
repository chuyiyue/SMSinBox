import { getEventListeners } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleApi } from "../src/routes/api";
import {
  abortableSleep,
  advanceCursor,
  createInboxStream,
  encodeCursor,
  formatSseComment,
  formatSseEvent,
  isAfterCursor,
  parseCursor,
  resolveCursor,
  type SseCursor,
} from "../src/sse";
import type { MessageView } from "../src/types";

const MESSAGE_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function sample(overrides: Partial<MessageView> = {}): MessageView {
  return {
    id: MESSAGE_ID,
    device_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    device_name: "pixel",
    from_number: "10086",
    to_number: "",
    content: "验证码 123456",
    code: "123456",
    code_source: "regex",
    source_type: "device",
    source_ref: null,
    source_external_id: null,
    sim: "1",
    received_at: 2_000,
    received_at_source: "device",
    created_at: 2_000,
    translated_content: null,
    source_lang: null,
    gv_filter_state: null,
    gv_filter_reason: null,
    gv_source_state: null,
    ...overrides,
  };
}

async function readStream(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) text += decoder.decode(value, { stream: true });
  }
  return text;
}

function fakeDb(first: unknown): D1Database {
  return {
    prepare() {
      const statement = {
        bind() {
          return statement;
        },
        async first() {
          return first;
        },
        async all() {
          return { results: [] };
        },
        async run() {
          return { meta: { changes: 0 } };
        },
      };
      return statement;
    },
  } as unknown as D1Database;
}

function envWith(db: D1Database): Env {
  return {
    DB: db,
    ASSETS: { fetch: async () => new Response("") },
    RETENTION_DAYS: "90",
    ADMIN_USERNAME: "admin",
    ADMIN_PASSWORD: "secret",
  } as unknown as Env;
}

describe("SSE frames and cursors", () => {
  it("writes one event with an id and keeps newlines inside data fields", () => {
    expect(formatSseEvent("message", { message: "a\nb" }, "10:abc")).toBe(
      'id: 10:abc\nevent: message\ndata: {"message":"a\\nb"}\n\n',
    );
    expect(formatSseEvent("message", { ok: true }, "bad\nid")).toBe('id: badid\nevent: message\ndata: {"ok":true}\n\n');
    expect(formatSseComment("connected\nping")).toBe(": connectedping\n\n");
  });

  it("parses created_at cursors and ignores the query when Last-Event-ID is present", () => {
    expect(parseCursor("1700000000000:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")).toEqual({
      createdAt: 1_700_000_000_000,
      id: MESSAGE_ID,
    });
    expect(parseCursor("1000:")).toEqual({ createdAt: 1000, id: "" });
    expect(parseCursor("nope")).toBeNull();
    expect(parseCursor("10:not a uuid")).toBeNull();
    expect(encodeCursor({ createdAt: 10, id: MESSAGE_ID })).toBe(`10:${MESSAGE_ID}`);
    expect(resolveCursor(`20:${MESSAGE_ID}`, "10:", 99)).toEqual({ createdAt: 20, id: MESSAGE_ID });
    expect(resolveCursor(null, "10:", 99)).toEqual({ createdAt: 10, id: "" });
    expect(resolveCursor(null, null, 99)).toEqual({ createdAt: 99, id: "" });
  });

  it("orders messages by created_at and then id", () => {
    const cursor: SseCursor = { createdAt: 100, id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };
    expect(isAfterCursor({ created_at: 101, id: "00000000-0000-4000-8000-000000000000" }, cursor)).toBe(true);
    expect(isAfterCursor({ created_at: 99, id: "ffffffff-ffff-4fff-8fff-ffffffffffff" }, cursor)).toBe(false);
    expect(isAfterCursor({ created_at: 100, id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }, cursor)).toBe(true);
    expect(isAfterCursor({ created_at: 100, id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }, cursor)).toBe(false);
    expect(advanceCursor(cursor, { created_at: 100, id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa0" })).toEqual(cursor);
    expect(advanceCursor(cursor, { created_at: 100, id: MESSAGE_ID }).id).toBe(MESSAGE_ID);
  });
});

describe("abortableSleep", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("resolves after the full duration and removes the abort listener", async () => {
    const controller = new AbortController();
    const signal = controller.signal;
    expect(getEventListeners(signal, "abort")).toHaveLength(0);

    let resolved = false;
    const promise = abortableSleep(1_000, signal).then(() => {
      resolved = true;
    });
    expect(getEventListeners(signal, "abort")).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(999);
    expect(resolved).toBe(false);
    expect(getEventListeners(signal, "abort")).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    await promise;
    expect(resolved).toBe(true);
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("resolves immediately for an already-aborted signal without a timer or listener", async () => {
    const controller = new AbortController();
    controller.abort();
    const signal = controller.signal;
    const baseline = getEventListeners(signal, "abort").length;

    const resolved = await abortableSleep(1_000, signal);
    expect(resolved).toBeUndefined();
    expect(getEventListeners(signal, "abort")).toHaveLength(baseline);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("resolves immediately and cleans up when aborted mid-sleep", async () => {
    const controller = new AbortController();
    const signal = controller.signal;
    const promise = abortableSleep(1_000, signal);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(500);
    controller.abort();
    await promise;

    expect(getEventListeners(signal, "abort")).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("has no duplicate side effects when aborted after normal completion", async () => {
    const controller = new AbortController();
    const signal = controller.signal;
    const removeSpy = vi.spyOn(signal, "removeEventListener");
    let settlements = 0;
    const promise = abortableSleep(1_000, signal).then(() => {
      settlements += 1;
    });

    await vi.advanceTimersByTimeAsync(1_000);
    await promise;
    const removeCallsAfterCompletion = removeSpy.mock.calls.length;
    expect(settlements).toBe(1);

    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(settlements).toBe(1);
    expect(removeSpy.mock.calls.length).toBe(removeCallsAfterCompletion);
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the listener count at baseline across 100 sequential sleeps", async () => {
    const controller = new AbortController();
    const signal = controller.signal;
    const baseline = getEventListeners(signal, "abort").length;

    for (let i = 0; i < 100; i += 1) {
      const promise = abortableSleep(10, signal);
      expect(getEventListeners(signal, "abort")).toHaveLength(baseline + 1);
      await vi.advanceTimersByTimeAsync(10);
      await promise;
      expect(getEventListeners(signal, "abort")).toHaveLength(baseline);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("settles exactly once when timeout and abort happen adjacent", async () => {
    const controller = new AbortController();
    const signal = controller.signal;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    try {
      const first = abortableSleep(1_000, signal);
      controller.abort();
      await vi.advanceTimersByTimeAsync(1_000);
      await first;

      const second = abortableSleep(1_000, signal);
      await vi.advanceTimersByTimeAsync(1_000);
      controller.abort();
      await second;

      await vi.advanceTimersByTimeAsync(0);
      expect(unhandled).toHaveLength(0);
      expect(getEventListeners(signal, "abort")).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("inbox stream", () => {
  it("emits a new message and then bye when the hold window ends", async () => {
    let now = 1_000;
    const seen: SseCursor[] = [];
    const stream = createInboxStream({
      cursor: { createdAt: 1_000, id: "" },
      signal: new AbortController().signal,
      holdMs: 5_000,
      pollMs: 1_000,
      now: () => now,
      sleep: async () => {
        now += 3_000;
      },
      poll: async (cursor) => {
        seen.push({ ...cursor });
        if (seen.length === 1) return [sample()];
        return [];
      },
    });
    const text = await readStream(stream);
    expect(text.startsWith(": connected\n\n")).toBe(true);
    expect(text).toContain(`id: 2000:${MESSAGE_ID}\n`);
    expect(text).toContain('"from_number":"10086"');
    expect(text).toContain("event: bye");
    expect(text).toContain(": ping");
    expect(seen[0]).toEqual({ createdAt: 1_000, id: "" });
    expect(seen[1]).toEqual({ createdAt: 2_000, id: MESSAGE_ID });
    expect(seen).toHaveLength(2);
  });

  it("stops without bye when the client aborts", async () => {
    const controller = new AbortController();
    let polls = 0;
    const stream = createInboxStream({
      cursor: { createdAt: 0, id: "" },
      signal: controller.signal,
      holdMs: 60_000,
      pollMs: 30_000,
      now: () => 0,
      sleep: (_ms, signal) =>
        new Promise((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          const timer = setTimeout(resolve, 30_000);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        }),
      poll: async () => {
        polls += 1;
        controller.abort();
        return [];
      },
    });
    const text = await readStream(stream);
    expect(polls).toBe(1);
    expect(text).toContain(": connected");
    expect(text).not.toContain("event: bye");
  });

  it("ends the stream when polling fails and does not throw", async () => {
    const stream = createInboxStream({
      cursor: { createdAt: 0, id: "" },
      signal: new AbortController().signal,
      holdMs: 10_000,
      pollMs: 1_000,
      now: () => 0,
      sleep: async () => {},
      poll: async () => {
        throw new Error("d1 down");
      },
    });
    const text = await readStream(stream);
    expect(text).toContain(": poll-error");
    expect(text).not.toContain("d1 down");
    expect(text).not.toContain("event: bye");
  });

  it("A12: closes the stream without bye or further polls once the guard fails", async () => {
    let polls = 0;
    let guardCalls = 0;
    const stream = createInboxStream({
      cursor: { createdAt: 0, id: "" },
      signal: new AbortController().signal,
      holdMs: 60_000,
      pollMs: 1_000,
      now: () => 0,
      sleep: async () => {},
      guard: () => {
        guardCalls += 1;
        return guardCalls < 3; // revoked before the third batch
      },
      poll: async () => {
        polls += 1;
        return [sample()];
      },
    });
    const text = await readStream(stream);
    expect(text).toContain(": connected");
    expect(text).toContain("event: message");
    expect(text).not.toContain("event: bye");
    expect(text).not.toContain(": poll-error");
    expect(polls).toBe(2);
    expect(guardCalls).toBe(3);
  });

  it("A12: an always-true guard keeps the normal hold/bye behavior", async () => {
    let now = 0;
    const stream = createInboxStream({
      cursor: { createdAt: 0, id: "" },
      signal: new AbortController().signal,
      holdMs: 5_000,
      pollMs: 1_000,
      now: () => now,
      sleep: async () => {
        now += 2_000;
      },
      guard: () => true,
      poll: async () => [],
    });
    const text = await readStream(stream);
    expect(text).toContain("event: bye");
  });

  describe("with the real abortableSleep", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it("pushes new messages, pings on idle polls, and resumes from the last event id", async () => {
      const controller = new AbortController();
      const signal = controller.signal;
      const polling: SseCursor[] = [];
      const first = createInboxStream({
        cursor: { createdAt: 0, id: "" },
        signal,
        holdMs: 300,
        pollMs: 100,
        poll: async (cursor) => {
          polling.push({ ...cursor });
          return polling.length === 2 ? [sample({ created_at: 200 })] : [];
        },
      });

      const firstReading = readStream(first);
      await vi.advanceTimersByTimeAsync(300);
      const firstText = await firstReading;

      expect(firstText.startsWith(": connected")).toBe(true);
      expect(firstText).toContain(`id: 200:${MESSAGE_ID}\n`);
      expect(firstText).toContain(": ping");
      expect(firstText).toContain("event: bye");
      expect(getEventListeners(signal, "abort")).toHaveLength(0);

      const resumed = resolveCursor(`200:${MESSAGE_ID}`, null, 0);
      const resumedPolling: SseCursor[] = [];
      const second = createInboxStream({
        cursor: resumed,
        signal,
        holdMs: 200,
        pollMs: 100,
        poll: async (cursor) => {
          resumedPolling.push({ ...cursor });
          return [];
        },
      });

      const secondReading = readStream(second);
      await vi.advanceTimersByTimeAsync(200);
      const secondText = await secondReading;

      expect(resumedPolling[0]).toEqual({ createdAt: 200, id: MESSAGE_ID });
      expect(secondText).not.toContain("event: message");
      expect(secondText).toContain(": ping");
      expect(secondText).toContain("event: bye");
    });

    it("stops cleanly without bye or leftover listeners when the client disconnects mid-sleep", async () => {
      const controller = new AbortController();
      const signal = controller.signal;
      const stream = createInboxStream({
        cursor: { createdAt: 0, id: "" },
        signal,
        holdMs: 10_000,
        pollMs: 1_000,
        poll: async () => [],
      });

      const reading = readStream(stream);
      await vi.advanceTimersByTimeAsync(500);
      expect(getEventListeners(signal, "abort")).toHaveLength(1);

      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      const text = await reading;

      expect(text).toContain(": connected");
      expect(text).not.toContain("event: bye");
      expect(getEventListeners(signal, "abort")).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});

describe("GET /api/v1/events", () => {
  it("requires a session", async () => {
    const response = await handleApi(
      new Request("https://sms.example/api/v1/events"),
      envWith(fakeDb(null)),
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ ok: false });
  });

  it("opens a text/event-stream for a logged-in user and stops when aborted", async () => {
    const controller = new AbortController();
    const request = new Request("https://sms.example/api/v1/events?cursor=10:", {
      headers: { cookie: "smsinbox_session=sms_session_token_value" },
      signal: controller.signal,
    });
    const response = await handleApi(
      request,
      envWith(
        fakeDb({
          id: "user-1",
          username: "admin",
          role: "admin",
          expires_at: Date.now() + 60_000,
        }),
      ),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.headers.get("cache-control")).toContain("no-store");
    const reader = response.body?.getReader();
    expect(reader).toBeTruthy();
    const first = await reader?.read();
    expect(new TextDecoder().decode(first?.value)).toContain(": connected");
    controller.abort();
    await reader?.cancel();
    const finished = await Promise.race([
      reader?.read().then(() => "done"),
      new Promise((resolve) => setTimeout(() => resolve("timeout"), 1_000)),
    ]);
    expect(finished).toBe("done");
  });

  it("A12: caps the stream hold at the session expiry instead of the full SSE_HOLD_MS", async () => {
    const session = {
      id: "user-1",
      username: "admin",
      role: "admin",
      expires_at: Date.now() + 1_200, // expires long before SSE_HOLD_MS (25s)
    };
    const started = Date.now();
    const response = await handleApi(
      new Request("https://sms.example/api/v1/events?cursor=10:", {
        headers: { cookie: "smsinbox_session=sms_session_token_value" },
      }),
      envWith(fakeDb(session)),
    );
    expect(response.status).toBe(200);
    const text = await readStream(response.body!);
    const elapsed = Date.now() - started;
    expect(text).toContain(": connected");
    expect(text).toContain("event: bye"); // hold ended at the session expiry cap
    expect(elapsed).toBeLessThan(10_000); // nowhere near the 25s default hold
  });

  it("A12: closes the stream when the session disappears mid-stream", async () => {
    let alive = true;
    const db = {
      prepare() {
        const statement = {
          bind() {
            return statement;
          },
          async first() {
            if (!alive) return null; // session revoked
            return {
              id: "user-1",
              username: "admin",
              role: "admin",
              expires_at: Date.now() + 60_000,
            };
          },
          async all() {
            return { results: [] };
          },
          async run() {
            return { meta: { changes: 0 } };
          },
        };
        return statement;
      },
    } as unknown as D1Database;
    const response = await handleApi(
      new Request("https://sms.example/api/v1/events?cursor=10:", {
        headers: { cookie: "smsinbox_session=sms_session_token_value" },
      }),
      envWith(db),
    );
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    expect(decoder.decode(first.value)).toContain(": connected");
    alive = false; // revoke the session while the stream is open
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) text += decoder.decode(value, { stream: true });
    }
    expect(text).not.toContain("event: bye");
    expect(text).not.toContain(": poll-error");
  });
});
