<p align="center">
  <img src="images/logo.png" alt="SMSinBox logo" width="128" />
</p>

<h1 align="center">SMSinBox</h1>

<p align="center">
  <strong>自部署短信收件箱</strong> · 跑在 Cloudflare Workers 上<br/>
  手机把短信转到你自己的云端，网页里查看、搜验证码、再推送到别处
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Cloudflare-Workers-F38020?style=flat-square&logo=cloudflare" alt="Workers" />
  <img src="https://img.shields.io/badge/Cloudflare-D1-F38020?style=flat-square&logo=cloudflare" alt="D1" />
  <img src="https://img.shields.io/badge/Node.js-20+-339933?style=flat-square&logo=nodedotjs" alt="Node" />
  <img src="https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript" alt="TypeScript" />
</p>

<p align="center">
  <a href="https://github.com/chuyiyue/SMSinBox">GitHub</a>
</p>

---

## 这是什么？

想象你有好几张 SIM 卡、几部手机，验证码短信总在「当时不在身边」的那台手机上。  
**SMSinBox** 让手机（或路由器脚本）把收到的短信 **HTTPS POST** 到你自己部署的 Cloudflare Worker；内容写入你自己的 **D1 数据库**；你在网页收件箱里实时查看、搜索、一键复制验证码，也可以继续推到 Telegram、企业微信等。

- 只有 **一个管理员**，没有公开注册，也不能加第二个用户。
- 数据在你自己的 Cloudflare 账号里；应用日志不会记录短信正文、验证码、token 或密码。
- 前端是静态 HTML/CSS/JS，**没有复杂构建**；后端就是一个 Worker。

> 本文按仓库 **main** 分支当前代码编写（见文末版本说明），面向「会复制命令、但不熟悉 Cloudflare」的读者。完整命令可直接复制。

![从手机到收件箱的概览](images/overview-flow.png)

---

## 目录

- [功能一览](#功能一览)
- [体系结构](#体系结构)
- [你需要准备什么](#你需要准备什么)
- [从零部署到可用](#从零部署到可用)
- [配置说明](#配置说明)
- [设备端怎么接](#设备端怎么接)
- [部署之后建议做的事](#部署之后建议做的事)
- [插件框架 v3](#插件框架-v3)
- [常见问题](#常见问题)
- [本地开发（简短）](#本地开发简短)
- [相关文档](#相关文档)

---

## 功能一览

| 模块 | 你能做什么 |
|------|------------|
| 短信接入 | 每台设备一条推送链接，也可使用 Bearer / 设备 JWT；iOS 快捷指令、Android [SmsForwarder](https://github.com/pppscn/SmsForwarder)、OpenWrt 脚本或任意 HTTP 客户端都能上报 |
| 网页收件箱 | 新短信近似实时到达（SSE）；按正文 / 号码 / 验证码搜索；按设备、时间筛选；验证码一键复制 |
| 验证码识别 | 先用正则提取；识别不到时可用 Workers AI 兜底（需 AI 绑定；本地没有绑定时会跳过 AI） |
| 短信翻译 | 可选：把新短信译成你在系统管理里选的界面语言（简中 / English） |
| 推送通知 | Telegram、企业微信、Bark、邮件（Webhook / SMTP / Resend）、通用 Webhook、NotifyX、飞书、钉钉；可备注、启停、测试发送；有推送历史 |
| 设备管理 | 分组、侧栏置顶（最多 5 台）、平台类型、最近上报；推送链接可轮换 / 撤销 |
| API 与 MCP | 对外 REST（`/api/ext/v1`）与 MCP（`/mcp`）；Token 可命名、轮换、按权限与设备范围授权 |
| 账号安全 | 单管理员密码登录；可选 TOTP 两步验证（含恢复码）；可选 GitHub OAuth（绑定后可跳过两步验证） |
| 数据控制 | 可选 `CONTENT_KEY` 对正文等做 AES-GCM 加密；默认保留约 90 天，由定时任务清理 |

短信内容会发送到 Workers AI 做翻译与验证码识别。

<p align="center">
  <img src="images/login.png" alt="SMSinBox 登录页" width="800" />
</p>

<p align="center"><sub>以上界面截图来自本地演示实例，短信与设备均为示例数据。</sub></p>

<p align="center">
  <img src="images/inbox.png" alt="网页收件箱" width="900" />
</p>

---

## 体系结构

```mermaid
flowchart LR
  phone["手机 / 路由器<br/>短信上报"] -->|HTTPS POST| worker["Cloudflare Worker<br/>API + 静态页面"]
  browser["浏览器<br/>收件箱 / 管理"] -->|HTTPS| worker
  worker --> d1["Cloudflare D1<br/>短信与配置"]
  worker --> ai["Workers AI<br/>验证码 / 翻译"]
  worker --> push["推送渠道<br/>Telegram / 企微 / Bark 等"]
```

![架构图](images/architecture.png)

一句话：

1. **手机** 把短信 POST 到 Worker（推送链接或 Bearer）。
2. **Worker** 写入 **D1**，必要时调用 **Workers AI**，再按你配置的渠道 **推送通知**。
3. 你打开同一个 Worker 上的 **网页**（`public/` 静态资源），用 Cookie 会话登录后查看。

定时任务：Worker 配置了每 **5 分钟** 触发一次的 Cron；真正清理过期短信 / 推送历史时，会判断距上次清理是否已满约 24 小时（保留天数由 `RETENTION_DAYS` 控制，默认 `90`）。

---

## 你需要准备什么

| 准备项 | 说明 |
|--------|------|
| Cloudflare 账号 | [免费账号](https://dash.cloudflare.com/sign-up) 即可试用 Workers + D1 |
| 本机环境 | **Node.js 20+**、npm、能访问外网的终端 |
| （推荐）自定义域名 | 可先用自动分配的 `*.workers.dev`；以后再在 Cloudflare 给 Worker 绑域名 |
| （可选）手机端工具 | iPhone：系统「快捷指令」；Android：[SmsForwarder](https://github.com/pppscn/SmsForwarder) |
| （可选）推送目标 | 例如 Telegram Bot Token、企业微信机器人 Webhook 等 |

你 **不需要** 自己买服务器、装 Docker，也不需要会 React / 前端打包。

![部署检查清单](images/checklist.png)

---

## 从零部署到可用

下面以 **本机 Wrangler 命令行** 为主路径（最稳、最好排查）。GitHub Actions 自动部署见后文「方式 B」。

```mermaid
flowchart TD
  A["准备账号与 Node 20+"] --> B["克隆并 npm ci"]
  B --> C["wrangler login"]
  C --> D["创建 D1 数据库"]
  D --> E["应用迁移"]
  E --> F["设置机密"]
  F --> G["deploy"]
  G --> H["sync-admin"]
  H --> I["浏览器登录"]
  I --> J["添加设备并接手机"]
```

![部署流程图](images/deploy-flow.png)

### 第 0 步：克隆仓库

```bash
git clone https://github.com/chuyiyue/SMSinBox.git
cd SMSinBox
npm ci
```

### 第 1 步：登录 Cloudflare

```bash
npx wrangler login
```

终端会打开浏览器，用你的 Cloudflare 账号授权。成功后本机就有 Wrangler 凭证了。

> **控制台等价理解（不必死记菜单名）：**  
> 之后创建的 Worker 名称默认是 `smsinbox`（见 `wrangler.jsonc` 的 `name`），D1 库名也是 `smsinbox`。你也可以在 Cloudflare 仪表盘的 Workers / D1 区域看到同名资源。

### 第 2 步：创建 D1 数据库（只需一次）

```bash
npx wrangler d1 create smsinbox
```

命令会打印一个 `database_id`（UUID）。

- 多数情况下 **`wrangler.jsonc` 里的 `database_id` 可以留空**，Wrangler 会按数据库名 `smsinbox` 绑定。
- 如果后面 `deploy` 提示找不到数据库，再把 UUID 填进 `wrangler.jsonc` → `d1_databases` → `database_id`。

### 第 3 步：应用数据库迁移（先迁移，再部署）

```bash
npx wrangler d1 migrations apply smsinbox --remote
```

迁移文件在 `migrations/`，按文件名从 `0001_init.sql` 一直到 `0022_notify_outbox.sql`。  
其中推送链接的字段与唯一索引由 `migrations/0005_device_push.sql` 引入，发布清单见 `docs/RELEASE_IOS_V2.md`。
**一定要先跑完迁移，再部署 Worker**——新代码会读新列；库还没升级时部署会踩坑。

### 第 4 步：设置必填机密

管理员账号 **不是** 打开网站后「注册」出来的。  
部署时你把用户名/密码写成 Worker 机密，再用脚本写入 D1 里唯一的管理员行。**运行时登录只查数据库，不再用机密「现场建号」。**

```bash
# 想好用户名和一段足够长的密码（建议放进密码管理器）
export ADMIN_USERNAME='你的用户名'
export ADMIN_PASSWORD='一段足够长的密码'

# 从标准输入写入，避免密码出现在 shell 历史里
printf '%s' "$ADMIN_USERNAME" | npx wrangler secret put ADMIN_USERNAME
printf '%s' "$ADMIN_PASSWORD" | npx wrangler secret put ADMIN_PASSWORD

# 强烈建议：设备 JWT 签名密钥
openssl rand -base64 32 | npx wrangler secret put DEVICE_JWT_SECRET
```

可选（推荐生产开启内容加密）：

```bash
openssl rand -base64 32 | npx wrangler secret put CONTENT_KEY
```

> **警告：** `CONTENT_KEY` 一旦用于加密，**更换或清空后旧短信无法解密**。改之前先备份 D1。第一次检测到可用密钥后，系统会持久化「必须加密」保护；之后缺密钥时新短信可能返回 503，而不会静默退回明文。

可选：GitHub 登录、自定义 AI 模型名——见 [配置说明](#配置说明)。

### 第 5 步：部署 Worker

```bash
npx wrangler deploy
```

成功后终端会给出类似 `https://smsinbox.<你的子域>.workers.dev` 的地址。先记下来。

### 第 6 步：同步管理员到数据库（关键！）

```bash
# 需要本 shell 里仍有第 4 步导出的 ADMIN_USERNAME / ADMIN_PASSWORD
npm run sync-admin
```

这一步把用户名和密码哈希写入远程 D1 的唯一管理员行。  
**若跳过这一步，网页会提示先完成部署同步，无法登录。**

### 第 7 步：打开网站并登录

1. 浏览器打开上一步的 `*.workers.dev` 地址（或你绑好的自定义域名）。
2. 在登录页填写 **同一套** `ADMIN_USERNAME` / `ADMIN_PASSWORD`。
3. 登录成功后会进入收件箱。

侧栏大致包括：**收件箱**、**设备列表**、**推送渠道**、**API 与 MCP**、**系统管理**。

<p align="center">
  <img src="images/devices.png" alt="设备列表" width="900" />
</p>

### 第 8 步：添加第一台设备并验证

1. 打开 **设备列表** → 添加设备（名称随意；签名密钥可留空）。
2. 立刻复制页面给出的 **推送链接**（以及如需 Android Bearer 时的 token）。
3. 按下一节把手机接上；或在设备页点「发送测试消息」（这是 **服务器写入一条测试记录**，不会让运营商给你的手机发短信）。
4. 回到收件箱，应能看到测试/真实短信。

---

### 方式 B：GitHub Actions 自动部署（可选）

适合「改完代码推到 `main` 就自动上线」。工作流文件：`.github/workflows/deploy.yml`。

**一次性准备：**

1. 仍要先有 D1 库 `smsinbox`（可用本机 Wrangler 创建一次）。
2. 在仓库 **Settings → Secrets and variables → Actions** 配置至少：
   - `CLOUDFLARE_API_TOKEN`（需 Workers + D1 编辑权限）
   - `CLOUDFLARE_ACCOUNT_ID`（你的账号 ID，在 Cloudflare 仪表盘可查）
   - 建议同时配置 `ADMIN_USERNAME`、`ADMIN_PASSWORD`（两者都非空时，流水线会在部署后同步机密并执行 `sync-admin`）
3. 流水线 **不会** 自动同步 `DEVICE_JWT_SECRET` / `CONTENT_KEY`——请仍用本机 `wrangler secret put` 设好。

推送到 `main` 或手动 `workflow_dispatch` 后，流水线会：安装依赖 → 跑测试 →（可选）同步 OAuth / AI 机密 → 远程迁移 → `wrangler deploy` →（若管理员两机密都有）同步管理员。

更细的机密表见仓库内 [`docs/DEPLOY_SECRETS.md`](https://github.com/chuyiyue/SMSinBox/blob/main/docs/DEPLOY_SECRETS.md)。

---

### 绑定自定义域名（可选）

部署成功后，可在 Cloudflare 仪表盘里给该 Worker 增加自定义域名 / 路由，使页面和 API 都走例如 `https://sms.example.com`。  
具体菜单名称随控制台改版可能变化，原则是：**域名所在 zone 与 Worker 同属一个 Cloudflare 账号，并把主机名指到这个 Worker**。绑好后，iOS / Android 里的推送地址也要改成新域名。

---

## 配置说明

只写 **变量名和用途**，不要把真实密钥提交到 Git 或贴进聊天。

### 绑定（`wrangler.jsonc`）

| 绑定 | 类型 | 用途 |
|------|------|------|
| `DB` | D1 | 业务数据库，库名 `smsinbox` |
| `ASSETS` | Assets | `public/` 静态页面 |
| `AI` | Workers AI | 翻译兜底、验证码 AI 识别；本地没有绑定时相关路径会跳过 |

### 普通变量（`vars`）

| 变量 | 默认 | 用途 |
|------|------|------|
| `RETENTION_DAYS` | `90` | 短信与推送历史保留天数 |
| `CONTENT_KEY` | 空字符串占位 | 真正启用加密时请用 **Secret** 覆盖，不要把密钥明文写进仓库 |
| `CONTENT_ENCRYPTION_REQUIRED` | 未设置 | 设为 `true` 时可强制要求可用的 `CONTENT_KEY`（只能加强保护，不能关掉库里已打开的保护标记） |

### Worker 机密（Secrets）

| 变量 | 是否必填 | 用途 |
|------|----------|------|
| `ADMIN_USERNAME` | **是** | 管理员用户名的来源；部署时同步进 D1；**登录时与库中用户名比对**（运行时不会用它新建账号） |
| `ADMIN_PASSWORD` | **是** | 管理员密码的来源；同步进 D1 的密码哈希。界面上的「改密码」入口默认隐藏——**改密 = 改机密后重新 `sync-admin`（或走 Actions）** |
| `DEVICE_JWT_SECRET` | 强烈建议 | 设备 JWT 签名密钥（建议 `openssl rand -base64 32`）。未设置时会用/生成库内随机值；**更换会使已签发 JWT 失效**（旧随机 Bearer 仍可能可用） |
| `CONTENT_KEY` | 否 | 32 字节 base64；开启后加密短信正文、验证码、部分密钥字段等 |
| `GH_CLIENT_ID` / `GH_CLIENT_SECRET` | 否 | 成对设置后才启用 GitHub OAuth；回调地址为 `https://<你的域名>/api/v1/auth/github/callback` |
| `AI_MODEL` | 否 | 翻译兜底与验证码识别共用的对话模型名；不设则用代码内置默认 |

短信去重若需独立密钥，见仓库 [`docs/DEDUP.md`](https://github.com/chuyiyue/SMSinBox/blob/main/docs/DEDUP.md) 中的 `DEDUP_KEY` 说明。

### 本地开发文件

复制 `.dev.vars.example` → `.dev.vars`（已被 gitignore）。  
注意：本地 **`wrangler dev` 登录不会读取 `ADMIN_*` 自动建管理员**；本地库需要自行插入管理员行。`npm run sync-admin` 只写 **远程** 库。

---

## 设备端怎么接

设备页里的「接入指引」有分平台步骤。下面是精简版。

### 两种上报方式（不要混用钥匙）

| 方式 | 典型用途 | 地址 / 认证 |
|------|----------|-------------|
| **推送链接** | iOS 快捷指令（推荐） | `POST https://<域名>/api/v1/ingest/<密钥>`，Header 只要 `Content-Type: application/json`，**不要**加 `Authorization` |
| **Bearer** | Android SmsForwarder、旧快捷指令 | `POST https://<域名>/api/v1/sms`，Header：`Authorization: Bearer <token>` |

请求体 JSON 大致为：

```json
{
  "from": "10086",
  "content": "您的验证码是 123456",
  "timestamp": 1733385600
}
```

把 **推送链接** 当成 Bearer 发到 `/api/v1/sms` **不会成功**——两把钥匙各走各的门。

创建设备后，若迁移已包含 `0012` 且服务端保存了加密的推送密钥，设备列表可再次显示推送链接；很老的设备若从未存过该字段，需要 **轮换一次** 之后才能随时查看。推送链接等同设备密钥，**不要发到聊天或工单**；泄露了立刻在设备页「轮换」。

### iOS（快捷指令）

1. 在设备页复制该设备的 **推送链接**。
2. 在 iPhone 上打开已签名分享（推荐）：  
   https://www.icloud.com/shortcuts/f7880f724c5443aebffc1ab5c5b7788f  
3. 导入后只粘贴推送链接。
4. 打开「自动化」，打开开关，选择立即运行，**关闭「运行前询问 / 运行前确认」**。
5. 触发条件必须有匹配规则（系统不允许真正的「全部短信」）。接近全量可用「信息包含一个空格」；只要验证码可改成包含「验证码」和 `code`。
6. JSON 里 `from` 绑「信息 › 发件人」，`content` 绑「信息 › 内容」（不要用「快捷指令输入」）。
7. 手机需开机联网；**重启后先解锁一次** 自动化才会继续跑。不支持彩信（MMS）。

更细的版本差异、手动重建动作、失败通知对照表见：  
[`docs/ios-setup.md`](https://github.com/chuyiyue/SMSinBox/blob/main/docs/ios-setup.md)。

> 仓库 `shortcuts/` 里还有未签名备用文件；iOS 15+ 经常拒绝导入。优先用上面的 iCloud 链接，不要关掉系统签名检查，也不要用来路不明的其它分享。

### Android（SmsForwarder）

1. 安装 [SmsForwarder](https://github.com/pppscn/SmsForwarder)，授予短信等权限。
2. 添加 Webhook / 网络通道：
   - URL：设备页给出的 `https://<域名>/api/v1/sms`
   - Header：`Authorization: Bearer <设备 token>`，以及 `Content-Type: application/json`
3. 请求体使用设备页「API 配置」模板（常见占位：`{{FROM}}`、`{{SMS}}`、`{{RECEIVE_TIME}}`）。
4. 用 App 自带测试或另一台手机发短信，到网页收件箱确认。

### 通用 curl 自测（推送链接）

```bash
curl -sS -X POST 'https://<你的域名>/api/v1/ingest/<密钥>' \
  -H 'Content-Type: application/json' \
  -d '{"from":"10000","content":"测试验证码 654321","timestamp":'"$(date +%s)"'}'
```

返回里带 `"ok":true` 且收件箱出现记录，即通路正常。

---

## 部署之后建议做的事

1. **开启 TOTP**（系统管理 → 两步验证）：保存恢复码到离线位置。  
2. **（可选）绑定 GitHub OAuth**：只允许你绑定的那个数字 GitHub ID 登录；GitHub 登录会跳过两步验证。  
3. **配置推送渠道**（Telegram 等），点测试发送确认。  
4. **（可选）签发 API / MCP Token**，按最小权限勾选。  
5. 生产加固：给 `ADMIN_PASSWORD` 用长随机口令；设置 `CONTENT_KEY`；需要时用 [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/) 再包一层。

<p align="center">
  <img src="images/notify.png" alt="推送渠道配置" width="900" />
</p>
<p align="center">
  <img src="images/settings.png" alt="系统管理" width="900" />
</p>
<p align="center">
  <img src="images/api-mcp.png" alt="API 与 MCP" width="900" />
</p>

---

## 常见问题

**登录提示还没同步 / 打不开后台？**  
确认已执行 `npm run sync-admin`，且 shell 里的 `ADMIN_USERNAME` / `ADMIN_PASSWORD` 与 `secret put` 的一致。

**忘记网页密码怎么办？**  
没有「忘记密码」邮件。把 `ADMIN_PASSWORD` 机密改成新值，再执行一次 `sync-admin`（或依赖 Actions 同步）。系统管理里的改密表单默认隐藏。

**部署后接口报错、缺列？**  
多半是 **先 deploy 后迁移**。先 `npx wrangler d1 migrations apply smsinbox --remote`，确认已到最新迁移，再重新 deploy。

**收件箱一直空？**  
先在设备页发「测试消息」确认网页链路；再查手机是否真的 POST 成功（iOS 看快捷指令通知，Android 看 SmsForwarder 日志）。确认用的是这台设备自己的推送链接 / Bearer，没有粘贴空格或旧链接。

**iOS 每条短信都要点确认？**  
自动化仍开启了「运行前询问 / 运行前确认」。关掉它，并选立即运行。

**重启 iPhone 后不再转发？**  
解锁一次。自动化在重启后的首次解锁前不会跑。

**银行短码没进来？**  
「包含一个空格」匹配不到没有空格的正文。把条件改成「验证码」/`code` 或短码里一定有的词。过滤在手机本地完成。

**开启加密后搜不到很早的短信？**  
加密开启后，关键词搜索只解密最近约 500 条匹配；请先按设备或号码缩小范围。

**更换 CONTENT_KEY 后收件箱乱码 / 无法解密？**  
预期行为。旧密文无法用新密钥解密。应先备份再改；误改只能从备份恢复。

**Workers / D1 免费额度？**  
免费套餐有每日请求与读写限制。收件箱页面常开时 SSE 会持续产生读取；每条新短信大约写入多行。请按自己用量查看 Cloudflare 账单/用量页，这不是配置写错。

**推送链接是不是会进 Cloudflare 日志？**  
应用层会把路径打码成 `/api/v1/ingest/:secret`，但平台 Observability / `wrangler tail` 仍可能看到完整 URL 路径。支持 Header 的客户端优先用 Bearer；怀疑泄露就立刻轮换。

---

## 本地开发（简短）

```bash
cp .dev.vars.example .dev.vars
npm run db:migrate:local
# 本地需自行向本地 D1 插入管理员行后再登录
npm run dev
```

常用命令：

| 命令 | 作用 |
|------|------|
| `npm run dev` | 本地 `wrangler dev` |
| `npm test` | Vitest（含本地 D1 集成测试，不连生产） |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run db:migrate:local` / `remote` | 应用迁移 |
| `npm run sync-admin` | 把 `ADMIN_*` 写入 **远程** 管理员行 |
| `npm run cf-typegen` | 按 `wrangler.jsonc` 重新生成类型 |

提交前建议：`npm test` 与 `npx tsc --noEmit`。

---

## 插件框架 v3

插件与主程序共同构建、共同部署（取消运行时挂载、远程 Worker 插件、RPC、在线安装市场、动态代码执行）。唯一构建变量是小写 `plugin`：

```bash
plugin=none npm run build                      # 纯核心
plugin=google-voice,sms-activation npm run build
plugin=all npm run build                        # 默认
```

未设置 / 空 / 纯空白 / `all` = 全部稳定插件；`none` = 零插件；未知 ID、空列表项、保留字混用 → 构建失败（不静默回退）。新安装插件默认停用；停用/未就绪返回 `PLUGIN_DISABLED`，未构建返回 404。详见 [docs/PLUGINS.md](docs/PLUGINS.md)。

---

## 相关文档

| 文档 | 内容 |
|------|------|
| [`docs/ios-setup.md`](https://github.com/chuyiyue/SMSinBox/blob/main/docs/ios-setup.md) | iOS 快捷指令完整接入与排障 |
| [`docs/DEPLOY_SECRETS.md`](https://github.com/chuyiyue/SMSinBox/blob/main/docs/DEPLOY_SECRETS.md) | GitHub Actions 仓库机密说明 |
| [`docs/RELEASE_IOS_V2.md`](https://github.com/chuyiyue/SMSinBox/blob/main/docs/RELEASE_IOS_V2.md) | 迁移顺序、发布与回滚注意 |
| [`docs/DEDUP.md`](https://github.com/chuyiyue/SMSinBox/blob/main/docs/DEDUP.md) | 短信去重与幂等 |
| [`shortcuts/README.md`](https://github.com/chuyiyue/SMSinBox/blob/main/shortcuts/README.md) | 快捷指令模板说明 |

---

## 版本与来源

- 本文描述对应上游仓库：[chuyiyue/SMSinBox](https://github.com/chuyiyue/SMSinBox)
- 文档依据的 **main** 提交：`0cb7d7fb7b29e52daa416c8307234911d63c70f6`（`package.json` version **0.2.3**）
- 未合并功能分支上的实验能力 **不会** 写成「默认部署已包含」

欢迎 Issue / PR。部署时请保管好自己的机密，不要把密钥贴进公开讨论区。

<p align="center"><sub>SMSinBox · Built on Cloudflare Workers</sub></p>
