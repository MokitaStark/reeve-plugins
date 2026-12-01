# Reeve Netlify 部署连接器

自动探测项目根目录 `netlify.toml`（解析 `[build]` 段的 `command` / `publish` / `functions`）与 `.netlify/state.json`（提取 `siteId`），接入 Netlify REST API v1，提供站点查询、部署监控、构建日志脱敏排查、环境变量元数据检查以及受控构建与版本回滚能力。

## 鉴权与环境配置

- 鉴权令牌：读取环境变量 `NETLIFY_AUTH_TOKEN`（或回退 `NETLIFY_TOKEN`）。
- 接口覆盖：默认请求 `https://api.netlify.com/api/v1`，支持通过 `NETLIFY_API_BASE_URL` 覆盖（严格执行 HTTPS 与 SSRF 元数据拦截策略，仅本机回环地址允许 HTTP）。
- 站点与账号上下文：
  - `siteId` 优先取参数，其次读取本地 `.netlify/state.json` 与环境变量 `NETLIFY_SITE_ID`。
  - `accountId` 优先取参数，其次读取 `NETLIFY_ACCOUNT_ID` / `NETLIFY_ACCOUNT_SLUG`，或从站点详情与账号列表自动推导。
- 安全边界：本地配置读取严格通过 `lstatSync` + `realpathSync` 拦截越界与悬空符号链接；所有环境变量接口均强制脱敏且标记 `redacted: true`，绝不输出明文值。

## 工具清单

- `list_sites`（只读）：列出账号或团队下的 Netlify 站点、线上域名与生产分支。
- `list_deploys`（只读）：列出指定站点的部署记录与状态（省略 `siteId` 时自动回退本地绑定或环境变量）。
- `get_deploy_log`（只读）：获取指定 Deploy 详情、错误摘要与构建日志（兼容 `/deploys/{id}` 与 `/deploys/{id}/log`，自动脱敏并按长度截断）。
- `list_env_vars`（只读）：列出账号或站点的环境变量键名、Scope 与 Context（严禁暴露明文值，标记 `redacted: true`）。
- `trigger_build`（写操作）：受控触发指定站点的新一次构建（支持 `clearCache` 选项）。
- `restore_deploy`（写操作）：受控将指定历史 Deploy 恢复发布为当前线上版本。

## 原生侧栏面板（`right_panel`）

- 挂载位置：`right_panel`（插槽 ID：`panel`，排序 `order: 54`）。
- 首屏零网络阻塞，即时展示本地 `netlify.toml` 构建配置、`.netlify/state.json` 站点绑定以及令牌就绪态（严格脱敏）。
- 支持点击「拉取站点与部署概览」执行 `probe` 同步最近部署记录或站点列表，并提供一键日志排障与脱敏环境变量巡检提示词按钮。

## 账号授权与连接

支持在 Reeve **插件详情页 → 账号授权与连接** 中加密托管 `NETLIFY_AUTH_TOKEN`（可选 `NETLIFY_SITE_ID`），凭据仅注入 Netlify 插件隔离进程，同时兼容宿主机环境变量。

- **单插件隔离注入**：所有通过 Reeve 保存的密钥与 OAuth 令牌均加密托管于本机 Vault，运行时仅注入当前插件独立进程，绝不泄露给其他插件或回传明文。
- **热重载生效**：完成浏览器授权、更新凭据或断开连接后，正在运行的插件进程会自动热重载并立即生效。
