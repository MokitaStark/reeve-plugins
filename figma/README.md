# Reeve Figma 设计稿连接器

接入 Figma REST API，支持从设计稿链接自动解析 `fileKey` 与 `node-id`、提取页面层级、抽取配色/字体/Auto-Layout 间距/圆角等 Design Tokens、导出切图链接以及读取和发表设计评论。

## 鉴权方式

- 读取环境变量 `FIGMA_TOKEN`（兼容 `FIGMA_ACCESS_TOKEN` 与 `FIGMA_PERSONAL_ACCESS_TOKEN`，通过 `X-Figma-Token` 请求头鉴权）。
- 可选：`FIGMA_API_BASE_URL`（默认 `https://api.figma.com/v1`）。

## 原生侧栏面板（`right_panel`）

- 插槽 ID：`panel`（挂载位置：`right_panel`）
- 首屏极速检查 Figma Token 就绪态（全程脱敏，不回显任何令牌明文），支持「立即诊断 Figma 连通性」调用 `GET /me` 核验身份，并提供节点解析、切图导出与评论查看快捷指令。

## 工具清单

- `get_me`（只读）：获取当前认证账号信息。
- `get_file_summary`（只读）：浏览文件页面与顶层画框结构。
- `get_node_design`（只读）：解析指定节点或链接中 `?node-id=` 的结构、颜色、字体、圆角与间距 Tokens。
- `export_node_images`（只读）：生成节点的 PNG/SVG/JPG/PDF 导出链接。
- `list_comments`（只读）：查看设计稿中的评论标注。
- `post_comment`：发表设计评审评论或回复评论。
