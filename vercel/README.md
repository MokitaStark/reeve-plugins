# Reeve Vercel 部署连接器

自动识别项目根目录 `.vercel/project.json`（`projectId` / `orgId`）与 `vercel.json`（Cron Jobs / 路由规则），接入 Vercel REST API，提供项目配置概览、部署监控、构建日志排查、域名与 DNS/SSL 诊断、Edge Config 列表、脱敏环境变量管理以及受控重部署与 Instant Rollback / Promote 能力。

## 鉴权方式

- 读取环境变量 `VERCEL_TOKEN`（或 `VERCEL_ACCESS_TOKEN`）。
- 团队上下文优先读取参数 `teamId`，其次读取 `VERCEL_ORG_ID` / `VERCEL_TEAM_ID` 或 `.vercel/project.json` 中的 `orgId`。
- 所有环境变量接口严格脱敏，绝不回传明文 `value`；本地 `.vercel/project.json` 与 `vercel.json` 读取严格阻断越界符号链接。

## 工具清单

| 工具名 | 权限级别 | 说明 |
|---|---|---|
| `list_projects` | 只读 | 列出账号或团队下的项目列表 |
| `get_project` | 只读 | 查看项目详情、框架配置与绑定域名 |
| `inspect_project_config` | 只读 | 聚合本地 `vercel.json` 与云端项目配置、Cron Jobs 定时任务与路由统计 |
| `inspect_domains` | 只读 | 诊断项目绑定域名的验证状态与 DNS/SSL 配置（`misconfigured`/CNAME/A） |
| `list_edge_configs` | 只读 | 列出账号/团队下的 Edge Config 配置存储及条目数与体积摘要 |
| `list_deployments` | 只读 | 查看最近部署记录，支持按环境与构建状态过滤 |
| `get_deployment` | 只读 | 查看指定部署详情、Git 提交信息与脱敏错误摘要 |
| `get_deployment_events` | 只读 | 获取构建日志与事件流排查报错（自动脱敏） |
| `list_env_vars` | 只读 | 列出环境变量键名、类型与生效环境（值已脱敏） |
| `trigger_redeploy` | 受控写入 | 基于源部署 ID 触发重新部署 |
| `rollback_or_promote_deployment` | 受控写入 | 受控执行生产 Instant Rollback（即时回滚）或 Promote（提升发布） |
| `upsert_env_var` | 受控写入 | 新增或更新项目环境变量（返回不回显明文值） |

## 原生侧栏面板（`right_panel`）

- 挂载位置：`right_panel`（插槽 ID：`panel`）。
- 首屏极速零阻塞检查本地 `.vercel/project.json`、`vercel.json`（Cron 数量）与 `VERCEL_TOKEN` 存在性。
- 支持点击「拉取部署概览」同步最近部署记录、失败构建与域名 DNS/SSL 异常告警，并提供一键排障与域名/Cron 诊断快捷指令。

## 账号授权与连接

支持在 Reeve **插件详情页 → 账号授权与连接** 中通过 **Vercel CLI 浏览器授权** 一键登录，或加密托管 `VERCEL_TOKEN`（可选 `VERCEL_TEAM_ID`），同时兼容宿主机环境变量。

- **单插件隔离注入**：所有通过 Reeve 保存的密钥与 OAuth 令牌均加密托管于本机 Vault，运行时仅注入当前插件独立进程，绝不泄露给其他插件或回传明文。
- **热重载生效**：完成浏览器授权、更新凭据或断开连接后，正在运行的插件进程会自动热重载并立即生效。
