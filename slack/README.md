# Reeve Slack 消息协同连接器

接入 Slack Web API，提供频道浏览、消息历史读取与通知发送能力。

## 鉴权方式

- 读取环境变量 `SLACK_BOT_TOKEN`（如 `xoxb-...`）。

## 原生侧栏面板（`right_panel`）

- 插槽 ID：`panel`（挂载位置：`right_panel`）
- 首屏极速自检 `SLACK_BOT_TOKEN` 环境变量就绪态（绝不暴露令牌明文），支持一键探测可访问频道列表，并提供频道讨论汇总、告警排查与进度通知快捷指令。

## 工具清单

- `list_channels`（只读）：列出可访问的频道。
- `read_messages`（只读）：读取频道最近消息。
- `post_message`：向频道或线程发送消息。
