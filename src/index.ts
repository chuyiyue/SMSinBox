import { dispatchNotifications } from "./notify-outbox";
import { backfillDedupBatch } from "./dedup-backfill";
import { purgeExpired, readNotifyOutboxRecovery } from "./db";
import { json } from "./http";
import { errorText, logError, logInfo } from "./log";
import { handleApi } from "./routes/api";
import { handleExtApi } from "./routes/ext-api";
import { handleMcp } from "./routes/mcp";
import { handleIngest, handleSms } from "./routes/sms";
import { handleEmail } from "./plugins/core/email";
import { handlePluginManagement } from "./plugins/core/management";
import { pluginRouteMatches, handlePluginRoute } from "./plugins/core/router";
import { runScheduledPlugins } from "./plugins/core/scheduler";

function pathForLog(pathname: string): string {
  if (pathname.startsWith("/api/v1/ingest/")) return "/api/v1/ingest/:secret";
  return pathname;
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    const requestId = crypto.randomUUID();
    const path = pathForLog(url.pathname);
    const isSmsWrite = path === "/api/v1/sms" || path === "/api/v1/ingest/:secret" ||
      /^\/api\/v1\/devices\/[^/]+\/test$/.test(path);
    try {
      let response: Response;
      if (url.pathname === "/api/v1/sms") {
        response =
          request.method.toUpperCase() === "POST"
            ? await handleSms(request, env, ctx)
            : json({ ok: false, error: "方法不允许" }, 405, { allow: "POST" });
      } else if (url.pathname.startsWith("/api/v1/ingest/")) {
        response =
          request.method.toUpperCase() === "POST"
            ? await handleIngest(request, env, ctx)
            : json({ ok: false, error: "方法不允许" }, 405, { allow: "POST" });
      } else if (url.pathname === "/api/ext/v1" || url.pathname.startsWith("/api/ext/v1/")) {
        response = await handleExtApi(request, env, ctx);
      } else if (url.pathname === "/mcp") {
        response = await handleMcp(request, env, ctx);
      } else if (pluginRouteMatches(url.pathname)) {
        // Built-in management endpoints first (always present), then the fixed
        // /api/plugins/{id}/... namespace owned by compiled plugins.
        const managed = await handlePluginManagement(request, env, ctx);
        response = managed ?? await handlePluginRoute(request, env, ctx);
      } else if (url.pathname.startsWith("/api/")) {
        response = await handleApi(request, env, ctx);
      } else {
        response = await env.ASSETS.fetch(request);
      }
      if (url.pathname.startsWith("/api/") || url.pathname === "/mcp") {
        logInfo({
          message: "request",
          request_id: requestId,
          method: request.method,
          path,
          status: response.status,
        });
      }
      return response;
    } catch (error) {
      logError({
        message: "request_failed",
        request_id: requestId,
        method: request.method,
        path,
        ...(isSmsWrite ? {} : { error: errorText(error) }),
      });
      return json({ ok: false, error: "服务器错误", request_id: requestId }, 500);
    }
  },
  async scheduled(controller, env, ctx): Promise<void> {
    ctx.waitUntil((async () => {
      const cleaned = await purgeExpired(env.DB, controller.scheduledTime, env.RETENTION_DAYS)
        .catch((error: unknown) => {
          logError({ message: "retention_failed", error: errorText(error) });
          return false;
        });
      if (cleaned) {
        await backfillDedupBatch(env).catch(() => logError({ message: "dedup_backfill_failed" }));
      }
    })());
    ctx.waitUntil((async () => {
      if (await readNotifyOutboxRecovery(env.DB)) await dispatchNotifications(env);
    })().catch(() => logError({ message: "notify_outbox_recovery_failed" })));
    // Plugin tasks are isolated from the core cleanup above and from each
    // other; a failing plugin never blocks retention or notifications.
    ctx.waitUntil(runScheduledPlugins(env, ctx).catch((error) => {
      logError({ message: "plugin_schedule_failed", error: errorText(error) });
      return [];
    }));
  },
  async email(message, env, ctx): Promise<void> {
    await handleEmail(message, env, ctx);
  },
} satisfies ExportedHandler<Env>;

