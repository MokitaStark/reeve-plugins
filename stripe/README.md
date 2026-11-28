# Reeve Stripe 支付调试连接器

接入 Stripe REST API，用于排查支付事件、PaymentIntents、订阅状态与 Webhook 端点配置，并支持受控退款。

## 鉴权方式

- 读取环境变量 `STRIPE_API_KEY`（推荐使用测试环境密钥 `sk_test_...` 或受限密钥 `rk_test_...`）。

## 工具清单

- `list_events`（只读）：查询最近事件。
- `list_payment_intents`（只读）：查询支付单状态。
- `list_subscriptions`（只读）：查询订阅状态。
- `list_webhook_endpoints`（只读）：查看 Webhook 端点配置。
- `create_refund`：发起退款。

## 原生侧栏面板（Plugin Slots）

启用插件后，桌面端顶栏右侧工具区会自动挂载 **「Stripe 支付」**（`right_panel` 插槽）：

- **零阻塞即时概览**：打开面板即可查看本地工程配置与环境就绪状态，不会在后台静默发起外部阻塞请求。
- **按需一键诊断**：点击面板内的主操作按钮即可实时拉取最新状态摘要，并通过底部快捷指令一键将专业排查提示词填入对话输入框。
