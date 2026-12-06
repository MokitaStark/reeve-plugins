# Aide 个人连接器

面向 Cloud Aide 的个人外部信息流连接器插件，配合后端 `/api/aide/connectors` 与 `/api/webhooks/aide/{connectorId}` 签名入站网关使用：

- **RSS / Atom 订阅**：零依赖原生解析 RSS 2.0 与 Atom 1.0 订阅源，自动过滤内网 SSRF 地址。
- **日历日程 (.ics)**：支持 RFC 5545 折行展开与 `VEVENT` 日程结构提取。
- **IM 机器人**：原生对接 Telegram Bot API，并与官方 `feishu`、`slack`、`resend`（邮件）插件协同。
- **Webhook 签名校验**：提供 GitHub (`X-Hub-Signature-256`)、Slack (`v0`) 与通用 Reeve (`sha256`) 的常量时间 HMAC 验签工具。
