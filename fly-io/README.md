# Reeve Fly.io 边缘机器插件

接入 Fly.io Machines API（默认 `https://api.machines.dev`），自动识别项目根目录 `fly.toml`（提取 `app`、`primary_region`、`http_service.internal_port` 等配置），提供组织应用查询、Machines 状态与多区域巡检、单机健康检查与生命周期事件诊断、脱敏 Secrets 键名核查以及受控启停重启能力。

## 鉴权与环境变量

- `FLY_API_TOKEN`（必填）：Fly.io Machines API 访问令牌（支持纯令牌自动附带 `Bearer ` 前缀，或直接传入 `FlyV1 ...` / `Bearer ...` 凭据）。
- `FLY_ORG`（可选）：默认组织 Slug（如 `personal`），调用 `list_apps` 省略 `orgSlug` 时自动使用。
- `FLY_API_BASE_URL`（可选）：自定义 Machines API 基础地址，默认 `https://api.machines.dev`（仅支持 HTTPS，或本机回环地址 HTTP 用于测试）。

## 工具清单

- `inspect_local_config`（只读）：读取本地 `fly.toml` 与 `FLY_API_TOKEN` / `FLY_ORG` 就绪状态（零网络请求、不回显明文令牌）。
- `list_apps`（只读）：列出指定组织下的 Fly Apps（`GET /v1/apps?org_slug=...`）。
- `list_machines`（只读）：列出指定应用的 Machines 状态、Regions、镜像与配置摘要（省略 `appName` 时从 `fly.toml` 推导）。
- `get_machine`（只读）：查看单台 Machine 详情、健康检查、最近事件及脱敏后的环境变量键名列表。
- `list_secrets`（只读）：列出应用 Secrets 键名与摘要哈希并固定标记 `redacted: true`，严禁暴露明文值。
- `control_machine`（写操作）：受控执行 Machine 的 `restart`、`start` 或 `stop` 操作（兼容 `200 JSON` 与 `204 No Content` 响应）。

## 安全与侧栏面板

- 完整 SSRF 防护（阻断 `169.254.0.0/16`、`100.100.100.200`、`metadata.google.internal`、`metadata.goog`、`0.0.0.0`/`0.*`、`::`、`fe80::/10`、`::ffff:*`）、禁止重定向与 URL 凭据，执行 15 秒超时与 2MB 响应体上限；本地 `fly.toml` 探测经 `lstatSync` + `realpathSync` 拦截越界与悬空符号链接。
- 原生右侧栏面板（`right_panel`，`order: 53`）首屏零网络阻塞，展示本地 `fly.toml` 绑定摘要并支持按需 `probe` 拉取 Machines 或组织应用概览。

## 账号授权与连接

支持在 Reeve **插件详情页 → 账号授权与连接** 中通过 **Flyctl 浏览器授权** 一键登录，或加密托管 `FLY_API_TOKEN`（可选 `FLY_ORG`），同时兼容宿主机环境变量。

- **单插件隔离注入**：所有通过 Reeve 保存的密钥与 OAuth 令牌均加密托管于本机 Vault，运行时仅注入当前插件独立进程，绝不泄露给其他插件或回传明文。
- **热重载生效**：完成浏览器授权、更新凭据或断开连接后，正在运行的插件进程会自动热重载并立即生效。
