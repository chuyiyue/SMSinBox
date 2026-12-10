# REPORT-GV-DEVICE-TYPE — 设备类型加入 Google Voice（0.2.32）

基线：origin/main `2ee4e93`（0.2.31）。分支：`fix/device-type-google-voice`。
口径：Roye——GV 插件既然作为一个设备，设备类型里就该有 Google Voice，而不是展示"其他设备"。只动设备类型这一处，不动 GV 插件逻辑、不动设备创建/编辑其他行为、不动 `EMAIL_MAX_RAW_BYTES`、不动生产 D1。

## 一、根因与改动

GV 插件建虚拟设备时后端早已写 `platform: 'google-voice'`（`src/plugins/google-voice/email.ts:355`、`src/plugins/google-voice/virtual-device.ts`，`GV_PLATFORM` 即 `'google-voice'`），但前后端的类型清单都不认识它：

| 位置 | 改前（0.2.31） | 改后（本分支） |
|---|---|---|
| `src/routes/api.ts` `PLATFORMS` | ios/android/macos/windows/linux/openwrt/other 七项 | 加入 `google-voice`（排在 other 前）；`canonicalPlatform` 能认它，PATCH `/api/v1/devices/:id` 不再回 400「设备类型无效」 |
| `src/routes/api.ts` `PLATFORM_ALIASES` | — | 新增 `gv → google-voice`（无歧义；其余别名一律未动） |
| `public/device-panel.js` `DEVICE_TYPES` | 七项，无 google-voice | 加入 `{ value: "google-voice", label: "Google Voice", icon: "icon-smartphone" }`（排在 Other 前） |
| `public/device-panel.js` `TYPE_ALIASES` | — | 新增 `gv → google-voice`；`deviceTypeOf`/`platformFromPreselect`/`sidebarDeviceIcon` 经 `TYPE_BY_VALUE` 自动认出，GV 设备不再归 other |
| 版本号 | 0.2.31 | package.json 0.2.32（`src/version.ts` 从 package.json 导入，无需改） |

要点：

- **图标**：sprites（`public/icons.svg`）里没有 Google Voice 图标。按吩咐复用现有通用图标 `icon-smartphone`（手机轮廓），未新增美术、未另造图标体系。注意 `icon-type-ios` 的绘制路径与 `icon-smartphone` 相同，GV 与 iOS 视觉上同形，差异靠标签区分；如需专属图标属后续任务。
- **i18n**：项目惯例是设备类型 label 全部英文硬编码、不走翻译键（`DEVICE_TYPES` 注释"labels all in English"，`test/device-panel.test.ts` 亦如此断言），"Google Voice" 为品牌名，直接作为 label，未加翻译键，无句号问题。
- **代码标识符不外露**：`platformFromPreselect` 对已知类型返回 `label: "Google Voice"`；仅未知自由文本仍走既有 `{ key: "reported", label: 原文 }` 回落（本分支未改该行为）。
- **存量数据**：GV 设备（cufeyu，`a2346645-ce70-4a61-8b83-b9a527c89e9c`）在 D1 里 platform 已是 `google-voice`，前后端认得后直接显示 Google Voice。未动 D1、无迁移。

## 二、回归测试（新增）

- `test/device-panel.test.ts` 新增用例 "recognizes the Google Voice platform instead of folding it into Other"：
  - `deviceTypeOf("google-voice")` / `deviceTypeOf("Google-Voice")` / 别名 `gv` 均解析为 Google Voice 项（icon 为 `icon-smartphone`）；
  - `platformFromPreselect("google-voice")` 返回 `{ key: "google-voice", label: "Google Voice", icon: "icon-smartphone" }`；
  - `describeDevice` 对 platform=google-voice 的设备：badge/detail 均为 "Google Voice"，侧栏图标 `icon-smartphone`；
  - 未知类型仍回落：`deviceTypeOf("satellite")`、`deviceTypeOf("googlevoice")` 为 null，`sidebarDeviceIcon` 回落 `icon-type-other`。
- `test/device-pins-groups.integration.test.ts`（本地 D1 + 真迁移，端到端）扩展 "patches the platform through the OS taxonomy"：
  - PATCH `platform: "google-voice"` → 200 且落库/列表均为 `google-voice`；PATCH 别名 `gv` → 规范化为 `google-voice`；
  - 未知 `satellite` 仍 400「设备类型无效」（原有行为保持）。

## 三、验证

- `npx tsc --noEmit` 干净。
- `npm test -- --maxWorkers 1` 全量串行：**42 个文件、708 个测试全部通过**（含上述新增回归）。
- 本地构建 + 无头 Chromium（CDP 实测，wrangler dev + 本地 D1，本地库复刻了一台 platform=google-voice 的设备 cufeyu，未触生产 D1）：
  - 设备列表卡片：名称 cufeyu，类型徽标 **Google Voice**（`data-platform="google-voice"`），图标 `/icons.svg#icon-smartphone`，卡片文本不含 Other/其他设备；
  - 新建设备抽屉：类型下拉菜单含 8 项（Android/iOS/macOS/Windows/Linux/OpenWrt/**Google Voice**/Other），点选 Google Voice 后隐藏输入值为 `google-voice`；
  - 编辑设备（详情抽屉高级设置）：该 GV 设备类型下拉当前值预选为 **Google Voice**；
  - 模块级：`DEVICE_TYPES` 含 `google-voice`，`deviceTypeOf("gv")`→google-voice，`deviceTypeOf("satellite")`→null；
  - 接口级：PATCH `gv` → `platform: "google-voice"`；PATCH `satellite` → 400。

## 四、提交与交付

- 仅提交：`src/routes/api.ts`、`public/device-panel.js`、`test/device-panel.test.ts`、`test/device-pins-groups.integration.test.ts`、`package.json`、本报告。未 `git add -A`。
- 推送 `fix/device-type-google-voice` 并开 PR；不合 main、不部署。

DONE
