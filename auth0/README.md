# Reeve Auth0 身份治理连接器

接入 Auth0 Management API v2，支持直连管理令牌或 M2M Client Credentials 自动换取并内存缓存，提供 100% 只读用户检索、RBAC 角色与权限审计、应用 Clients 脱敏元信息以及 Tenant 异常登录日志排查。

## 鉴权与权限

- 必填域名：`AUTH0_DOMAIN`（如 `tenant.us.auth0.com`），或通过 `AUTH0_API_BASE_URL` 显式覆盖端点。
- 鉴权方式（二选一）：
  - **直连管理令牌**：配置 `AUTH0_MGMT_TOKEN`（兼容 `AUTH0_MANAGEMENT_TOKEN`、`AUTH0_ACCESS_TOKEN`）。
  - **M2M Client Credentials 自动换取**：配置 `AUTH0_CLIENT_ID` 与 `AUTH0_CLIENT_SECRET`（可选 `AUTH0_AUDIENCE` 与 `AUTH0_OAUTH_TOKEN_URL`），自动向 `/oauth/token` 换取令牌并在内存中按过期时间缓存，遇 `401` 自动刷新重试一次，绝不落盘或回传明文。
- 权限声明：`network:*.auth0.com`。

## 原生侧栏面板（`right_panel`）

- 插槽 ID：`panel`（挂载位置：`right_panel`，`order: 57`）
- 首屏零阻塞识别当前鉴权模式与 Tenant 域名，支持点击「诊断 Auth0 连通性」统计应用数与近期异常登录日志，并提供快捷审计指令。

## 工具清单（全部只读）

- `search_users`（只读）：按 Lucene 语法检索租户用户，自动剔除第三方身份访问令牌。
- `list_roles`（只读）：列出租户 RBAC 角色列表。
- `get_role_permissions`（只读）：查询指定角色绑定的 API 权限明细。
- `list_clients`（只读）：列出应用回调与授权配置，白名单投影彻底剥离 `client_secret` 与签名私钥。
- `list_logs`（只读）：查询 Tenant 认证日志，支持 `onlyErrors: true` 一键筛选失败登录与限流告警。
