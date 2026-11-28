# Reeve 腾讯文档连接器

接入腾讯文档（**双模式兼容授权**）：
1. **开放平台 OAuth 2.0（完整读写 + 自动刷新）**：支持在右侧栏发起 OAuth 2.0 授权并自动绑定本地回环回调（或手动粘贴授权码/回调 URL），凭据以 `0600` 权限持久化于本机 `~/.reeve/credentials/tencent-docs.json`，在过期前或遇到 `401` 时自动使用 `refresh_token` 静默续期；同时完全兼容传统环境变量配置。
2. **微信 / QQ 浏览器扫码登录（零开发配置，个人即开即用）**：无需申请腾讯文档开放平台资质，直接在右侧栏点击「微信/QQ 浏览器扫码登录」，在独立 Chrome 会话（`~/.reeve/profiles/tencent-docs`）中完成扫码并关闭登录窗口后，即可直接传入 `docs.qq.com` 文档链接读取正文、元数据与桌面近期文档列表（只读）。

## 鉴权模式详情

### 模式 A：开放平台 OAuth 2.0（推荐团队/正式接入）
- **界面发起**：在右侧栏展开「开放平台 OAuth 2.0 授权设置」，填入 `Client-Id` 与 `Client-Secret` 后点击「OAuth 开放平台授权」即可自动启动 `http://127.0.0.1:43821/callback` 并打开系统浏览器授权；若应用配置了线上回调域名，可填写 `redirect_uri` 并在授权回跳后粘贴回调 URL 完成换票。
- **环境变量方式**（适合自动化/CI，免交互直接生效）：
  - `TENCENT_DOCS_ACCESS_TOKEN`（请求头 `Access-Token`）
  - `TENCENT_DOCS_CLIENT_ID`（请求头 `Client-Id`）
  - `TENCENT_DOCS_OPEN_ID`（请求头 `Open-Id`）
  - 可选：`TENCENT_DOCS_CLIENT_SECRET`、`TENCENT_DOCS_OAUTH_REDIRECT_URI`、`TENCENT_DOCS_API_BASE_URL`

### 模式 B：浏览器微信 / QQ 扫码登录（只读免申请）
- 点击右侧栏「微信/QQ 浏览器扫码登录」（或调用 `browser_login`），在弹出的独立浏览器窗口中扫码登录 `docs.qq.com`。
- 登录成功看到文件列表后**关闭该独立登录窗口**以释放 Chrome 会话锁，后续调用 `get_doc_content` / `get_file_metadata` / `list_folder` 时会自动复用登录态读取受权文档。
- 可通过 `TENCENT_DOCS_CHROME_PATH` 或 `CHROME_PATH` 自定义浏览器路径。

## 原生侧栏面板（`right_panel`）

- 插槽 ID：`panel`（挂载位置：`right_panel`）
- 展示「开放平台 OpenAPI」与「浏览器扫码登录态」双状态卡片，提供一键「微信/QQ 浏览器扫码登录」、一键「立即诊断云盘连通性」、OAuth 2.0 应用表单（所有密钥仅本地 `0600` 落盘，不在界面状态留存）以及快捷对话指令。

## 工具清单（共 12 项）

- **授权管理**：
  - `auth_status`（只读）：查看双模式授权就绪状态（全程脱敏）。
  - `start_oauth_login`：发起开放平台 OAuth 2.0 授权与本地回调监听。
  - `complete_oauth_login`：使用授权码或完整回调 URL 完成换票。
  - `browser_login`：打开独立 Chrome 窗口进行微信/QQ 扫码登录。
  - `logout`：退出授权并清除本地 OAuth 凭据和/或独立浏览器登录目录。
- **文档与云盘操作**：
  - `list_folder`（只读）：列出云盘目录或近期可见文档（支持 `auto` / `openapi` / `browser`）。
  - `search_files`（只读，OpenAPI）：按关键字检索云盘文档。
  - `get_file_metadata`（只读）：读取文件元数据（支持 `fileID`、`encodedID` 或 `docs.qq.com` 链接，支持浏览器降级）。
  - `get_doc_content`（只读）：读取在线文档正文提取为简洁 Markdown（支持 OpenAPI Doc v3 与浏览器登录态提取）。
  - `export_file`（只读，OpenAPI）：发起异步导出任务或查询进度与下载链接。
  - `create_document`（OpenAPI）：在云盘新建空白文档、表格、幻灯片或智能文档。
  - `append_doc_text`（OpenAPI）：向在线文档末尾或指定索引原子追加文本段落。
