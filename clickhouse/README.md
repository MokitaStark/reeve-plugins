# Reeve ClickHouse 连接器（`clickhouse`）

零第三方依赖的原生 ClickHouse HTTP 接口只读分析与诊断插件，提供库表与分区/Parts 自省、白名单门禁与服务端 `readonly=1` 双重保护的只读 SQL 查询，以及 `system.query_log` 慢查询与 `system.merges` / `system.mutations` 后台合并诊断。

## 鉴权与环境变量配置

- `CLICKHOUSE_URL`（或 `CLICKHOUSE_HOST`）：ClickHouse HTTP 地址（如 `http://127.0.0.1:8123` 或 `https://xxx.clickhouse.cloud:8443`；远程强制 HTTPS，本机回环允许 HTTP；禁止在 URL 中嵌入凭据）。
- `CLICKHOUSE_USER`：可选，默认 `default`（通过 `X-ClickHouse-User` 请求头发送）。
- `CLICKHOUSE_PASSWORD`：可选，鉴权密码（通过 `X-ClickHouse-Key` 请求头发送，日志自动脱敏）。
- `CLICKHOUSE_DATABASE`：可选，默认 `default`。

## 安全门禁

- **双重只读防护**：客户端严格校验仅允许单条 `SELECT` / `WITH` / `EXPLAIN` / `SHOW` / `DESCRIBE` / `EXISTS`，拦截 `INSERT` / `ALTER` / `CREATE` / `DROP` / `TRUNCATE` / `SYSTEM` / `KILL` / `SETTINGS` / `INTO OUTFILE` 及 `url()` / `file()` / `s3()` / `remote()` 等外部表函数；同时在 HTTP 参数中强制附加 `readonly=1` 与 `max_result_rows`。
- **SSRF 纵深拦截**：拦截云元数据、链路本地与保留 IP（`169.254.0.0/16`、`100.100.100.200`、`metadata.google.internal`、`metadata.goog`、`0.0.0.0`/`0.*`、`::`、`fe80::/10`、`::ffff:*`），禁重定向，限制响应体 2 MiB，且对敏感列自动脱敏。

## 工具清单

| 工具名称 | 只读 | 说明 |
| --- | :---: | --- |
| `server_status` | 是 | 探测 `/ping` 并返回 ClickHouse 版本、运行时长、当前库与活跃查询数 |
| `list_databases_and_tables` | 是 | 自省 `system.databases` 与 `system.tables`（引擎、行数、体积、分区/排序键） |
| `inspect_table_partitions` | 是 | 自省表列结构（`system.columns`）与活跃分区 Parts 分布及压缩比（`system.parts`） |
| `query_readonly` | 是 | 执行白名单只读查询（自动叠加 `readonly=1` 与敏感列脱敏） |
| `diagnose_slow_queries` | 是 | 基于 `system.query_log` 排查慢查询与报错查询（含耗时、内存峰值与脱敏 SQL） |
| `inspect_merges` | 是 | 基于 `system.merges` 与 `system.mutations` 排查后台合并与未完成变更积压 |

## 原生侧栏面板（Plugin Slots）

启用后右侧工具栏挂载 **「ClickHouse」** 面板（`right_panel`，`order: 64`），首屏零阻塞展示当前数据库配置，按需一键探测版本、库表与活跃合并任务。
