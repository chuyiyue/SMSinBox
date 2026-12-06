# 插件页压平报告（0.2.10）

## §1 嵌套表（改前实查，main f7ee737）

`/plugins` 页上同时出现的带边框/背景卡片容器（改前，桌面端共 3 层）：

| 层 | 容器 | class | 来源 |
|---|---|---|---|
| 1 | 外层分节「已构建插件」 | `section.settings-section.panel.stack`（`.panel`：背景 + 边框 + 阴影） | `public/plugins.html:38` |
| 2 | 每个插件条目 | `article.record.plugin-card`（`.record`：背景 + 边框 + 阴影） | `public/plugins.js:60` |
| 3 | GV 账户/域名/诊断记录、临时短信账户/订单记录 | `div.record.plugin-record`（`.record`：背景 + 边框 + 阴影） | `public/plugin-config-panels-gv.js`（3 处）、`public/plugin-config-panels-sms.js`（2 处） |

无边框/无背景的中间容器（不算层）：`.plugin-grid`、`.plugin-card-head`、`.plugin-meta`、`.plugin-config`、`.plugin-panel`（仅虚线分隔线）、`.tab-panel`、`.tabs`、`.plugin-summary`、`.plugin-actions`、`.plugin-toolbar`、`.plugin-form`、`.plugin-kv`、`.plugin-aliases`、`.plugin-check-row`。

另有带边框小盒 `.plugin-probe-box`：GV 六步向导弹窗内 6 处（弹窗组件，不动）；临时短信「目录」页签报价框 1 处（`public/plugin-config-panels-sms.js:307`）——不在任何带边框容器内，是孤立小盒，本轮一并压平为分隔线分组。移动端（≤639px）全局规则给 `.settings-section` 加边框（`public/css/pages.css:848`），属全局样式，未改；压平后移动端该分节是页面上唯一的卡片层，内部全扁平。

其他页面同款检查（只列不改）：

- `public/api-mcp.html` + `api-mcp.js`：4 个 `.panel` 页签容器里各套 `.record` 卡片（permission-card / tool-card / endpoint-detail 等）——「panel 套 record」两层嵌套，与插件页同款思路，等 Roye 定。
- `public/google-voice.html`、`public/sms-activation.html`：两个平级 `.settings-section.panel` 分节，内部无嵌套卡片，不属同款问题。
- `public/users.html`（设置页）：4 个 `.settings-section.panel` 分节，`users.js` 未在分节内渲染 `.record` 卡片，无同款嵌套。

## §2 改动

- `public/plugins.html`：外层分节去掉 `.panel` → `settings-section stack`，变普通分节（桌面端无边框背景）。
- `public/plugins.js`：插件条目 `article.record.plugin-card` → `article.plugin-card`（去掉 `.record` 卡片皮），结构与事件委托（`data-plugin-id`）不变。
- `public/plugin-config-panels-gv.js`：账户/域名/诊断 3 处 `record plugin-record` → `plugin-record` 扁平行。
- `public/plugin-config-panels-sms.js`：账户/订单 2 处 `record plugin-record` → `plugin-record`；报价框 `plugin-probe-box` → `plugin-inline-form`（分隔线分组）。
- `public/css/pages.css`：插件样式块内新增分隔线规则（`.plugin-grid` 列间距、`.plugin-card + .plugin-card` 与 `.plugin-record + .plugin-record` 用 `--border` 分隔线 + `--space-*` 间距）；`.plugin-record` 改为扁平行 padding；更新该块开头描述性注释使其与现状一致。未改任何全局规则（`.panel`、`.record`、`.settings-section` 原样）。
- 功能、文案、i18n 键、API 路由、弹窗（GV 向导 `.modal`）、页签、开关全部未动。

改后层数：桌面端 0 层带边框卡片（分节普通、条目扁平行 + 分隔线、记录扁平行 + 分隔线）；移动端 ≤639px 为 1 层（全局 `.settings-section` 卡片把整个列表框起来，内部全扁平）。任一时刻页面上带边框容器最多 1 层。

## §3 验证与上线

- 基底：main f7ee777→f7ee737（0.2.9，fetch origin 后确认）；分支 `feat/plugin-flat-cards`，工作树 `/data/workspace/SMSinBox-plugin-cards`（node_modules 符号链接自 SMSinBox-linear-a）。
- `npx tsc --noEmit`：干净（exit 0）。
- `npm test -- --maxWorkers 1`：串行全绿，41 个测试文件 / 621 个测试通过（默认 all 组合；未动构建选择相关文件，未补跑 none 组合）。
- 版本：`npm version 0.2.10 --no-git-tag-version`（仅 package.json / package-lock.json）。
- 提交：`d43cdeb49ef0cf98a5e46f7b43db9fff830941b7`（feat/plugin-flat-cards）。
- PR：[#121](https://github.com/chuyiyue/SMSinBox/pull/121)，`gh pr create --base main`；`gh api .../pulls/121/merge -X PUT -f merge_method=merge` 合并成功。
- main 新 HEAD：`927f808c60df167a47e9805acebcf606e51b1eb6`（Merge PR #121）。
- Actions：Deploy run `47655646900`，`gh run watch --exit-status` 通过，conclusion: success；日志含 `smsinbox@0.2.10`、`Uploaded smsinbox`、`Deployed smsinbox triggers … schedule: */5 * * * *`（cron 与既有一致，仅 `*/5 * * * *`），Current Version ID `832cb159-19d2-4e4f-a9d7-ef080bf997fa`。
- 线上复验（curl，https://sms.1791147.xyz）：`/` 200；`/api/v1/system/info` 200（匿名返回 `{ok:true,github_enabled:true}`，version 在会话后返回，与 0.2.8 线一致）；`/plugins.html` 307 → `/plugins` 200（与 `/users.html` → `/users` 同款，预期）。静态资源直查：`/css/pages.css` 含 `.plugin-card + .plugin-card` 与 `.plugin-record + .plugin-record` 新分隔线规则；`/plugins` HTML 分节 class 为 `settings-section stack`（无 `panel`）；`/plugins.js` 条目为 `el("article", "plugin-card")`，线上已无 `record plugin-card` 字符串。
- 浏览器实测：未做（本仓库无浏览器组件测试基建；页面 JS 渲染，curl 验不到最终 DOM），结构正确性以后端测试 + 静态断言 + 线上静态资源代码核对为准。

## §4 未做到的事（如实）

1. **经 hwsg 的 CF API 直查未做**：本机无 hwsg SSH 配置、无 `~/workspace/tools/hwsg_exec.py`，`/root/dev-config/cloudflare/api-tokens.json` 不可达（与 0.2.5/0.2.7/0.2.8 线同况）。因此未直接下载线上 Worker 脚本 grep `0.2.10`、未用 API 直查 cron settings。替代证据：CI 部署日志 `smsinbox@0.2.10` + `Uploaded smsinbox` + `Deployed smsinbox triggers … schedule: */5 * * * *`（cron 直接来自部署日志），以及线上新静态资源已含本轮全部结构改动（见 §3）。
2. **workers.dev 404 未在本轮复验**：OXI-10 `workers_dev: false` 的预期行为沿既有记录，本轮未再请求 workers.dev 域名。
3. **人工浏览器/移动端视觉实测未做**：见 §3 末条。

DONE-PLUGIN-CARDS
