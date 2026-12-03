# 复制部署：机密以明文变量进 Worker

Roye 的要求：GitHub 仓库机密保持是机密（继续放仓库 secrets 里），但部署到
Worker 之后，在 Cloudflare 面板 Variables 里要显示为明文变量，不要显示成
密钥（secret_text，掩码）。她要在面板里直接看到值。

## 做法

`scripts/deploy-copy-plain-vars.sh` 只做复制部署（OXI SI 那份），不碰原站：

1. 先调 Cloudflare API 删掉复制 Worker 上同名的 6 个 secret（全新复制没有，
   404 当没事；这步是防绑定类型冲突——同名 secret 和 plain_text var 不能并存）
2. 一次 `wrangler deploy --var NAME:VALUE` 把 6 个值以明文变量带上去
   （wrangler 会把 CLI 传的 `--var` 存成 plain_text 绑定；代码里读 `env.X`
   的方式不变，secret 和 var 在 Worker 里都是 env 绑定）
3. 再调 API 查最新部署版本的 bindings，确认 6 个全是 plain_text、没有
   secret_text。只打印名字和类型，不打印值

6 个值：ADMIN_USERNAME、ADMIN_PASSWORD、AI_MODEL、DEVICE_JWT_SECRET、
GH_CLIENT_ID、GH_CLIENT_SECRET。值只通过环境变量 `COPY_*` 进脚本，不落盘、
不打印；脚本里不要开 `set -x`。

## 原站不动

原站（Agents 的 smsinbox）仍走 `.github/workflows/deploy.yml`，5 个值继续用
`wrangler secret put` 同步成 secret，`wrangler.jsonc` 里 `secrets.required`
也原样留着。原站下次部署要不要一起改明文，等 Roye 定——那时要一起改
deploy.yml 和 wrangler.jsonc，不要只改一边。

## 复制部署线怎么用

值拿到后，在 hwsg 上跑（OXI SI 的令牌和账号 ID）：

```bash
CLOUDFLARE_ACCOUNT_ID=<OXI SI 账号 ID> \
CLOUDFLARE_API_TOKEN=<OXI SI 的 Workers Shared 令牌> \
COPY_ADMIN_USERNAME=... COPY_ADMIN_PASSWORD=... \
COPY_AI_MODEL=... COPY_DEVICE_JWT_SECRET=... \
COPY_GH_CLIENT_ID=... COPY_GH_CLIENT_SECRET=... \
scripts/deploy-copy-plain-vars.sh
```

复制的 wrangler 配置（D1 database_id、cron）如果和 `wrangler.jsonc` 不一样，
部署线先准备好一份复制配置，用 `WRANGLER_CONFIG=<那份配置>` 传进来。
D1 数据搬运、cron 腾位、sync-admin 不归这个脚本管，仍按复制部署线的原计划走。

## 核验方法（只读，原站已实测过这条路）

最新部署版本的 bindings 在这里看：

```
GET /accounts/{id}/workers/scripts/{name}/versions?page=1&per_page=1
GET /accounts/{id}/workers/scripts/{name}/versions/{version_id}
→ result.resources.bindings 里每项的 name 和 type
```

2026-12-04 在原站上实测过：`plain_text` 的只有 RETENTION_DAYS、CONTENT_KEY，
5 个 workflow 机密加 DEVICE_JWT_SECRET 全是 `secret_text`——和面板看到的一致。
复制部署完用同样方法核：6 个全是 `plain_text` 才算完。
