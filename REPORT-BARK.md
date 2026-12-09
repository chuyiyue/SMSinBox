# SMSinBox Bark 推送渠道升级报告 — 可选自定义请求头 (0.2.18)

- 分支：`feat/bark-headers`（基于 `origin/main` `71773d8`，0.2.16）
- PR：**https://github.com/chuyiyue/SMSinBox/pull/130**（`gh pr create --base main`，未合 main、未部署，等 Roye 确认）
- 设计文档：`~/workspace/user/files/SMSinBox-Bark.md`（§3–§4 已逐条实现，§5 逐条验收见下）
- 版本：main 为 0.2.16 → bump 到 **0.2.17**（package.json + package-lock.json；package-lock 此前停留在 0.2.15，一并补齐）

## 改动概览

| 文件 | 改动 |
|---|---|
| `src/notify.ts` | `BarkConfig` 新增可选 `headers`；请求头校验（`parseBarkHeaders`）；`deliverOne` bark 分支带自定义头并把 `device_key`/请求头值从错误信息中脱敏；`postJson()` 新增可选 `extraHeaders` 参数（其他渠道不传、行为不变）；`redactConfig()` bark 分支打码敏感请求头；`mergeChannelConfig()` bark 逐头合并 |
| `public/notify.js` | Bark 表单下新增默认折叠的"高级设置"（多行 `名称: 值` 编辑器 + 说明）；编辑回填已打码的请求头；`readForm` 解析文本框（行首 `-` 删除） |
| `public/i18n.js` | 新增 `notify.barkAdvanced` / `notify.barkHeaders` / `notify.barkHeadersHint` / `notify.barkHeadersInvalid` 中英文文案 |
| `test/notify.test.ts` | 新增 `describe("bark custom headers")` 六个测试（约 200 行） |

### 配置模型（§3.1）

`BarkConfig` 新增 `headers?: Record<string, string>`，仍存于 `notify_channels.config` JSON，无需数据库迁移。旧渠道没有 `headers`，解析、发送、打码行为与升级前完全一致（有测试钉住）。

### 发送逻辑（§3.2）

请求地址仍为 `{server}/push`，请求体仍为 `{device_key, title, body, group: "SMSinBox"}`。请求头 = `content-type: application/json` + 用户 `headers`（用户设置的 `content-type` 以用户为准）。8 秒超时、`redirect: "manual"`、SSRF 防护、出站队列重试全部保留（出站重试同样走 `deliverOne`，自动带自定义头）。`postJson()` 只加了可选尾参 `extraHeaders`，Telegram/企业微信/飞书/钉钉等调用点未动。

### 请求头校验（§3.3）

名称必须是合法 HTTP token（`HEADER_NAME_RE`），禁止 `host`、`content-length`、`connection`、`transfer-encoding`、`upgrade`、`keep-alive`、`te`、`trailer`、`expect` 及 `proxy-*`；值含 `\r`/`\n` 直接拒绝（请求头注入）；最多 10 个，名称 ≤128 字符，值 ≤2 KB；空值拒绝。

### 安全（§3.4）

- 打码：`redactConfig()` 对名称匹配 `authorization|x-api-key|token|key|secret|cookie`（不区分大小写，`isSecretHeaderName()`）的值调用 `mask()`，与 webhook 线同名同语义。
- 编辑不丢密钥：逐头合并——留空或提交打码占位（`****尾4位`）保留原值；提交 `null` 删除该头；提交里完全没有 `headers` 键时整组保留（比照空密钥字段保留的规则）。
- 日志脱敏：发送失败的错误信息先逐字面量删除 `device_key` 和全部请求头值，再走共用 `scrub()`；`push_logs.error` 与 Worker 日志只能拿到脱敏后的文本。
- 代码中没有任何写死的服务地址或令牌；未新增渠道类型，未改 Bark 名称，Bark 官方服务器默认行为不变。

### 前端（§4）

Bark 表单（Device key + 服务器）下方新增默认折叠的"高级设置"：多行请求头编辑器（每行 `名称: 值`，行首 `- 名称` 删除该头，`#` 开头为注释行）+ 一句说明（用于需要额外认证头的 Bark 兼容服务）。中英文文案均已补齐（zh 句尾无 `。`，en 句尾无 `.`）。"测试发送"走同一 `deliverOne` 路径，自动带自定义头。

## 与 Webhook 升级线的协调

开工时查看了 `feat/webhook-upgrade` 工作树（改动尚未提交到分支，仍在工作区中，+886 行）。它的请求头辅助件已成型，本线按它的命名和语义对齐：

- 共用同源常量与函数名：`FORBIDDEN_HEADER_NAMES`、`HEADER_NAME_RE`、`SECRET_HEADER_RE`、`isSecretHeaderName()`、逐头合并规则（空/打码保留、null 删除、大小写不敏感替换）。
- 本线把逐头合并抽成了 `mergeHeaderEdits()` 共享函数，并把 `redactConfig()` 返回类型放宽为 `Record<string, unknown>`（webhook 线已做同样放宽）——webhook 分支合入后可直接改调 `mergeHeaderEdits()`，删掉它内联的那份。
- 前端 `parseHeadersText()` 与 webhook 线同名同语义（本线的错误文案键为 `notify.barkHeadersInvalid`，webhook 线为 `notify.webhookHeadersInvalid`，合并时可统一）。

**预期冲突区域**（webhook 在先合并时）：`src/notify.ts` 的常量区（本线在 MEOWPUSH 常量后插入的 header 常量与它的 `MAX_WEBHOOK_*` 区相邻）、`redactConfig()` bark/webhook 分支、`mergeChannelConfig()`、`public/notify.js` 的 `fillEditForm()`/`readForm()`/`parseHeadersText()`、`public/i18n.js` 的 notify 键区、`test/notify.test.ts`。`postJson()` 本线只加可选尾参，webhook 线未改它，无冲突。

**语义差异一处**（合并时需统一）：请求头值含换行时，本线按文档 §3.3/§5.6 直接**拒绝**（校验错误），webhook 线目前是**静默剥离** CR/LF。本线以自己的文档为准。

## 验收结果（文档 §5 逐条）

1. **旧 Bark 渠道行为不变** — 通过。单元测试钉住：无 `headers` 的配置解析结果与旧形态完全一致（`toEqual`），发出的请求 URL、请求头（仅 `content-type`）、请求体逐字段与升级前相同。
2. **CMCC 网关测试发送返回 200 且 `data.status` 为 `ws_written`** — **未验证（无法实测）**。本线没有任何真实令牌，未做任何真实发送。已用 mock fetch 单元测试覆盖同一条配置路径：服务器填根路径、`Authorization: Bearer <占位符>`、Device key 合法，发送请求带上网关所需请求头且 URL/请求体形态正确。真实网关测试发送由 Roye 上线后在页面上配好自己的令牌点一次"测试发送"完成。
3. **列表/详情不返回明文密钥，编辑留空不清掉** — 通过（单元测试层面）。`redactConfig()` 打码测试：`Authorization`/`x-api-key` 值打码、非敏感头（如 `x-tag`）原样返回、`device_key` 打码；列表/详情接口共用同一条 `redactConfig` 路径。编辑合并测试：留空、提交打码占位、完全不提交 `headers` 均保留原值，`null` 删除。
4. **推送日志和 Worker 日志中没有令牌** — 通过（单元测试层面）。mock fetch 抛出引用令牌与 device key 的错误后，`NotifyResult.error` 与日志文本中两者均被替换为 `***`。
5. **其他渠道发送行为不受影响** — 通过。`postJson()` 改动为纯增量可选参数；全量测试中 Telegram、企业微信、飞书、钉钉、NotifyX、MeowPush、邮件、Webhook 的既有断言全部通过。
6. **现有测试全部通过 + 新增测试** — 通过。`npx tsc --noEmit` 干净；`npm test -- --maxWorkers 1` 全量 **41 个文件 / 658 个测试全部通过**（其中本线新增 6 个测试：旧配置兼容、自定义头随请求发出与 content-type 覆盖、非法名称/换行/超限拒绝、打码、编辑合并保留、错误脱敏）。固定源列表与图标相关测试（site-consistency 等）不受影响，全部通过。

## 诚实声明（未验证项）

- **真实 CMCC 网关测试发送**：未做，见 §5 第 2 条。上线后需要 Roye 在通知渠道页配置自己的令牌点一次"测试发送"验证 `data.status === "ws_written"` 和手机收到推送。
- **真实浏览器走查**：未做。前端改动经过 `node --check` 语法检查、i18n 键一致性测试与全量测试，但折叠区块、编辑回填、行首 `-` 删除等交互未在真实浏览器中人工走过一遍。
- 生产 D1 未触碰，未做任何线上部署（按交付约束，合 main 前由 Roye 确认）。

## 交付状态

- 已提交 PR（见下），未合 main、未部署、未强推。
- 未新增渠道类型、未改项目/Worker/渠道名字、未新增定时任务、未把任何令牌提交到仓库（测试中只有 `test-token-placeholder` 一类占位符）。


## 合并前 rebase（2026-12-09）

- Webhook 线 PR #129 先合入 main（aa2ae31，0.2.17）；本分支 rebase 到最新 main，解决三处冲突：`src/notify.ts`（请求头常量去重、逐头合并改为 bark/webhook 共用 `mergeHeaderEdits`）、`public/notify.js`（保留 `webhookAdvanced` 与 `barkAdvanced` 两份高级设置，`parseHeadersText` 共用一份、按渠道传错误文案键）、`test/notify.test.ts`（两类配置 import 并存）。
- 版本号 bump 到 **0.2.18**（package.json + package-lock.json）。
- rebase 后重跑 `npx tsc --noEmit` 与串行全量 `npm test -- --maxWorkers 1`，结果见复验记录。

DONE-BARK
