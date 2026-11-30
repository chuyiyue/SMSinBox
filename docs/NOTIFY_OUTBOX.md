# 短信通知 Outbox

短信与接收时启用的渠道任务在同一个 D1 批次中提交。每条短信在每个渠道上最多有一条任务。历史短信和重复上报均不会创建任务。发送时重新读取消息和渠道，执行现有内容加密策略。消息或渠道删除后，外键级联移除任务。禁用渠道会取消待处理和已领取的任务，重新启用后只对新短信生效。过期消息也会在实际清理前被跳过。已经发出的网络请求有可能在撤销后完成。

## 恢复和排查

- 请求提交后通过 `waitUntil` 立即尝试，单次最多处理 8 个渠道。唯一的 Cron 为 `*/5 * * * *`。每次触发检查 `schema_meta.last_cleanup_at`，首次触发或上次清理已满 24 小时才执行原有清理及去重回填。
- 管理员可在「系统管理 → 功能设置」开启「通知恢复」，默认关闭。设置接口 `PATCH /api/v1/me/preferences` 接受布尔字段 `notify_outbox_recovery`，`GET /api/v1/auth/me` 回显此字段。设置以 `"1"` 或 `"0"` 保存在 `schema_meta.notify_outbox_recovery`，缺省视为关闭。开启后 Cron 每轮最多领取 10 个到期任务。关闭后 Cron 停止扫描，待重试任务继续留在 Outbox，收信后的立即发送和每日清理照常运行。
- 租约为 60 秒，网络超时为 8 秒。领取时计入尝试次数。默认最多尝试 5 次，可通过 `NOTIFY_MAX_ATTEMPTS` 设置为 1–10。暂时性错误使用指数退避和抖动，HTTP `Retry-After` 可以延长等待。内容密钥不可用或密文解密失败也会有限重试。
- 在现有推送日志查看渠道结果和错误码。短信通知日志保留消息 ID 和渠道信息，预览和来源号码留空。任务领取后 Worker 中断或 D1 确认失败时，可在 Worker 日志中用任务 ID 排查。
- 支持持久化和至少一次尝试。消息过期、渠道撤销、密钥不可用或连续中断耗尽预算时，任务可能在发送前终止。远端已接收而本地未记录成功时，租约过期后可能重复发送，无法保证跨第三方严格 exactly-once。Resend 和自定义 Webhook（含邮件 Webhook）会收到稳定的 `Idempotency-Key`。自定义接收端须自行实现去重，Resend 的去重窗口为 24 小时。编辑渠道配置或设备名称后，重试的目的地或渲染内容可能改变。

部署前核对账户的 Cron 配额和 Worker CPU 限额。此配置只占用一个 Cron 触发器。Cloudflare 的 [Cron 文档](https://developers.cloudflare.com/workers/configuration/cron-triggers/) 和 [Workers 限额](https://developers.cloudflare.com/workers/platform/limits/) 说明了触发周期、传播延迟及套餐限制。每轮的任务上限为接收流程和外部发送保留子请求额度，见 [D1 限额](https://developers.cloudflare.com/d1/platform/limits/)。邮件幂等窗口见 [Resend 文档](https://resend.com/changelog/idempotency-keys)。

## 发布顺序

1. 先应用 `0022_notify_outbox.sql`，确认表、唯一约束和索引已创建。迁移只创建新表和索引。
2. 切换 Worker 后确认唯一的 5 分钟 Cron 生效。旧版本仅直接发送自己新写入的短信。新版本仅处理自己创建的 Outbox 任务，旧版本在滚动切换期间接受的新短信仍走旧版的尽力发送路径。两个版本的重复请求都沿用已有去重判定。
3. 在测试环境验证写入新短信，检查默认关闭的行为，开启通知恢复后验证恢复派发，并确认无历史短信产生任务。回滚时保留 Outbox 表和状态。旧 Worker 不处理这些任务，恢复新版本后仍可继续派发有效任务。
