# REPORT-GV-CONFIRM — Google Voice 转发确认码在无 CONTENT_KEY 部署上存不进去的修复

- 分支：`fix/gv-confirmation-no-content-key`（基底 `origin/main` = bb562f9f，0.2.21），已推送
- 提交：`bbf1f0a`（fix(gv): store forward confirmation without CONTENT_KEY (0.2.22)）
- PR：https://github.com/chuyiyue/SMSinBox/pull/134（base main，未合并、未部署）
- 版本：0.2.21 → **0.2.22**（`package.json`；`src/version.ts` 直接 import package.json，自动同步）

## 根因

23:08 的 Gmail 转发确认邮件已被识别并以 `state=stored / reason=gmail_confirmation` 存下，但 `gv_verifications` 仍为空。原因在 `src/plugins/google-voice/email.ts` 的 `handleGmailConfirmation`：它先 `ctx.sealSecret(JSON.stringify({ code, link }))`，密封失败返回 `null` 就直接 `return`，根本不会调用 `recordConfirmation`。而 `src/plugins/core/context.ts` 中 `sealSecret` 在 `contentKey.state !== "on"` 时返回 `null`；生产是明文部署、未配置 `CONTENT_KEY`，所以密封永远失败，确认码永远落不了盘，向导永远看不到码。0.2.21 修好了入口和识别，漏掉了这一处落盘对密钥的依赖。

## 改法（最小侵入，复用现有结构）

1. `src/plugins/google-voice/confirmations.ts`
   - 新增 `PLAIN_CONFIRMATION_PREFIX = "plain1:"` 与 `plainConfirmationPayload(payload)`：无 CONTENT_KEY 时把确认 payload 存在这个标记之后（仍写入既有的 `gv_verifications` 表，24h TTL、admin-only 不变）。
   - 新增 `openConfirmationPayload(stored, open)`：唯一解封路径——先走传入的 `open`（即 `plugin.openSecret`，有 CONTENT_KEY 时解 `enc1:` 密文），失败再认 `plain1:` 标记。`listConfirmations` 改用它，因此向导读取路径（`GET /api/plugins/google-voice/forward-confirmations`，routes.ts 里 `listConfirmations(db, (stored) => plugin.openSecret(stored), addressId)`）无需改动即可读出新存法。
2. `src/plugins/google-voice/email.ts` — `handleGmailConfirmation` 末尾改为：`sealed ?? plainConfirmationPayload(payload)`，密封成功仍走密封，失败也不再丢弃，而是落盘到同一张表。
3. `package.json` 版本号升 0.2.22。

未动的部分（均按约束）：不给生产配 CONTENT_KEY、不切加密模式；确认邮件识别逻辑（`classify`）、收件入口其他关卡、`isGoogleConfirmationLink` 链接校验、24h TTL、永不进通知/AI/日志/HTML 渲染均保持不变；有 CONTENT_KEY 的部署行为不变（仍存 `enc1:` 密文）。

## 新旧行为对照

| 场景 | 0.2.21（旧） | 0.2.22（新） |
|---|---|---|
| 无 CONTENT_KEY，确认邮件到达 | `sealSecret` → null → 直接 return，`gv_verifications` 永远为空 | payload 以 `plain1:` 标记落盘，`listConfirmations` 能解出 code/link |
| 有 CONTENT_KEY，确认邮件到达 | `enc1:` 密文落盘，`openSecret` 解出 | 不变，仍 `enc1:` 密文 |
| 读取接口 `/forward-confirmations` | 只能解密文，明文部署永远读空 | 密文走 `openSecret`，明文走 `plain1:` 回退 |

## 测试结果

- `npx tsc --noEmit`：干净，无错误。
- 串行全量 `npm test -- --maxWorkers 1`：**42 个测试文件、680 个测试全部通过**。
- 新增 `test/gv-confirmation-storage.integration.test.ts`（Miniflare + 真实 migrations + 真实 `buildPluginContext` + 真实 `handleEmail`），覆盖：
  1. **无 CONTENT_KEY 全流程**：中文 Gmail 转发确认邮件 → `handleEmail` 返回 `accept/gmail_confirmation` → `gv_verifications` 落盘一行（payload 为 `plain1:` 标记、非 `enc1:`，`source_state=trusted`，`expires_at > now`）→ `listConfirmations`（与路由相同的 `openSecret` 回调）返回 `code="458297"`、`link="https://mail.google.com/mail/u/0/#settings/fwdandpop"`。
  2. **有 CONTENT_KEY 走密封老路**：payload 为 `enc1:` 密文（非 `plain1:`），`listConfirmations` 仍能解出同样的 code/link。

## 未做的项与原因

- 未合 main、未部署、未碰生产 D1：按任务范围（做到分支 + PR 为止）。
- 未给生产配 CONTENT_KEY、未切换加密模式：那会改变全部短信的存取方式，超出本任务范围。

DONE-GV-CONFIRM
