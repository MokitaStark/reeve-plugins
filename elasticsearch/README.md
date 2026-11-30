# Reeve Elasticsearch / OpenSearch 连接器（`elasticsearch`）

零第三方依赖的 Elasticsearch / OpenSearch 官方只读检索与运维插件，支持集群健康检查、索引与分片巡检、Mapping 自省、受控只读 `_search` DSL 查询与文档计数。

## 鉴权与环境变量配置

- `ELASTICSEARCH_URL`（或 `OPENSEARCH_URL`）：集群地址（远程仅允许 `https://`，本机回环允许 `http://`；禁止在 URL 中嵌入用户名和密码）。
- 鉴权方式（按优先级自动匹配）：
  1. `ELASTICSEARCH_API_KEY`（请求头 `Authorization: ApiKey <key>`）
  2. `ELASTICSEARCH_BEARER_TOKEN`（请求头 `Authorization: Bearer <token>`）
  3. `ELASTICSEARCH_USERNAME` + `ELASTICSEARCH_PASSWORD`（或 `OPENSEARCH_USERNAME` / `OPENSEARCH_PASSWORD`，HTTP Basic 鉴权）

## 安全门禁

- **SSRF 纵深拦截**：拦截云元数据地址、链路本地与保留 IP（`169.254.0.0/16`、`100.100.100.200`、`metadata.google.internal`、`metadata.goog`、`0.0.0.0`/`0.*`、`::`、`fe80::/10`、`::ffff:*`），禁用 HTTP 重定向并限制响应体上限（2 MiB）。
- **只读检索门禁**：禁止 `script`、`script_fields` 与 `runtime_mappings`，强制分页上限，且对 `_source` 与聚合结果中的敏感字段（`password`/`secret`/`token`/`api_key` 等）自动脱敏。

## 工具清单

| 工具名称 | 只读 | 说明 |
| --- | :---: | --- |
| `cluster_health` | 是 | 查询集群健康（green/yellow/red）、引擎发行版、版本、节点与未分配分片数 |
| `list_indices` | 是 | 列出索引健康度、主副分片数、文档数与存储空间（`/_cat/indices`） |
| `list_shards` | 是 | 排查分片分布与 `UNASSIGNED` 未分配原因（`/_cat/shards`） |
| `get_mapping` | 是 | 自省索引 Mapping 字段结构与基础分片/副本设置 |
| `search_readonly` | 是 | 执行只读 `_search` DSL 查询与聚合（禁用脚本，敏感字段脱敏） |
| `count_documents` | 是 | 统计指定索引匹配条件的文档总数（`/_count`） |

## 原生侧栏面板（Plugin Slots）

启用后右侧工具栏挂载 **「Elasticsearch / OpenSearch」** 面板（`right_panel`，`order: 62`），首屏零阻塞显示鉴权状态，点击主按钮按需巡检集群健康与索引列表。
