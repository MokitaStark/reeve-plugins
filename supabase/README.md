# Reeve Supabase 连接器

自动读取项目 `supabase/config.toml`（`project_id`）与 `.env` / `.env.local` 中的 `SUPABASE_URL`，接入 Supabase Management API 与数据面服务（PostgREST / Storage / Auth / Edge Functions）。

## 鉴权方式

- Management API（项目详情、SQL 查询、Edge Functions 管理）：读取环境变量 `SUPABASE_ACCESS_TOKEN`。
- 数据面 API（Storage、Auth 管理、Edge Function 调用与 OpenAPI 表结构回退）：读取 `SUPABASE_SERVICE_ROLE_KEY` 或 `SUPABASE_ANON_KEY`。
- 查询结果自动对敏感列（`password` / `secret` / `token` / `api_key` 等）与 Auth 用户邮箱脱敏。

## 工具清单

- `project_info`（只读）：识别本地 Supabase 配置并查询项目健康状态。
- `list_tables`（只读）：自省数据库表结构与列定义。
- `run_readonly_sql`（只读）：执行受控只读 SQL（拦截写入与多语句，自动脱敏）。
- `list_edge_functions`（只读）：列出 Edge Functions 状态与版本。
- `list_storage_buckets`（只读）：查看 Storage 存储桶配置。
- `list_auth_users`（只读）：分页查看脱敏后的 Auth 用户概览。
- `invoke_edge_function`：调用指定 Edge Function。
- `execute_sql`：受控执行 DDL/DML SQL。

## 原生侧栏面板（Plugin Slots）

启用插件后，桌面端顶栏右侧工具区会自动挂载 **「Supabase」**（`right_panel` 插槽）：

- **零阻塞即时概览**：打开面板即可查看本地工程配置与环境就绪状态，不会在后台静默发起外部阻塞请求。
- **按需一键诊断**：点击面板内的主操作按钮即可实时拉取最新状态摘要，并通过底部快捷指令一键将专业排查提示词填入对话输入框。
