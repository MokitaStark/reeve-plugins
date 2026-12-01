# Reeve Google Cloud（GCP）诊断连接器

支持 **GCP REST API（Bearer / Access Token）** 与 **本机 `gcloud` CLI（`execFile` 零 Shell 安全调用）** 双路径自动切换，提供项目与身份自检、Cloud Run 服务与修订版排查、Cloud Logging 日志检索、GKE 集群与 Compute Engine 实例只读诊断能力。

## 鉴权与环境变量配置

插件默认采用 `mode: "auto"`：若配置了 Access Token 则优先直连 GCP REST API，否则自动回退至本机已登录的 `gcloud` CLI；也可在任意工具中显式传入 `mode: "rest"` 或 `mode: "gcloud"`。

| 变量名 | 是否必填 | 说明 |
| --- | --- | --- |
| `GCP_ACCESS_TOKEN` / `GOOGLE_CLOUD_ACCESS_TOKEN` | 否 | OAuth2 Access Token（REST API 路径必填，可通过 `gcloud auth print-access-token` 获取） |
| `GCP_PROJECT` / `GOOGLE_CLOUD_PROJECT` / `GCLOUD_PROJECT` | 否 | 默认 GCP Project ID（REST 路径建议配置；`gcloud` 路径可自动读取本地默认项目） |
| `GCP_REGION` / `GOOGLE_CLOUD_REGION` | 否 | 默认区域，缺省 `us-central1` |
| `GCP_ZONE` / `GOOGLE_CLOUD_ZONE` | 否 | 默认可用区（可选） |

### 自定义 Endpoint 配置（私有代理 / 本地 Mock 测试）

所有自定义 Endpoint 均经过 SSRF 纵深校验：除本机回环地址（`127.0.0.1` / `localhost` / `::1`）外强制 `https://`，严格拦截 `169.254.0.0/16`、`100.100.100.200`、`metadata.google.internal`、`metadata.goog`、`0.0.0.0`、`::`、`fe80::/10`、`::ffff:*`。

- 全局覆盖：`GCP_API_BASE_URL`
- 按服务单独覆盖：`GCP_OAUTH_BASE_URL`、`GCP_CRM_BASE_URL`、`GCP_RUN_BASE_URL`、`GCP_LOGGING_BASE_URL`、`GCP_CONTAINER_BASE_URL`、`GCP_COMPUTE_BASE_URL`

## 工具清单

| 工具名 | 权限属性 | 说明 |
| --- | --- | --- |
| `project_identity_check` | 只读 | 验证当前 Token / `gcloud` 激活账号与目标项目元信息 |
| `list_cloud_run_services` | 只读 | 列出 Cloud Run 服务地址、最新就绪修订版与状态 |
| `list_cloud_run_revisions` | 只读 | 查询 Cloud Run 修订版镜像、就绪状态与创建时间 |
| `query_cloud_logging` | 只读 | 按过滤表达式或严重级别检索 Cloud Logging 日志（自动脱敏） |
| `list_gke_clusters` | 只读 | 查询 GKE 集群版本、节点数、Autopilot 模式与健康状态 |
| `list_compute_instances` | 只读 | 查询 Compute Engine 虚拟机实例规格、状态与内外网 IP |

## 原生侧栏面板（Plugin Slots）

启用插件后，桌面端顶栏右侧工具区会自动挂载 **「GCP 诊断」**（`right_panel` 插槽，`order: 74`）：

- **首屏零阻塞**：首次渲染仅检查 Token 环境变量与缓存状态，不触发网络请求或子进程。
- **按需一键诊断**：点击主操作按钮执行身份自检并拉取 Cloud Run 服务摘要。

## 账号授权与连接

支持在 Reeve **插件详情页 → 账号授权与连接** 中通过 **gcloud 浏览器授权** 一键登录，或加密托管 `GCP_PROJECT` 与 `GCP_ACCESS_TOKEN`，同时兼容宿主机环境变量与本机 `gcloud` CLI。

- **单插件隔离注入**：所有通过 Reeve 保存的密钥与 OAuth 令牌均加密托管于本机 Vault，运行时仅注入当前插件独立进程，绝不泄露给其他插件或回传明文。
- **热重载生效**：完成浏览器授权、更新凭据或断开连接后，正在运行的插件进程会自动热重载并立即生效。
