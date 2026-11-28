# Reeve Google Drive / Docs / Sheets 连接器

接入 Google Workspace REST API（Drive v3 / Docs v1 / Sheets v4），支持本地 OAuth 2.0 回调授权与 `refresh_token` 自动刷新（`0600` 权限持久化于 `~/.reeve/credentials/google-drive.json`），亦支持直接配置环境变量 `GOOGLE_ACCESS_TOKEN`。

## 鉴权方式

- **方式一（OAuth 2.0 自动刷新，推荐）**：在右侧栏展开配置或调用 `start_oauth_login` 传入 Google Cloud `Client ID` 与 `Client Secret`，自动启动 `127.0.0.1:43822/callback` 完成授权；令牌将在过期前 5 分钟内或遇到 `401` 时自动静默续期。
- **方式二（环境变量）**：配置 `GOOGLE_ACCESS_TOKEN`（可选配合 `GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`、`GOOGLE_REFRESH_TOKEN`）。

## 原生侧栏面板（`right_panel`）

- 插槽 ID：`panel`（挂载位置：`right_panel`）
- 展示授权与续期状态，支持发起 Google OAuth 登录、提交手动授权码、退出清理凭据及一键诊断云盘文件列表（全程严格脱敏）。

## 工具清单（共 10 项）

- `auth_status`（只读）、`start_oauth_login`、`complete_oauth_login`、`logout`：授权管理。
- `search_files`（只读）：搜索云盘文件、Docs 与 Sheets。
- `read_doc`（只读）、`create_doc`、`append_doc_text`：Google Docs 读取转 Markdown、新建与末尾追加文本。
- `read_sheet`（只读）、`append_sheet_rows`：Google Sheets 指定范围读取与追加数据行。
