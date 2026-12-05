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
- `public/plugins/generated/modules.json` / `menu.js`：前端菜单、路由与翻译依据同一清单。
- `plugin-build.json`：`schemaVersion`、`coreVersion`、`selectedIds`、各插件版本、`buildId`。**不含任何密钥。**
- 连续构建会清理上次生成文件，避免残留。`npm run verify:plugins` 检查未选中插件代码未进入产物。

## GitHub Actions

`PLUGIN` Secret 或 Variable 映射到构建进程的小写 `plugin`，优先级：显式构建进程变量 > Secret > Variable > 默认 `all`。仓库空值按未设置处理。部署流水线使用同一清单，不会在部署阶段重新解释选择值。

## 运行时状态

区分 `compiled`（编译包含）/ `enabled`（管理员意图）/ `visible`（导航显示）/ `ready`（配置健康）/ `draining`（存量收尾）。

- 新安装插件**默认停用**；首次启用前展示配置向导。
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

## 两个业务插件

### Google Voice

专属随机/自定义邮箱、多域名、Catch-all、Gmail 定向转发验证、正反向测试、来源认证、无关邮件拒绝。全部运行于主 Worker 的 `email` handler，无独立 Worker/RPC/独立 D1。邮件通过统一 ingest 写入核心短信。

- 路由按 **envelope recipient** 精确匹配地址，不使用可伪造的 To/Cc 头。
- 来源认证读取 raw 中**第一个** `Authentication-Results`，要求 `authserv-id` 为 `mx.cloudflare.net` 且 `dmarc=pass` 命中可信转发域；Gmail 转发证明的是**转发者**，不是原始 Voice 发件人。
- 验证邮件与短信分离，确认链接**不会**被 Worker 自动访问。
- 撤销地址保留墓碑，永不重新分配。

### 临时短信

HeroSMS 作为插件内供应商适配器，使用同一 Worker 的 fetch、Cron、D1；页面打开时查询，后台每分钟补偿，服务器端共享租约。

- 凭证用 `CONTENT_KEY` 加密；未配置密钥时**拒绝**保存/购买。
- 预算在调用供应商**之前**预留；购买需**明确确认**（每单确认令牌）。
- 未知结果记为 `unknown` 并通过 `getActiveActivations` 对账，**禁止盲目重试**。
- 供应商 URL 固定白名单；供应商 API 与购买者 API 严格分离（本适配器只访问买家 `handler_api.php`）。

**未验证项**（见 `REPORT-PLUGIN.md`）：买家侧入站 Webhook 未在官方文档中核实到签名/认证机制，因此**未启用**；仅使用轮询 + 服务端租约。
