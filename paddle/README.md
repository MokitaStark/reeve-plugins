# Paddle Billing 支付与订阅（`paddle`）

面向 Paddle Billing API v2 的 Reeve 官方支付与账单排查插件，原生支持 Sandbox 与 Live 环境自动识别切换，提供商品、价格、客户、订阅、交易账单及 Webhook Notification 投递日志的全只读诊断。

## 环境变量配置

| 变量名 | 必填 | 说明 |
| --- | --- | --- |
| `PADDLE_API_KEY` | 是 | Paddle Billing API Key（也兼容 `PADDLE_API_TOKEN`） |
| `PADDLE_ENV` | 否 | 指定环境：`sandbox` 或 `live`。未设置时若 `PADDLE_SANDBOX=true` 或 API Key 含 `_sdbx_` 则自动切至 Sandbox（`https://sandbox-api.paddle.com`），否则使用 Live（`https://api.paddle.com`） |
| `PADDLE_SANDBOX` | 否 | 设为 `true` / `1` 时启用 Sandbox 环境 |
| `PADDLE_API_BASE_URL` | 否 | 自定义 API 基址（强制 HTTPS，拦截云厂商元数据与保留地址） |

## 权限声明

- `network:paddle`：仅向 Paddle Billing API 发起只读 `GET` 请求。

## 内置工具

全部工具均声明为 `readOnly: true`，不执行取消订阅、退款或修改配置等写操作：

| 工具名 | 说明 |
| --- | --- |
| `list_products` | 列出商品（默认携带 `include=prices` 返回关联价格摘要） |
| `list_prices` | 按商品 ID 或状态列出价格金额、币种、计费周期与试用期配置 |
| `list_customers` | 按邮箱或关键词检索客户信息与状态 |
| `list_subscriptions` | 按客户 ID 或状态（`active`/`past_due`/`paused`/`trialing`/`canceled`）排查续费与计划变更 |
| `list_transactions` | 按客户 ID、订阅 ID 与状态排查交易账单金额明细与发票编号 |
| `list_notifications` | 按投递状态（`failed`/`needs_retry`/`delivered`/`not_attempted`）排查 Webhook 投递日志与重试次数 |

## 侧栏面板（Slot）

- 右侧栏插槽 `panel`（`right_panel`，`order: 60`）：显示当前 Sandbox / Live 环境与凭据就绪状态，支持一键探测活跃商品数与失败/待重试 Notification 告警，并提供快捷排查指令。

## 安全与容错

- **零第三方依赖**：纯标准 ESM 实现，兼容 Bun 与 Node.js，零 `stdout` 污染。
- **SSRF 防护**：拦截 `169.254.0.0/16`、`100.100.100.200`、`metadata.google.internal`、`metadata.goog`、`0.0.0.0/8`、`::`、`fe80::/10`、`::ffff:*` 等地址，禁止 URL 凭据与 HTTP 重定向（`redirect: "error"`）。
- **响应边界校验**：单次响应上限 2 MiB，HTTP 200 返回非 JSON 正文时明确报错；兼容 204 空响应。
- **凭据脱敏与字段最小化**：自动脱敏 `pdl_live_*` / `pdl_sdbx_*` / `pdl_ntfset_*` 与 `Bearer` 令牌；`list_notifications` 仅输出事件元信息与投递状态，不回传完整原始载荷。
