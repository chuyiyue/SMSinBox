# REPORT-PLUGIN-DETAIL — 02 Google Voice + 03 SMS Activation 规格对齐

分支：`feat/plugin-framework`　基底：`3bde9c4`（框架线 DONE-PLUGIN，见 `REPORT-PLUGIN.md`）
对齐依据：`/tmp/brief-gv-plugin-v3.md`（02）、`/tmp/brief-sms-activation-plugin-v3.md`（03）、`/tmp/brief-plugin-design.md`（01，已实现）。
`04-Unified-Inbox-Upgrade.md` 不存在；02 §15 / 03 §11 的统一收件箱契约按两份文档原文实现，真正缺 04 才能定的内容列入 §5 待定清单。

## 1. 缺口对照表

| 规格要求 | 框架线状态 | 本轮状态 |
|---|---|---|
| 01/02§15/03§11 消息携带 source_type/source_ref/source_external_id，核心按三元组原子幂等 | 缺失（列与索引都没有） | **已补**：0026 迁移 + insertMessage 条件插入 + 部分唯一索引 |
| 02§15/03§11 收件箱默认全来源、用户可取消勾选且不影响接收/通知 | 缺失 | **已补**：`GET/POST /api/v1/inbox/sources`（核心静态目录，裁剪后标签仍在）、`?source=` 过滤、隐藏偏好存 schema_meta；SSE/通知不过滤 |
| 02§15/03§11 外部 API/MCP 透出来源三元组 | 缺失 | **已补**：ext-api `source` 参数 + formatExtMessage/OTP 输出；MCP messageSchema 与结构化输出 |
| 02§8 稳定源 ID + email_delivery_keys 原子去重 | 部分（表存在未用） | **已补**：`gv_delivery_keys` 落痕 + `source_external_id` 唯一索引（ingest 成功后才落痕，DB 失败不伪装重复） |
| 02§4 Google Voice 虚拟设备类型 | 缺失 | **已补**：`POST/GET /api/plugins/google-voice/devices`，platform=`google-voice`，随机不可签发 token_hash |
| 02§3 域名状态（待配置/待测试/已测试/异常/停用）、探针更新 last_probe_at | 部分 | **已补**：GET /domains 派生 status；routing 探针命中更新 last_probe_at。域名级隔离探测地址未做（见 §5） |
| 02§5.2 四维状态模型派生 | 缺失 | **已补**：diagnostics 接口返回 setup_status（routing/forwarding_confirmation/sms_test/negative_test + overall） |
| 02§6 地址/设备/全局限流 | 部分（仅按地址） | **已补**：地址 20/min + 设备 60/min + 全局 300/min |
| 02§6 来源认证（首个 AR、mx.cloudflare.net、dmarc=pass、默认拒绝、无静默开关）、envelope 路由、无关邮件不落库、确认链接不自动访问、512KiB/64KiB/MIME 深度限额 | 已实现 | 保持（测试覆盖） |
| 02§7 解析器样本驱动、失败拒绝记录 | 已实现（诚实声明未验证真实样本） | 保持 |
| 02§10 管理 API / 确认凭证不出列表 MCP SSE | 已实现（/api/plugins/google-voice/ 命名空间） | 保持；新增 devices 路由 |
| 03§2 能力默认 false、协议矩阵、host 白名单 | 部分 | **已补**：`providerCapabilities()`（webhook/幂等/价格上限/多短信均 false），`GET /capabilities` |
| 03§3 金额整数最小单位、禁止浮点 | **缺失（0025 用 REAL）** | **已补**：0025（本分支未发布，原地改为 `*_minor INTEGER`）+ 全链路 minor；`money.ts` 单点转换 |
| 03§3 号码/验证码加密、缺密钥 fail closed | 部分（仅 key 加密） | **已补**：phone_number/sms_code/sms_text 以 CONTENT_KEY 密封存储，读取解密，缺密钥拒绝写入/购买 |
| 03§4 未配置预算默认禁止购买 | **缺失（NULL 曾等于不限）** | **已补**：reserveBudget 要求 `budget_limit_minor IS NOT NULL` 且不超限 |
| 03§4 明确确认/单次授权/request_key 幂等/未知结果对账禁重试 | 已实现 | 保持 |
| 03§4 短期报价、价格变化强制重确认 | 缺失 | **已补**：`sa_quotes`（30 秒 TTL + selection_hash），购买可 pin quote，过期或选择不符 409 `QUOTE_STALE` |
| 03§6 next_poll_at 调度 + (state,next_poll_at) 索引 + 每账户 5 RPS + 429 退避 | 部分（settle_after+租约） | **已补**：0026 加 next_poll_at 与索引；5 RPS/秒窗限速；429/未知退避 30 秒 |
| 03§6 Webhook 仅文档+验签后启用；禁用 Partners API 作买家收件 | 已实现（未启用，轮询为主） | 保持 |
| 03§7 收到短信经核心 ingest 入统一收件箱（虚拟来源、不建实体设备、provider 消息 ID 或 HMAC 指纹、供应商 code 优先） | **缺失** | **已补**：每账户一个 platform=`sms-activation` 虚拟设备；`source_ref=订单 ID`；指纹 HMAC(CONTENT_KEY)；`providerCode` 优先且 code_source=`provider`；重复轮询由唯一索引去重 |
| 03§9 受控 actions（balance/catalog/quote/refresh/cancel/complete/reconcile） | 部分 | **已补**：`GET /accounts/:id/balance`、`GET /catalog`、`POST /quotes`、`POST /orders/:id/refresh|cancel|complete|reconcile` |
| 03§9 MCP 只读余额/目录/订单，验证码需显式权限 | 缺失 | **已补**：`sms_activation_capabilities/balance/catalog/orders/order_get`，code 仅当 `include_code` 且 token 有 `otp:read` |
| 03§5 状态机细化（cancel_requested/refund_pending/manual_review 等） | 部分（简化态） | 部分保留：取消/完成为独立幂等命令；退款以供应商确认为准，未新增 refund_pending（见 §5） |
| 03§8 订单 UI（5 秒轮询、确认弹窗、遮盖号码） | 部分（配置页为 schema 壳） | 部分：列表默认遮盖号码（mask 末四位）、不返回明文 code；完整订单卡片 UI 未展开（见 §5） |
| 两插件共用：全量增量只增不删、新装默认停用、重部署保留启停 | 已实现 | 保持（0026 只增不删） |

## 2. 改动文件清单

- 迁移：`migrations/0026_unified_inbox_sources.sql`（新）；`migrations/0025_sms_activation.sql`（本分支未发布，REAL→`*_minor INTEGER`，注释密封语义）
- 核心：`src/inbox-sources.ts`（新，静态来源目录+隐藏偏好）；`src/types.ts`（CodeSource+`provider`、MessageSource、Record/View 三元组）；`src/db.ts`（MESSAGE_COLUMNS、insertMessage 条件插入与三元组 guard、listMessages/listExtMessages 的 sources 过滤、findMessageBySourceExternalId）；`src/ingest-service.ts`（source/providerCode 入参、三元组重复识别）；`src/routes/sms.ts`、`src/routes/api.ts`（device 来源、`?source=`、`/api/v1/inbox/sources`）；`src/routes/ext-api.ts`；`src/routes/mcp/tools.ts`
- GV：`src/plugins/google-voice/{delivery.ts,virtual-device.ts}`（新）；`email.ts`（三档限流、source 三元组、探针更新 last_probe_at）；`routes.ts`（虚拟设备路由、域名状态、diagnostics 派生状态）；`setup.ts`（deriveSetupStatus）
- SA：`src/plugins/sms-activation/{money.ts,tools.ts}`（新）；`herosms.ts`（capabilities/parseBalance/价格 minor/getPrices 等 action）；`store.ts`（minor 列、next_poll_at、quotes、5RPS 限速）；`purchase.ts`（密封、ingest 入收件箱、命令、限速退避）；`orders.ts`、`accounts.ts`、`routes.ts`、`index.ts`
- 前端：`public/index.html`、`public/inbox.js`（来源开关 chips + 徽标 + 详情行）、`public/i18n.js`（zh/en）、`public/css/pages.css`、`public/{google-voice,sms-activation}.html` + `public/{google-voice,herosms}.svg`（取自 origin/main，#109 vendored）
- 文档：`docs/PLUGINS.md`、`docs/RELEASE_IOS_V2.md`（迁移清单）
- 测试：`test/plugin-framework.integration.test.ts`（+9 用例）、`test/sms-activation.test.ts`（+3 组）、`test/{ingest,content-guard.integration,mcp-route,sse,release.integration}.test.ts`（适配新列/新迁移）

## 3. 测试结果（`npx tsc --noEmit` 全部干净，exit 0）

| 组合 | 串行结果 | 备注 |
|---|---|---|
| `all` | 38 文件 / **584 passed**，EXIT=0 | 基线 571 + 新增 13；定稿后重跑确认 584 |
| `none` | 38 文件 / **584 passed**，EXIT=0 | |
| `google-voice` | 38 文件 / **584 passed**，EXIT=0 | |
| `sms-activation` | 38 文件 / **584 passed**，EXIT=0 | |

日志：`/tmp/plugin-detail-{all,all2,none,google-voice,sms-activation}-serial.log`。跑全量前确认 loop1 无其他串行测试在写日志。

## 4. 安全红线核对

- 来源认证、envelope 路由、无关邮件不落正文/不进 AI/通知/API/MCP、确认链接 Worker 不访问：保持框架线实现，未改动。
- 解析失败一律拒绝并记录原因（unparsed 拒绝路径不变）；无真实转发样本，报告不声称解析规则已验证。
- HeroSMS 只访问买家 `handler_api.php` 白名单；Partners API 未作买家收件；无官方依据的接口（Webhook）未上线；未做真实购买测试。
- 金额全链路整数最小单位；未配置预算禁止购买；超时/5xx/响应丢失一律 `unknown` 对账，禁止自动重买；购买需明确确认令牌；并发 request_key 幂等合并。
- 日志不记录验证码、邮件正文、API Key、含密钥 URL。

## 5. 未验证 / 待定清单（诚实）

1. **真实 Google Voice 转发样本**：解析规则仍基于公开格式，未采集脱敏真实样本（02 §7 门槛未达，解析失败一律拒收兜底）。
2. **Cloudflare 首个 Authentication-Results 真实字段形态**与 **Email Routing 生产投递**：仅本地 fixture 验证，未在真实域名实测。
3. **HeroSMS 各 action 真实响应字段全集**：未用付费 key 实测；金额按 2 位小数假设转换为 minor（`money.ts` 注明假设），币种精度以实际账户为准。
4. **买家 Webhook**：官方文档 JS 渲染，未核实签名/认证机制，未启用；轮询为主。
5. **真实购买**：未执行，任何真实测试须管理员批准单笔金额。
6. **02 §3 域名级隔离探测地址**（独立于设备地址的短期探测邮箱）未实现，当前探针为设备地址上的 routing 会话；域名 status 由证据派生。
7. **03 §5 完整状态机**（refund_pending/manual_review 等中间态）未全部建模，取消/完成为幂等命令，退款以供应商确认为准。
8. **03 §8 完整订单 UI**（5 秒前端轮询、购买确认弹窗、订单卡片倒计时）：API 已齐，前端为通用配置壳 + 列表遮盖，完整卡片 UI 未展开。
9. **04-Unified-Inbox-Upgrade.md 不存在**：凡涉及"04 才能定"的展示细节（如来源筛选的精确交互形态）按 02 §15/03 §11 原文实现，未臆造 04 内容。
10. **生产 D1 预检与部署/回滚演练**：未访问生产，未部署。

DONE-PLUGIN-DETAIL
