# REPORT: 插件参数配置界面补齐（GV 按 02 v4 / 临时短信按 03 v3）

任务：在设置页（`/users.html` 功能设置 → 插件小节）为两个内置插件补齐参数配置界面，全部走真实后端接口；GV 部分按 02 v4 调整后端（账户状态模型、分项验证、隔离收件箱、认证链 §10、maxRawBytes 默认 256 KiB、迁移 0028）；HeroSMS 按 03 v3 不变，仅补一个专用 Key 保存接口。版本 0.2.8。

## §1 缺口对照表（文档要求 → 本轮前后端状态 → 本轮后端状态 → 本轮 UI 状态）

### Google Voice（02 v4）

| 文档要求（v4 条款） | 本轮前后端 | 本轮后端 | 本轮 UI |
|---|---|---|---|
| §2 顶部状态条：启用状态/接入账户数/最近成功接收/异常数 | 无 | 新增 `GET /api/plugins/google-voice/summary`（全部由证据推导） | 已做（面板顶部状态条） |
| §2 三页签：接入账户/收件域名/接入诊断 | 无 | 既有接口分散存在 | 已做（三页签） |
| §2 账户列表：名称/GV 号码/收件地址/路由状态/Gmail 验证/最近短信/操作（编辑、复制、测试、暂停、轮换、归档） | 虚拟设备列表仅有名称 | 新增 gv_accounts（POST/PATCH /accounts、rotate、archive；账户=虚拟设备，account id = device id） | 已做 |
| §2 六步向导、保存草稿、返回上一步、关闭后恢复、移动端纵向步骤条 | 无向导 | 草稿=服务端账户（draft）+ 地址 + gv_setup_checks；各步均落库 | 已做（六步向导，刷新/关闭后按证据恢复到对应步骤） |
| §3 域名：多域名独立启停、默认域名、IDNA、禁 URL/路径、禁重复、停用只阻止新分配 | 有域名 CRUD（无模式/默认/zone） | 补 mode（per-address/catch-all）、zone_id、is_default、dns_checked_at；IDNA 规范化；单一默认 | 已做（域名页签：新增/启停/设默认/删除） |
| §4 地址：自动（≥128 bit、≥26 字符 base32）或自定义 local-part 校验、仅一个主地址、撤销永久占用、轮换旧地址并行 | 已有（0024 + address-book） | 保留；新增 rotate（新地址为主、旧地址保持存活直至管理员撤销） | 已做（向导第 2 步 + 账户行操作） |
| §5/§5.2 路由实测：15 分钟随机标记、envelope recipient 匹配、不进收件箱、轮询、超时提示 | 已有 setup sessions（routing/sms_test/negative_test） | 路由探针改为对任意邮件按标记匹配（v4 §5.2 原文语义）；通过后写 route/domain 检查 | 已做（第 3 步：标记 + 5 秒轮询 + 过期提示） |
| §6 GV 邮件通知「我已开启」仅记录用户确认 | 无 | POST /accounts/:id/checks（user_confirmed） | 已做（第 4 步，界面明示与实际接收的区别） |
| §7 Gmail 验证：隔离 verification inbox、仅管理员可见、24h、不进短信列表、显示验证码或经校验的 Google 链接、不自动访问链接、不渲染原始 HTML、验证码/链接禁入日志 | 确认 payload 塞在 setup session 内、无独立收件箱 | 新增 gv_verifications + `GET /verifications`、`POST /verifications/:id/consume`（24h TTL、sealed payload、consume 后写 gmail_forward 检查） | 已做（第 5 步隔离收件箱列表 + 轮询 + 确认按钮；链接只显示为可复制文本） |
| §8 端到端验收：正向（真实短信入库）、反向（普通邮件不得被错误转发，可标通过观察）、直发（普通邮件被拒）、完成条件 | 仅会话机制 | 正向探针走完整入库并写 sms_positive；反向探针（任意邮件命中 negative 标记）写 negative_observation=failed；「通过观察」为用户确认记录 | 已做（第 6 步三项 + 完成条件徽标） |
| §9 状态模型 draft/setting_up/active/paused/archived；分项 domain/route/gmail_forward/sms_positive/negative_observation；不使用单一布尔 | 无（仅派生 setup_status） | gv_accounts.state + gv_setup_checks（UNIQUE(account_id, check_type)）；真实短信自动 draft/setting_up→active | 已做（账户行五维徽标 + 诊断页签） |
| §10 maxRawBytes 默认 256 KiB 可配置 | 常量 512 KiB 且未读配置 | manifest 默认 256 KiB；email handler 按 schema 边界读配置（核心流式读取硬上限仍 512 KiB） | 通用 schema 表单保留（仅默认值变化） |
| §10 认证链：可信接收链证据、不信任意 AR/From、转发可能破坏 SPF、无证据默认隔离不宣称已验证 | 「首个 AR + mx.cloudflare.net + dmarc=pass + header.from ∈ gmail/googlemail」，不通过一律拒绝 | 改为三级判定：verified（CF AR + dmarc pass + 接受域含 google.com/txt.voice.google.com/voice.google.com）/ auth_uncertain（隔离记录 AUTH_UNCERTAIN，不入库）/ 无 CF 证据（拒绝）；从不要求原始 SPF | 已做（诊断页签展示隔离事件：仅原因/时间） |
| §10 分类与隔离：MIME 限制、未知模板隔离、隔离仅存原因/时间/账户/摘要哈希 | 分类已有；无隔离记录 | gv_ingest_events（dedup_key UNIQUE；quarantined/stored/duplicate/rejected）；MMS/未知模板/无法解析均记 PARSE_UNSUPPORTED | 已做（诊断页签最近事件列表） |
| §11 gv_ 表 | gv_email_domains/gv_device_addresses/gv_setup_sessions/gv_diagnostic_daily/gv_address_tombstones/gv_delivery_keys | 迁移 0028 新增 gv_accounts/gv_setup_checks/gv_verifications/gv_ingest_events；既有表加列（mode/zone_id/is_default/dns_checked_at）。表名沿用 v3 既有名（地址表即 gv_addresses 角色），符合 v4「实际字段与现有核心 schema 对齐」 | — |
| §13 API 建议（/api/plugins/google-voice） | 部分 | 与项目既有 device 型路由并存：新增 accounts/rotate/archive/checks/verifications/summary；地址与 setup 沿用 /devices/:deviceId/*（兼容旧客户端） | UI 全部走上述真实路由 |
| §13 MCP | 已有 tools.ts（列表/诊断等） | 未扩展（见未验证清单） | — |
| §14 迁移盘点与兼容 | v3 实现在线 | 0028 为纯增量：既有虚拟设备回填为账户（收过件的→active，否则 setting_up）；不重新生成地址、不改启停；邮件入口路径不变（旧路由兼容）；核心短信 source 三元组不变，历史展示不依赖插件表 | — |
| §5.1 自动化配置（Cloudflare API Token 建路由） | 无 | 本轮不做（可选增强，简报明确） | — |

### 临时短信 HeroSMS（03 v3）

| 文档要求 | 本轮前后端 | 本轮后端 | 本轮 UI |
|---|---|---|---|
| §8 设置：连接 HeroSMS、测试凭证、余额、预算、诊断 | 后端已有 accounts CRUD/balance/key 校验；无独立改 Key 接口 | 新增 `PUT /accounts/:accountId/key`（admin-sensitive、密封存储、不回显；创建与 PATCH 均不接收 Key） | 已做（供应商账号页签：新增/启停/删除/余额/Key 重存） |
| §3/§4 预算：整数 minor 单位，未配置禁止购买 | PATCH /accounts 已支持 budget_limit_minor | 不变 | 已做（按账号预算编辑，明示「未配置禁止购买」） |
| §4 购买：30 秒报价、过期 QUOTE_STALE 强制重确认、明确确认 + 单次授权、request_key 幂等 | 已有 quotes/orders/confirm 两步 | 不变 | 已做（报价倒计时、过期自动失效、确认弹窗展示价格/预算、单击完成两步） |
| §5 订单状态机与操作：取消/完成/对账/刷新 | 已有 cancel/complete/reconcile/refresh | 不变 | 已做（订单页签按状态显示操作；unknown 状态突出对账按钮） |
| §8 号码遮盖、验证码不回显 | 已有（publicOrder 不回明文；详情电话遮盖末四位） | 不变 | 已做（列表 has_phone/has_code，详情仅遮盖号码；验证码只提示去统一收件箱看） |
| §8 目录浏览 | 已有 catalog（prices/countries/services，raw 透传） | 不变 | 已做（目录页签，参数化查询 + 原文展示） |
| 供应商固定 HeroSMS | 已固定（适配器硬编码官方 host） | 不变 | 已做（界面固定显示「HeroSMS（固定）」，无 URL 输入；静态测试断言面板无 url 型输入） |
| §6 页面轮询 | — | — | 已做（订单页签可见时每 5 秒刷新列表，隐藏/断开即停） |

## §2 v4 与 v3 差异点的落实情况

- 六步向导（v3 五步）：落实（第 4 步 GV 邮件通知单列）。
- 账户状态机 + 五维分项验证：落实（gv_accounts.state、gv_setup_checks；用户确认与实际接收为不同 evidence，UI 分开展示，用户不能自行标 passed——服务端拒绝）。
- 域名模式/默认/zone id/DNS 检查时间/最后实测时间：落实。
- 路由实测语义（任意邮件按标记匹配）：落实。
- Gmail 验证隔离收件箱（24h、consume 端点）：落实。
- 端到端验收三项 + 完成条件 + 「通过观察」：落实。
- §10 认证链重审：落实（auth_uncertain 隔离 + 接受域修正；说明见 §1 表；真实样本未取得，保留在未验证清单）。
- maxRawBytes 256 KiB 默认：落实（配置 schema 默认值与 handler 均改）。
- v4 §11 表名：新增 4 张 gv_ 表；地址/域名沿用既有表名（v4 允许与实际 schema 对齐），未做破坏性重命名。
- v4 §14 迁移盘点：见 §4 未做到的事。

## §3 交付物

- 后端：`migrations/0028_google_voice_v4.sql`；GV 新模块 accounts.ts / checks.ts / verification.ts；email.ts / auth.ts / setup.ts / address-book.ts / manifest.ts / routes.ts 调整；SMS routes.ts + accounts.ts 新增 PUT key。
- 前端：`public/plugin-config-panels.js`（注册）、`plugin-panels-shared.js`、`plugin-config-panels-gv.js`、`plugin-config-panels-gv-wizard.js`、`plugin-config-panels-sms.js`；users.js 挂钩；css/pages.css 面板样式；sw.js 预缓存 + 缓存版本 v2；i18n.js 新增 246 个键（zh/en 同步，zh 无句尾「。」，en 无句尾「.」）。
- 通用 schema 表单（maxRawBytes/setupTtlMinutes/pollSeconds）保留不动，仅 maxRawBytes 默认值按 v4 调整。
- 插件页（google-voice.html / sms-activation.html）未删除、未新建任何页面；全部新界面在 /users.html 插件小节内。

## §4 未做到的事 / 未验证清单（如实）

1. **真实样本（v4 §17 阻塞项）**：本轮没有经授权的真实 GV 转发样本。认证链判定（接受域含 google.com / txt.voice.google.com 是否覆盖真实 GV 通知 From）、解析模板（GV_SENDER_RE 等）未做真实样本验证；不声称已验证。
2. **真实端到端验收**：无 Gmail/Cloudflare/GV 实环境，路由实测、验证邮件、正反向测试只在 Miniflare 集成测试中以构造邮件验证（邮箱链路行为已验证，外部链路未验证）。
3. **生产 D1 迁移盘点（v4 §14）**：简报要求的备份 D1 与只读盘点在本执行环境无法进行——本沙箱没有 hwsg 与 Cloudflare API token（它们在服务器端 /root/dev-config）。迁移 0028 为纯增量、带回填，且部署流水线先跑测试再迁移；未在生产做任何读写。
4. **HeroSMS 真实接口**：无 key、无授权金额，未做任何真实购买/付费接口测试（红线遵守）；协议以既有适配器为准。
5. **浏览器实测**：本仓库无浏览器组件测试基建；前端以后端集成测试 + 静态断言（i18n 键双语齐备、面板只调 /api/plugins/ 路径、无 URL 型输入、sw 预缓存一致）+ esbuild 打包解析为准，未做人工浏览器操作录。
6. **自动路由 API（v4 §5.1）**：按简报本轮不做。
7. **GV MCP 工具**：未新增 MCP 工具（既有 tools 保留）；v4 §13 的 MCP 扩展未做。
8. 正向测试短信按 v4 §8 要求走完整入库，会触发该设备既有通知设置（未实现「测试标记默认不触发外部通知」的特殊抑制），已在向导文案中说明测试短信会正常入库。

## §5 验证结果

- `npx tsc --noEmit`：干净。
- `npm test -- --maxWorkers 1`（串行）：**41 个测试文件 / 620 个测试全绿**，四种构建组合（all / none / google-voice / sms-activation）各跑一遍均全绿（none 组合下 29 个插件相关测试按既有设计 skip）。
- `npm run verify:plugins`：ok，裁剪校验通过。
- 提交：见下方 hash；PR：见下方编号；部署与线上复验：见下方结果。

提交 hash：7fd50ff（分支 feat/plugin-config-forms；合并进 main 的 merge commit 61d9581）
PR：#118（gh api …/pulls/118/merge -X PUT -f merge_method=merge 合并成功）
main 新 HEAD：61d9581（Merge pull request #118）
Actions run：47645775953（Deploy，conclusion: success，`gh run watch --exit-status` 通过）
线上复验（curl，https://sms.1791147.xyz）：`/` → 200；`/api/v1/system/info` → 200（匿名仅返回 {ok:true,github_enabled}，version 在会话后才返回）。另验证部署确为本次构建：新资源 `/plugin-config-panels.js`、`/plugin-config-panels-gv.js`、`/plugin-config-panels-sms.js` 均 200，`/sw.js` CACHE 为 `smsinbox-shell-v2`，新路由 `/api/plugins/google-voice/summary` 与 PUT `/api/plugins/sms-activation/accounts/:id/key` 均返回 401 鉴权门（旧构建为 404），说明新 Worker 已在生产
Worker 脚本含 0.2.8 / cron 校验：未执行——本环境无 hwsg 与 Cloudflare API token（见 §4.3）。以上述资源与路由级验证替代；APP_VERSION 与部署来自同一 CI 构建（package.json 已 bump 0.2.8 且 CI 全绿后部署）
workers.dev 404：预期（OXI-10 workers_dev:false）

DONE-PLUGIN-CONFIG
