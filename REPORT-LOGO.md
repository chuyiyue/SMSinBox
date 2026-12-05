# LOGO 换新符号 + 主题自动反色 · 实施报告

分支：`feat/logo-symbol`　基底：`origin/main` `0cb7d7f`

## 素材与派生

- `public/logo.svg`：新符号源码，viewBox 256×256，单 path（左右方括号 + 中间三圆点）。
  内置 `@media (prefers-color-scheme: dark)`：浅色 `#18181b`，深色 `#ececec`。
  同时直接作为 SVG favicon 使用。
- `scripts/build-icons.mjs`：从 `logo.svg` 的 path 派生位图。因为 PNG 不能随主题切换，
  统一生成「浅底 `#f7f7f8` + 深符号 `#18181b`」版本，任何启动器/主屏幕底色上都可读。
  - `public/apple-touch-icon.png` 180×180（新增）
  - `public/icon-192.png`、`public/icon-512.png` 重新生成（尺寸不变，供 manifest）
- 删除 `public/logo.png`、`public/logo-full.png`（改动后已无任何引用）。

## 反色机制

- 品牌 mark（侧栏由 `sidebar-boot.js` 渲染；`login.html` / `404.html` 静态）：
  改为内联 `<svg>`，path `fill="currentColor"`。颜色继承所在文本颜色，直接跟随
  `html[data-theme]` 的 `--text` token —— light 深、dark 浅、system 由
  `prefers-color-scheme` 决定，切换即时生效。
- favicon：`<link rel="icon" href="/logo.svg" type="image/svg+xml">`，SVG 内部
  `@media (prefers-color-scheme: dark)` 让浏览器标签页图标在深浅标签栏下自动反色。
- PWA / apple-touch：位图不随主题，使用浅底深符号版本（见上）。
- 消息列表系统头像（原 `logo-full.png`，`inbox.js` 的 `smsinbox` 分支）：
  改为内联符号 `symbolIcon()`，`color: var(--text)`；头像盘 `background: var(--surface)`
  + `border: 1px solid var(--border)`，深浅主题下都贴合圆盘且清晰，不再使用旧的橙色渐变。

## 改动文件

- 品牌/图标：`public/logo.svg`(新) `public/apple-touch-icon.png`(新) `public/icon-192.png`
  `public/icon-512.png` `public/sidebar-boot.js` `public/login.html` `public/404.html`
- favicon / apple-touch link：`index.html` `devices.html` `notify.html` `api-mcp.html`
  `users.html` `login.html` `404.html`（共 7 页）
- 头像：`public/inbox.js` `public/css/pages.css`
- 样式：`public/css/shell.css`（`.mark` 由 image 改为 inline svg）
- 缓存：`public/sw.js`（CACHE `v1`→`v2`；PRECACHE 移除 `logo.png`/`logo-full.png`，
  加入 `logo.svg`/`apple-touch-icon.png`）
- 构建：`scripts/build-icons.mjs`(新)
- 文档：`README.md` 品牌图改指 `./public/logo.svg`
- 测试同步：`test/pwa.test.ts`、`test/site-consistency.test.ts`
  - 旧的 `logo.png` / `logo-full.png` / `avatar-logo-fill` pin 全部按新方案更新；
  - `site-consistency` 里「页面不得内联图标几何」的规则收窄到 `svg.icon`，
    品牌 mark 是刻意的内联 currentColor logo（非 sprite 图标），不再误伤。

## 截图对照（真实 Chromium headless，scale=2）

用临时预览页（跑完已删除，未入库）分别以 `data-theme=light` / `data-theme=dark`
渲染品牌行 + 系统头像 + 品牌头像：

- 浅色：品牌符号与头像符号为深色（深灰），底色浅，清晰。
- 深色：符号反为浅色（近白），深底上清晰；头像盘变深并带边框，符号随之变浅。

（截图文件为本地 `/tmp/logo-light.png`、`/tmp/logo-dark.png`，仅用于人工核对。）

## 测试结果

- `npm test -- --maxWorkers 1`：**33 个测试文件，509 个用例全部通过**（与基线 509 一致）。
- `npx tsc --noEmit`：干净，无输出。
- 未改动版本号；未触碰后端/API/D1/认证逻辑；未触碰 Linear 两分支文件。

DONE-LOGO
