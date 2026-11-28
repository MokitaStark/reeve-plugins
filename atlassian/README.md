# Reeve Jira 与 Confluence 协同连接器

接入 Atlassian Jira（REST v3 / v2）与 Confluence（Cloud 与 Server / Data Center），支持 JQL 检索、Issue 详情与 ADF 正文解析、单据创建/评论/状态流转以及 Confluence CQL 搜索与正文转 Markdown。

## 鉴权方式

- `ATLASSIAN_BASE_URL`：Jira / Atlassian 站点根地址（例如 `https://your-team.atlassian.net`）。
- **Cloud 账号令牌**：配置 `ATLASSIAN_EMAIL` 与 `ATLASSIAN_API_TOKEN`（Basic Auth）。
- **Server / Data Center 个人令牌**：配置 `ATLASSIAN_PAT`（Bearer PAT）。
- 可选：`CONFLUENCE_BASE_URL`（自建站点独立地址）、`JIRA_API_VERSION`（`3` 或 `2`，默认 `3`）。

## 原生侧栏面板（`right_panel`）

- 插槽 ID：`panel`（挂载位置：`right_panel`）
- 首屏检查 Atlassian 凭据就绪状态（全程脱敏，绝不回显 Token 或 PAT 明文），点击「立即诊断 Atlassian 连通性」校验 `/myself` 身份，并提供 Jira 检索与 Confluence 查文档快捷指令。

## 工具清单（共 7 项）

- `search_jira_issues`（只读）：使用 JQL 查询 Issue 列表。
- `get_jira_issue`（只读）：读取 Issue 详情、ADF 描述文本与评论。
- `create_jira_issue`：新建 Jira Issue。
- `add_jira_comment`：向 Issue 追加评论。
- `transition_jira_issue`：按名称或 ID 流转 Issue 状态。
- `search_confluence_pages`（只读）：使用 CQL 搜索 Confluence 页面。
- `get_confluence_page`（只读）：读取 Confluence 页面并转为 Markdown。
