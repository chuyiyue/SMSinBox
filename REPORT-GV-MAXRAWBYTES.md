# REPORT: GV maxRawBytes 收回默认值并改为环境变量控制

任务:Roye 2026-12-10 14:58 定。生产 D1 里 GV maxRawBytes 是 16388(贴近下限),收回默认 262144;该项不再是管理员面板配置,改由 Worker 环境变量控制。基底 `f2daaf2`(0.2.25)。

## 改了什么

- **生效值回落 262144(默认)**:`src/plugins/google-voice/email.ts` 的 `configuredMaxRawBytes` 不再读 `ctx.config.values.maxRawBytes`(面板存的生产值 16388 直接忽略,不写 D1、不动生产数据),改读 `env.GV_MAX_RAW_BYTES`
- **环境变量名 `GV_MAX_RAW_BYTES`**:与仓库现有 `RETENTION_DAYS`/`CONTENT_KEY` 的大写下划线惯例一致;仅在 schema 范围 16384–524288 内生效,否则(未设置/非法/越界)回落 262144(越界是回落不是夹紧,与旧的 clamp 行为不同,测试已钉住)
- **管理入口移除**:`src/plugins/google-voice/manifest.ts` 的 `configSchema` 整段拿掉,`/plugins.html` 插件卡片上 schema 驱动的配置表单不再渲染 maxRawBytes(GET `/api/plugins/google-voice/config` 的 schema 返回 null,前端显示「本插件没有可编辑的配置」)
- **`wrangler.jsonc`**:vars 新增 `"GV_MAX_RAW_BYTES": "262144"` 固定默认值,要改就在 Worker 变量层面改
- **`worker-configuration.d.ts`**:用 `npx wrangler types` 重新生成;wrangler 会把手写注记(`DEVICE_JWT_SECRET`、deploy-sync 注释、`AI?`)冲掉,已手工恢复,最终 diff 只有新增的 `GV_MAX_RAW_BYTES?: string`(可选:未 redeploy 的存量部署没有这个 var 也合法,回落默认)
- **`public/plugins.js`**:示例字段注释里的 `maxRawBytes`/`setupTtlMinutes` 已不存在,同步清掉,只留 `pollSeconds`;仅注释,无行为改动
- **`test/google-voice.test.ts`**:「configurable size cap」describe 改为钉住环境变量行为——未设置/空串/非数字回落默认、越界回落默认(不再 clamp)、区间内(16K/64K/512K)生效
- **范围外零改动**:core 的 `EMAIL_MAX_RAW_BYTES`(512 KiB 流式读取上限)未动;GV 过滤设置、地址簿、确认码、隔离区等其他行为未动;未写 D1、未部署

版本:`package.json` 0.2.25 → 0.2.26。

## 测试结果

- `npx tsc --noEmit`:干净,无错误
- 跑全量前 `ps aux` 确认无其他 vitest/npm test 进程在跑
- 串行全量 `npm test -- --maxWorkers 1`:42 个测试文件、688 个测试全部通过

## 分支与 PR

- 分支:`fix/gv-maxrawbytes-default`(已推送 origin)
- 提交:`fd75371`(代码+文档于本 REPORT 提交)
- PR:https://github.com/chuyiyue/SMSinBox/pull/138(只开 PR,未合 main)

## 合并前提醒

部署目标待确认——主站现在是 sms.outtw.com(OXI SI),但仓库部署机密目前指 Agents,合之前要先定部署账号

DONE
