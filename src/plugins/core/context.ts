// Builds the PluginContext handed to a plugin module. Every capability the
// plugin may use comes from here, so a plugin cannot reach a raw table or a
// second write path by accident.
import { resolveContentKey, sealString, decryptString } from "../../crypto";
import { json } from "../../http";
import { storeIngestMessage } from "../../ingest-service";
import { logError, logInfo } from "../../log";
import { acquireLease } from "./lease";
import { readConfig } from "./config-store";
import type { PluginConfigView, PluginContext, PluginStatus } from "./types";

export interface ContextOptions {
  id: string;
  env: Env;
  status: PluginStatus;
  ctx: { waitUntil(promise: Promise<unknown>): void };
  now: number;
  /** Optional propagated cancel signal (scheduler timeout / HTTP request). */
  signal?: AbortSignal;
}

export async function buildPluginContext(options: ContextOptions): Promise<PluginContext> {
  const { env, id } = options;
  let config: PluginConfigView = { values: {}, version: 0, updatedAt: 0 };
  try {
    config = await readConfig(env.DB, id);
  } catch {
    // Status resolution already failed closed; a context built for a status
    // read can still report empty config.
    config = { values: {}, version: 0, updatedAt: 0 };
  }
  const contentKey = resolveContentKey(env.CONTENT_KEY);
  return {
    id,
    env,
    now: options.now,
    signal: options.signal ?? new AbortController().signal,
    waitUntil: (promise) => options.ctx.waitUntil(promise),
    config,
    status: options.status,
    log: {
      info: (fields) => logInfo({ message: "plugin", plugin_id: id, ...fields }),
      error: (fields) => logError({ message: "plugin_error", plugin_id: id, ...fields }),
    },
    ingest: storeIngestMessage,
    json,
    sealSecret: async (plaintext: string) => {
      if (contentKey.state !== "on") return null;
      return sealString(contentKey, plaintext);
    },
    openSecret: async (stored: string | null | undefined) => {
      if (!stored) return null;
      if (contentKey.state !== "on") return null;
      return decryptString(contentKey.raw, stored);
    },
    acquireLease: (key, ttlMs) => acquireLease(env.DB, `${id}:${key}`, ttlMs, options.now),
  };
}
