# GitHub Actions 部署机密

在 GitHub 仓库的 **Settings → Secrets and variables → Actions** 中添加以下 repository secrets：

| Secret 名称 | 用途 |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | Wrangler 部署和应用 D1 迁移；令牌需要 Workers 和 D1 编辑权限。 |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare 账号 ID，例如 `<cloudflare-account-id>`。在 Cloudflare 控制台的账号概览里复制，不要把真实值写进仓库。 |
| `GH_CLIENT_ID` | GitHub OAuth App 的 Client ID。 |
| `GH_CLIENT_SECRET` | GitHub OAuth App 的 Client Secret。 |
| `AI_MODEL` | 统一 AI 模型名：翻译兜底与验证码识别共用这一个模型。部署时同步为同名 Worker secret，代码读到就用它；不设置时用代码内置默认值 `@cf/google/gemma-4-26b-a4b-it`。 |
| `ADMIN_USERNAME` | 管理员登录用户名的唯一来源。流水线把它同步为同名 Worker secret，并在部署后写入 D1 里唯一的管理员行。运行时登录不读这个值。 |
| `ADMIN_PASSWORD` | 管理员密码的唯一来源。同步方式与 `ADMIN_USERNAME` 相同。改密码就是改这个仓库机密后重新部署。没有忘记密码工具。 |

GitHub 登录不使用 `ADMIN_USERNAME`。能登录的只有系统设置里绑定的数字 GitHub ID；GitHub 登录仍然跳过两步验证。两个 `GH_` 机密缺一则 GitHub 登录关闭。

GitHub OAuth App 的回调地址应为部署站点的 origin 加上固定路径，例如：

```text
https://<your-domain>/api/v1/auth/github/callback
```

如果登录同时走 `*.workers.dev` 和自定义域名，两边都要配成各自 origin 的这条路径。回调地址必须和实际打开登录页的 origin 一致。

部署工作流在推送到 `main` 或手动触发时运行：安装依赖、测试、将已设置的 OAuth secrets 同步到 Worker，再应用远程 D1 迁移并部署。部署之后，若 `ADMIN_USERNAME` 与 `ADMIN_PASSWORD` 两个仓库机密都非空，流水线先把它们写成同名 Worker secret，再执行 `npm run sync-admin`，按「唯一一行」规则把用户名和密码哈希写入管理员行。任一为空则整段跳过，不报错，也不覆盖已有 Worker secret 或管理员行。OAuth 与 `AI_MODEL` 对应的 repository secret 为空或未设置时，工作流同样跳过该项，不会用空值覆盖已有 Worker secret。Cloudflare API token 和账号 ID 则必须配置，Wrangler 才能连接 Cloudflare。

本地手动部署仍可沿用 README 中的 Wrangler 命令。若启用 GitHub OAuth，在本地部署前需要自行用 `npx wrangler secret put` 设置 Worker secrets：`GH_CLIENT_ID` 和 `GH_CLIENT_SECRET`（流水线会把仓库机密 `GH_CLIENT_ID` / `GH_CLIENT_SECRET` 同步成这两个）。管理员用户名与密码的来源是仓库机密 `ADMIN_USERNAME` / `ADMIN_PASSWORD`：流水线在两者都非空时同步到 Worker，并在部署后写入管理员行。本地 `wrangler dev` 不会在登录时建管理员；远程同步脚本只打 `--remote`。`AI_MODEL` 同理：流水线会把仓库机密 `AI_MODEL` 同步成同名 Worker secret；仓库机密为空时跳过，Worker 继续用内置默认模型。

## 平台日志与推送凭证

应用层的日志脱敏只覆盖应用自己写出的日志，不覆盖平台日志：

- 应用层已做的事：请求日志把推送链接路径记为 `/api/v1/ingest/:secret`（不记原始 URL、不记查询串）；通知失败的错误文本会先脱敏（Telegram token、`key=`、`access_token=`、`sign=` 等参数、推送凭证）再记入日志和推送记录；所有 JSON 响应都带 `Cache-Control: no-store`，PWA 也不缓存 `/api/`。
- 平台层仍可能记录完整 URL：`wrangler.jsonc` 里 `observability.redact_query_string: true` 只脱敏查询字符串，而推送凭证在 URL 的路径段里（`/api/v1/ingest/<凭证>`），所以 Workers Observability、Logpush、`wrangler tail`，以及经过的代理或外部监控，仍可能把完整推送链接记下来。应用层无法保证这些地方不记。
- 建议：支持 Header 的客户端优先用 Bearer 方式（`POST /api/v1/sms`），不要把凭证放 URL 里；怀疑某条推送链接泄露时，立即在设备管理里轮换或撤销它（旧链接立即失效，不影响其他设备和 Bearer 凭证）；限制能查看 Workers 日志和 Logpush 目标的人员与保留期，Logpush 的目标存储按敏感数据管理；不要为此关闭可观测性，排障还需要它。
