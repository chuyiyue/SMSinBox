// Core email entry point (§7). Cloudflare Email Routing forwards to the Worker;
// the core decides which (if any) email plugin runs and enforces the archive
// limits BEFORE any plugin sees bytes. No email plugin -> explicit reject, and
// nothing is stored. A stopped plugin also rejects rather than silently
// accepting (§7) — the sender must learn the mail went nowhere.
import { errorText, logError, logInfo } from "../../log";
import { readStreamLimited } from "./email-limits";
import { buildPluginContext } from "./context";
import { compiledPlugins } from "./registry";
import { resolveStatus } from "./status";
import { canServeNewWork } from "./types";

export const EMAIL_MAX_RAW_BYTES = 512 * 1024;

export async function handleEmail(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext): Promise<"accept" | "reject" | "none"> {
  const handlers = compiledPlugins().filter((row) => typeof row.module.email === "function");
  if (handlers.length === 0) {
    // No email plugin in this build: keep a light reject path so the existing
    // Cloudflare route does not bounce as "unknown worker".
    logInfo({ message: "email_rejected_no_plugin" });
    message.setReject("No email plugin is included in this build");
    return "none";
  }
  if (message.rawSize > EMAIL_MAX_RAW_BYTES) {
    logInfo({ message: "email_rejected_too_large", raw_size: message.rawSize });
    message.setReject("Message too large");
    return "reject";
  }

  const now = Date.now();
  let accepted = false;
  for (const { id, module } of handlers) {
    let status;
    try {
      status = await resolveStatus(id, { env, now, ctx });
    } catch (error) {
      logError({ message: "email_plugin_status_failed", plugin_id: id, error: errorText(error) });
      continue;
    }
    if (!canServeNewWork(status)) {
      logInfo({ message: "email_plugin_disabled", plugin_id: id });
      continue;
    }

    // Read the (size-limited) raw body once per plugin; the stream is consumed
    // so a plugin that wants the bytes gets them, and a plugin that rejects
    // early still leaves the rest readable to no one.
    let raw: Uint8Array;
    try {
      raw = await readStreamLimited(message.raw, EMAIL_MAX_RAW_BYTES);
    } catch (error) {
      logError({ message: "email_read_failed", plugin_id: id, error: errorText(error) });
      message.setReject("Message could not be read");
      return "reject";
    }
    const pluginCtx = await buildPluginContext({ id, env, status, ctx, now });
    try {
      const outcome = await module.email!(
        {
          to: message.to,
          from: message.from,
          headers: message.headers,
          rawSize: message.rawSize,
          raw,
          setReject: (reason) => message.setReject(reason),
        },
        pluginCtx,
      );
      if (outcome.action === "accept") {
        accepted = true;
      } else {
        // The plugin already rejected (or intentionally dropped); do not try
        // another handler for the same message.
        return outcome.action === "reject" ? "reject" : "accept";
      }
    } catch (error) {
      logError({ message: "email_plugin_failed", plugin_id: id, error: errorText(error) });
      message.setReject("Plugin failed to process this message");
      return "reject";
    }
    // Only one email plugin runs for a given message in the first cut.
    break;
  }
  if (!accepted) {
    message.setReject("Email intake is disabled");
    return "reject";
  }
  return "accept";
}
