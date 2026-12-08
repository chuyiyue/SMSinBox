# 插件框架 v3

本仓库的插件与主程序**共同构建、共同部署**。没有运行时挂载、远程 Worker 插件、RPC 握手、在线安装市场或动态代码执行。核心收件箱、实体设备、通知、认证、现有 API/MCP **不是**插件，不可裁剪。

设计规范：`01-Plugin-Framework-v3.md`（构建时选择、运行时管理）。首批插件：

- `google-voice`（邮件收件）
- `sms-activation`（临时短信，HeroSMS 供应商适配器）

## 构建时选择

唯一公开变量是小写 `plugin`：

| 输入 | 结果 |
|---|---|
| 未设置 / 空 / 纯空白 / `all` | 全部稳定插件 |
| `none` | 纯核心（零插件） |
| `google-voice` | 邮件收件 |
| `sms-activation` | 临时短信 |
| `google-voice,sms-activation` | 两者 |

- 首尾空白去除，重复 ID 去重，输出按目录顺序稳定排序。
- 未知 ID、空列表项、`all`/`none` 与其他项混用 → **构建失败**，不会静默回退为 `all`。

```bash
plugin=none npm run build          # 本地 Linux/macOS
$env:plugin='google-voice'; npm run build   # PowerShell
plugin=all npm run build
```

`npm run build` 先运行 `scripts/build-plugins.mjs` 生成只含选中插件静态 import 的注册表，再 `wrangler deploy`。

### 构建产物

- `src/plugins/generated/registry.ts`：仅静态 import 选中的插件。
- `public/plugins/generated/modules.json` / `menu.js`：前端路由与翻译依据同一清单；编译出的插件独立页仍可路由，插件管理统一在侧边栏「功能」分组的插件页（`/plugins.html`）。
- `plugin-build.json`：`schemaVersion`、`coreVersion`、`selectedIds`、各插件版本、`buildId`。**不含任何密钥。**
- 连续构建会清理上次生成文件，避免残留。`npm run verify:plugins` 检查未选中插件代码未进入产物。

## GitHub Actions

`PLUGIN` Secret 或 Variable 映射到构建进程的小写 `plugin`，优先级：显式构建进程变量 > Secret > Variable > 默认 `all`。仓库空值按未设置处理。部署流水线使用同一清单，不会在部署阶段重新解释选择值。

## 运行时状态

区分 `compiled`（编译包含）/ `enabled`（管理员意图）/ `visible`（导航显示）/ `ready`（配置健康）/ `draining`（存量收尾）。

- 新安装插件**默认停用**；启用后直接进入配置面板，无强制向导或验证门槛
- `plugin_settings(plugin_id PRIMARY KEY, enabled, visible, config_version, updated_at)`；配置更新使用版本条件写入。
- 状态缺失默认停用，数据库故障拒绝新业务。重新部署**不覆盖**管理员选择。
- 未构建插件在管理页只读显示“未包含，需重新部署”，不提供安装按钮。
- 隐藏菜单只影响导航，不改变授权；停用由后端执行。

## 路由与 MCP

- 插件路由固定命名空间 `/api/plugins/{id}/...`。
- 未构建 → 404（`PLUGIN_NOT_BUILT`）；停用/未就绪 → 409（`PLUGIN_DISABLED`）；无权 → 403（`PLUGIN_FORBIDDEN`）。
- 管理端点 `GET /api/plugins`、`POST /api/plugins/:id/enable|visible|config` 始终存在。
- MCP `tools/list` 只暴露当前允许的工具；`tools/call` 再次校验状态与 Token 权限（防缓存绕过）。插件不能覆盖核心工具名。
- Cron 仅调度已包含且启用的插件，每项任务隔离异常、限时、限量，使用 D1 条件租约防并发重复。

## 迁移

优先保留全量增量 schema 迁移（即使插件未构建也可存在空表），避免 D1 迁移历史分叉。**只增不删，禁止自动 DROP TABLE。**

- `0023_plugin_framework.sql` — `plugin_settings` / `plugin_config` / 租约 / 审计
- `0024_google_voice.sql` — 域名、地址墓碑、验证会话、诊断、投递键
- `0025_sms_activation.sql` — 供应商账号、订单、事件

## 移除构建项（预检）

移除构建项比运行时停用更彻底：对应代码无法收尾。部署前运行：

```bash
node scripts/preflight-plugins.mjs   # 需要可访问生产 D1 时才有效
```

预检活跃临时订单、未知购买结果、待结算任务；有则阻止移除该插件。无法访问生产状态时**不得声称安全**，需管理员完成预检。对邮件插件需确认 Gmail 已停止转发或接受拒收风险。

## 统一收件箱来源契约（v3 detail）

迁移 `0026_unified_inbox_sources.sql` 给 `messages` 增加 `source_type` / `source_ref` / `source_external_id`（历史行默认 `source_type='device'`），并建部分唯一索引 `(source_type, source_ref, source_external_id)` —— 插件重复投递同一条外部消息时由该索引原子去重，不再重复通知。

- 设备 ingest 固定 `source_type=device`；Google Voice 写入 `source_type=google-voice`、`source_ref=虚拟设备 ID`、`source_external_id=投递键摘要`（`gv_delivery_keys` 留痕）；临时短信写入 `source_type=sms-activation`、`source_ref=订单 ID`、`source_external_id=供应商消息 ID 或加密指纹`。
- `GET /api/v1/inbox/sources` 返回统一来源目录（含 `status`：available/disabled/not-built/historical 与每来源历史计数；无历史且不可用的来源不列出，有历史的停用/未构建来源保留标签并标注状态），同时返回该用户的来源偏好；`POST` 保留旧版 `hidden[]` 写法（内部映射为新偏好），`GET/PATCH /api/v1/me/preferences` 的 `inbox_sources` 是 04 版偏好 `{mode:'all'|'custom', sourceIds}`（custom+[] 表示不展示任何消息；格式合法的未知 ID 保留不静默回退）。
- 来源过滤契约（04 §7）：`GET /api/v1/messages` 支持 `sourceMode=all|custom` 加重复 `source=` 参数；旧客户端不传参数等价于全部来源，`?source=a,b` 逗号写法继续可用；`custom` 不带 `source` 返回空结果，`all` 携带 `source` 或非法 `sourceMode` 返回 400；格式非法来源 ID 返回 400，格式合法但未知的来源返回空匹配。来源之间 OR，与设备/号码/关键词/时间条件 AND；全部 SQL 绑定参数。隐藏来源**不影响**接收、通知与资金结算。
- 外部 API（`/api/ext/v1/messages` 的 `sourceMode`/`source` 参数）与 MCP `list_messages`/`search_messages`/`search_otp` 的可选 `sources` 数组参数（省略=旧行为，空数组=空结果）同样支持来源过滤；来源筛选不是授权机制，权限与设备范围校验不变。验证码 `code_source` 新增 `provider`（供应商明确给出的值，AI 不覆盖）。
- 来源目录由核心定义 `device`/`unknown`，插件通过 manifest（`src/plugins/catalog.ts` 的 `sources` 字段）注册自身来源；插件不得覆盖核心 ID，图标仅允许核心白名单（`src/inbox-sources.ts`），白名单外的图标按纯文本渲染。

## 两个业务插件

### Google Voice

专属随机/自定义邮箱、多域名、Catch-all、全局接收关键词规则、来源认证、无关邮件拒绝（v5：无向导、无挑战码、无主邮箱、无验证状态机）。全部运行于主 Worker 的 `email` handler，无独立 Worker/RPC/独立 D1。邮件通过统一 ingest 写入核心短信。

- 路由按 **envelope recipient** 精确匹配地址，不使用可伪造的 To/Cc 头；地址保存即启用，外部路由只是指引不是门槛。
- 来源认证读取 raw 中**第一个** `Authentication-Results`，要求 `authserv-id` 为 `mx.cloudflare.net` 且 `dmarc=pass` 命中可信转发域；Gmail 转发证明的是**转发者**，不是原始 Voice 发件人。证据不足默认拒收/隔离，只有管理员显式开启兼容策略才入库并标记未认证。
- 接收模式默认全部短信；关键词白名单开启后正文命中任一关键词或其词典/AI 扩展才入库（OR 逻辑，空列表拒绝启用）。
- Gmail 转发确认邮件与短信分离，短期加密保存，确认链接**不会**被 Worker 自动访问或渲染。
- 删除/改址保留占用记录（墓碑），旧地址立即停收且永不重新分配；软删除保留历史短信。
- 虚拟来源设备（`platform=google-voice`，无心跳、无可签发凭证）是适配层细节：新地址一址一设备，不作为管理对象暴露；诊断只保留原因码与聚合计数（7 天）。
- 邮件限流分三档：按地址 20/分钟、按设备 60/分钟、全局 300/分钟。

### 临时短信

HeroSMS 作为插件内供应商适配器，使用同一 Worker 的 fetch、Cron、D1；页面打开时查询，后台每分钟补偿，服务器端共享租约。

- 凭证用 `CONTENT_KEY` 加密；未配置密钥时**拒绝**保存/购买。
- 预算在调用供应商**之前**预留；购买需**明确确认**（每单确认令牌）。
- 未知结果记为 `unknown` 并通过 `getActiveActivations` 对账，**禁止盲目重试**。
- 供应商 URL 固定白名单；供应商 API 与购买者 API 严格分离（本适配器只访问买家 `handler_api.php`）。
- **金额一律整数最小单位**（`*_minor`），禁止浮点金额；`0025` 起 `sa_accounts`/`sa_orders` 全部使用 INTEGER 列。**未配置预算（NULL）默认禁止购买**，不再是"不限"。
- 号码与验证码以 `CONTENT_KEY` 密封存储，缺密钥 fail closed。
- 受控路由：`GET /capabilities`（未验证能力一律 false）、`GET /accounts/:id/balance`、`GET /catalog`、`POST /quotes`（30 秒有效，购买可 pin，过期或选择变化 409）、`POST /orders/:id/refresh|cancel|complete|reconcile`；MCP 提供只读余额/目录/订单工具，验证码需显式 `otp:read`。
- 轮询为 `next_poll_at` 调度 + 每账户 5 RPS 保守限速（低于已知 50 RPS 上限），429 退避 30 秒；收到短信经核心统一 ingest 入收件箱（见上）。

**未验证项**（见 `REPORT-PLUGIN.md`）：买家侧入站 Webhook 未在官方文档中核实到签名/认证机制，因此**未启用**；仅使用轮询 + 服务端租约。
