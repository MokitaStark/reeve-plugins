# Reeve Cloudflare 边缘连接器

自动识别项目根目录 `wrangler.toml` / `wrangler.jsonc` / `wrangler.json` 配置（含 D1 / R2 / KV / Queues 绑定线索），接入 Cloudflare API v4，覆盖 Workers 部署版本、Pages、D1 只读查询、R2 对象存储、Queues 队列、受控 KV 读写、DNS 管理与 CDN 缓存清理。

## 鉴权方式

- 读取环境变量 `CLOUDFLARE_API_TOKEN`（或 `CF_API_TOKEN`）。
- 账户 ID 优先取参数 `accountId`，其次读取 `CLOUDFLARE_ACCOUNT_ID` / `CF_ACCOUNT_ID`、本地 `wrangler` 配置或自动选取第一个可用账户。
- 支持通过 `CLOUDFLARE_API_BASE_URL` 覆盖 API 网关地址（严格拦截元数据与保留地址 SSRF）。

## 工具清单

| 工具名 | 权限级别 | 说明 |
|---|---|---|
| `account_overview` | 只读 | 验证 Token、列出账户并解析本地 `wrangler` 配置与资源绑定计数 |
| `list_workers` | 只读 | 列出账户下的 Workers 脚本 |
| `list_worker_deployments` | 只读 | 列出指定 Worker 的历史部署与灰度版本比例 |
| `list_pages_projects` | 只读 | 列出 Cloudflare Pages 项目与生产域名 |
| `list_pages_deployments` | 只读 | 查看指定 Pages 项目的最近部署记录与阶段状态 |
| `list_d1_databases` | 只读 | 列出账户下的 D1 数据库及表数/容量摘要 |
| `query_d1_readonly` | 只读 | 对指定 D1 库执行严格只读 SQL（单条 `SELECT`/`WITH`/`EXPLAIN`/只读 `PRAGMA`，敏感列自动脱敏） |
| `list_r2_buckets` | 只读 | 列出账户下的 R2 对象存储桶 |
| `list_queues` | 只读 | 列出账户下的 Queues 队列与生产/消费者统计 |
| `list_kv_namespaces` | 只读 | 列出 Workers KV 命名空间 |
| `get_kv_value` | 只读 | 读取 KV 单个键值（敏感键名与凭据文本自动脱敏并截断保护） |
| `put_kv_value` | 受控写入 | 写入 KV 键值并支持 `expirationTtl`，返回结果不回显明文值 |
| `list_dns_records` | 只读 | 查询 Zone DNS 解析记录 |
| `upsert_dns_record` | 受控写入 | 创建或按 `recordId` 更新 Zone DNS 记录 |
| `purge_cache` | 受控写入 | 按 URL 列表或全量清理 Zone CDN 缓存 |

## 原生侧栏面板（Plugin Slots）

启用插件后，桌面端顶栏右侧工具区会自动挂载 **「Cloudflare」**（`right_panel` 插槽）：

- **零阻塞即时概览**：打开面板即可查看本地 Wrangler 配置、绑定线索与令牌就绪态，不在首屏发起外部网络请求。
- **按需一键诊断**：点击「拉取边缘概览」同步账户、Workers、D1、R2 与 Queues 统计摘要，并可通过快捷指令快速发起 D1 只读排查或部署巡检。

## 账号授权与连接

支持在 Reeve **插件详情页 → 账号授权与连接** 中通过 **Wrangler 浏览器授权** 一键登录，或加密托管 `CLOUDFLARE_API_TOKEN`（可选 `CLOUDFLARE_ACCOUNT_ID`），同时兼容宿主机环境变量。

- **单插件隔离注入**：所有通过 Reeve 保存的密钥与 OAuth 令牌均加密托管于本机 Vault，运行时仅注入当前插件独立进程，绝不泄露给其他插件或回传明文。
- **热重载生效**：完成浏览器授权、更新凭据或断开连接后，正在运行的插件进程会自动热重载并立即生效。

## 通用插件配置（`configSchema`）

可在 Reeve **插件详情页 → 插件配置** 中调整默认行为（所有选项均为非敏感参数；单次工具调用显式入参优先于插件配置，密钥仍由「账号授权与连接」加密托管）：

| 配置键 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `defaultTimeoutMs` | `number` | `15000` | Cloudflare API 单次请求超时毫秒数（范围 `3000`–`60000`） |
| `d1MaxRows` | `number` | `100` | `query_d1_readonly` 未传 `limit` 时的默认最大返回行数（范围 `10`–`500`） |
| `autoDetectWrangler` | `boolean` | `true` | 是否自动读取本地 `wrangler.toml` / `wrangler.jsonc` 推断项目与账户 |
