# REPORT-PLUGIN — SMSinBox 插件框架 v3.0

分支：`feat/plugin-framework`　基底：`origin/main` @ `cfc962a9`（PR #108 后的 main）
工作树：`/data/workspace/SMSinBox-plugins`（node_modules 为指向 `SMSinBox-mcp-p2/node_modules` 的符号链接）

## 0. 基线核对（§13.1）

- 干净树基线：`npx tsc --noEmit` 干净；`npm test -- --maxWorkers 1` 33 个测试文件全部通过（exit 0）。
- 最新迁移为 `0022_notify_outbox`，新迁移自 `0023` 起顺延，未撞号。
- 现有邮件收件实现：仓库内**无**独立邮件模块，`src/index.ts` 原本只有 `fetch`/`scheduled`，无 `email` 入口；GV 独立开发线（worktree `SMSinBox-gv`）在 main 基底、无提交，仅调研，无代码可搬。故按 v3 §10 实现 GV 功能要求。
- MCP 注册表：`src/routes/mcp/tools.ts` 的 `MCP_TOOL_REGISTRY`；已在 `handleMcp` 中合并插件工具并二次校验。
- 部署工作流：`.github/workflows/deploy.yml`（push main 触发）；已加 `plugin` 变量与生成/校验步骤。

## 1. 交付内容

### 构建选择与裁剪（§2/§5）
- `src/plugins/catalog.ts`：构建目录元数据，**不导入任何业务代码**。
- `scripts/build-plugins.mjs`：解析小写 `plugin`，先校验再**只生成选中插件的静态 import** 的 `src/plugins/generated/registry.ts`；同时生成 `public/plugins/generated/{modules.json,menu.js}` 与 `plugin-build.json`。连续构建清理上次生成文件。`--check` 校验与提交一致。
- `scripts/verify-plugins.mjs`：检查 metafile/静态清单/大小，确认未选中插件业务代码未进入产物。
- 选择协议（已验证）：未设置/空/纯空白/`all`=全部；`none`=零；逗号列表去空白去重按目录序排序；未知 ID、空项、`all`/`none` 混用→**构建失败，不静默回退**。
- 实测裁剪（`wrangler deploy --dry-run` 产物 `index.js` 字节数）：none=407,361；google-voice=456,293；sms-activation=442,258；all=491,121。未选中插件的标记符号（`gv_device_addresses`/`mx.cloudflare.net`/`handler_api.php`/`sa_orders`）在对应产物中按预期存在/缺失。

### 运行时 SDK 与接入（§4/§6/§7）
- `src/plugins/core/`：`types`（SDK 契约）、`settings`（状态派生、版本条件写入、审计）、`config-store`（schema 校验 + 版本条件批次写）、`context`（SDK 能力装配）、`registry`（生成表的唯一读取点）、`status`（compiled/enabled/visible/ready/draining 五态）、`router`（`/api/plugins/{id}/...`，404/`PLUGIN_NOT_BUILT`、409/`PLUGIN_DISABLED`、403）、`management`（`GET /api/plugins`、`enable|visible|config`）、`mcp`（list/call 双校验、防覆盖核心工具名）、`scheduler`（隔离、限时、限量、D1 条件租约、停用后收尾）、`email`（统一 `email()` 入口，无插件明确拒收）。
- `src/index.ts`：核心路由优先；新增 `email` handler 与插件 Cron 任务（核心清理不依赖插件）。
- `src/routes/mcp/index.ts`：`tools/list` 只暴露当前允许工具，`tools/call` 再校验状态与 Token 权限。
- `src/ingest-service.ts`：抽取**唯一**短信写入路径，设备 ingest 路由与插件邮件共用（加密守卫、去重、翻译、outbox、设备在线态不再漂移）。设备路由行为保持等价（45 项 ingest 测试通过）。

### 迁移（§8，全量增量、只增不删）
- `0023_plugin_framework.sql`（settings/config/租约/审计）
- `0024_google_voice.sql`（域名、地址墓碑、验证会话、诊断、投递键）
- `0025_sms_activation.sql`（供应商账号、订单、事件）
全部 `CREATE TABLE IF NOT EXISTS`/`CREATE INDEX IF NOT EXISTS`，无 `DROP`。release 集成测试（真实迁移文件）通过。

### Google Voice 插件（§10）
- 地址簿：随机（`gv`+8 字符 base32，40 bit，无符号）、自定义（小写 ASCII、限长、禁首尾/连续点、禁加号、保留前缀）、多域名、单主地址；撤销写墓碑、地址**永不复用**。
- 来源认证：读取 raw 中**第一个** `Authentication-Results`，要求 `authserv-id=mx.cloudflare.net` 且 `dmarc=pass`；明确记录「转发者认证 ≠ 原始 Voice 发件人」。按 **envelope recipient** 路由，不使用可伪造的 To/Cc 头。
- 分类：Gmail 转发确认邮件（不入短信库）、有效 Voice SMS、无关邮件（拒收）、MMS/语音留言（识别为不支持）、无法解析；确认链��仅校验 `mail.google.com` 主机与路径，**Worker 不自动访问**。
- 五步向导后端：验证会话 + 挑战匹配（正/负向测试），实际短信经**统一 ingest** 入库。
- MCP：`google_voice_list_addresses`、`google_voice_diagnostics`（只读、按 Token 设备范围）。

### 临时短信插件（§10）
- HeroSMS 买方 API 已核实（见 `docs/HEROSMS_API.md`）：`https://hero-sms.com/stubs/handler_api.php`，GET + `api_key`；错误信封 `BAD_KEY`/`UNPROCESSABLE_ENTITY` 等。供应商 URL 固定白名单；只访问买方接口，与合作伙伴/协议 API 严格分离。
- 凭证 `CONTENT_KEY` 加密；未配置密钥拒绝保存/购买。预算在购买前预留；明确确认令牌（存 SHA-256 摘要比对）；未知结果记 `unknown` 并用 `getActiveActivations` 对账，**禁止盲目重试**；并发同 `request_key` 幂等合并。
- Cron 结算使用 D1 条件租约，停用后仍收尾（draining）。

### 前端
- 设置页 `users.html` 功能设置内的插件小节（`users.js`；原独立页 `public/plugins.html`/`plugins.js` 已移除）：已构建插件、版本、启用开关；未构建插件只读显示“未包含，需重新部署”，**无安装按钮**。
- `public/{google-voice,sms-activation}.html` + `public/plugin-page.js`：schema 驱动的通用配置表单（隐藏密钥字段）。
- 路由按同一构建清单生成（`menu.js`），核心 `registry.js` 保持冻结、独立；i18n 补全 zh/en。

### CI / 文档
- `.github/workflows/deploy.yml`：`plugin: ${{ secrets.PLUGIN || vars.PLUGIN || 'all' }}`（Secret 优先于 Variable，显式构建进程变量可覆盖），生成→校验→测试→迁移→部署。
- `scripts/preflight-plugins.mjs`：移除构建项前检查活跃订单/未知结果/待结算；**无法访问生产时 `reachable:false` 退出 1，不谎报安全**。
- 文档：`docs/PLUGINS.md`、`docs/HEROSMS_API.md`；README 新增插件章节与构建变量示例。

## 2. 测试结果

四组合（`npx tsc --noEmit` 均干净；`npm test -- --maxWorkers 1`）：
- `all`：571 passed
- `none`：571 passed
- `google-voice`：571 passed
- `sms-activation`：571 passed

新增测试文件：
- `test/plugin-build.test.ts`：选择各 case、失败不静默回退、清单无密钥、连续构建 all→none→单插件无残留、静态 import 仅选中项、前端清单与清单一致、catalog 无业务导入。
- `test/plugin-core.test.ts`：五态派生、可见≠授权、选择解析、配置 schema 校验。
- `test/plugin-framework.integration.test.ts`（真实 D1 + 真实迁移）：管理 API 鉴权/未构建/停用 409/启用后可用/停用再启用/隐藏不改授权/跨重启保留；MCP 停用隐藏 + 旧缓存 call 拒绝 + 无权拒绝 + 不覆盖核心名；GV 邮件有效/无关/伪造来源/重复/未知或停用地址/停用/无插件；订单并发防重/明确确认只买一次/未知结果对账不重试/无密钥拒绝/预算拒绝。
- `test/google-voice.test.ts`：来源认证（第一个 AR、伪造 authserv-id、DMARC 失败、转发域不符）、分类、MIME 深嵌套与 HTML 清洗、QP 解码、地址规则熵/格式/保留前缀。
- `test/sms-activation.test.ts`：提供商信封分类、激活/状态解析、setStatus 枚举、购买输入校验、错误→订单状态映射（未知不重试）。

已知偶发 flake：`test/dedup.integration.test.ts`（沿用既有说明，以串行结果为准）。

## 3. 安全边界核对（§11）
- 单一短信写入路径（`ingest-service`），无绕过核心安全的第二条写路径。
- 日志不记录验证码、邮件正文、API Key、含密钥的完整 URL（provider 错误只记录归类）。
- 前端无不可信 HTML 注入（仅 `textContent`），CSP 未放宽。
- 插件异常 sched 隔离（try/catch + 超时），不阻断核心收件/登录/其他插件。
- 移除构建项预检不谎报安全。

## 4. 未验证清单（如实）
1. **HeroSMS 买方入站 Webhook**：官方买家文档为 JS 渲染、未核实到签名/认证机制，**未启用**；仅轮询 + 服务端租约。（`docs/HEROSMS_API.md`）
2. **HeroSMS 各 action 真实响应字段全集**：未用付费 key 实测；适配器兼容 v1/v2 形态，结构不符记 `unknown` 对账。
3. **Cloudflare Email Routing 真实投递**：仅在本地用 fixture MIME 验证；未在生产域名配置 MX/TXT/Catch-all 实测。
4. **真实 Google Voice 邮件样本**：解析规则基于公开格式，未采集真实转发样本（GV §7 要求样本驱动）；解析失败一律拒收/不误存。
5. **Cloudflare 首个 `Authentication-Results` 的真实内容**：按官方文档实现读取与校验，未在真实接收环境验证字段形态。
6. **生产 D1 预检**：`preflight-plugins.mjs` 依赖可访问生产；本次未访问生产，故**未**声称移除任何构建项安全。
7. **部署与回滚演练**：仅本地 `wrangler deploy --dry-run` 验证打包裁剪；未对生产执行部署或回滚。

DONE-PLUGIN
