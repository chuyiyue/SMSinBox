# REPORT-GV-STORE-EMAIL (0.2.29)

- 分支 `fix/gv-confirm-store-email`（基于 origin/main 919df0e），PR：https://github.com/chuyiyue/SMSinBox/pull/141
- 提交：9cdee98 `fix: GV 转发确认邮件全文持久化、面板可读 (0.2.29)` + 本报告 docs 提交

## 问题

Roye 指出：确认邮件就是要存下来，不然为什么要收。0.2.28 之前/当时的现状是收到 Gmail 转发确认邮件后只把提取出的 code/link 存进 `gv_verifications`，邮件本身不存（代码注释写明 never stored as a message）。0.2.28 修好了提取（`vf-` 链接放行、域名数字不再当假码），但这只解决"下次能抓到"——一旦提取失败（历史上 link 被存成 null 就是实际发生过的），邮件内容永久丢失，确认链接找不回来，只能重发

## 修复

`src/plugins/google-voice/email.ts`

- `handleGmailConfirmation` 的密封 payload 从 `{code, link}` 扩为 `{code, link, text, html}`：正文文本 + HTML 部分（二者都要）随确认记录一起存。提取逻辑本身一行未动，0.2.28 行为不变
- 超限逻辑不变：邮件在入口处就受 `configuredMaxRawBytes` 约束，超限照旧拒绝（too_large），到达确认处理的邮件必然在限内，无需另加截断

`src/plugins/google-voice/confirmations.ts`

- `ConfirmationView` 新增 `text`/`html` 字段；`listConfirmations` 解析并透出。0.2.29 之前的旧记录（payload 无 text/html）仍完全可读，显示为 null，不报错

`public/plugin-config-panels-gv.js` + `public/i18n.js` + `public/css/pages.css`

- 确认卡内新增默认折叠的「邮件原文」块（`fold`，与域名/接入指南同一模式）：
  - 正文以 `<pre>` 展示，URL 转成可点击链接
  - HTML 部分以源码文本展示、**绝不渲染**（无脚本执行、无远程图片加载），与既有承诺"系统不会自动访问链接或渲染 HTML"一致；其中的 URL 解码 `&amp;` 后单列为可点击链接，提取漏掉的确认链接也能手动点开
- 面向用户文案均不加句号；中英文案同步

不变项（均为任务红线）

- 不进短信收件箱、不触发通知、不经 AI；`GET /forward-confirmations` 权限不变（admin）
- 存留期与确认记录一致：同一条 `gv_verifications` 记录、同 24h TTL，`pruneConfirmations` 一并清理，不产生无限堆积
- 未动 `EMAIL_MAX_RAW_BYTES`、其他插件、通知逻辑、后端确认流程之外的行为
- 版本 0.2.28 → 0.2.29（package.json；src/version.ts 跟随 package.json，无需改动）

## 回归测试

`test/gv-confirmation-storage.integration.test.ts`（新增 describe，4 个用例）

- 真实格式样本（vf- 链接只在 HTML、正文无码、含 smsinbox@1791147.xyz）：text/html 全文存下、面板读路径读到全文；`vf-` 链接照 0.2.28 行为抓到、域名数字仍不当码（code null）
- CONTENT_KEY 密封部署：全文密封存下（enc1:）且可读
- 旧记录（payload 只有 code/link）兼容：text/html 为 null，code/link 正常读出
- 过期清理：`pruneConfirmations` 在 TTL+1h 后连同邮件一起删掉整条记录

`test/site-consistency.test.ts`

- GV 面板 fold 清单断言更新（六个稀有面 → 七个，加入 `gv.guide.confirmationMail`）

## 验证

- `npx tsc --noEmit` 干净
- `npm test -- --maxWorkers 1` 全量：42 文件 707 测试全部通过

## 边界

- 只动 GV 转发确认这一处；未动生产 D1、未部署
- 只开 PR（#141），未合 main

DONE
