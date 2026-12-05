# Google Voice 邮件接入：部署与 Gmail 配置说明

通过 **Google Voice → Gmail 定向转发 → Cloudflare Email Routing → SMSinBox**
实现短信收件。第一版只做收件：不支持发送、彩信、语音留言、Gmail OAuth 或历史邮件同步。

> ⚠️ 上线前必读：来源认证（DKIM）是本功能的上线门槛。本分支**没有真实
> Google Voice 转发邮件样本**，解析器与认证规则都按文档格式和自造脱敏
> fixtures 开发，**未用真实样本验证**。认证无法可靠建立时，本功能默认拒绝
> 短信入库，且没有静默放行开关。详见 `REPORT-GV.md`。

---

## 1. 架构

```
Google Voice ─▶ Gmail（短信邮件）
            ─▶ Gmail 定向过滤器
            ─▶ Cloudflare Email Routing（Catch-all → Worker）
            ─▶ Worker.email()：按 envelope recipient 查地址 → DKIM 来源认证 → 分类
                 ├─ 有效短信 → 共享入库（P1 加密 / P2 去重 / Outbox / SSE）
                 ├─ Gmail 转发确认 → 加密短期凭证（不入短信库、不进 AI）
                 └─ 无关 / 异常 → 仅计数，不存正文、附件、主题、发件人或原始 MIME
```

只按 **envelope recipient** 精确匹配地址与设备状态，不使用可伪造的 To/Cc
头。未注册、撤销、停用的地址一律拒绝，**不会创建设备**。

---

## 2. Cloudflare 控制台步骤（每个启用的收件域名）

1. 建议使用**独立收件子域**（例如 `inbox.example.com`），避免接管已有业务邮箱
   的 MX 或 Catch-all。
2. 在该子域所在的 Cloudflare Zone 打开 **Email → Email Routing**，首次启用会
   提示添加 MX/TXT 记录，按提示完成。
3. 在 **Email Workers** 里把 **Catch-all** 指向本 SMSinBox Worker。
4. 应用内「系统管理 → 邮件接入」添加域名**只登记域名**，不会自动配置 DNS。
   需要你在控制台手动完成上面的 DNS 与 Catch-all。
5. 让 `EMAIL_TRUSTED_SIGNERS`（默认 `google.com,gmail.com,googlemail.com`）与
   Google 实际使用的 DKIM 签名域一致；上线前用真实样本核对。

> 探测地址只证明「该地址的邮件路由可达」，不代表持续正常。域名状态分为
> 待配置 / 待测试 / 已测试 / 异常 / 停用，由你手动推进，系统不会凭一次收件
> 或 DNS 就声称一直正常。

---

## 3. 设备与地址

1. 「设备列表 → 添加设备」，类型选 **Google Voice**，可填 Voice 号码。
2. 打开设备详情 → **邮件接入** 标签，可用向导或手动：
   - **随机地址**：`gv-` + 26 位 base32（≥128 bit 熵，`crypto.getRandomValues`），
     冲突自动重试。
   - **自定义地址**：仅小写字母、数字、`-` `_` `.`，1–64 字节，禁止首尾点、
     连续点与保留前缀（admin、postmaster 等）。自定义地址可预测，**不作为认证
     凭证**。
3. 一个设备可有多个地址，但只能有一个主地址。更换时默认**撤销**旧地址（写入
   墓碑，不重新分配）；也可以保留为别名。撤销后要重新配置 Gmail 转发。

---

## 4. 五步接入向导

设备详情 → 邮件接入 → 接入向导。可随时退出，不阻塞其他设备。

1. **创建地址**：选域名、随机或自定义，复制完整地址。
2. **Google Voice**：打开 <https://voice.google.com/settings>，开启
   *Forward messages to email*。先确认 Gmail 里出现真实短信邮件再继续。
3. **Gmail 添加转发地址**：打开
   <https://mail.google.com/mail/u/0/#settings/fwdandpop>，添加专属邮箱。系统会
   识别 Google 的转发确认邮件并显示**验证码或经验证的 HTTPS 确认链接**；需要你
   **手动完成确认**。Worker 不会自动访问确认链接。收到确认邮件 ≠ 已完成确认。
4. **Gmail 定向过滤器**：保持全局转发**关闭**，在
   <https://mail.google.com/mail/u/0/#settings/filters> 创建过滤器。根据真实
   Voice 邮件的发件人、主题及稳定特征设置条件，先用 Gmail 搜索预览确认不会
   误伤其他业务邮件，再选「转发至」专属地址。不建议删除原邮件或批量转发历史
   邮件。
5. **实际短信测试**：生成一次性测试文本（15 分钟有效），从其他号码向 Voice
   号码发送。只有认证通过、正确设备收到且正文匹配测试文本时才算通过。测试
   短信正常进入收件箱，可手动删除。

**可选负向测试**：生成随机主题，用另一个邮箱向绑定 Gmail 发普通邮件。若系统
收到，说明过滤器可能过宽或开了全局转发；若未收到，只说明观察窗口内未检测到
误转发，不能证明全局转发已关闭。

---

## 5. 状态模型

分别记录 `routing_status`、`forwarding_confirmation_status`、`sms_test_status`、
`diagnostic_status`，避免单一状态混淆。确认邮件已收到、你声明已确认、实际短信
通过是三类不同证据。设备总体状态由此派生：待配置 / 待验证 / 已验证可收件 /
存在警告 / 停用。实际成功收件证明路径可用，但读不到 Gmail 设置；长期无短信
不判定故障。

---

## 6. 安全与隐私要点

- **来源认证是上线门槛**：仅凭 From、Return-Path、主题、Message-ID 或任意
  Authentication-Results 头**不能**认定 Google 来源。本实现做真实 DKIM 验签
  （rsa-sha256 / ed25519-sha256，simple/relaxed），并校验签名域与 From 对齐、
  签名域在信任列表内。任一不满足即拒绝入库并记为认证异常，没有放行开关。
- 邮件上限默认 512 KiB，解码正文上限 64 KiB；MIME 深度 / 分片数量 / 处理时间
  均有限制。
- 无关邮件不保存正文、附件、主题、发件人或原始 MIME，不进入 AI、通知、API、
  MCP；只保留原因枚举、设备 ID、时间和计数（诊断统计保留 30 天）。
- 错误日志禁止输出原始邮件、验证码、收件令牌。
- 随机地址 ≥128 bit 熵；撤销地址留墓碑，永不重新分配。
- 去重沿用 P2 HMAC 策略，不新增明文正文索引；加密沿用 P1 策略，密钥缺失时禁止
  明文降级。
- 敏感确认凭证走独立管理员接口，`cache-control: no-store`，不进普通设备列表、
  外部 API、MCP 或 SSE。

---

## 7. 部署顺序与回滚

1. 先备份 D1。
2. 应用增量迁移：`npx wrangler d1 migrations apply smsinbox --remote`（本地用
   `--local`），确认到 `0023_email_ingest.sql`。
3. 部署默认**关闭**的新代码（`email_intake_enabled` 不存在即关闭）。
4. 在「系统管理 → 邮件接入」添加域名并开启总开关；在 Cloudflare 配好 MX 与
   Catch-all。
5. 先在**独立测试子域 + 单设备**验证（探测 → 真实短信），确认后再扩大。

回滚：优先在应用内**关闭邮件接入**并停用 Cloudflare 对应路由；保留历史短信与
新增表；不执行破坏性降级迁移。

---

## 8. 测试

```bash
npx tsc --noEmit
npm test -- --maxWorkers 1
```

本功能相关套件：

- `test/google-voice-parser.test.ts` — MIME 解析 + Voice 解析（脱敏 fixtures）
- `test/google-voice-auth.test.ts` — 真实 RSA/Ed25519 DKIM 验签与对齐/信任判定
- `test/email-address.test.ts` — 地址熵、格式、域名归一化
- `test/email-intake.integration.test.ts` — 路由、认证门、去重、限流、分类（本地 D1）
- `test/email-api.integration.test.ts` — 域名/地址/会话/诊断管理接口
