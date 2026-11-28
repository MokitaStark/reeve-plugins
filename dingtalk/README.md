# Reeve 钉钉协同连接器

接入钉钉自定义群机器人加签 Webhook（HMAC-SHA256）与新版开放平台 OpenAPI v1.0，支持发送文本/Markdown 群通知、企业内部机器人群发及用户待办查询/创建。

## 鉴权方式

- **群机器人 Webhook**：配置 `DINGTALK_WEBHOOK_URL` 与可选 `DINGTALK_WEBHOOK_SECRET`（开启安全加签时自动计算 `timestamp` & `sign`）。
- **新版 OpenAPI v1.0**：配置 `DINGTALK_APP_KEY`、`DINGTALK_APP_SECRET` 与可选默认操作用户 `DINGTALK_UNION_ID`。
- 可选：`DINGTALK_API_BASE_URL`（默认 `https://api.dingtalk.com`）。

## 原生侧栏面板（`right_panel`）

- 插槽 ID：`panel`（挂载位置：`right_panel`）
- 首屏极速自检应用与加签机器人状态（全程脱敏），支持点击「立即诊断钉钉连通性」校验 `oauth2/accessToken` 并在配置了 `DINGTALK_UNION_ID` 时展示待办概览。

## 工具清单

- `send_webhook_message`：通过群机器人（支持自动 HMAC-SHA256 加签）发送群通知。
- `list_todos`（只读）：查询目标用户组织内待办列表。
- `create_todo`：为用户创建新待办任务。
- `send_robot_group_message`：通过开放平台企业内部机器人发送群消息。
