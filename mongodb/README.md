# Reeve MongoDB 连接器（`mongodb`）

零第三方依赖的 MongoDB 官方诊断插件，同时支持 **MongoDB Atlas Admin API**、**Atlas Data API** 与本地 **`mongosh` CLI**（通过 `execFile` 安全调用，无 `mongosh` 时自动降级提示），全程执行只读操作符门禁与敏感字段脱敏。

## 鉴权与环境变量配置

按需配置以下任一模式即可：

- **本地 / 自建实例（`mongosh` 模式）**：
  - `MONGODB_URI`：MongoDB 连接串（如 `mongodb://127.0.0.1:27017/app` 或 `mongodb+srv://...`），日志与返回均自动脱敏密码。
  - `MONGODB_DATABASE`：可选，默认数据库名。
- **Atlas Data API 模式**：
  - `MONGODB_DATA_API_URL`：Data API 地址（远程强制 HTTPS，本机回环允许 HTTP）。
  - `MONGODB_DATA_API_KEY`：Data API 密钥。
  - `MONGODB_DATA_SOURCE`：集群数据源名称（如 `Cluster0`）。
  - `MONGODB_DATABASE`：默认数据库名。
- **Atlas Admin API 模式**：
  - `MONGODB_ATLAS_GROUP_ID`：Atlas Project / Group ID。
  - `MONGODB_ATLAS_API_TOKEN`（Bearer Token）或 `MONGODB_ATLAS_PUBLIC_KEY` + `MONGODB_ATLAS_PRIVATE_KEY`（内置原生 HTTP Digest 鉴权）。
  - `MONGODB_ATLAS_API_URL`：可选，默认 `https://cloud.mongodb.com/api/atlas/v2`。

## 安全门禁

- **SSRF 纵深拦截**：拒绝 `169.254.0.0/16`、`100.100.100.200`、`metadata.google.internal`、`metadata.goog`、`0.0.0.0`/`0.*`、`::`、`fe80::/10`、`::ffff:*` 及 URL 内嵌凭据。
- **只读聚合与查询门禁**：递归拦截 `$out`、`$merge`、`$where`、`$function`、`$accumulator`、`mapReduce`、`eval` 等写阶段与服务端脚本阶段，强制 `$limit` 保护。
- **敏感字段自动脱敏**：返回文档自动对 `password`、`secret`、`token`、`apiKey`、`privateKey`、`credential`、`hash`、`salt` 等字段替换为 `***`。

## 工具清单

| 工具名称 | 只读 | 说明 |
| --- | :---: | --- |
| `cluster_status` | 是 | 检测激活模式并返回 Atlas 集群拓扑或本地实例健康与连接摘要 |
| `list_databases` | 是 | 列出数据库名称、存储体积与空库状态 |
| `list_collections` | 是 | 列出指定数据库中的集合名称与类型 |
| `find_documents` | 是 | 受控只读 `find` 查询（支持过滤、投影、排序、分页上限与脱敏） |
| `aggregate_readonly` | 是 | 受控只读聚合管道（拦截 `$out`/`$merge` 等写操作符并自动追加 `$limit`） |
| `inspect_indexes_and_slow_queries` | 是 | 诊断集合索引定义/命中统计，以及 `system.profile` 或 Atlas 慢查询日志 |

## 原生侧栏面板（Plugin Slots）

启用后右侧工具栏挂载 **「MongoDB」** 面板（`right_panel`，`order: 61`），首屏零阻塞展示当前连接模式与默认库，点击主按钮按需探测集群与数据库。
