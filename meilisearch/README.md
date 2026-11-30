# Reeve Meilisearch 连接器（`meilisearch`）

零第三方依赖的 Meilisearch 官方只读检索与异步任务诊断插件，支持健康/版本/全局统计、索引列表与 Settings 自省、受控只读搜索及异步 Tasks 队列排查。

## 鉴权与环境变量配置

- `MEILISEARCH_URL`（或 `MEILI_HOST`）：Meilisearch 服务地址（远程强制 HTTPS，本机回环允许 HTTP；禁止在 URL 中嵌入凭据）。
- `MEILISEARCH_API_KEY`（或 `MEILI_MASTER_KEY`）：可选，Bearer API Key（开发实例可留空，生产环境建议配置最小只读权限 API Key）。

## 安全门禁

- **SSRF 纵深拦截**：拦截云元数据、链路本地与保留 IP（`169.254.0.0/16`、`100.100.100.200`、`metadata.google.internal`、`metadata.goog`、`0.0.0.0`/`0.*`、`::`、`fe80::/10`、`::ffff:*`），禁重定向，限制响应体 2 MiB。
- **凭据与结果脱敏**：错误消息自动脱敏 API Key / Bearer Token；搜索命中文档及任务详情自动对敏感字段（`password`/`secret`/`token`/`api_key` 等）替换为 `***`。

## 工具清单

| 工具名称 | 只读 | 说明 |
| --- | :---: | --- |
| `health_and_stats` | 是 | 查询 `/health`、`/version` 与 `/stats`（全局数据库体积与各索引计数） |
| `list_indexes` | 是 | 分页列出所有索引 UID、主键与时间戳 |
| `get_index_settings` | 是 | 自省索引 Settings（可检索/过滤/排序字段与排名规则）与字段分布统计 |
| `search_documents` | 是 | 执行只读全文/过滤/分面搜索，结果敏感字段自动脱敏 |
| `list_tasks` | 是 | 按状态/类型/索引过滤异步任务队列，快速排查构建堆积与失败任务 |
| `get_task` | 是 | 查看单条异步任务的完整耗时、参数摘要与错误详情 |

## 原生侧栏面板（Plugin Slots）

启用后右侧工具栏挂载 **「Meilisearch」** 面板（`right_panel`，`order: 63`），首屏零阻塞展示配置态，按需点击触发健康度、索引列表与失败任务探测。
