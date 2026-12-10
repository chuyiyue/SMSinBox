# REPORT-PLUGIN-BUTTONS

分支 `fix/plugin-button-consistency`（基于最新 origin/main dda5f0e），版本 0.2.30 → 0.2.31。

## 问题
1. 插件卡片（已构建插件页）上「编辑」是 `button.secondary`、「打开」是 `a.secondary`：`a` 不带 `.button` 类拿不到按钮的边框/内边距/圆角基样式，只剩 `.secondary` 的配色，渲染成带下划线的纯文本链接，与「编辑」按钮不一致。
2. GV 抽屉收件邮箱地址操作行「编辑 / 查看短信 / 删除」中，「删除」是 `ghost plugin-mini`（幽灵小号、纯文本样式），且因容器 `.plugin-actions` 为 `flex-wrap: wrap` 被挤到第二行。

## 修改（只动这两处按钮的样式与布局）
- `public/plugins.js`：卡片「打开」从 `<a class="secondary">` 改为 `<button class="secondary" type="button">`，点击时 `window.location.href = plugin.menu.href`（`stopPropagation`，卡片空白处点击开抽屉的行为不变）。
- `public/plugin-config-panels-gv.js`（`gvAddressRecord` 的 `plugin-actions` 行）：「删除」从 `ghost plugin-mini` 改为 `secondary`；操作行加 `plugin-actions-nowrap` 类。
- `public/css/pages.css`：新增 `.plugin-actions-nowrap { flex-wrap: nowrap; }`。换行原因就是 `.plugin-actions` 的 `flex-wrap: wrap`（该类被 GV/SMS 多个面板共用，所以用修饰类只作用于 GV 地址操作行，不影响其他行）。
- `package.json`：0.2.30 → 0.2.31（`src/version.ts` 导入 package.json，按仓库惯例无需改动）。

未动：按钮行为（编辑/查看短信/删除逻辑原样）、抽屉内其他内容（启用开关、配置区、页签、收件域名/如何接入折叠区）、后端/API/D1、`EMAIL_MAX_RAW_BYTES`。

## 验证
- `npx tsc --noEmit` 干净。
- `npm test -- --maxWorkers 1` 全量 42 文件 / 707 测试全部通过。
- 本地静态构建 + headless Chromium（CDP 驱动，API mock）实测：
  - 卡片 `编辑`/`打开` 均为 `button.secondary`，计算样式完全一致（border solid、min-height 38px、无下划线），不再存在 `a.secondary`。
  - GV 抽屉地址操作行三个按钮均为 `button.secondary`，`flex-wrap: nowrap`，三者 top 相同（同一行）、`scrollWidth <= clientWidth`（无溢出）。
  - 点「编辑」弹出编辑对话框；点「查看短信」跳转 `/?device=dev1`；点「删除」弹确认框，确认后发出 `DELETE /api/plugins/google-voice/addresses/addr1`。
- 面向用户文案未改动，末尾无句号。

DONE
