# REPORT-CHANNEL-BADGE

## 任务
推送渠道卡片名字与备注换位：备注（用户起的渠道名）做主标题并呈徽章（pill）样式，类型名（Webhook / 邮件 / Telegram 等）退到下面做小字副标题；无备注时主标题回落为类型名

## 改动
- `public/notify.js` `renderChannel`：标题区两行换位。主标题 `span.channel-name.badge` 显示 `channel.note || kindName`（徽章内只放名字，不含 kind 标识符）；副标题 `.channel-hint` 显示类型名 `meta.label()`。图标、启用状态点、收件人行、2x2 操作按钮均未动；启停按钮 aria-label 仍用类型名
- `public/css/pages.css`：`.channel-name` 改为徽章内布局规则（`justify-self: start; max-width: 100%; overflow-wrap: anywhere`），pill 视觉（圆角 `--r-pill`、底色 `--bg-sunken`、字色 `--text-2`、字号 `--fs-xs`、600 字重）直接复用 components.css 的共享 `.badge` 类，未另造视觉语言；副标题沿用原 `.channel-hint` 小字灰色样式
- `package.json`：版本 0.2.32 → 0.2.33（`src/version.ts` 读取 package.json，无需改动）

## 验证
- `npx tsc --noEmit` 干净
- `npm test -- --maxWorkers 1` 全量 42 文件 / 708 测试全部通过（无测试断言旧的标题顺序，无需更新测试）
- `npx wrangler deploy --dry-run` 本地构建打包成功（未部署）
- 本地静态服务 + headless Chromium 实测（API mock，4 条渠道：有备注 / 无备注 / 超长备注 / 停用）：
  - 主标题为备注名且为 pill 徽章（border-radius 999px、bg rgb(240,240,242)、12px/600），副标题小字为类型名（OnPush CMCC 徽章 + Webhook 副标题）
  - 无备注渠道主标题回落为「邮件」，仍是徽章样式
  - 超长备注名在徽章内换行，无横向溢出（scrollWidth ≤ clientWidth，徽章 right ≤ 卡片 right）
  - 徽章内不含 kind 标识符；启用/停用状态点（idle 灰点）、收件人行（不含 token）、2x2 操作按钮（编辑/测试/禁用或启用/删除）均正常
- 面向用户文案未改动，末尾无句号

DONE
