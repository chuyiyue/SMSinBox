# HeroSMS 买家 API 核实记录

核实时间：2026-12-05（本机实时探测 + 官方文档 + 参考客户端交叉核对）。

## 结论摘要

- 买家（account/buyer）接口：`https://hero-sms.com/stubs/handler_api.php`，HTTP **GET** + 查询参数，认证用 `api_key` 查询参数。
- 缺 `api_key`：`{"title":"UNPROCESSABLE_ENTITY","details":"Validation failed","info":{"field":"api_key","code":"REQUIRED"}}`。
- 错误 key：`{"title":"BAD_KEY","details":"Unauthorized"}`（HTTP 200 body）。
- 关键 action 与参数（与官方 Partners 协议文档及开源参考客户端 `xxspell/herosms` 一致）。

实时可无 key 验证的：`action=getCountries` 返回国家表；`action=getServicesList` 返回服务表。其余需要账号，探测 bogus key 均返回 `BAD_KEY`，因此“action 是否存在”不能仅靠探测证明，必须依赖文档/参考实现。

## 已确认的 action

| action | 参数 | 说明 |
|---|---|---|
| getBalance | - | 旧式文本 `ACCESS_BALANCE:<金额>` |
| getNumberV2 | service, country, operator?, maxPrice?, fixedPrice=1?, ref?, phoneException? | 购买号码 |
| getNumber（v1 兜底） | 同上 | 旧结构 |
| getStatusV2 | id | `{verificationType, sms:{code,text,dateTime}, call:{...}}` |
| getStatus（v1） | id | 文本 `STATUS_WAIT_CODE` / `STATUS_OK:<code>` |
| setStatus | id, status | 1=短信已收, 3=重发, 6=完成, 8=取消 |
| getActiveActivations | start, limit | 活跃列表（用于未知结果对账） |
| getHistory | start?, end?, offset, size≤100 | 历史 |
| getAllSms | id, page?, size? | 某激活的全部短信 |
| finishActivation | id | |
| cancelActivation | id | |
| getServicesList | country?, lang? | |
| getCountries | - | |
| getOperators | country? | |
| getPrices | service?, country? | |
| serviceCountRent | service, country?, operator?, currency? | |
| getRentNumber | service, country, duration, operator?, currency?, ref? | |

官方文档：
- Protocol API（合作伙伴协议，非买家）：https://partners.hero-sms.com/docs/en/protocol-api/
- 协议流程：https://partners.hero-sms.com/docs/en/protocol-api/activations-and-rental/
- 参考客户端（SMS-Activate 兼容）：https://github.com/xxspell/herosms

## 未验证 / 未实现

- **买家侧入站 Webhook**：官方买家文档为 JS 渲染、无法作为文本核实；未找到带签名/认证机制的入站推送规范。因此**未启用** Webhook，仅使用轮询 + 服务端共享租约（页面打开时查询，Cron 补偿）。
- 各 action 的**真实响应字段全集**（成本/币种/运营商回显）未用真实付费 key 验证；适配器同时兼容 v1/v2 形态并在结构不符时记为 `unknown` 对账，而非盲目重试。
- 协议（partner）API 与买家 API **严格分离**：本适配器只访问 `handler_api.php`，不触碰 `partners.hero-sms.com` 或 `api.partnersservices.net`。

## 适配器实现范围

- `src/plugins/sms-activation/herosms.ts`：固定白名单 `https://hero-sms.com`、GET、超时、错误分类、状态解析。
- 凭证以 `CONTENT_KEY` 密封；未配置密钥拒绝保存与购买。
- 预算在购买调用前预留；明确确认令牌；未知结果 `unknown` 对账；禁止盲目重试。
