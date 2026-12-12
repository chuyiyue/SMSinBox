// Public plugin SDK types. Built-in plugins share the core trust boundary:
// the SDK is an engineering constraint (one ingest path, one settings store,
// one lease), not a process-level sandbox.
import type { ExtPermission } from "../../routes/ext-auth";
import type { AuthedToken } from "../../routes/ext-auth";

export type PluginId = string;

export type PluginStability = "stable" | "experimental";

/** A single editable config field. Values are JSON-safe primitives only. */
export interface ConfigFieldSchema {
  type: "boolean" | "string" | "integer" | "enum";
  /** enum only */
  values?: readonly string[];
  min?: number;
  max?: number;
  maxLength?: number;
  secret?: boolean;
  required?: boolean;
  default?: string | number | boolean;
}

export interface PluginManifest {
  id: PluginId;
  version: string;
  sdk: string;
  stability: PluginStability;
  nameKey: string;
  menu?: { key: string; href: string; icon: string };
  /** Fixed namespace is /api/plugins/{id}; this is display metadata only. */
  routes?: readonly string[];
  permissions: readonly string[];
  configSchema?: Record<string, ConfigFieldSchema>;
  migrations?: readonly string[];
  eventHandlers: readonly ("email" | "scheduled" | "drain")[];
  /** True when the plugin needs no admin configuration before it can run. */
  readyWithoutConfig?: boolean;
}

/** A validated, immutable view of one plugin's stored config. */
export interface PluginConfigView {
  values: Readonly<Record<string, unknown>>;
  version: number;
  updatedAt: number;
}

export interface PluginSettingsRow {
  plugin_id: string;
  enabled: number;
  visible: number;
  config_version: number;
  updated_at: number;
}

export type PluginPhase = "disabled" | "unconfigured" | "draining" | "ready";

/**
 * The five states the UI and the authorization gate distinguish (§6):
 *  compiled — the code is in this build
 *  enabled  — the administrator's intent
 *  visible  — the nav entry is shown
 *  ready    — configuration is healthy
 *  draining — no new work, existing work is finishing
 */
export interface PluginStatus {
  id: PluginId;
  compiled: boolean;
  enabled: boolean;
  visible: boolean;
  ready: boolean;
  draining: boolean;
  phase: PluginPhase;
  version: string | null;
  configVersion: number;
  updatedAt: number | null;
}

/**
 * Effective permission for NEW business: compiled && enabled && ready && authorized.
 * A disabled plugin is never enabled, so a draining (disabled-but-finishing)
 * plugin is excluded automatically; draining is surfaced for the UI and the
 * scheduler's final settlement, not as extra route admission.
 */
export function canServeNewWork(status: PluginStatus): boolean {
  return status.compiled && status.enabled && status.ready;
}

export interface PluginLogger {
  info(fields: Record<string, string | number | boolean | null>): void;
  error(fields: Record<string, string | number | boolean | null>): void;
}

/** What a plugin gets. No raw cross-plugin table access; all via this object. */
export interface PluginContext {
  id: PluginId;
  env: Env;
  now: number;
  /**
   * Propagated cancellation (A04): cron scheduler timeout, lease expiry and
   * the HTTP request signal all land here, so outbound work stops starting
   * new requests instead of only losing a Promise.race.
   */
  signal: AbortSignal;
  waitUntil(promise: Promise<unknown>): void;
  config: PluginConfigView;
  status: PluginStatus;
  log: PluginLogger;
  /** Unified SMS ingest; this is the only supported write path. */
  ingest: typeof import("../../ingest-service").storeIngestMessage;
  /** Core request helpers, re-exported so plugins never import routes directly. */
  json: typeof import("../../http").json;
  /** AES-GCM helpers keyed by CONTENT_KEY; null when encryption is off. */
  sealSecret(plaintext: string): Promise<string | null>;
  openSecret(stored: string | null | undefined): Promise<string | null>;
  /** D1 conditional lease to keep scheduled/polled work from running twice. */
  acquireLease(key: string, ttlMs: number): Promise<LeaseHandle | null>;
}

export interface LeaseHandle {
  key: string;
  id: string;
  until: number;
  release(): Promise<void>;
}

export interface RouteRequest {
  request: Request;
  env: Env;
  ctx: { waitUntil(promise: Promise<unknown>): void };
  url: URL;
  /** Already resolved and authorized for new business. */
  plugin: PluginContext;
  /** Admin session for console routes; null for external-token routes. */
  user: AdminUser | null;
  /** External API token for token-authenticated routes; null for console routes. */
  token: AuthedToken | null;
}

export interface AdminUser {
  id: string;
  username: string;
  session_id: string;
}

export type RouteAuth = "admin" | "admin-sensitive" | "ext";

export interface RouteDefinition {
  /** Path relative to /api/plugins/{id}, e.g. "/domains" or "/devices/:deviceId". */
  path: string;
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  auth: RouteAuth;
  /** Permission required for auth=ext; ignored otherwise. */
  permission?: ExtPermission;
  handler(args: RouteRequest): Promise<Response>;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  title: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint: boolean;
  };
  permission: ExtPermission;
  handler(
    args: Record<string, unknown>,
    env: Env,
    token: AuthedToken,
    plugin: PluginContext,
    signal: AbortSignal,
  ): Promise<McpToolResult>;
}

export interface McpToolResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: unknown;
  isError?: boolean;
}

/** What the core email handler forwards to an email plugin (§7). */
export interface EmailEvent {
  /** Envelope recipient (the authenticated routing target). */
  to: string;
  /** Envelope sender; never used alone for source authentication. */
  from: string;
  headers: Headers;
  rawSize: number;
  /** Size-limited raw MIME bytes; the plugin must not assume anything larger. */
  raw: Uint8Array;
  setReject(reason: string): void;
}

export type EmailDisposition =
  | { action: "accept"; detail?: string }
  | { action: "reject"; reason: string };

export interface PluginModule {
  manifest: PluginManifest;
  routes?: readonly RouteDefinition[];
  tools?: readonly McpToolDefinition[];
  /** Returns true when configuration is healthy enough for new business. */
  ready?(ctx: PluginContext): Promise<boolean>;
  /** True while existing work is being finished; blocks new work. */
  draining?(ctx: PluginContext): Promise<boolean>;
  scheduled?(ctx: PluginContext): Promise<void>;
  email?(event: EmailEvent, ctx: PluginContext): Promise<EmailDisposition>;
  drain?(ctx: PluginContext): Promise<void>;
  /** Called once when the plugin transitions on -> off, to start draining. */
  onDisable?(ctx: PluginContext): Promise<void>;
}
