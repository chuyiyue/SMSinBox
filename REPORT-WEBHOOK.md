# REPORT-WEBHOOK — Webhook 推送渠道升级 (0.2.17)

分支：`feat/webhook-upgrade`，基线 `origin/main` @ `71773d8`（0.2.16）。
设计文档：`SMSinBox-Webhook.md`（§3–§6 实现，§7 验收）。

## 改动内容

- `src/notify.ts`
  - `WebhookConfig` 新增全部可选字段：`method`（默认 POST）、`headers`、`body_template`、`content_type`（默认 application/json）、`success_rule`（`status` / `json_path` / `equals`）。旧数据只有 `url` 时行为完全不变，无需迁移。
  - 模板变量 `{{title}}`、`{{text}}`、`{{code}}`、`{{timestamp}}`、`{{timestamp_unix}}`、`{{channel_note}}`，大小写敏感；未知变量原样保留，保存时通过 API 响应 `warnings` 提示（前端 toast 展示）。
  - 转义：JSON 请求体模板先 `JSON.parse` 再在解析后的字符串值里替换（重新序列化自动转义），非 JSON 模板回退为逐变量 `JSON.stringify(v).slice(1,-1)`；URL 变量 `encodeURIComponent`；请求头变量去 `\r`/`\n`；`x-www-form-urlencoded` 按表单编码；其余 content_type 原样替换。
  - 发送：按 method 发请求；请求头 = content-type + 自定义 headers（用户显式 content-type 优先）；GET 不带请求体；`body_template` 为空保持 `{"title","text"}`；保留 8 秒超时、`redirect: "manual"`、`isBlockedHost` SSRF 防护、出站队列 `Idempotency-Key` 与重试退避。
  - 成功判定：默认 2xx 且响应 JSON 无 `ok: false`（与旧行为一致）；配置 `success_rule` 时按规则判断。
  - 安全：密钥型请求头（authorization / x-api-key / token / key / secret / cookie，不区分大小写）在列表和详情接口一律 `mask()`；`mergeChannelConfig` 对 headers 按“空串或掩码占位保留已存值、`null` 删除该请求头、未提交的键保留”合并；错误文本先剔除配置的 URL 和全部请求头值再走 `scrub()`；禁止覆盖 host / content-length 等系统请求头；请求头上限 20 个、单值 2 KB、模板 16 KB。
- `src/routes/api.ts`：创建 / PATCH 在 webhook 渠道上附带 `warnings`（未知模板变量提示）。
- `public/notify.js`：webhook 表单 URL 下方新增默认折叠的“高级设置”：请求方法下拉框、自定义请求头多行编辑器（每行 `名称: 值`，行首 `-` 删除，空值/掩码表示不修改）、请求体模板多行框 + 可点击插入的变量 chips、Content-Type、成功判定三件套。编辑已有渠道时密钥以掩码占位显示，留空保存不清掉已存密钥。测试发送沿用 `/api/v1/notifications/:id/test`，走新的模板逻辑。
- `public/i18n.js`：新增 14 个中英 key（zh 句尾无 `。`，en 句尾无 `.`）。
- `test/notify.test.ts`：新增 11 个用例覆盖 §7.6 要求的全部场景。
- 版本号 bump 到 0.2.17（package.json + package-lock.json）。

## §7 验收逐条结果

1. **旧 webhook 渠道行为不变** — 通过。单元测试 `keeps url-only configs on the legacy POST JSON path` 断言 POST + application/json + `{"title","text"}` 请求体、`redirect: "manual"`，以及 `ok:false` / 3xx / 5xx 的失败语义与旧 `postJson` 一致；既有 outbox 集成测试全部通过。
2. **CMCC 风格配置测试发送** — **未实测真实网关**（本线无任何真实令牌，按要求未做任何真实发送，代码/测试/PR 中也没有任何真实令牌）。用 mock fetch 的单元测试覆盖了该配置路径：`applies a configured success rule` 以 `POST https://gateway.example.com/push` + `Authorization: Bearer TEST_TOKEN` + 模板 `{"title":"{{title}}","body":"{{text}}"}` + `success_rule {json_path: "data.status", equals: "ws_written"}`，mock 返回 HTTP 200 `{"code":200,"data":{"status":"ws_written"}}` 时判定成功，请求体/请求头断言正确。真实网关由 Roye 上线后在页面上配自己的令牌点一次测试发送完成。
3. **正文含 `"`、`\`、换行时 JSON 仍合法** — 通过。`keeps JSON bodies valid when the text contains quotes, backslashes and newlines` 对含引号/反斜杠/换行/制表符的正文做 `JSON.parse` 回读断言完全一致。
4. **列表/详情不回显密钥；编辑留空不清密钥** — 通过。`masks secret header names in redactConfig…`、`mergeChannelConfig keeps masked or blank header values…`、`keeps a webhook secret header through an API PATCH…` 覆盖；URL 中的 token 参数沿用 `redactHookUrl` 打码。
5. **推送日志和 Worker 日志不含令牌** — 通过。`never leaks header values or URL tokens in errors and logs` 断言结果、`console.error` 捕获的日志均不含 URL token 和请求头密钥；`push_logs.error` 走同一条 `scrub()` 路径（既有测试覆盖）。
6. **现有测试全过 + 新增测试** — 通过。`npx tsc --noEmit` 干净；`npm test -- --maxWorkers 1` 串行全量 666 个测试 41 个文件全部通过，新增 11 个 webhook 升级用例（默认兼容、自定义方法、自定义请求头、JSON 模板转义、URL 变量编码、请求头注入防护、成功判定、密钥打码与合并保留、表单/纯文本 body、未知变量告警、API 级 warnings 与 PATCH 保密）。固定源列表测试（site-consistency 中 KINDS 形态）与图标测试未受影响，未改 KINDS 数量。

## 未验证项（诚实说明）

- 真实 CMCC 网关的测试发送（§7.2）—— 本线无真实令牌，未做真实发送，由 Roye 上线后自行验证。
- 真实浏览器走查（高级设置折叠区交互、变量 chips 插入、编辑回填）—— 本线未跑浏览器，代码路径已由单元测试覆盖配置与提交的数据形态。

DONE-WEBHOOK
