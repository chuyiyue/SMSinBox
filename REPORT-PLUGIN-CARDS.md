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

（待补：tsc、串行测试、提交 hash、PR、部署 run、线上复验）
