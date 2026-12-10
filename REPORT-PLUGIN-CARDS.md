# REPORT-PLUGIN-CARDS (0.2.29)

- 分支 `refactor/plugin-cards-drawer`（基于最新 origin/main 919df0e），PR：https://github.com/chuyiyue/SMSinBox/pull/142
- 提交：`d03990c` refactor: plugin cards show summary only, full config moves into the shared drawer
- 版本号：0.2.28 已被并行分支 fix/gv-confirm-link-vf（PR #140）在 main 上占用，本分支顺延为 0.2.29（仅 package.json；src/version.ts 跟随 package.json 读取，无需改动）

## 改动

- `public/plugins.js`：插件卡片只保留摘要——插件名、阶段徽标（启用/停用/未构建等）、一两行状态摘要（GV：收件邮箱数量/启用/已收信、待确认转发条数；SMS：账号数量/启用数量）和编辑入口。点卡片或编辑按钮用 `common.js` 的共享 `openDrawer` 打开抽屉（标题为插件名，带关闭），抽屉 body 原样放入原来内联在卡片下的启用开关、`renderConfigSection` 配置表单和 `attachPluginPanel` 参数面板（GV/SMS 各自不变）。关闭抽屉时重新加载卡片列表，摘要随之更新。未编译插件的抽屉只读（只显示说明，无任何输入控件）
- `public/i18n.js`：新增中英键 `plugin.edit`、`plugin.unbuiltReadOnly`、`plugin.summary.gvAddresses` / `gvPending` / `saAccounts`
- `public/css/pages.css`：卡片可点（cursor/hover）、摘要行与底部入口样式；抽屉复用共享 `ui-drawer`，仅加 `.plugin-drawer` 把面板加宽到 `min(680px, 100%)`
- `test/site-consistency.test.ts`：原断言 `attachPluginPanel(plugin, card)` 按新结构更新为抽屉内 `attachPluginPanel(plugin, body)`，并钉住 `openDrawer({`、不再允许面板挂回卡片下

## 验证

- `npx tsc --noEmit` 干净
- `npm test -- --maxWorkers 1` 全量：42 文件 703 测试全部通过（rebase 到 919df0e 后重跑）
- 本地 `wrangler dev --local` + headless Chromium（CDP）实测，两轮共 30 项断言全过：
  - 卡片内无配置表单/参数面板/启用开关，只有摘要行；GV 卡片显示「收件邮箱 0 个 · 启用 0 个 · 已收信 0 个」，停用中的 SMS 卡片徽标为「停用」
  - 点卡片打开共享抽屉（`ui-drawer-overlay/panel/head/body` + `body.drawer-open`），标题为插件名；抽屉内启用开关、配置表单（pollSeconds 改 45 保存成功）、SMS 三个 tab 面板齐全
  - 抽屉内切换启用后卡片徽标变为「已就绪」；关闭抽屉后卡片摘要刷新为「账号 0 个 · 启用 0 个」；Esc 与关闭按钮均可关闭抽屉
  - 临时构建去掉 sms-activation 后实测：未构建卡片徽标「未构建」、入口为「查看」，抽屉只读（无输入控件，显示未包含在本次构建的说明）

## 边界

- 只改呈现：启用/停用、配置保存、校验、GV/SMS 面板逻辑与接口、后端/API/D1/认证均未改动；未动 `EMAIL_MAX_RAW_BYTES`
- 未合 main、未部署，只开 PR

DONE
