// Unified plugin router (§7). Fixed namespace /api/plugins/{id}/...
//
// Ordering: the core checks its own routes first; this dispatcher is only
// reached for /api/plugins/*. Within it:
//   - unknown/未构建 plugin        -> 404 (route does not exist)
//   - not compiled                 -> 404
//   - compiled but route disabled  -> 409 PLUGIN_DISABLED
//   - unauthorized                 -> 403 PLUGIN_FORBIDDEN
//   - no matching path/method      -> 404
import { json } from "../../http";
import { errorText, logError } from "../../log";
import { requireSensitiveUser, requireUser } from "../../session";
import { deviceInScope, hasPermission, requireExtToken, type AuthedToken } from "../../routes/ext-auth";
import { buildPluginContext } from "./context";
import { compiledModule, isCompiled } from "./registry";
import { resolveStatus } from "./status";
import { PLUGIN_DISABLED_CODE, PLUGIN_FORBIDDEN_CODE, PLUGIN_NOT_BUILT_CODE } from "./settings";
import { canServeNewWork } from "./types";
import type { AdminUser, PluginContext, RouteDefinition, RouteRequest } from "./types";

type WaitCtx = { waitUntil(promise: Promise<unknown>): void };

const BASE = "/api/plugins/";

export function pluginRouteMatches(pathname: string): boolean {
  return pathname === "/api/plugins" || pathname.startsWith(BASE);
}

function parsePath(pathname: string): { id: string; rest: string } | null {
  if (!pathname.startsWith(BASE)) return null;
  const tail = pathname.slice(BASE.length);
  const slash = tail.indexOf("/");
  const id = slash === -1 ? tail : tail.slice(0, slash);
  if (!id || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) return null;
  return { id, rest: slash === -1 ? "/" : tail.slice(slash) };
}

/** Match "/devices/:deviceId/email-addresses" against a concrete rest path. */
function matchRoute(pattern: string, rest: string): Record<string, string> | null {
  const patternParts = pattern.split("/").filter(Boolean);
  const restParts = rest.split("/").filter(Boolean);
  if (patternParts.length !== restParts.length) return null;
  const params: Record<string, string> = {};
  for (let index = 0; index < patternParts.length; index += 1) {
    const expected = patternParts[index];
    const actual = restParts[index];
    if (expected.startsWith(":")) {
      try {
        params[expected.slice(1)] = decodeURIComponent(actual);
      } catch {
        return null;
      }
      continue;
    }
    if (expected !== actual) return null;
  }
  return params;
}

export type PluginRouterResult = Response | null;

/**
 * Handle /api/plugins/*. Returns null when the path is not a plugin path so
 * the caller can continue; returns a Response for every plugin path.
 */
export async function handlePluginRoute(request: Request, env: Env, ctx: WaitCtx): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  if (method === "OPTIONS") return new Response(null, { status: 204, headers: { allow: "GET, POST, PATCH, PUT, DELETE" } });

  const parsed = parsePath(url.pathname);
  if (!parsed) return json({ ok: false, error: "未找到" }, 404);
  const { id, rest } = parsed;

  const module = compiledModule(id);
  if (!module || !isCompiled(id)) {
    // Route does not exist in this build: no business code, no auth oracle.
    return json({ ok: false, error: "插件未包含在此构建中", code: PLUGIN_NOT_BUILT_CODE }, 404);
  }

  const now = Date.now();
  const status = await resolveStatus(id, { env, now, ctx });
  const route = (module.routes ?? []).find((candidate) => candidate.method === method &&
    matchRoute(candidate.path, rest) !== null);
  if (!route) return json({ ok: false, error: "未找到" }, 404);

  // Status gate: disabled/draining/unready refuses new business with a stable
  // code; the admin can still read the management endpoints, but the plugin's
  // own business routes are uniformly refused here.
  if (!canServeNewWork(status)) {
    return json({ ok: false, error: "插件已停用或尚未就绪", code: PLUGIN_DISABLED_CODE }, 409);
  }

  return dispatch(route, request, env, ctx, url, id, status, now);
}

async function dispatch(
  route: RouteDefinition,
  request: Request,
  env: Env,
  ctx: WaitCtx,
  url: URL,
  id: string,
  status: Awaited<ReturnType<typeof resolveStatus>>,
  now: number,
): Promise<Response> {
  const rest = parsePath(url.pathname)?.rest ?? "/";
  const params = matchRoute(route.path, rest) ?? {};
  let user: AdminUser | null = null;
  let token: AuthedToken | null = null;
  if (route.auth === "admin" || route.auth === "admin-sensitive") {
    const session = route.auth === "admin-sensitive"
      ? await requireSensitiveUser(request, env)
      : await requireUser(request, env);
    if (session instanceof Response) {
      // 401 or 403; the session helper already used the right status.
      return session;
    }
    user = { id: session.id, username: session.username, session_id: session.session_id };
  } else {
    const auth = await requireExtToken(request, env);
    if (auth instanceof Response) return auth;
    if (route.permission && !hasPermission(auth, route.permission)) {
      return json({ ok: false, error: "权限不足", code: PLUGIN_FORBIDDEN_CODE }, 403);
    }
    token = auth;
  }

  const pluginCtx = await buildPluginContext({ id, env, status, ctx, now });
  // Short-lived route params are attached without widening PluginContext.
  const requestWithParams = withParams(request, params);
  try {
    const result = await route.handler({
      request: requestWithParams,
      env,
      ctx,
      url,
      plugin: pluginCtx as PluginContext,
      user,
      token,
    } satisfies RouteRequest);
    return result;
  } catch (error) {
    logError({ message: "plugin_route_failed", plugin_id: id, route: route.path, error: errorText(error) });
    return json({ ok: false, error: "服务器错误" }, 500);
  }
}

/** A device-scope helper for external-token routes. */
export function tokenDeviceAllowed(token: AuthedToken | null, deviceId: string): boolean {
  if (!token) return false;
  return deviceInScope(token, deviceId);
}

// The handler receives path params through a private header-free channel: we
// stash them on a well-known symbol on the Request object. Request bodies are
// untouched, and no header can be spoofed into the same slot by a client.
const PARAMS_KEY = Symbol.for("smsinbox.plugin.routeParams");

function withParams(request: Request, params: Record<string, string>): Request {
  (request as unknown as Record<symbol, unknown>)[PARAMS_KEY] = params;
  return request;
}

export function routeParams(request: Request): Record<string, string> {
  return ((request as unknown as Record<symbol, unknown>)[PARAMS_KEY] as Record<string, string> | undefined) ?? {};
}
