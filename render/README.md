# Reeve Render 云服务连接器

自动探测项目根目录 `render.yaml` 服务蓝图（提取 `services:` 中的 `name` / `type` / `env` / `runtime` / `region` / `branch`），接入 Render REST API v1，提供蓝图解析、云服务查询、部署历史监控、脱敏环境变量键名核验以及受控重部署能力。

## 鉴权与环境配置

- 鉴权令牌：读取环境变量 `RENDER_API_KEY`（或回退 `RENDER_TOKEN`）。
- 接口覆盖：默认请求 `https://api.render.com/v1`，支持通过 `RENDER_API_BASE_URL` 覆盖（严格执行 HTTPS 与 SSRF 元数据拦截策略，仅本机回环地址允许 HTTP）。
- 安全边界：本地 `render.yaml` 读取严格通过 `lstatSync` + `realpathSync` 拦截越界与悬空符号链接；`list_env_vars` 仅返回键名并强制标记 `redacted: true`，绝不输出明文值。

## 工具清单

- `inspect_blueprint`（只读）：解析本地 `render.yaml` 服务蓝图并检查令牌就绪态。
- `list_services`（只读）：列出 Render 云服务列表，支持按 `type`、`name` 与 `limit` 过滤。
- `list_deploys`（只读）：查看指定服务的部署历史、状态与 Git 提交摘要（自动脱敏）。
- `list_env_vars`（只读）：只读列出指定服务的环境变量键名列表（严禁返回明文值，标记 `redacted: true`）。
- `trigger_deploy`（写操作）：受控触发指定服务的重新部署，可选 `clearCache: "clear" | "do_not_clear"`。

## 原生侧栏面板（`right_panel`）

- 挂载位置：`right_panel`（插槽 ID：`panel`，排序 `order: 55`）。
- 首屏零网络阻塞，即时展示本地 `render.yaml` 蓝图服务摘要与令牌就绪态（严格脱敏）。
- 支持点击「拉取云端服务概览」执行 `probe` 同步 Render 服务列表，并提供蓝图比对、部署排障与环境变量核验快捷提示词按钮。

## 账号授权与连接

支持在 Reeve **插件详情页 → 账号授权与连接** 中加密托管 `RENDER_API_KEY`，凭据仅注入 Render 插件隔离进程，同时兼容宿主机环境变量。

- **单插件隔离注入**：所有通过 Reeve 保存的密钥与 OAuth 令牌均加密托管于本机 Vault，运行时仅注入当前插件独立进程，绝不泄露给其他插件或回传明文。
- **热重载生效**：完成浏览器授权、更新凭据或断开连接后，正在运行的插件进程会自动热重载并立即生效。
