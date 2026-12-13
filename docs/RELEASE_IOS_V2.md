# iOS v2 发布清单

本地准备完成。本次不执行生产部署，不推送远程，不签名快捷指令，不填写 iCloud 链接。

发布对象是已经在 `main` 上的推送链接、统一快捷指令和设备页。操作者按下面的顺序自己部署。先迁移再部署。

## 这次要带上的迁移

按文件名顺序应用 `migrations/` 里的全部文件：

- `0001_init.sql`
- `0002_notify.sql`
- `0003_message_encryption.sql`
- `0004_users.sql`
- `0005_device_push.sql`
- `0006_single_user.sql`
- `0007_totp.sql`
- `0008_device_identity.sql`
- `0009_api_tokens.sql`
- `0010_message_code_source.sql`
- `0011_session_client_info.sql`
- `0012_device_push_secret.sql`
- `0013_api_token_secret.sql`
- `0014_device_pins_groups.sql`
- `0015_device_group_order.sql`
- `0016_notify_channel_note.sql`
- `0017_message_translation.sql`
- `0018_push_logs.sql`
- `0019_user_locale.sql`
- `0020_content_encryption_required.sql`
- `0021_message_dedup.sql`
- `0022_notify_outbox.sql`
- `0023_plugin_framework.sql`
- `0024_google_voice.sql`
- `0025_sms_activation.sql`
- `0026_unified_inbox_sources.sql`
- `0027_inbox_source_preferences.sql`
- `0028_google_voice_v4.sql`
- `0029_google_voice_v5.sql`
- `0030_google_voice_receive_first.sql`
- `0031_sa_poll_stoploss.sql`
- `0032_security_residual_medium.sql`

`0029_google_voice_v5.sql` 只给 Google Voice 的地址表追加 `name`、`revision`、`user_id` 列并新增全局接收规则表（`gv_filter_settings`、`gv_keywords`、`gv_keyword_expansions`）。它把旧账户名称复制到地址名称，不重新启用任何已停用的地址，不删短信，也不改历史关联；过期挑战会话与过期确认记录会被清理。跑之前照常先备份 D1。

`0030_google_voice_receive_first.sql` 只做加法：给 `messages` 追加可空的 `gv_filter_state`、`gv_filter_reason`、`gv_source_state` 三个元数据列，给 `gv_filter_settings` 追加默认关闭的 `filter_enabled`、`strict_source` 两个开关，并新增隔离邮件表 `gv_quarantine`。它不改已有短信（新列全部为 NULL，默认视图照常显示），不删行，不动历史迁移；旧消息按新规则默认全部显示。跑之前照常先备份 D1。

`0031_sa_poll_stoploss.sql` 只做加法：给 `sa_accounts` 追加轮询失败计数、首次失败时间、下次允许请求时间和坏密钥熔断时间戳，给 `sa_orders` 追加失败计数、首次失败时间、人工处置标记和验证码确认成功标记。所有新列都有默认值，不改已有订单与账号，不删行。跑之前照常先备份 D1。

`0032_security_residual_medium.sql` 只做加法：给 `notify_channels` 追加渠道级冷却/熔断列（`next_allowed_at`、`paused_until`、`guard_failures`），给 `sa_orders` 追加可空的 `quote_id`，并新增 `(account_id, provider_activation_id)` 的部分唯一索引（只约束非 NULL，未认领的订单不受影响）。不删行、不改已有数据。跑之前照常先备份 D1。

`0005_device_push.sql` 只追加 `push_token_hash`、`push_revoked_at` 和唯一索引。它不改已有 `token_hash`，不改短信，不删行。SQLite 的唯一索引允许多个 NULL，还没签发推送链接的旧设备可以共存。

`0006_single_user.sql` 只新增 `schema_meta`。它不改推送列，不删短信，也不在 SQL 里挑选管理员。单用户归并在配置的管理员下一次登录时由程序完成：先把其他用户的设备和通知渠道改挂过来，再删除他们的会话和用户行。设备 token、推送链接和历史短信保留。

`0008_device_identity.sql` 只给 `devices` 追加 `platform`（默认 `other`）和 `token_version`（默认 `0`）。它不重写 `token_hash`、不删设备、不删短信；旧设备仍走原来的随机 Bearer（有 secret 的继续校验 HMAC），新设备改用系统签发的 JWT。

`0007_totp.sql` 只给 `users` 追加 TOTP 列（`totp_secret`、`totp_pending_secret`、`totp_pending_created_at`、`totp_enabled_at`、`totp_last_counter`），并新建 `totp_recovery_codes`、`totp_tickets`。它不改已有行、不删短信；未启用两步验证的账号照旧用密码登录。启用后，登录第二步、恢复码和关闭流程走 `/api/v1/auth/totp/*`，详见 README。

`0009_api_tokens.sql` 新增 `api_tokens` 表，为外部 REST API 与 MCP 服务提供独立访问 Token，支持权限与设备范围控制。不改动已有用户、设备和短信表。

`0010_message_code_source.sql` 只给 `messages` 追加 `code_source` 列（`regex` / `workers-ai`，无码为 NULL），并把已有带码短信回填为 `regex`。新 Worker 入库时会写这一列：正则提到码记 `regex`，正则未命中时由 Workers AI 兜底识别并记 `workers-ai`。还没跑过 `0010` 时不要部署这份 Worker。

`0011_session_client_info.sql` 只给 `sessions` 追加 `user_agent` 和 `ip` 两列。登录签发会话时写入，会话管理据此显示浏览器、设备类型和 IP 地址；旧会话两列为 NULL，显示为未知。还没跑过 `0011` 时不要部署这份 Worker。

`0012_device_push_secret.sql` 只给 `devices` 追加 `push_token_enc` 一列：新建/轮换时把推送密钥存一份（配置了 CONTENT_KEY 时密封存储），设备列表据此随时显示明文推送链接，不再只显示一次。旧设备该列为 NULL，界面提示轮换一次后即可随时查看；撤销时清空。还没跑过 `0012` 时不要部署这份 Worker。

`0013_api_token_secret.sql` 只给 `api_tokens` 追加 `token_enc` 一列：新建时把完整 Token 存一份（同样密封规则），令牌列表据此随时显示完整 Token 并可复制。旧令牌该列为 NULL，列表只显示前缀；撤销时清空。还没跑过 `0013` 时不要部署这份 Worker。

`0014_device_pins_groups.sql` 只给 `devices` 追加 `pinned_at`（侧栏置顶时间，NULL 为未置顶，上限 5 台）与 `group_id`（所属分组，NULL 为未分组）两列，并新建 `device_groups` 表（用户自建分组）。还没跑过 `0014` 时不要部署这份 Worker。

`0015_device_group_order.sql` 只给 `device_groups` 追加 `sort_order`（分组排序，分组菜单上移/下移时整表按位置重编号）。还没跑过 `0015` 时不要部署这份 Worker。

`0016_notify_channel_note.sql` 只给 `notify_channels` 追加 `note`（渠道备注，创建时可填、之后可改）。还没跑过 `0016` 时不要部署这份 Worker。

`0017_message_translation.sql` 给 `messages` 追加 `translated_content`（译文，与正文同一套内容加密）和 `source_lang`（明文语言代码），并给 `users` 追加 `translate_enabled`（`INTEGER NOT NULL DEFAULT 0`）。开关默认关闭，新短信这两列保持 NULL，行为与现在一致。打开后，新收到的非简体中文短信在入库前译成简体中文；翻译失败仍照常入库，两列留空。还没跑过 `0017` 时不要部署这份 Worker。

`0018_push_logs.sql` 新建 `push_logs` 表，保留系统推送渠道的短信发送与测试发送结果快照；历史按用户和时间索引，并按 `RETENTION_DAYS` 与短信一同清理。还没跑过 `0018` 时不要部署这份 Worker。

`0019_user_locale.sql` 只给 `users` 追加 `locale`（`TEXT NOT NULL DEFAULT 'zh-CN'`）。没选过语言的账号保持简体中文界面。用户在系统管理里改成 English 后，`PATCH /api/v1/me/preferences` 写入这一列，`GET /api/v1/auth/me` 回显；前端同时记一份 localStorage 镜像，避免下次打开时闪一下中文。还没跑过 `0019` 时不要部署这份 Worker。

`0020_content_encryption_required.sql` 只写 `schema_meta` 的 `content_encryption_required` 标记：仅当历史短信里已有 `encrypted = 1` 的行才写成 `1`。空库和纯明文库保持不写，生产继续明文接收；它不改写、不删除、不重新加密任何短信。标记一旦写入，清理短信、删除设备或改偏好都不会清除它；这是“开启加密后不能再退回明文”的落地点。还没跑过 `0020` 时不要部署这份 Worker。

新 Worker 会读取推送列、TOTP 列、`translate_enabled`、`locale` 和 `content_encryption_required` 标记。数据库还没跑过 `0005` / `0007` / `0008` / `0009` / `0010` / `0011` / `0012` / `0013` / `0014` / `0015` / `0016` / `0017` / `0018` / `0019` / `0020` 时不要部署这份 Worker。旧 Worker 不读这些列，所以先迁移再部署是安全的。

`0021_message_dedup.sql` 增加去重指纹、密钥版本与设备级幂等标识。发布顺序、密钥切换和历史回填见[短信去重与幂等](DEDUP.md)。

## 已在本地完成

- `npm test` 含 `test/release.integration.test.ts`。该文件用本地 D1 应用上述迁移，再走登录、旧行补签、Bearer、推送链接、轮换、撤销、HMAC、删除和保留任务。
- `npx tsc --noEmit`。
- 应用日志把 `/api/v1/ingest/<密钥>` 收成 `/api/v1/ingest/:secret`，不记录查询串。
- 推荐安装走文档中的 iCloud 分享链接（SMSinBox Next）。未签名备用模板由生成器产出，下载结果仍不含 `icloud.com/shortcuts` URL；链接写在文档与设备页。
- Android 和旧快捷指令仍指向 `/api/v1/sms`。

本环境没有 iPhone，也没有浏览器自动化。快捷指令能否导入、自动化开关、锁定时运行，要在操作者自己的手机上确认。

## 部署时由操作者执行

不要在本次准备中部署生产。需要上线时：

1. 确认 `wrangler.jsonc` 里的 `database_id` 是这个账号的 D1。空着时按 README 创建并填上，不要写一个假的 UUID。
2. 备份远程库：`npx wrangler d1 export smsinbox --remote --output smsinbox-backup.sql`。备份文件留在本机，不要提交。
3. 先迁移再部署：`npx wrangler d1 migrations apply smsinbox --remote`。确认迁移列表已应用到 `0022_notify_outbox.sql` 后再继续。本地用 `--local`。纯明文库迁移后不会写保护标记，生产继续明文接收；只有历史里已有 `encrypted = 1` 的库才会自动打开保护。Worker 只配置一条每 5 分钟触发的 Cron，负责每日清理和可选的通知恢复。管理员可在功能设置开启通知恢复，默认关闭。切换和回滚见[短信通知 Outbox](NOTIFY_OUTBOX.md)。
4. 确认 `ADMIN_USERNAME` 和 `ADMIN_PASSWORD` 已经用 `wrangler secret put` 设置。已经设置过的 `CONTENT_KEY` 不要更换或清空，否则旧的加密短信无法解密。一旦设置过可用的 `CONTENT_KEY`，保护标记会被持久化；之后缺密钥或密钥无效时新短信返回 503，不会退回明文。
5. `npx wrangler deploy`。
6. 只用管理员密码登录（旧客户端带 username 也能登录，但会被忽略）。新建设备，确认接口同时给出一次性系统 JWT Bearer 和一次性推送链接。刷新后两样都不再出现。需要两步验证时，在「用户」页下方的「两步验证」卡片里绑定验证器并保存恢复码；之后登录会多一步验证码。
7. 用推送链接 POST 一条短信，收件箱能看到。再用原来的 Bearer POST `/api/v1/sms`，仍然成功。
8. 轮换后，旧推送链接返回 401，该设备已有短信还在。撤销后返回「推送链接已撤销」。丢掉链接就轮换，没有再显示明文的入口。
9. 设备页 Android 说明里的 URL 仍是 `/api/v1/sms`。下载的 `SMSinBox-iOS.shortcut` 不含这台设备的密钥。
10. 在 iPhone 上优先打开 `docs/ios-setup.md` 里的 iCloud 分享链接，或按该文档手动重建。系统拒绝未签名备用文件时，不要关掉系统的签名检查，也不要改用来路不明的其它分享链接。

推送链接等同设备密钥。不要把它发到聊天或工单里。应用日志已经打码，Workers 自己的请求日志仍可能看到路径。

## 回滚

不要手工删除 `0005` 的列。SQLite 不适合在线删列，旧 Worker 也会忽略它们。

若新 Worker 需要撤回，部署上一版 Worker 即可。已有 Bearer 继续上报。上一版没有 `/api/v1/ingest/`，已经发出的推送链接会停止接收，短信和 `token_hash` 还在。修好后重新部署，再为需要的设备轮换推送链接。

不要为了回滚去改 `CONTENT_KEY`。

## 明确不做

- 不在 Linux 上运行 `shortcuts sign`，不提交带签名块的 plist。
- 不编造 iCloud 链接，不为每台设备生成动态分享地址。
- 不删除 Bearer，不改 `POST /api/v1/sms` 的状态码和 HMAC 规则。
- 不把 `devices.secret` 或通知渠道配置改成哈希。
- 不提供第二条同时有效的推送链接，也不在服务端按「仅验证码」丢弃已经上传的正文。
