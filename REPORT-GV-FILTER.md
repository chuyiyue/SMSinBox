# REPORT-GV-FILTER — Google Voice 收件改为"先收下、显示时再过滤"（0.2.21）

基线：origin/main `bea78b0`（0.2.20）。分支：`fix/gv-receive-first-display-filter`。
口径：Roye 2026-12-09 22:01——拦截功能不拦截接收，只在显示层拦截；过滤交给管理员控制，默认全部关闭。

## 一、收件入口逐关卡：改前 vs 改后

入口：`src/plugins/google-voice/email.ts` `handleEmail()`。

| # | 关卡 | 改前（0.2.20） | 改后（本分支） |
|---|------|----------------|----------------|
| 1 | 收件地址不存在/停用 | `setReject`（unknown_address） | 不变（传输层防滥用） |
| 2 | 限流（地址/设备/全局） | `setReject`（rate_limited） | 不变（传输层防滥用） |
| 3 | 超过大小上限 | `setReject`（too_large） | 不变（传输层防滥用） |
| 4 | 来源验证失败 | `auth_unavailable`/`not_cloudflare_mx` → 拒收；`auth_uncertain` → 接受但什么都不存；只有 `compat_accept_unverified` 开了才入库并标记 | **不再拒收**。结论（trusted / unverified / uncertain）作为元数据随消息/隔离记录入库（`gv_source_state`），界面可见；严格模式（`strict_source` + 总开关）才在显示层隐藏未验证的，默认显示 |
| 5 | MIME 结构坏 / 无正文 | `setReject`（malformed / no_body），内容丢弃 | **接受并留痕**：存入 `gv_quarantine`（classification `malformed`/`no_body`，保留解码后的原始邮件头 4KB），已过滤视图可见 |
| 6 | Gmail 转发确认 | 只认英文主题/链接形式；中文确认掉到第 7 步被拒——12-09 21:50 那封的死因 | **多语言识别**（中文「Gmail 转发确认/转发验证」、日、法、西、德、俄、葡）；链接放宽到 `#settings/fwdandpop` 片段形式（仍只认 mail.google.com 域）。照常提取 code/link 密封存 `gv_verifications`，永远直达管理员，任何过滤开关不影响；ingest event 补记一条（state `stored`） |
| 7 | 分类 `irrelevant`（非 Voice 邮件） | `setReject`，内容永久丢失 | **接受并留痕**：全文存 `gv_quarantine`（发件人、主题、正文、分类、来源结论、时间），已过滤视图可读、可放行标记、可删除 |
| 8 | 分类 `unsupported`（MMS/语音留言）/ `unparsed` | 接受但静默丢弃，只记匿名原因 | **接受并留痕**：同上存 `gv_quarantine`（classification `unsupported`/`unparsed`，detail `mms`/`voicemail`/`shape`），不冒充短信 |
| 9 | 关键词不匹配（allowlist） | 接受但静默丢弃，只记匿名原因 | **照常入库**（统一 ingest），标记 `gv_filter_state='hidden'` + `gv_filter_reason='keyword_not_matched'`；默认视图隐藏、已过滤视图可见、可放行 |

关键事实：被拒的邮件不存库。12-09 21:50 的确认邮件按新逻辑会走第 6 步（中文也认）或最坏走第 7 步（进隔离区全文可查），不会再丢。

## 二、显示层过滤（新）

- 过滤谓词：`(m.gv_filter_state IS NULL OR m.gv_filter_state <> 'hidden')`，加在所有消息读取路径：收件箱列表（`listMessages`，含加密搜索分支）、SSE 增量（`listMessagesSince`）、外部 API（`listExtMessages`）、OTP 端点（`listExtOtp` / `getLatestExtOtp`）。`getMessage` 按 id 直取不隐藏（管理员单条查看需要）。
- 通知：入库时若 hidden 则不进 `notify_outbox`（`insertMessage` 跳过队列插入、跳过 `scheduleSmsNotifications`）。
- AI：hidden 消息跳过翻译（`translate:false`）与 AI 验证码识别（`recognize:false`，仅本地 regex）；"AI 翻译/识别不处理被过滤消息"。
- 管理员开关（`gv_filter_settings` 新列，全部默认 0）：
  - `filter_enabled` 总开关——关（默认）时任何规则都不隐藏任何东西；
  - `strict_source` 来源严格模式——开且总开关开时，未验证/不确定来源的短信隐藏（新邮件入库即隐藏；存量未验证短信在开启时一次性补隐藏，`gv_filter_state IS NULL` 才动，已放行的永远保留管理员决定）；
  - 关键词 allowlist 沿用 `mode`——`mode='allowlist'` 且总开关开时未命中隐藏；`mode='all'` 或总开关关时不隐藏。
- 开关改动立即生效：`writeFilterSettings` 落库后调用 `syncFilterDisplayState`，把被关闭规则隐藏的存量行重新显示；严格模式开启时补隐藏存量未验证行。设置存 D1，每次收件/读取实时读，无需重部署。

## 三、已过滤/隔离视图（新）

- `GET /api/plugins/google-voice/filtered`（admin）：返回 `hidden`（被隐藏的真实短信，含解密后正文、来源结论、过滤原因）与 `quarantined`（非短信邮件全文）。
- `POST .../filtered/messages/:id/release`（admin-sensitive）：放行单条隐藏短信（`gv_filter_state='released'`，之后任何规则都不再隐藏它）。
- `DELETE .../filtered/messages/:id`：删除该短信（走核心 `deleteMessages`，校验属主）。
- `POST .../filtered/quarantine/:id/release`、`DELETE .../filtered/quarantine/:id`：隔离邮件的已读标记与删除。
- 前端：GV 设置页新增「已过滤/隔离」卡片（隐藏短信与隔离邮件全文列表、放行/删除按钮）；设置页新增总开关与来源严格开关；移除已无意义的「兼容模式：接受未认证来源」开关（该行为现在是默认且不可关闭）。`compat_accept_unverified` 字段在 API 中保留（接受写入、不再起作用），旧客户端不破坏。

## 四、数据与迁移（不破坏已有数据）

`migrations/0030_google_voice_receive_first.sql`（只加法，不改历史迁移）：
- `messages` 追加可空列 `gv_filter_state`、`gv_filter_reason`、`gv_source_state`——旧短信全为 NULL，按新规则默认全部显示；
- `gv_filter_settings` 追加 `filter_enabled`、`strict_source`（DEFAULT 0，新装与升级都默认不过滤）；
- 新表 `gv_quarantine`（隔离邮件全文；正文按 messages 的加密策略：有 CONTENT_KEY 时 AES-GCM 密封，无则明文）+ 两个索引。
- `gv_verifications` / `gv_ingest_events` / `gv_diagnostic_daily` / 诊断计数 / 已入库短信不受影响；隔离邮件保留 30 天（scheduled 清理），事件仍 7 天。

## 五、测试

`npx tsc --noEmit` 干净。串行全量 `vitest run --maxWorkers 1`：**41 个文件 / 678 个用例全部通过**。

新增/改写覆盖（brief 要求的 ①–⑤ 全有）：
- ① 中文 Gmail 转发确认：`test/google-voice.test.ts`（中/日/法/西/德/俄/葡主题分类、`#settings/fwdandpop` 链接、普通含 Gmail 收件箱链接的 Voice SMS 不误判）+ `test/plugin-framework.integration.test.ts`（中文确认邮件端到端：不进短信库、`/forward-confirmations` 提取 code `458297` 与链接）；
- ② 非 Voice 邮件与 MMS：接受、隔离全文留痕（密封标志）、默认视图为 0、`/filtered` 可见、可放行标记、可删除、事件记 `quarantined`；
- ③ 关键词 allowlist：未命中照常入库隐藏（原因、事件 `stored`/`KEYWORD_NOT_MATCHED`）、默认视图 3/4、放行后 4、smart off 后法语变隐藏、总开关关闭后历史隐藏行全部恢复显示且新未命中直接可见；
- ④ 来源未验证：默认入库并显示（`stored_unverified` 事件、`unverified_stored` 诊断）；严格模式开 → 默认视图 0、`/filtered` 可见原因 `unverified_source`、放行后恢复；新到的未验证直接 hidden；已放行行在规则重算中保留；
- ⑤ 默认全显：新装设置 `mode='all'`、`filter_enabled=false`、`strict_source=false`；未验证短信默认可见；`/filtered` 无隐藏项。
- 另：ingest 假 D1 的 bind 布局更新（新增 3 列）；release 迁移清单与运维文档 `docs/RELEASE_IOS_V2.md` 同步登记 0030。

## 六、未做与取舍（写明原因）

- **关键词 allowlist 开启时不追溯隐藏更早的存量短信**：正文静态加密，无法离线重算命中（需要逐条解密+匹配，与分页/总量语义冲突）。新到达的消息入库即判定；存量消息按"默认显示"处理，符合"过滤绝不丢数据、默认不拦"的口径。
- **放行不补发通知**：通知在入库时决定，hidden 消息不进通知队列；放行是显示层动作，不回溯推送。
- **`compat_accept_unverified` 变为无效字段**：来源验证不再有"拒收"分支，兼容开关失去语义；API 保留字段以免旧客户端 400，UI 移除开关。
- **隔离邮件的"放行"是已读标记**：非短信邮件不进短信收件箱（不冒充短信），放行后仍留在已过滤视图并标记「已放行」。
- **`getMessage`/`getExtMessage` 按 id 直取不隐藏**：管理员单条查看/放行流程需要；列表、搜索、SSE、OTP 均已过滤。

版本：package.json → 0.2.21（`src/version.ts` 读 pkg，自动跟随）。未合 main、未部署、未碰生产 D1。

DONE-GV-FILTER
