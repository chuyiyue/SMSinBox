# REPORT-GV-SETTINGS — Google Voice 插件设置页呈现与布局简化

- 分支：`refactor/gv-settings-simplify`（基底 `origin/main` = 0c9f201，0.2.22），已推送
- 提交：`dcfe44b`（refactor: simplify Google Voice plugin settings page (0.2.23)）
- PR：https://github.com/chuyiyue/SMSinBox/pull/135（base main，未合并、未部署）
- 版本：0.2.22 → **0.2.24**（rebase 后 main 已占 0.2.23）（`package.json`；`src/version.ts` 直接 import package.json，无独立版本号，自动同步）
- 范围：只动前端呈现（`public/plugin-config-panels-gv.js`、`public/google-voice.html` 壳、CSS、i18n）与配套测试断言。零行为变化：不改 API、D1、鉴权、收件/过滤/确认逻辑、默认值；不碰后端确认逻辑（PR #134 刚合入的那条线未动一行）。

## 改前 → 改后结构对照

### 面板整体

| 位置 | 改前 | 改后 |
|---|---|---|
| 面板顶部 | plugin-summary 常驻条：插件开关徽章、收件地址数、最近收件（每帧渲染都拉一次只读 `GET /summary`） | 删除。地址数与最近收件在每条地址记录里本就有等价信息，插件开关在卡片头部与启用开关处可见 |
| 卡片内部 | `details.plugin-record` 伪卡片（指引、域名）嵌在平铺记录之间 | 一插件一卡片、内部全扁平：平铺 `plugin-record` 行 + 默认折叠的 `details.fold`（与通知页 Webhook/Bark 的高级设置同一个折叠模式） |

### Tab 1「收件邮箱」（收件组：地址、域名）

| 改前（自上而下） | 改后 |
|---|---|
| 1. 「如何接入」details（4 段步骤说明 + Worker 提示 + 转发确认列表） | 1. 「新增邮箱」工具条 + 地址记录列表（平铺，每条：状态徽章、地址+复制、最近接收、编辑/查看短信/删除） |
| 2. 「新增邮箱」工具条 | 2. 折叠「收件域名」（添加表单 + 域名行：启用/停用、绑定数、删除） |
| 3. 「收件域名」details（添加表单 + 域名行） | 3. 折叠「如何接入」（步骤 + Worker 提示 + 转发确认列表：时间、确认码、链接+复制、未认证徽章、删除；`data-gv-guide` 保留，新增地址保存后仍自动展开） |
| 4. 地址记录列表 | 常用路径前置：先看到地址，一次性设置收进折叠 |

### Tab 2「设置」（过滤/判断组）

改前 7 张平铺卡片、几乎每个控件拖一段说明：① 接收模式（radio 标签自带长句）② 过滤开关卡（总开关+hint、严格来源+hint、智能扩写+hint）③ 接收关键词（hint 段 + chips + 输入 + 保存）④ 扩展词 ⑤ 规则预览 ⑥ 已过滤/隔离（hint 段）⑦ 接收诊断（hint 段）。

改后：

- **可见（常用）**：
  - 「接收模式」h3 + 圆圈叹号提示图标（新键 `gv.settings.modeHint`，合并了原 radio 长句与「白名单需至少保留一个关键词」）；radio 标签缩短为「全部短信」「关键词白名单」（含义原样移入提示图标）
  - 「过滤总开关」（提示图标承载原 `filterMasterHint` 原句）、「来源严格模式」、「多语言与近义词扩展」（后两者不再带 hint 段）
  - 「接收关键词」h3 + chips + 批量输入框（输入框 aria-label 用同一键，去掉原先 h3 与 field 标签的重复）+「保存设置」（仍一次 PUT 保存模式+开关+关键词）
- **默认折叠（不常用，全部仍可达）**：「扩展词」（逐条删词、重新生成）、「规则预览」、「已过滤/隔离」（逐条放行/删除）、「接收诊断」（计数 + 事件）

### 独立页 `google-voice.html` 壳

两个 `settings-section panel`（标题卡 + 配置卡）合并为**一个扁平卡片**：h2 标题 + 状态徽章 + 启用/导航开关 + h3「配置」+ 表单。入口路由 `/google-voice.html` 与 `data-plugin-*` 钩子全部不变。

## 删除/收进提示图标的说明文字

| 文案 | 处置 | 原因 |
|---|---|---|
| `gv.summary.*` 5 条 | 删 | 常驻条整体删除，信息在地址记录与卡片头部已有 |
| radio 标签长句（modeAll/modeAllowlist 旧句） | 缩短为两个短语，语义并入 `gv.settings.modeHint` 提示图标 | 控件标签只留身份，必要长说明进图标 |
| `gv.settings.strictSourceHint`、`smartHint`、`keywordsHint` | 删 | 冗余：效果可从控件本身、扩展词列表与已过滤视图直接读出 |
| `gv.settings.filteredHint`、`gv.diagnostics.hint` | 删 | 折叠标题自明，行内已有原因徽章/状态码 |
| `gv.settings.filterMasterHint` | 原句收进过滤总开关的提示图标 | receive-first 核心语义（只影响显示、不影响收件），必要 |
| 扩展词空态误用 `gv.settings.keywords`（显示「接收关键词」） | 改为新键 `gv.settings.expansionsEmpty`「暂无扩展词」 | 原文案指错了对象，只修呈现 |
| 新增 `gv.settings.hint`（图标 aria-label「说明」/「Details」） | 新增，zh/en 齐全 | 提示图标无障碍标签 |

新增键均有 zh 与 en；用户可见文案末尾不带句号（沿仓库既有规则）。

## 行为不变核对清单

- [x] API 端点零变化：addresses 增删改查、domains 增改删、forward-confirmations GET/DELETE、settings GET/PUT、keywords 扩展词 DELETE、expand POST、filter/preview POST、filtered messages/quarantine 的 release POST 与 DELETE、diagnostics GET 全部原样；唯一消失的是不再渲染常驻条后无用的只读 `GET /summary`（无副作用）
- [x] 保存逻辑不变：`saveAll` 的 PUT payload 字段（revision/mode/smart_enabled/filter_enabled/strict_source/keywords）与 revision 更新、保存后刷新扩展词的流程逐行未动
- [x] 默认值不变：折叠不改变任何 checkbox/radio 初值，`filter_enabled`/`strict_source` 默认关、`smart_enabled` 默认开的取值逻辑原样
- [x] 确认码展示只改位置：从常驻指引卡挪进折叠的「如何接入」，GET/DELETE `/forward-confirmations` 数据路径与渲染字段（code/link/source_state/时间）原样；后端确认逻辑零改动
- [x] 新增地址保存后 `data-gv-guide` 指引自动展开逻辑保留
- [x] tab 键名 `addresses`/`settings` 与入口路由不变（`google-voice.html` body 的 `data-plugin-id`/`data-plugin-href` 原样）
- [x] 无新依赖；未跑 npm install（node_modules 仍为符号链接）；未碰生产 D1；未部署
- [x] site-consistency 的 API 路由白名单断言原样通过（端点未变）

## 测试结果

- `npx tsc --noEmit`：干净，无错误。
- 跑全量前 `ps aux` 确认无其他 vitest/npm test 进程在跑。
- 串行全量 `npm test -- --maxWorkers 1`：42 个测试文件、684 个测试全部通过（结果见下）。
- 测试断言改动（均有原因，无删断言）：
  - `test/site-consistency.test.ts` 图标 sprite 测试把 `public/plugin-config-panels-gv.js` 加入引用扫描源——面板现在直接引用共享 sprite 的 `icon-circle-alert`（新加的 Lucide circle-alert symbol），引用必须被计入双向一致性检查。
  - 新增 `describe("google voice settings panel shape")` 4 条断言：钉住入口与 tab 键名、钉住「无常驻条/无被删 hint 段」、钉住六个折叠与两个提示图标、钉住全部控件端点仍可达——防止后续悄悄长回旧布局。
  - 既有 `PANEL_DYNAMIC_KEYS`（gv.guide.step1–3/noToken）与「面板文案双语齐全」断言原样通过：guide 步骤全部保留。

## 未做的项与原因

- 未合 main、未建部署、未碰生产 D1：任务范围是分支 + PR 为止。
- `plugins.js` 的通用 schema 配置区（maxRawBytes）与 sms-activation 面板未动：与 GV 面板共享渲染路径，改动会波及另一插件，超出本线。
- `sw.js` 缓存版本未动：precache 文件列表未增删（只改了既有文件内容），且测试钉住 `smsinbox-shell-v4`。
- `src/version.ts` 未改文件本身：它 `import pkg from "../package.json"`，package.json 升 0.2.24 即同步。

## 提交与 PR

- 提交：`dcfe44b`（refactor: simplify Google Voice plugin settings page (0.2.23)）
- PR：https://github.com/chuyiyue/SMSinBox/pull/135

DONE-GV-SETTINGS
