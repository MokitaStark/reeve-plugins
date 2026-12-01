# Reeve Figma 设计稿连接器

接入 Figma REST API，支持从设计稿链接自动解析 `fileKey` 与 `node-id`、提取页面层级、导出标准化 Design Tokens 至 `.reeve/design-tokens.json`、下载节点高清基线图至 `.reeve/design-baselines/`、导出切图链接以及读取和发表设计评论。

## 鉴权与权限

- 读取环境变量 `FIGMA_TOKEN`（兼容 `FIGMA_ACCESS_TOKEN` 与 `FIGMA_PERSONAL_ACCESS_TOKEN`，通过 `X-Figma-Token` 请求头鉴权）。
- 可选：`FIGMA_API_BASE_URL`（默认 `https://api.figma.com/v1`）。
- 权限声明：`network:figma`、`fs:project-read`、`fs:project-write`。

## 原生侧栏面板（`right_panel`）

- 插槽 ID：`panel`（挂载位置：`right_panel`）
- 首屏极速检查 Figma Token 就绪态（全程脱敏，不回显任何令牌明文），支持「立即诊断 Figma 连通性」调用 `GET /me` 核验身份，并提供节点解析、Design Tokens 导出、视觉 Diff 基线图下载、切图导出与评论查看快捷指令。

## 工具清单

- `get_me`（只读）：获取当前认证账号信息。
- `get_file_summary`（只读）：浏览文件页面与顶层画框结构（兼容 `file`/`design`/`proto`/`board`/`slides` 与 `branch` 链接）。
- `get_node_design`（只读）：解析指定节点或链接中 `?node-id=` 的结构、颜色、字体、圆角与间距 Tokens。
- `export_node_images`（只读）：生成节点的 PNG/SVG/JPG/PDF 导出链接。
- `list_comments`（只读）：查看设计稿中的评论标注。
- `post_comment`：发表设计评审评论或回复评论。
- `export_design_tokens`：优先调用 Figma Local Variables API（遇 403/404 自动降级 Styles + 节点遍历），输出符合 Reeve `DesignTokensDocument`（`schemaVersion: "1.0"`）的 `.reeve/design-tokens.json`，支持 `merge` 与 `overwrite`。
- `download_node_baseline`：下载指定节点 PNG 并校验 PNG 魔数与 `IHDR` 头部及尺寸后安全保存至 `.reeve/design-baselines/`（下载第三方图片链接时自动剥离 `X-Figma-Token`、完整保留 S3 预签名查询参数并拦截私网/元数据 SSRF）。

## 账号授权与连接

支持在 Reeve **插件详情页 → 账号授权与连接** 中默认加密托管 `FIGMA_ACCESS_TOKEN`（优先于旧别名 `FIGMA_TOKEN`；`figd_` 前缀自动使用 `X-Figma-Token`，OAuth 令牌自动使用 `Authorization: Bearer`），亦支持通过自建 **Figma OAuth 2.0** 应用（预注册回调地址 `http://127.0.0.1:43825/callback`）完成浏览器 PKCE 授权。

- **单插件隔离注入**：所有通过 Reeve 保存的密钥与 OAuth 令牌均加密托管于本机 Vault，运行时仅注入当前插件独立进程，绝不泄露给其他插件或回传明文。
- **热重载生效**：完成浏览器授权、更新凭据或断开连接后，正在运行的插件进程会自动热重载并立即生效。
