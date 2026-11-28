# Reeve 企业微信协同连接器

接入企业微信群机器人 Webhook 与企业自建应用 OpenAPI，支持群机器人通知、自建应用消息推送以及企业微信微文档（WeDoc）元数据查询、正文读取与创建。

## 鉴权方式

- **群机器人**：配置 `WECOM_WEBHOOK_URL` 或 `WECOM_WEBHOOK_KEY`。
- **企业自建应用 / 微文档**：配置 `WECOM_CORP_ID`、`WECOM_CORP_SECRET`（发送应用消息需同时设置 `WECOM_AGENT_ID`）。
- 可选：`WECOM_API_BASE_URL`（默认 `https://qyapi.weixin.qq.com`）。

## 原生侧栏面板（`right_panel`）

- 插槽 ID：`panel`（挂载位置：`right_panel`）
- 展示企业自建应用与群机器人就绪态（全程脱敏，绝不回显 Secret 或 Webhook Key），支持「立即诊断企业微信连通性」验证令牌获取。

## 工具清单

- `send_webhook_message`：通过群机器人发送文本或 Markdown 群通知。
- `send_app_message`：通过自建应用向指定成员/部门推送消息。
- `get_doc_info`（只读）：获取微文档基础元数据。
- `read_doc`（只读）：读取智能文档内容摘要。
- `create_doc`：新建空白文档、表格或智能表格。
