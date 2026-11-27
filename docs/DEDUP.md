# 短信去重指纹与幂等

## 客户端约定

`POST /api/v1/sms` 和 `POST /api/v1/ingest/<secret>` 接受可选的 `Idempotency-Key` 请求头或 JSON 字符串 `message_id`。两者同时出现时必须一致。标识为 1–128 个可见 ASCII 字符，排除逗号。转发端应为每条真实短信生成一个不含敏感信息的稳定标识，重试时复用它。

- 同一设备、同一标识及同一有效载荷返回原来的 `id`、`code` 与 `duplicate: true`。设备最近上报时间更新一次，通知只由首次成功入库触发。
- 同一设备复用标识发送不同载荷会返回 HTTP 409。比较使用解析后的发送方、接收方、正文、SIM 和客户端时间戳，忽略服务端生成的接收时间和 JSON 字段顺序。不同设备可以使用相同标识。
- 标识和短信共用保留期限。短信被删除或按保留规则清除后，旧标识可以再次产生一条记录。
- 无标识时继续使用原有的 60 秒桶语义。同一桶内正文相同的真实短信可能被合并，跨桶重试可能重复入库。首次上报和重试应始终使用同一条路径。补加或遗漏标识会改变去重路径。
- 明文部署可暂时沿用旧去重路径。带标识请求在可用去重密钥配置完成前返回 HTTP 503。

## 密钥与轮换

`DEDUP_KEY` 是 Worker Secret，使用密码学安全的随机源生成独立的 32 字节并以 Base64 或 Base64url 编码。启用后，即使保持短信正文为明文，新入库也只保存 HMAC 指纹及随机的旧字段占位符。首次启用时，已经有可用 `CONTENT_KEY` 的部署可以用固定标签 `SMSinBox/dedup/HMAC-SHA256/v2` 经 HKDF-SHA256 派生去重密钥。

`schema_meta.message_dedup_keys` 记录当前版本、每个历史版本的独立密钥或 HKDF 来源及验证值。每条受保护的短信保留指纹版本。此状态独立于 `content_encryption_required`。活跃来源为 HKDF 时，后来设置独立密钥也会继续使用原来源，直到显式提高版本。已启用的密钥若缺失、格式错误或与验证值不匹配，写入返回 HTTP 503。密钥及历史密钥均保存在 Worker Secret 中。

轮换时，将 `DEDUP_KEY_VERSION` 设置为大于现有版本的正整数，并配置新 `DEDUP_KEY`。在同一 Worker 版本中提供 `DEDUP_PREVIOUS_KEYS` Secret，其内容为从历史版本号到原密钥的 JSON 对象。对于 HKDF 版本，值是该版本的原始 `CONTENT_KEY`，若它仍为当前 `CONTENT_KEY` 可省略。首次启用默认版本为 1，目前最多支持 32 个版本。历史去重与幂等核验需要保留旧密钥。去重密钥轮换不会重加密历史正文。升级版本后，旧配置可能返回 HTTP 503，直到恢复已激活版本及所需历史 Secret。

## 发布与历史回填

1. 先执行增量迁移 `0021_message_dedup.sql`，再替换 Worker。迁移保留旧列和原唯一约束。
2. 完成兼容代码切换后再为明文部署配置 `DEDUP_KEY`。已有 `CONTENT_KEY` 的部署应该一次性切换写入流量，避免旧 Worker 与会自动启用派生密钥的新 Worker 长时间同时接收写入。旧 Worker 只识别旧指纹，回滚到旧 Worker 也会丧失对启用保护后新写入的去重和幂等识别能力。
3. 兼容 Worker 对历史命中按需回填。所有旧 Worker 退出后，将 `DEDUP_BACKFILL` 设为 `true`，由已有定时任务每次读取最多 50 条历史记录。批次结束后记录进度，失败重跑会跳过已填的记录。日志只输出更新、无法解密、跳过的数量及进度保存结果。回填只更新指纹及版本，不会重发通知。
4. 查看 `message_dedup_backfill_cursor` 是否标为完成，并核查覆盖。若恢复了可用于解密的旧密钥，可清除该进度键单独重新扫描。若仍有无法解密或未补齐的行，保留其旧指纹用于兼容查找。

覆盖检查只返回计数：

```sql
SELECT
  count(*) AS total,
  count(dedup_hash_v2) AS keyed,
  count(*) FILTER (WHERE dedup_hash_v2 IS NULL AND encrypted = 1) AS encrypted_pending,
  count(*) FILTER (WHERE dedup_hash_v2 IS NULL AND encrypted = 0) AS plaintext_pending,
  count(*) FILTER (WHERE dedup_hash_v2 IS NOT NULL AND content_hash NOT LIKE 'v2:%') AS cleanup_candidates
FROM messages;
```

旧指纹清理单独发布。完成覆盖验证、退出所有旧 Worker 且回滚窗口结束后，才可对已经验证 v2 指纹的行分批将旧指纹改为 `v2:` 加随机值。无法解密或尚无 v2 的记录保留原样。未覆盖的行、旧数据库备份及恢复点中的旧指纹仍可能被离线猜测。
