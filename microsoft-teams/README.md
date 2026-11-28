# Reeve Microsoft Teams 协同连接器

接入 Microsoft Graph API 与 Teams Incoming Webhook / Power Automate Workflows，支持查看团队与频道、读写频道消息以及推送标准 Adaptive Card 通知卡片。

## 鉴权方式

- **Microsoft Graph API**：配置 `TEAMS_GRAPH_TOKEN`（或 `MICROSOFT_GRAPH_TOKEN`），可选 `TEAMS_GRAPH_BASE_URL`。
- **Webhook 通知**：配置 `TEAMS_WEBHOOK_URL`。

## 原生侧栏面板（`right_panel`）

- 插槽 ID：`panel`（挂载位置：`right_panel`）
- 自检 Graph Token 与 Webhook 就绪态（全程脱敏），支持「立即诊断 Teams 连通性」列举已加入团队。

## 工具清单

- `list_teams`（只读）：列出已加入团队。
- `list_channels`（只读）：列出团队下的频道。
- `read_channel_messages`（只读）：读取频道最近消息。
- `send_channel_message`：通过 Graph API 发送频道消息。
- `send_webhook_card`：向 Webhook / Workflow 推送 Adaptive Card 通知。
