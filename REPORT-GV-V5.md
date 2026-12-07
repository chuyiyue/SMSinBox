# Google Voice 插件 v5 实施报告（SMSinBox 0.2.16）

基底 `f2c56bd`（0.2.15），分支 `feat/gv-plugin-v5`。按 Roye 2026-12-07 的《SMSinBox Google Voice 插件精简与智能接收优化方案 v5.0》实现；v5 替代 v4 的交互、接入状态及过滤规范，继承 v3 插件框架与统一收件箱。本次只做到分支 + 推送，**未对生产 D1 执行迁移、未做线上部署**。

## 一、做了什么

### 页面重构（§2）
- `public/plugin-config-panels-gv.js` 全量重写：插件页 GV 区域只剩「收件邮箱」「设置」两个标签页；顶部摘要条显示插件开关状态、地址数量、最近收件时间。
- 收件邮箱区：地址列表（名称、完整邮箱、启停状态、最近接收时间），操作为复制 / 编辑 / 删除 / 查看短信；查看短信跳转统一收件箱 `/?device=<虚拟设备 ID>`（新地址一址一设备，等价于按地址筛选）。
- 新增邮箱弹窗（§2.1）：仅名称（可选）、域名、前缀三字段。默认自动模式，打开即生成 `gv` + 8 位 base32 预览，随机按钮仅自动模式可用；切自定义后直接编辑前缀并实时预览完整地址；**没有「生成」按钮**，保存一次提交。域名只有一个时自动选择；无域名时可在域名区块内联添加。保存成功即启用（插件停用时显示全局停用），并自动展开「如何接入」卡片。
- 编辑/删除/停用（§2.2）：所有地址独立平等。编辑名称不改地址；改前缀/域名保存后立即用新地址、旧地址停收并提示同步外部路由；`address_id` 稳定不变，历史消息保留收件地址快照（写入 `to_number`）。删除一次确认、软删除、保留历史与地址占用；停用可逆。域名删除有绑定地址时返回 409。
- 外部配置指引（§3）：折叠式「如何接入」卡片随时可开——Cloudflare Email Routing（不覆盖已有 MX、建议专用域名）、Routing rules 指向主 Worker（catch-all 可用、未知地址仍拒收）、GV 短信转发、Gmail 转发地址 + 仅匹配 GV 通知的过滤器；明确「无需 Cloudflare API Token、系统不自动增删外部规则」。
- 「转发确认」入口：Gmail 确认邮件只入 `gv_verifications`（复用为确认存储），24 小时短期、`CONTENT_KEY` 加密、仅管理员可见；只展示严格校验过的 `mail.google.com` 转发设置链接，Worker 不访问链接、不渲染 HTML、不加载外链；确认邮件不进短信收件箱、不触发通知/AI。修复了 v4 的一个实际 bug：确认链接校验 `mail_?forward` 只认下划线，Gmail 真实链接 `mail-forward`（连字符）会被丢弃，已改为 `mail[-_]?forward`。

### 接收关键词与智能匹配（§4/§5）
- 设置页关键词标签输入框：Enter/逗号/换行批量添加、删除、整组保存；默认预填「验证码、登录、安全提醒」作可编辑示例（迁移写入，仅在表为空时）。
- 两种模式明确展示：默认「全部短信」（接收所有可识别 GV 短信）；「关键词白名单」为 OR 逻辑、至少一个有效词、空列表拒绝开启（400 `EMPTY_ALLOWLIST`），可清空后切回全部短信。
- `src/plugins/google-voice/filter.ts`（新）：NFKC + 大小写折叠 + 空白归一化（原文照常入库）；拉丁词用边界断言（`code` 不会命中 `postcode`），中日文按词组匹配；限制关键词 100 个、单词 128 字符、正文匹配上限 16 KB；用户输入一律转义，绝不拼进正则。
- 版本化内置概念词典（`DICTIONARY_VERSION = 1`）：验证码 / 登录 / 安全提醒三概念的 en/fr/de/ja/ko/zh/es/ru 扩展；`code`、`password`、`pin`、`key`、`number` 等宽泛词永不自动加入；品牌、订单号、人名不做扩展。
- 保存关键词时同步写入词典扩展（立即生效）；未知词由 Workers AI（`env.AI`，复用 `ai-model.ts` 统一模型）异步生成近义词/翻译：**输入只含关键词本身**，输出为结构化 JSON、每词 ≤20、去重、过滤宽泛词，`ctx.waitUntil` 后台完成、6 秒超时、失败静默回退字面 + 词典，不阻塞启用。设置页可查看扩展词、逐个禁用、按词重新生成。
- 未实现可选高级语义匹配（embedding/受限分类）：文档将其定位为默认关闭的可选项，本次未实现任何 embedding 调用，也未提供假开关；默认不向外部模型发送短信正文（报告如实说明）。

### 无感安全与被动诊断（§6）
- 保留 envelope recipient 精确匹配、启停检查、MIME 大小/深度限制、三级频率限制、HTML 安全提取、不加载附件外链。
- 来源评估沿用 v4 的可信链证据（Cloudflare `mx.cloudflare.net` 第一条 AR + DMARC pass + 可信域），不信任 From/正文声明，不机械要求原始 SPF。证据不足默认拒收或隔离（仅记原因码）。新增管理员兼容策略 `compat_accept_unverified`（默认关）：开启后未认证邮件入库并标记（事件 `stored_unverified`、诊断 `unverified_stored`）。**已知限制**：兼容模式下入库仍会走该虚拟设备的通知渠道——核心通知路径按约定未改动，设置页文案已明确提示。
- 关键词不匹配的已接收邮件静默丢弃：不保存正文/验证码/完整邮件，只记 `KEYWORD_NOT_MATCHED` 原因码。
- 诊断保留原因码、时间、地址 ID、聚合计数，保留期 30 天 → 7 天；定时任务清理确认、诊断、投递键、事件（`scheduled`，插件新增该事件注册）。
- 新接口 `GET /api/plugins/google-voice/diagnostics` 提供每地址可见状态（已启用/已停用/暂无收件/最近过滤）+ 24 小时聚合计数 + 最近事件。

### 数据模型与迁移（§7）
`migrations/0029_google_voice_v5.sql`，**只追加，不 drop 表，不删任何短信**：
- `gv_device_addresses` 追加 `name`、`revision`（乐观并发）、`user_id`；`gv_address_tombstones` 追加 `address_id`（成为 v5 的地址占用记录表）。
- 新表 `gv_filter_settings`（单行全局规则 + revision + rules_version）、`gv_keywords`（normalized 唯一）、`gv_keyword_expansions`（按词可禁用，origin dictionary/ai）。
- `gv_verifications`（0028）复用为转发确认存储；`gv_accounts`/`gv_setup_checks`/`gv_setup_sessions` 不再参与业务，仅清理过期数据（迁移删除已过期挑战会话与过期确认）。
- 回填：`user_id` 取自设备；地址名复制旧账户名；**paused 账户的地址保持停用**（不静默重新启用）；active/draft/setting_up 地址保持原状（未完成旧向导的有效地址迁移为可用配置）；默认设置行 + 三个示例关键词（仅表为空时写入，幂等）。
- 幂等性：全部回填为 `UPDATE ... WHERE` / `INSERT OR IGNORE` / `WHERE NOT EXISTS`；集成测试对数据语句重跑两次验证幂等。可回滚性：纯加列 + 新表，回滚 = 忽略新列/新表（业务回读默认值）。
- **本次只提交迁移文件，不对生产库执行**；`docs/RELEASE_IOS_V2.md` 迁移清单已更新并注明先备份 D1。

### API、MCP 与核心集成（§8）
- 新管理接口（全部沿用核心 admin / admin-sensitive 会话与 CSRF 机制）：`GET/POST /addresses`、`PATCH/DELETE /addresses/:id`、域名 CRUD、`GET/PUT /settings`、`POST /filter/preview`、`GET /diagnostics`、`GET /forward-confirmations`、`DELETE /forward-confirmations/:id`、`DELETE /keywords/:id/expansions?term=`、`POST /keywords/:id/expand`、`GET /summary`。
- 并发：地址 PATCH/DELETE 与设置 PUT 全部带 revision，冲突返回 409（`REVISION_CONFLICT`）；地址占用冲突 409（`ADDRESS_TAKEN`）。
- email handler 按 §5.3 顺序执行：核心开关门控 → 地址匹配 → 频率/大小限制 → 来源评估（含兼容策略）→ 有界 MIME 解析 → Gmail 确认分流 → 短信解析分类 → 关键词规则 → 统一 ingest。入库使用来源三元组 `google-voice` + **稳定 address_id 作 source_ref** + 投递键（传输 Message-ID 优先，缺失时用稳定邮件标识 + 内容摘要组合）作 source_external_id，核心唯一索引原子去重；入库成功才由核心发 SSE/AI/通知。
- MCP：`google_voice_list_addresses`（语义更新为全局列表 + 令牌设备范围过滤）、新增 `google_voice_create_address` / `google_voice_update_address` / `google_voice_delete_address`（destructive 标注）/ `google_voice_filter_settings` / `google_voice_set_filter` / `google_voice_diagnostics`，共 7 个；读 `devices:read`、写 `devices:create`，确认载荷与原始邮件不暴露。
- 生命周期（§9）：构建矩阵不变（all/none/逗号列表）；未构建不引入 GV 模块；运行时停用立即拒收新邮件（集成测试覆盖）、历史可查、重新启用无验证。

## 二、删了什么（旧验证逻辑引用清理清单）

后端模块（git rm）：
- `accounts.ts`：draft→setting_up→active⇄paused→archived 状态机、`rotateAccountAddress` 轮换、`archiveAccount`、账户号校验。
- `checks.ts`：`gv_setup_checks` 五维检查（domain/route/gmail_forward/sms_positive/negative_observation）、`recordCheck`/`parseUserConfirmation` 证据分级。
- `setup.ts`：`gv_setup_sessions` 挑战码会话（routing/sms_test/negative_test 探测）、`deriveSetupStatus` 四维状态派生、`isGoogleConfirmationLink`（移入 confirmations.ts 并修复连字符 bug）。
- `verification.ts`：v4 验证收件箱（account 维度、consume 流程）→ 由 `confirmations.ts`（address 维度短期确认）替代。

`routes.ts` 移除的旧端点（全部改为 410 `GV_V4_REMOVED` 短期兼容响应，禁止旧接口再强制验证）：`GET/POST /accounts`、`PATCH /accounts/:id`、`POST /accounts/:id/rotate|archive`、`GET/POST /accounts/:id/checks`、`GET /verifications`、`POST /verifications/:id/consume`、`GET/POST /devices`、`GET/POST /devices/:id/addresses`、`PATCH/DELETE /devices/:id/addresses/:id`、`POST /devices/:id/setup`、`GET /devices/:id/setup/:sessionId`、`GET /devices/:id/diagnostics`。

`email.ts` 移除：三种探测匹配、探测记账、`recordCheck`、`promoteOnFirstSms`、账户状态门控、`last_probe_at` 域名探测。
`address-book.ts` 移除：`is_primary`/`setPrimaryAddress` 主邮箱机制、域名 `zone_id`/`mode`/`dns_checked_at`/`last_probe_at` 及「待配置/待测试/已测试/异常」状态派生（域名只保留启停与绑定数）。
`manifest.ts` 移除 `setupTtlMinutes` 配置项；插件版本 1.0.0 → 2.0.0。

前端：
- `public/plugin-config-panels-gv-wizard.js`（605 行六步向导）整体删除。
- `plugin-config-panels-gv.js` 重写：账户卡片/检查徽章/轮换/测试路由/并行旧地址（别名）入口全部消失。
- `public/sw.js`：预缓存列表移除向导文件，缓存版本 `smsinbox-shell-v3` → `v4`。
- `public/i18n.js`：删除全部 288 条旧 `gv.*` 键（含 `gv.wizard.*`、`gv.check.*`、`gv.state.*`、`gv.rotate.*` 等），新增 81 对 v5 键（zh/en 成对，句尾不带句号）；`gv.domains.enabled/disabled` 因 sms-activation 面板复用而保留。
- 相应更新 `test/site-consistency.test.ts`（面板文件列表、动态键族、键数量阈值）、`test/pwa.test.ts`（缓存版本断言）、`docs/PLUGINS.md`（插件说明改为 v5 模型）。

## 三、测试与构建矩阵

`npx tsc --noEmit` 干净。串行全量 `npm test -- --maxWorkers 1`：**41 个文件 652 个测试全部通过**（含 `test/google-voice.test.ts` 32 个单测、`test/plugin-framework.integration.test.ts` 47 个集成测试，其中 22 个为本次新写/重写的 v5 用例）。Miniflare + 真实迁移文件的集成测试覆盖验收矩阵：一次保存立即可用、自动地址形态与预览采纳、冲突/revision 409、改址后旧地址停收且占用不再分配、软删除保历史、空域名/未知地址拒收、Gmail 确认隔离与删除、全部短信模式、白名单英文 OTP/法语/日语词典命中、智能匹配开关、空名单与过期 revision 拒绝、规则预览、伪造 From + 命中关键词不绕过来源检查、兼容策略标记入库、重复投递单条短信单次入队、插件停用停收保历史、旧接口 410、0029 迁移回填（paused 不启用、名称复制、幂等重跑）。

四个构建组合均 `npm run build:plugins` + `tsc --noEmit` 通过，并跑了针对性测试：
- `all`（默认）：全量 652 通过
- `none`：plugin-build + plugin-framework + plugin-core 共 68 通过（GV 用例按设计跳过，含「未构建时邮件安全拒绝」）
- `google-voice`：58 通过
- `sms-activation`：58 通过（GV 用例按设计跳过）

`plugin-build.json` 已重新生成（coreVersion 0.2.16，google-voice 2.0.0）。`package.json` 0.2.15 → **0.2.16**。

## 四、未验证事项（如实）

以下从未有真实样本，本次也未验证，不做任何已验证声明：
- 真实 Google Voice 转发邮件样本：解析/分类规则基于公开通知格式与 v4 既有规则，未用真实转发邮件核对
- Cloudflare Email Routing 真实投递：本地 Miniflare 只能模拟 `Authentication-Results`，真实接收链的认证证据形态未实测
- 真实 Gmail 转发确认流程：确认邮件分流感与展示逻辑用构造邮件测试，未走 Gmail 真实确认
- Workers AI 关键词扩展的实际调用：本地无 AI binding，扩展路径以「未配置 → 静默回退字面 + 词典」验证；AI 输出消毒为代码级保证，未用真实模型输出验证
- 前端 UI 未在真实浏览器走查（无浏览器环境）：面板为纯 DOM 构建且通过静态一致性测试，但弹窗交互、标签输入、指引卡片展开等仅代码级实现
- §5.1 Cloudflare-API 自动路由：核实确认仓库中不存在（无任何 `api.cloudflare.com`/zone 引用），按约定本次不新写

已知设计取舍：兼容模式（接受未认证来源）下入库消息仍按该地址虚拟设备的通知渠道推送——核心通知路径按「不改核心通知」的约束未动，设置页文案已明示该风险。

DONE-GV-V5
