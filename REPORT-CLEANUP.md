# SMSinBox 深度 Code Review 与代码简化重构报告（0.2.20）

- 触发点：2026-12-09 连续合入三个版本分支（Webhook 0.2.17、Bark 0.2.18、通知页绿条 0.2.19）后的例行铲屎。
- 范围：整个项目代码（线上无未提交代码、无在途分支）。
- 基线：origin/main @ 64189a8（0.2.19），工作树 `/data/workspace/SMSinBox-cleanup`，分支 `chore/deep-cleanup`。
- 底线执行情况：零回归（672/672 测试全过、tsc 零错误）；未改任何 API 契约、路由、表名、配置键、渠道/插件名；未新增依赖；未碰生产。

## ① 扫描诊断：问题清单（按优先级）

四个区域（src 核心 / src/plugins / public JS / CSS+HTML）经逐文件阅读 + grep 交叉验证 + 测试 pin 核对后形成清单，重点项如下：

**P1 死代码（已确认零引用，本轮已删）**
- `src/db.ts` 单用户改造遗留的 11 个 users/admin 函数（`countUsers`、`findUserByUsername`、`findUserById`、`listUsers`、`countEnabledAdmins`、`countAdmins`、`insertUser`、`updateUsername`、`ensureAdmin`、`setUserRole`、`setUserDisabledAt`）及只服务它们的 `UserAccount` 类型。
- `src/inbox-sources.ts` 的 `findSourceDescriptor`、`parseSourceFilter`；`src/github-oauth.ts` 的 `GITHUB_LOGIN_RE`；`src/totp.ts` 的 `isSealedTotpSecret`；`src/routes/ext-auth.ts` 的 `safeParseJsonArray`；`src/routes/mcp/index.ts` 对 `parseTimestamp` 的重复 re-export。
- 插件侧：`emailHandlers`、`notifyPluginDisabled`、`renewLease`、`tokenDeviceAllowed`、`readHeaders`/`TrustedHeaders`、`catalogIds()`、`countOpenOrders`、`normalizeDomainMode`、`decodedHeader`、`ARC_NOTE`、`DICTIONARY_VERSION`、`CompiledEntry`、`PluginRouterResult`、`coreToolNameConflict`，以及 8 处死 re-export（`SDK_VERSION`、`compiledPlugins`、`manifest` ×2、`confirmOrder`、`findAccount`、`listAccounts`、`RouteDefinition`、`MimePart`）；`virtual-device.ts` 6 个导出中 5 个死。
- 前端：`common.js` 的 `minuteStamp`、`emptyParagraph`；`device-store.js` 的 `inboxDeviceHref`。

**P2 可消融/可合并的重复逻辑（本轮已合）**
- `readJson` 手写体在 6 处重复（routes/api、routes/totp、routes/github、plugins/core/management、google-voice/routes、sms-activation/routes，8/16/32 KiB 三种上限 + 是否强制 object 两种校验）→ 统一为 `http.ts` 的 `readJsonBody(request, maxBytes, requireObject?)`。
- `withTimeout` 三份近-identical 副本（translate.ts、code-recognition.ts、plugins 调度与 keywords）→ `ai-model.ts` 共享一份（插件侧各自超时文案不同，未强行合并，见⑤）。
- hex/base64 手写循环 5 处（`dedupMac`、`newPushToken`、notify `toBase64`、smtp `base64`、avatar `decodeBase64`、`base64UrlToBytes`）→ `auth.ts` 统一 `bytesToHex`/`bytesToBase64`/`base64ToBytes`。
- `revealText`/`revealCode`/`revealRaw` 三尾不同 → `crypto.ts` 内一个 `reveal` 核心。
- 双语语言名表两份 19 行平行表（translate.ts）→ 一份 `SOURCE_LANG_NAMES`，两个导出由其派生（测试 `toEqual` 仍过）。
- `isUniqueViolation` 被 3 个插件各自私实现 → 复用 `db.ts` 导出。
- `coreToolNameConflict` 是 `set.has` 的一层包装 → 直接用 `.has()`。
- 前端 `el()` 三份相同 → 共享 `plugin-panels-shared.js` 的导出；锚点浮层定位两份 byte-identical（ui.js openMenu、inbox.js openSourcePanel）→ `ui.js` 导出 `positionAnchoredPanel`。

**P3 死分支 / 不可达代码（本轮已删）**
- `routes/mcp/index.ts` tools/call 中"冲突分支里 `if (!tool)`"与其后的第二个 coreTool 查找均不可达（`CORE_TOOL_NAMES` 本就来自 `MCP_TOOL_REGISTRY`）→ 合并为一次查找。
- `plugins/core/router.ts` `!module || !isCompiled(id)` 中 `!isCompiled(id)` 恒假（`compiledModule` 已覆盖）。
- `plugins/core/email.ts` 的 `accepted` 标志 + 末尾 `break` + 循环后兜底 → 单处理器直接返回 disposition。
- `sms-activation/herosms.ts` `res.status >= 400 && res.status !== 200` 的 `!== 200` 恒真。
- `google-voice/routes.ts` POST /addresses 的 `if (!user) 401` 不可达（`admin-sensitive` 分发保证 user 非空）。

**P4 CSS 死选择器 / 重复规则 / 坏 token（本轮已清）**
- 死选择器约 150 行：components.css 的 `.code-chip*`、`.status-indicator*`、`.status-pill*`、`.config-dialog`/`.confirm-dialog`、`.compare`、`.limits`、`.filter-bar` 别名、`.empty-state-icon`；pages.css 的 `.channel-test*`、`.page-intro`、`.status-list`/`.ios-steps`/`.guide ol`、`#username-form`、`.setting-item-*`、`.device-head-actions`、`.device-detail-value`、`.message-detail-block/-label`、10 个 `.plugin-*`/`.wizard-*`；shell.css 的 `.search-wrap`、`#search-toggle`、`.page-head`、`.sidebar-note`、`.auth-note`（均 grep 证明无任何 HTML/JS 引用）。
- 重复规则：`.filterbar`/`.filters`/`.field-error` 在 components.css 中的定义被 pages.css 完全覆盖 → 删前者。
- 坏 token 引用：`var(--text-1)`（未定义）、`var(--chip-bg, …)`/`var(--text-muted, …)`（变量不存在、长期吃回退值）。

**隐式状态机（审查后保留，见⑤）**：notify.js 历史列表 4 个重叠标量、users.js 多组 loading/error/ready 枚举、inbox.js liveMode 字符串枚举——集中治理风险高于收益，本轮未动。

**需拆分的长文件**：`src/db.ts` 2192 行、`src/routes/api.ts` 1953 行、`src/notify.ts` 1485 行、`src/routes/mcp/tools.ts` 1179 行、`public/i18n.js` 2423 行、`public/inbox.js` 1805 行——本轮未拆（见⑤）。

## ② 实际做的精简

合计 **+231 / −855 行，净 −624 行**；`src/` 现 980 KB，`public/` 现 1.87 MB。逐项：

| 项 | 改动 | 效果 |
|---|---|---|
| src 死代码删除 | db.ts −69 行、types.ts −8、inbox-sources −12、github-oauth −4、totp −4、ext-auth −10、mcp/index −3 | 消除单用户改造遗留的整套多用户 API 尸体 |
| 插件死代码/死 re-export | virtual-device.ts 58→23 行，store −21，gv/routes −18，sms/routes −18，email-limits −24，registry/status/scheduler/lease/router/mcp 等 | 插件核心更瘦，导出面收敛 |
| `readJsonBody` 统一 | 6 个手写体（共约 90 行）→ `http.ts` 一份 36 行，26+14 个调用点改用 | 一处改 413/400/解析错误契约 |
| base64/hex 统一 | auth.ts 新增 `bytesToBase64`/`base64ToBytes` 并内化 `base64UrlToBytes`；dedup/api/notify/smtp/avatar 复用 | 消灭 5 处手写字节循环 |
| `withTimeout` 统一（AI 侧） | translate.ts −13、code-recognition.ts −13 → ai-model.ts +20 | 两个 AI 特性共用一个超时器 |
| `reveal*` 合并 | crypto.ts 27→18 行 | 一个解密路径 |
| 双语语言表合并 | translate.ts 487→459 行，两张 19 行表 → 一张派生 | 改语言名只改一处 |
| 不可达分支删除 | mcp/index −12、router −1、email −21、herosms 0、gv/routes −1 | 删除恒假判断 |
| 前端死代码 | common.js −14、device-store.js −6 | 删除 3 个零调用导出 |
| 前端去重 | `el` 三合一、`positionAnchoredPanel` 抽取（ui.js +14/inbox.js −8） | 删除 2 份重复实现 |
| CSS 清理 | components.css 849→749 行、pages.css 1533→1433、shell.css −25 行左右，tokens.css +5 行（补定义 2 个坏引用 token） | 删除约 150 行死选择器 + 重复规则 |
| 文案尾句号修正 | i18n.js 4 条（plugin.empty/noConfig 中 en）、sidebar-boot.js 2 条（与字典不一致的 `。`/`.`） | 符合项目"用户文案末尾不带句号"硬约束 |
| 断链修复 | google-voice.html / sms-activation.html 的 `/logo.svg`、`/apple-touch-icon.png`（真实 404）→ `/logo.png` | 两个插件页的站标/触摸图标恢复显示 |
| 测试断言修正 1 处 | site-consistency.test.ts:290 原靠惰性正则跨到已删死规则 `.auth-note` 的 `text-align: center` 才通过；改为 pin 真实存在的 `.account-name { … text-align: left; }` | 断言 pin 的正是被删死代码，已按规则处理并在此写清 |

## ③ UX / DX / AX 提升

- UX：两个插件页的 logo 不再 404；6 条用户可见文案统一去掉违规的末尾句号（含义未变）。
- DX：新增/删除 JSON 请求体、字节编码、超时、唯一约束判断都只有一个实现，改一处即可；删掉 20+ 个死导出，新贡献者不再被尸体 API 误导。
- AX：`http.ts`/`auth.ts` 成为明确的共享工具层；插件 core 的"只从 registry 读编译产物"边界更清晰；报告本身即问题清单索引。

## ④ 验证结果

- `npx tsc --noEmit`：通过（0 错误），每个模块改完均跑过，最后再跑一次通过。
- 全量串行测试 `npm test -- --maxWorkers 1`：**41 个测试文件、672 个测试全部通过**（与基线 672 一致，无删减任何断言；唯一修改的断言见②表末行，有案可查）。
- `node --check` 抽查改动的全部 public JS：通过（shell-routing 的 parse 守卫测试已覆盖）。

## ⑤ 未做的项与原因

- **长文件拆分**（db.ts 2123 行、routes/api.ts 1941 行、notify.ts 1480 行、mcp/tools.ts、i18n.js、inbox.js）：纯代码搬家，体量大且易踩共享 node_modules 的假失败，留待后续专项（建议按 db 用户/设备/消息/扩展查询、api 按路由域拆）。
- **MCP 工具处理器的分页三件套去重**（routes/mcp/tools.ts 三处近-identical 分页逻辑）：牵涉 12 个工具的响应组装，收益低于风险，建议后续再定。
- **插件侧 MCP 处理器内的 7 组 abort+permission 冗余检查**：core 侧已有统一门禁（测试 pin 的是 core 门禁），但删除插件侧副本需逐个核对错误文案，本轮未动。
- **隐式状态机显式化**（notify.js 历史列表、users.js 多枚举、inbox.js liveMode）：改动渲染状态流，零回归把握不足，建议后续再定。
- **`truncate` vs `boundedText`（notify.ts）**：两者语义不同（省略号是否计入长度上限），合并会改变可见文本长度——消融验证结论是"不能合"，保留。
- **`notifyPluginDisabled` 已删，但 `PluginModule.onDisable` 钩子（types.ts:209 + sms-activation 的 `pruneUnknownOrders`）仍存在却从未被调用**：这是既有事实（删除函数未改变行为）；是否接入管理端 toggle 是功能决策，本轮不接，建议后续再定。
- **plugins 侧两份 `withTimeout`（scheduler "plugin_task_timeout" vs keywords "timeout" 文案不同）**：未与 ai-model 的版本强行三合一，避免改动错误文案。
- **renderConfig/saveConfig 在 plugin-page.js 与 plugins.js 的两份实现**：差异是行为性的（submit 按钮 vs data-plugin-save 按钮、版本号 refetch 与否），强行合并会改事件流，建议后续再定。
- **未动的测试专用导出**（`resolveReceivedAt`、`advanceCursor`、`prefToHidden` 仅被测试调用）：保留，避免为删小函数而动测试。
- **tokens.css 中仍有少量未使用 token**（`--accent-hover`、`--space-8/10/12`、`--bp-*` 等）：未删，避免一次清掉设计文档性变量；`--z-modal`/`--z-toast`/`--content-max` 可后续接入字面量处。

DONE-CLEANUP
