# Reeve Discord 协同连接器

接入 Discord Bot REST API v10 与群组 Webhook，支持查看服务器与频道列表、读取历史消息以及推送纯文本/富文本 Embed 卡片通知。

## 鉴权方式

- **Bot API**：配置 `DISCORD_BOT_TOKEN`（可选 `DISCORD_API_BASE_URL` 默认 `https://discord.com/api/v10`）。
- **Webhook**：配置 `DISCORD_WEBHOOK_URL`。

## 原生侧栏面板（`right_panel`）

- 插槽 ID：`panel`（挂载位置：`right_panel`）
- 自检 Bot Token 与 Webhook 就绪态（全程脱敏），支持「立即诊断 Discord 连通性」列举 Bot 所在服务器。

## 工具清单

- `list_guilds`（只读）：列出 Bot 所在服务器。
- `list_channels`（只读）：列出指定服务器频道。
- `read_messages`（只读）：读取频道近期消息。
- `send_channel_message`：通过 Bot 向指定频道发送消息或 Embed 卡片。
- `send_webhook_message`：通过 Webhook 发送群通知。
