# Reeve Railway 云托管插件

接入 Railway Public GraphQL API v2（默认 `https://backboard.railway.com/graphql/v2`），可选只读识别项目根目录 `railway.json` / `railway.toml` 配置线索，提供项目与服务查询、部署列表监控、构建与运行日志脱敏排查、环境变量键名核查以及受控重部署能力。

## 鉴权与环境变量

- `RAILWAY_TOKEN` 或 `RAILWAY_API_TOKEN`（必填）：Railway Account / Workspace / Project 访问令牌，请求通过 `Authorization: Bearer <token>` 传递。
- `RAILWAY_API_URL`（可选）：自定义 GraphQL 端点地址，默认 `https://backboard.railway.com/graphql/v2`（仅允许 HTTPS，或本机回环地址 HTTP 用于本地测试）。
- `RAILWAY_PROJECT_ID` / `RAILWAY_ENVIRONMENT_ID` / `RAILWAY_SERVICE_ID`（可选）：作为默认项目、环境与服务上下文回退值。

## 工具清单

- `list_projects`（只读）：列出 Railway 项目及其 Environments 与 Services 摘要。
- `list_services`（只读）：查询指定项目的 Services 列表与最新部署概览。
- `list_deployments`（只读）：按项目、服务、环境或状态查询部署记录。
- `get_deployment_logs`（只读）：拉取指定部署的构建日志（`buildLogs`）或运行日志（`deploymentLogs`），自动脱敏敏感凭据。
- `list_variables`（只读）：仅返回环境变量**键名列表**并标记 `redacted: true`，绝不回传明文值。
- `trigger_redeploy`（写操作）：受控触发指定部署 ID 重部署（`deploymentRedeploy`）或指定服务的最新部署（`serviceInstanceRedeploy`）。

## 安全与侧栏面板

- 严格拦截云厂商元数据地址与保留地址（SSRF 防护）、禁止 HTTP 重定向，设置 15 秒超时与 2MB 响应体上限；对本地 `railway.json` / `railway.toml` 探测强制校验符号链接真实路径，阻断越界读取。
- 原生右侧栏面板（`right_panel`，`order: 52`）首屏零网络阻塞，仅读取本地配置线索与令牌配置状态，支持点击「拉取云端概览」按需同步项目与部署告警。

## 账号授权与连接

支持在 Reeve **插件详情页 → 账号授权与连接** 中通过 **Railway CLI 浏览器授权** 一键登录，或加密托管 `RAILWAY_TOKEN`（可选 `RAILWAY_PROJECT_ID`），同时兼容宿主机环境变量。

- **单插件隔离注入**：所有通过 Reeve 保存的密钥与 OAuth 令牌均加密托管于本机 Vault，运行时仅注入当前插件独立进程，绝不泄露给其他插件或回传明文。
- **热重载生效**：完成浏览器授权、更新凭据或断开连接后，正在运行的插件进程会自动热重载并立即生效。
