# Reeve Supabase 连接器

自动读取项目 `supabase/config.toml`（`project_id`）、`supabase/migrations/*.sql` 与 `.env` / `.env.local` 中的 `SUPABASE_URL`，接入 Supabase Management API 与数据面服务（PostgREST / Storage / Auth / Edge Functions），提供 RLS 安全审计、迁移差异对比、Postgres 日志/慢查询诊断与 Database Branching 查询能力。

## 鉴权方式

- Management API（项目详情、SQL 查询、RLS 审计、迁移对比、慢查询/日志诊断、分支列表与 Edge Functions 管理）：读取环境变量 `SUPABASE_ACCESS_TOKEN`。
- 数据面 API（Storage、Auth 管理、Edge Function 调用与 OpenAPI 表结构回退）：读取 `SUPABASE_SERVICE_ROLE_KEY` 或 `SUPABASE_ANON_KEY`。
- 查询结果自动对敏感列（`password` / `secret` / `token` / `api_key` 等）与 Auth 用户邮箱脱敏；本地配置与迁移文件读取严格阻断越界符号链接。

## 工具清单

| 工具名 | 权限级别 | 说明 |
|---|---|---|
| `project_info` | 只读 | 识别本地 Supabase 配置并查询项目健康状态 |
| `list_tables` | 只读 | 自省数据库表结构与列定义 |
| `audit_rls_policies` | 只读 | 查询 `pg_class`/`pg_policies` 识别未启用 RLS 或无策略的公开表 |
| `inspect_migrations` | 只读 | 对比远端 `supabase_migrations.schema_migrations` 与本地 `supabase/migrations/` |
| `diagnose_postgres_logs` | 只读 | 诊断 `pg_stat_statements` 慢查询与近期 `postgres_logs` 事件（自动脱敏） |
| `list_branches` | 只读 | 列出 Database Branching 分支与关联 Git 分支状态 |
| `run_readonly_sql` | 只读 | 执行受控只读 SQL（拦截写入、锁子句与多语句，敏感列自动脱敏） |
| `list_edge_functions` | 只读 | 列出 Edge Functions 状态、版本与 JWT 验证设置 |
| `list_storage_buckets` | 只读 | 查看 Storage 存储桶公开性与容量限制 |
| `list_auth_users` | 只读 | 分页查看邮箱脱敏后的 Auth 用户概览 |
| `invoke_edge_function` | 受控写入 | 调用指定 Edge Function |
| `execute_sql` | 受控写入 | 受控执行 DDL/DML SQL |

## 原生侧栏面板（Plugin Slots）

启用插件后，桌面端顶栏右侧工具区会自动挂载 **「Supabase」**（`right_panel` 插槽）：

- **零阻塞即时概览**：首屏仅读取本地 `supabase/config.toml`、`supabase/migrations/` 数量与凭据就绪态，不发起外部阻塞请求。
- **按需一键诊断**：点击「同步表结构、RLS 与迁移概览」实时拉取公开表、未启 RLS 告警及待应用迁移数，并可通过快捷指令一键发起 RLS 审计与慢查询排查。

## 账号授权与连接

支持在 Reeve **插件详情页 → 账号授权与连接** 中通过 **Supabase CLI 浏览器授权** 一键登录（自动兼容本地凭据与 macOS Keychain 探测），或加密托管 `SUPABASE_ACCESS_TOKEN` 及可选的 `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY`，同时兼容宿主机环境变量。

- **单插件隔离注入**：所有通过 Reeve 保存的密钥与 OAuth 令牌均加密托管于本机 Vault，运行时仅注入当前插件独立进程，绝不泄露给其他插件或回传明文。
- **热重载生效**：完成浏览器授权、更新凭据或断开连接后，正在运行的插件进程会自动热重载并立即生效。
