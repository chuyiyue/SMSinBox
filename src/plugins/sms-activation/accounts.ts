// Account management for provider credentials. The HeroSMS key is sealed with
// CONTENT_KEY before it ever touches the database; if no key is configured the
// account is stored disabled with a marker so purchase refuses it explicitly.
import { json } from "../../http";
import { errorText, logError } from "../../log";
import type { PluginContext } from "../core/types";
import { clearAccountCircuit, insertAccount, updateAccount, findAccount } from "./store";
import { parseMinor } from "./money";
import { ensureAccountDevice } from "./purchase";

const LABEL_MAX = 60;

export async function createAccount(ctx: PluginContext, body: Record<string, unknown>): Promise<Response> {
  const label = typeof body.label === "string" ? body.label.trim() : "";
  if (!label || label.length > LABEL_MAX || /[\u0000-\u001f\u007f]/.test(label)) {
    return json({ ok: false, error: "请填写 1 到 60 个字符的账号名称" }, 400);
  }
  const key = typeof body.key === "string" ? body.key.trim() : "";
  if (!key) return json({ ok: false, error: "请填写 HeroSMS API Key" }, 400);
  if (key.length > 200) return json({ ok: false, error: "API Key 过长" }, 400);
  const sealed = await ctx.sealSecret(key);
  if (!sealed) {
    // Encryption must be enabled; never store a plaintext provider key.
    return json({ ok: false, error: "凭证加密未启用（需配置 CONTENT_KEY），拒绝保存 API Key" }, 503);
  }
  // Budget is integer minor units; omitting it means "not configured", which
  // blocks purchases by default (03 §4) — it never means "unlimited".
  let budgetLimitMinor: number | null = null;
  if (body.budget_limit_minor !== undefined && body.budget_limit_minor !== null) {
    budgetLimitMinor = parseMinor(body.budget_limit_minor);
    if (budgetLimitMinor === null) return json({ ok: false, error: "预算上限必须是非负整数（最小货币单位）" }, 400);
  }
  const currency = typeof body.currency === "string" && /^[A-Z]{3}$/.test(body.currency) ? body.currency : "USD";
  const id = crypto.randomUUID();
  try {
    await insertAccount(ctx.env.DB, { id, label, keyStored: sealed, budgetLimitMinor, currency, deviceId: null, now: ctx.now });
  } catch (error) {
    logError({ message: "sa_account_create_failed", error: errorText(error) });
    return json({ ok: false, error: "服务器错误" }, 500);
  }
  // Best effort: the virtual inbox device is also created lazily on first use.
  const account = await findAccount(ctx.env.DB, id);
  if (account) await ensureAccountDevice(ctx, account).catch(() => undefined);
  return json({ ok: true, account: { id, label, provider: "herosms", enabled: false, currency, budget_limit_minor: budgetLimitMinor } });
}

export async function toggleAccount(
  ctx: PluginContext,
  accountId: string,
  body: Record<string, unknown>,
): Promise<Response> {
  if (!/^[0-9a-f-]{36}$/i.test(accountId)) return json({ ok: false, error: "账号不存在" }, 404);
  const patch: { enabled?: boolean; budgetLimitMinor?: number | null } = {};
  if (typeof body.enabled === "boolean") patch.enabled = body.enabled;
  if (body.budget_limit_minor === null || body.budget_limit_minor !== undefined) {
    patch.budgetLimitMinor = body.budget_limit_minor === null ? null : parseMinor(body.budget_limit_minor);
    if (patch.budgetLimitMinor === null && body.budget_limit_minor !== null) {
      return json({ ok: false, error: "预算上限必须是非负整数（最小货币单位）" }, 400);
    }
  }
  if (patch.enabled === undefined && patch.budgetLimitMinor === undefined) {
    return json({ ok: false, error: "没有要更新的内容" }, 400);
  }
  // Enabling requires a decryptable key.
  if (patch.enabled === true) {
    const account = await findAccount(ctx.env.DB, accountId);
    if (!account) return json({ ok: false, error: "账号不存在" }, 404);
    const key = await ctx.openSecret(account.key_stored);
    if (!key) return json({ ok: false, error: "无法解密凭证，请重新保存 Key" }, 409);
  }
  const updated = await updateAccount(ctx.env.DB, accountId, patch, ctx.now);
  if (!updated) return json({ ok: false, error: "账号不存在" }, 404);
  return json({ ok: true });
}

export async function removeAccount(ctx: PluginContext, accountId: string): Promise<Response> {
  if (!/^[0-9a-f-]{36}$/i.test(accountId)) return json({ ok: false, error: "账号不存在" }, 404);
  // Refuse while open orders reference this account.
  const open = await ctx.env.DB
    .prepare("SELECT COUNT(*) AS total FROM sa_orders WHERE account_id = ? AND state IN ('pending','purchased','unknown')")
    .bind(accountId)
    .first<{ total: number }>();
  if ((open?.total ?? 0) > 0) {
    return json({ ok: false, error: "该账号仍有未结订单，请先结清", code: "ACCOUNT_IN_USE" }, 409);
  }
  const result = await ctx.env.DB.prepare("DELETE FROM sa_accounts WHERE id = ?").bind(accountId).run();
  if (!result.meta.changes) return json({ ok: false, error: "账号不存在" }, 404);
  return json({ ok: true });
}

/**
 * Re-seal the API key for an existing account (03 v3 §2: the key never renders
 * in a generic form, never echoes back and never enters a log; this dedicated
 * sensitive endpoint is the only write path for it).
 */
export async function replaceAccountKey(ctx: PluginContext, accountId: string, body: Record<string, unknown>): Promise<Response> {
  if (!/^[0-9a-f-]{36}$/i.test(accountId)) return json({ ok: false, error: "账号不存在" }, 404);
  const key = typeof body.key === "string" ? body.key.trim() : "";
  if (!key) return json({ ok: false, error: "请填写 HeroSMS API Key" }, 400);
  if (key.length > 200) return json({ ok: false, error: "API Key 过长" }, 400);
  const sealed = await ctx.sealSecret(key);
  if (!sealed) {
    return json({ ok: false, error: "凭证加密未启用（需配置 CONTENT_KEY），拒绝保存 API Key" }, 503);
  }
  const updated = await updateAccount(ctx.env.DB, accountId, { keyStored: sealed }, ctx.now);
  if (!updated) return json({ ok: false, error: "账号不存在" }, 404);
  // A fresh key clears the bad-key circuit breaker and the failure streak (A04).
  await clearAccountCircuit(ctx.env.DB, accountId, ctx.now);
  return json({ ok: true });
}

