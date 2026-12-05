# REPORT — Google Voice 邮件接入（feat/google-voice）

基线：`origin/main` @ `0cb7d7f`（Merge PR #107 feat/mcp-p2-remainder）。
分支：`feat/google-voice`，worktree `/data/workspace/SMSinBox-gv`。
node_modules 以符号链接复用 `/data/workspace/SMSinBox-mcp-p2/node_modules`，**未运行 `npm install`**，**未在共享 node_modules 里安装任何新依赖**。全站图标为 vendor，无外部热链。

---

## 1. 改了哪些文件

### 新增
- `migrations/0023_email_ingest.sql` — 增量迁移（见 §2）
- `src/db-email.ts` — email_domains / device_email_addresses / email_setup_sessions / email_diagnostic_daily / email_delivery_keys 的 D1 访问层
- `src/email-address.ts` — 随机地址生成（`gv-` + 26 位 base32，≥128 bit）、自定义地址校验、域名归一化
- `src/sources/email/mime.ts` — 手写 MIME 解析器（无新依赖）
- `src/sources/email/auth.ts` — DKIM 来源认证（rsa-sha256 / ed25519-sha256，simple/relaxed，对齐 + 信任域，DoH 解析）
- `src/sources/email/diagnostics.ts` — 总开关（schema_meta）、默认域名、诊断原因枚举
- `src/sources/email/router.ts` — Worker `email()` 入口路由、分类、限流、预算、诊断、确认凭证
- `src/sources/google-voice/parser.ts` — Voice 邮件解析
- `src/services/message-ingest.ts` — 共享入库（P1 加密 + P2 去重 + Outbox + SSE + OTP + 翻译）
- `src/routes/email.ts` — 管理 API（域名、地址、setup 会话、诊断）
- `public/email-setup.js` — 设备详情「邮件接入」面板 + 五步向导
- `docs/GOOGLE_VOICE_EMAIL.md` — 部署与 Gmail 配置说明
- 测试：`test/google-voice-parser.test.ts`、`test/google-voice-auth.test.ts`、`test/email-address.test.ts`、`test/email-intake.integration.test.ts`、`test/email-api.integration.test.ts`
- 脱敏 fixtures：`test/fixtures/google-voice/{plain,multipart-zh,mms,voicemail,forward-confirm}.eml`

### 修改
- `src/index.ts` — 新增 `email(message, env, ctx)` 入口（fetch / scheduled 保留不变）；scheduled 增加 30 天诊断与投递去重键清理
- `src/db.ts` — `insertDevice` 支持 `voice_number`；`listDevices` 返回 `voice_number`
- `src/types.ts` — `DeviceView.voice_number`
- `src/routes/api.ts` — `google-voice` 平台 + 别名；`readDeviceBody` 接受 `voice_number`；创建/返回携带
- `src/routes/ext-api.ts` — 外部创建设备回显 `voice_number`
- `wrangler.jsonc` — 新增 `EMAIL_MAX_BYTES`(524288) / `EMAIL_TRUSTED_SIGNERS`
- `public/icons.svg` — 新增 `icon-type-google-voice`（官方 2020 版，CC BY-SA 4.0，vendor 进仓库）
- `public/device-panel.js`、`public/sidebar-boot.js` — 设备类型 + 图标映射
- `public/devices.html`、`public/devices.js` — 创建流程可选 Voice 号码（仅 google-voice 显示）
- `public/device-detail.js` — Voice 设备详情新增「邮件接入」标签
- `public/users.html`、`public/users.js` — 系统管理「邮件接入」：总开关 + 域名列表
- `public/i18n.js` — 中英双语 key（中文文案末尾不加句号）
- `public/css/pages.css` — 邮件 UI 样式（复用现有 token / 组件）
- `public/sw.js` — 预缓存 `email-setup.js`
- `.gitignore` — 显式忽略 `node_modules` 符号链接
- `docs/RELEASE_IOS_V2.md`、`test/release.integration.test.ts`、`test/site-consistency.test.ts` — 迁移清单、表清单、设备列 pin、图标来源列表、邮件 UI 一致性断言同步

未触碰：Linear 两分支文件、LOGO 线的 logo 文件、版本号（未 bump）。

---

## 2. 迁移编号

**0023_email_ingest.sql**（最新仓库为 0022，故新编号 0023）。仅新增表与兼容字段，不重建历史短信表：

- `email_domains(id, domain UNIQUE, enabled, created_at, updated_at, last_probe_at)`
- `device_email_addresses(..., device_id FK ON DELETE SET NULL, address UNIQUE, is_primary, enabled, revoked_at, last_received_at)`；部分唯一索引保证每设备最多一个未撤销主地址；地址行作为撤销墓碑保留，不复用
- `email_setup_sessions(... purpose CHECK, challenge_digest, encrypted_payload, status, expires_at, consumed_at, matched_at)`
- `email_diagnostic_daily(device_id, day, reason, count, last_seen_at)` 联合主键
- `email_delivery_keys(device_id, key_digest, created_at)` 联合主键
- `ALTER TABLE devices ADD COLUMN voice_number TEXT`（旧设备默认 NULL，行为不变）

`release.integration.test.ts` 用真实本地 D1 应用全部迁移并断言新表与设备列。

---

## 3. 测试结果

在本机 loop1 上**串行**执行（跑前已 `pgrep -af vitest` 确认无其他套件并行）：

- `npx tsc --noEmit` → **0 错误**
- `npm test -- --maxWorkers 1` → **Test Files 38 passed (38)；Tests 569 passed (569)**，约 59s

本功能相关套件单独也全绿：

| 套件 | 覆盖 |
|---|---|
| `google-voice-parser` | MIME 纯文本/multipart/UTF-8/QP、HTML 转文本、超限、MMS/语音留言拒绝、引用历史拒绝 |
| `google-voice-auth` | **真实 RSA / Ed25519 验签**、篡改正文拒绝、未对齐拒绝、非信任签署域拒绝、无签名拒绝、取键失败拒绝、无 Authentication-Results 信任 |
| `email-address` | 随机地址熵/格式/唯一性、自定义规则、域名归一化 |
| `email-intake.integration` | envelope 路由、To/Cc 伪造忽略、未知/撤销/停用/域名停用、认证门、无关邮件不落正文、Message-ID 去重、超限、限流、MMS/留言、正向挑战、加密不回退明文 |
| `email-api.integration` | 总开关、域名增删/绑定阻止删除/探测、随机+自定义地址、单一主地址、撤销墓碑不可复用、设备所有权隔离、setup 会话、确认凭证仅在独立接口且 no-store、跨站拒绝、未登录拒绝 |

覆盖设计 §12「必须通过的测试」清单：随机地址熵/格式/并发唯一性/自定义冲突/域名停用/别名切换/撤销不可复用；envelope 与 To 不一致/伪造 From/认证头/转发认证失败/超大 MIME/恶意 HTML/未知地址/停用设备；Gmail 确认邮件不入短信库/无关邮件无正文落库无 AI 无通知；正向挑战匹配/负向测试语义；重复投递/解析失败；密钥缺失/历史加密；Token 设备隔离由既有回归覆盖。原有 Android/iOS、登录/TOTP、设备分组、短信删除、搜索、通知、REST/MCP 全量回归通过。

---

## 4. 部署文档与 Gmail 配置说明位置

- `docs/GOOGLE_VOICE_EMAIL.md`：Cloudflare Email Routing（独立子域、MX/TXT、Catch-all → Worker）、应用内域名与总开关、设备/地址、五步向导、状态模型、安全与隐私、部署顺序与回滚、测试命令。
- `docs/RELEASE_IOS_V2.md`：迁移清单已加入 `0023_email_ingest.sql`。

功能默认关闭：`email_intake_enabled` 不存在即为关闭，未开启时任何邮件都不入库。本线**未部署、未合 main、未上线生产**。

---

## 5. 尚未验证的邮件格式及认证限制（诚实缺口）

- **没有真实 Google Voice 转发邮件样本**。解析器（`src/sources/google-voice/parser.ts`）与 MIME 解析器（`src/sources/email/mime.ts`）只按设计文档格式 + 自造脱敏 fixtures 开发，**未用真实样本验证**，不得声称解析规则已验证。发件人行、主题本地化、multipart 结构、引用历史切分都可能在真实邮件上不成立。
- **来源认证**已实现真实 DKIM 验签（非 header 信任），但：
  - **未验证 Cloudflare Email Routing 实际提供的可信认证结果与信任边界**（`message.headers` 实际内容、是否附带 ARC/Authentication-Results、边界在哪）。当前实现直接对原始 MIME 做 DKIM 自验，不依赖平台头。
  - Gmail 转发可能破坏原始 Voice 的 DKIM（改写 Subject/加 Received），**ARC 链验证未实现**。若真实样本转发后 DKIM 失效，本实现会**默认拒绝入库**（无静默放行开关），届时必须补 ARC 验证或调整接入架构。这正是功能默认关闭、并作为上线门槛的原因。
  - `EMAIL_TRUSTED_SIGNERS` 默认 `google.com,gmail.com,googlemail.com` 为**临时信任配置**，需用真实样本核对实际签名域。
- **Gmail 转发确认流程**（是否真能从确认邮件稳定提取验证码/链接、链接主机路径是否严格匹配）与**真实短信收件**都**未验证**。
- 手写 MIME 覆盖范围有限（未覆盖嵌套过深、异常边界、非 UTF-8/Latin-1 之外的字符集、超复杂 multipart）。
- 域名探测只证明「该地址路由可达」，不代表持续正常；状态模型分开记录，未凭一次收件或 DNS 声称长期正常。

---

## 6. 需要 Roye 提供的真实样本与测试域清单

1. **脱敏真实转发邮件样本**（`.eml` 原文），至少覆盖：
   - 纯文本 Voice 短信；同一短信的 HTML / multipart 版本
   - 含 Unicode / 中文；不同语言界面；国际号码（+1/+44/…）；短码
   - 长短信（分段/截断）；正文含链接；含引用历史
   - 彩信（MMS）与语音留言邮件的真实形态
   - **伪造头部样本**：伪造 From / Return-Path / Subject / Message-ID、无 DKIM、错签 DKIM、签名域与 From 不对齐
2. **Gmail 转发确认邮件**真实样本（用于验证验证码/链接提取与主机路径匹配）。
3. 一个**测试收件子域**（如在 Cloudflare 上的 `inbox.<某域>`），用于：
   - 验证 Email Routing Catch-all → Worker 的实际投递与 `message.to/raw/headers` 行为
   - 验证 Cloudflare 实际提供的可信认证头及其信任边界
   - 走通「Gmail 转发确认 → 定向过滤器 → 真实短信」全链路
4. 若真实转发破坏 DKIM：请确认是否允许引入 ARC 验证，或调整接入架构（例如由可信中继做原始 Voice 来源认证）。
5. 真实邮箱与 Voice 号码（脱敏即可），用于设备/地址配置与正向、负向测试。

拿到上述样本与测试域后，先补齐 `/test` 真实样本 fixtures 与认证规则，再在独立测试域 + 单设备灰度，确认后才扩大。

---

DONE-GV
