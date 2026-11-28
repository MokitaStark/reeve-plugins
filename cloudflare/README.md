# Reeve Cloudflare 边缘连接器

自动识别项目根目录 `wrangler.toml` / `wrangler.jsonc` / `wrangler.json` 配置，接入 Cloudflare API v4，提供 Workers、Pages 部署、DNS 解析记录、KV 命名空间查询与 CDN 缓存清理能力。

## 鉴权方式

- 读取环境变量 `CLOUDFLARE_API_TOKEN`（或 `CF_API_TOKEN`）。
- 账户 ID 优先取参数 `accountId`，其次读取 `CLOUDFLARE_ACCOUNT_ID` / `CF_ACCOUNT_ID`、本地 `wrangler` 配置或自动选取第一个可用账户。

## 工具清单

- `account_overview`（只读）：验证 Token 并列出账户与本地 `wrangler` 配置。
- `list_workers`（只读）：列出 Workers 脚本。
- `list_pages_projects`（只读）：列出 Pages 项目。
- `list_pages_deployments`（只读）：查看 Pages 项目部署记录。
- `list_dns_records`（只读）：查询 Zone DNS 记录。
- `list_kv_namespaces`（只读）：列出 Workers KV 命名空间。
- `purge_cache`：按 URL 或全量清理 Zone CDN 缓存。

## 原生侧栏面板（Plugin Slots）

启用插件后，桌面端顶栏右侧工具区会自动挂载 **「Cloudflare」**（`right_panel` 插槽）：

- **零阻塞即时概览**：打开面板即可查看本地工程配置与环境就绪状态，不会在后台静默发起外部阻塞请求。
- **按需一键诊断**：点击面板内的主操作按钮即可实时拉取最新状态摘要，并通过底部快捷指令一键将专业排查提示词填入对话输入框。
