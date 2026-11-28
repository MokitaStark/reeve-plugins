# Reeve 飞书协同连接器

支持飞书开放平台应用（`FEISHU_APP_ID` / `FEISHU_APP_SECRET`）与群机器人 Webhook（`FEISHU_WEBHOOK_URL` + 可选 `FEISHU_WEBHOOK_SECRET` 签名校验），覆盖群聊消息协同、云文档（Docx / Wiki）读写以及多维表格（Bitable）记录查询与写入。

## 原生侧栏面板（`right_panel`）

- 插槽 ID：`panel`（挂载位置：`right_panel`）
- 首屏极速自检开放平台应用凭据与群机器人 Webhook 环境变量就绪态（全程脱敏，不暴露任何 App Secret 或 Webhook 地址），支持点击「立即诊断飞书群聊连通性」获取机器人所在群聊，并提供群聊总结、云文档阅读、多维表格查询与富文本通知快捷指令。

## 工具清单（共 8 项）

- `list_chats`（只读）：列出机器人所在群聊。
- `read_messages`（只读）：读取群聊最近消息。
- `send_message`：向指定群聊或 Webhook 发送文本/富文本通知。
- `resolve_wiki_node`（只读）：解析 Wiki 节点映射的实际文档类型与 `obj_token`。
- `read_doc`（只读）：读取飞书云文档（Docx 或 Wiki 链接）标题与纯文本正文。
- `append_doc_text`：向飞书云文档追加段落文本块。
- `query_bitable_records`（只读）：查询飞书多维表格数据表记录（支持从 `base`/`wiki` 链接自动识别）。
- `create_bitable_record`：向飞书多维表格新增一条结构化记录。
