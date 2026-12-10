# REPORT-GV-CONFIRMLINK-VF (0.2.28)

- 分支 `fix/gv-confirm-link-vf`（基于 origin/main 91206fe），PR：https://github.com/chuyiyue/SMSinBox/pull/140
- 提交：e2eab2f `fix: GV 转发确认接受 vf- 链接、不再把域名数字存成假码 (0.2.28)`

## 问题

Roye 配 Google Voice 时，Gmail 转发确认邮件已到 smsinbox@1791147.xyz，但面板只显示码、不显示确认链接。以她指出的两个事实为准：确认邮件里没有确认码、一直都是链接；面板存的 `1791147` 不是确认码。

## 根因（已核实）

- 假码：`handleGmailConfirmation` 用 `/\b(\d{6,9})\b/` 从正文抽码，`smsinbox@1791147.xyz` 里 `@` 到 `1` 是词边界，域名数字 `1791147` 被当成确认码
- 链接被拒：真实确认链接是 `https://mail-settings.google.com/mail/vf-<token>` 或 `https://mail.google.com/mail/vf-<token>`，而 `isGoogleConfirmationLink` 只认 `mail.google.com` + `/mail/u/<数字>/` + settings/forward，真链接被拒、link 存 null；0.2.27 的 HTML 抓取本身没问题

## 修复

`src/plugins/google-voice/confirmations.ts`

- `isGoogleConfirmationLink`：host 为 `mail.google.com` 或 `mail-settings.google.com` 且路径为 `/mail/vf-<token>`（token 非空）时放行；`uf-` 取消链接与其他 host 一律不放行；原有 `/mail/u/<数字>/` + settings/forward 接受逻辑保留
- 新增 `extractConfirmationCode`：6-9 位数字前紧邻 `\w`、`@`、`.`、`/` 或后紧邻 `\w`、`@`、`/`、`.`+字母时不取，域名/邮箱/URL 里的数字不再当码；无真码时返回 null

`src/plugins/google-voice/email.ts`

- `handleGmailConfirmation` 改用 `extractConfirmationCode`，无真码时 code 存 null

版本号 0.2.27 → 0.2.28（package.json；src/version.ts 跟随 package.json，无需改动）

## 回归测试

`test/google-voice.test.ts`

- 两种 host 的 `vf-` 链接通过校验；`uf-`、evil host、空 token、http、mail-settings 上的 legacy 形状均拒绝
- 真实格式正文（含地址 + vf/uf 链接）抓到 vf- 链接；HTML 里只有 uf- 时返回 null
- `smsinbox@1791147.xyz` 正文 code 为 null；`458297。`/`458297.` 正常取码；无码正文返回 null

`test/gv-confirmation-storage.integration.test.ts`（新增 4 个用例）

- `mail-settings.google.com/mail/vf-…` 正文链接被抓到存下、code 为 null
- `mail.google.com/mail/vf-…` HTML 链接被抓到存下、code 为 null
- 只有 `uf-` 取消链接时 link 存 null
- 纯文本只有码、无链接：code `458297` 存下、link null（行为不变）

## 验证

- `npx tsc --noEmit` 干净
- `npm test -- --maxWorkers 1` 全量：42 文件 703 测试全部通过

## 边界

- 只动 GV 转发确认相关代码与测试；未动 `EMAIL_MAX_RAW_BYTES`、生产 D1、其他插件或通知逻辑
- 只开 PR（#140），未合 main、未部署

DONE
