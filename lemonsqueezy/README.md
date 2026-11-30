# Lemon Squeezy 支付与订阅（`lemonsqueezy`）

面向支付与 SaaS 订阅排查的 Reeve 官方插件，通过原生 `fetch` 对接 Lemon Squeezy JSON:API v1，支持店铺、商品与价格变体、订单、订阅、脱敏 License Key 及 Webhook 端点的全只读诊断。

## 环境变量配置

| 变量名 | 必填 | 说明 |
| --- | --- | --- |
| `LEMONSQUEEZY_API_KEY` | 是 | Lemon Squeezy API Key（也兼容 `LEMON_SQUEEZY_API_KEY`） |
| `LEMONSQUEEZY_API_BASE_URL` | 否 | 自定义 API 基址，默认 `https://api.lemonsqueezy.com/v1`（强制 HTTPS，拦截元数据地址） |

## 权限声明

- `network:lemonsqueezy`：仅向 Lemon Squeezy API 发起只读 `GET` 请求。

## 内置工具

全部工具均标记为 `readOnly: true`，不执行退款、取消订阅或修改 Webhook 等写操作：

| 工具名 | 说明 |
| --- | --- |
| `list_stores` | 列出账号下的店铺、货币、域名与 Test/Live 模式 |
| `list_products` | 列出商品，默认携带 `include=variants` 自动展开价格变体与计费周期 |
| `list_orders` | 按店铺或买家邮箱排查订单金额、税费、状态与退款标记 |
| `list_subscriptions` | 按店铺、订单、状态（`active`/`past_due`/`unpaid`/`paused`/`cancelled` 等）与邮箱排查订阅续费 |
| `list_license_keys` | 查询 License Key 激活配额与过期时间，自动脱敏密钥明文（仅保留首尾 4 位） |
| `list_webhooks` | 查看 Webhook 端点 URL、订阅事件与 `lastSentAt`，自动脱敏 URL 凭据与查询参数并绝不返回签名密钥 |

## 侧栏面板（Slot）

- 右侧栏插槽 `panel`（`right_panel`，`order: 59`）：展示凭据配置状态，支持一键探测店铺数与 Webhook 端点概览，并提供排查逾期订阅与 Webhook 的快捷指令。

## 安全与容错

- **零第三方依赖**：仅依赖 Node.js / Bun 原生能力，不输出多余 `stdout`。
- **SSRF 防护**：禁止 `LEMONSQUEEZY_API_BASE_URL` 指向 `169.254.0.0/16`、`100.100.100.200`、`metadata.google.internal`、`metadata.goog`、`0.0.0.0/8`、`::`、`fe80::/10`、`::ffff:*` 等保留或元数据地址，并强制禁用重定向（`redirect: "error"`）。
- **响应大小与格式校验**：响应体上限 2 MiB，服务端返回 HTTP 200 非 JSON 响应时抛出脱敏异常。
- **敏感信息脱敏**：License Key 明文强制脱敏为 `前4位****后4位`；Webhook URL 剥离 Basic Auth 凭据与敏感查询参数；错误消息自动剥离 API Key 与 `Bearer` / JWT 令牌。
