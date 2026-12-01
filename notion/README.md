# Reeve Notion 知识库连接器

接入 Notion REST API，支持搜索页面与数据库、提取页面正文 Markdown、查询数据库条目以及向页面追加段落内容。

## 鉴权方式

- 读取环境变量 `NOTION_TOKEN`（或 `NOTION_API_KEY`）。

## 原生侧栏面板（`right_panel`）

- 插槽 ID：`panel`（挂载位置：`right_panel`）
- 首屏极速自检 `NOTION_TOKEN` / `NOTION_API_KEY` 就绪状态（全程脱敏，不回显任何明文令牌），支持点击「立即诊断知识库连通性」验证授权条目，并提供检索总结、数据库查询与结论沉淀快捷指令。

## 工具清单

- `search`（只读）：搜索已授权的页面与数据库。
- `get_page_markdown`（只读）：读取页面并将 Blocks 转为 Markdown。
- `query_database`（只读）：查询数据库条目。
- `append_paragraph`：向页面追加段落块。

## 账号授权与连接

支持在 Reeve **插件详情页 → 账号授权与连接** 中默认加密托管 `NOTION_API_KEY`（优先于旧别名 `NOTION_TOKEN`），亦支持通过 **Notion OAuth 2.0** 公开集成（预注册回调地址 `http://127.0.0.1:43825/callback`）完成浏览器授权。

- **单插件隔离注入**：所有通过 Reeve 保存的密钥与 OAuth 令牌均加密托管于本机 Vault，运行时仅注入当前插件独立进程，绝不泄露给其他插件或回传明文。
- **热重载生效**：完成浏览器授权、更新凭据或断开连接后，正在运行的插件进程会自动热重载并立即生效。
