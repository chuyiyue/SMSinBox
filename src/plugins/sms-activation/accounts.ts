// Account management for provider credentials. The HeroSMS key is sealed with
// CONTENT_KEY before it ever touches the database; if no key is configured the
// account is stored disabled with a marker so purchase refuses it explicitly.
import { json } from "../../http";
import { errorText, logError } from "../../log";
import type { PluginContext } from "../core/types";
import { insertAccount, listAccounts, updateAccount, findAccount } from "./store";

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
  let budgetLimit: number | null = null;
  if (body.budget_limit !== undefined && body.budget_limit !== null) {
    if (typeof body.budget_limit !== "number" || !Number.isFinite(body.budget_limit) || body.budget_limit < 0) {
      return json({ ok: false, error: "预算上限无效" }, 400);
    }
    budgetLimit = body.budget_limit;
  }
  const currency = typeof body.currency === "string" && /^[A-Z]{3}$/.test(body.currency) ? body.currency : "USD";
  const id = crypto.randomUUID();
  try {
    await insertAccount(ctx.env.DB, { id, label, keyStored: sealed, budgetLimit, currency, now: ctx.now });
  } catch (error) {
    logError({ message: "sa_account_create_failed", error: errorText(error) });
    return json({ ok: false, error: "服务器错误" }, 500);
  }
  return json({ ok: true, account: { id, label, provider: "herosms", enabled: false, currency, budget_limit: budgetLimit } });
}

export async function toggleAccount(
  ctx: PluginContext,
  accountId: string,
  body: Record<string, unknown>,
): Promise<Response> {
  if (!/^[0-9a-f-]{36}$/i.test(accountId)) return json({ ok: false, error: "账号不存在" }, 404);
  const patch: { enabled?: boolean; budgetLimit?: number | null } = {};
  if (typeof body.enabled === "boolean") patch.enabled = body.enabled;
  if (body.budget_limit === null || typeof body.budget_limit === "number") {
    patch.budgetLimit = body.budget_limit as number | null;
  }
  if (patch.enabled === undefined && patch.budgetLimit === undefined) {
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

export { listAccounts };
