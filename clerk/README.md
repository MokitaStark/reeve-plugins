# Reeve Clerk 身份认证连接器

接入 Clerk Backend API v1，提供用户检索与安全详情、组织与成员角色排查、活跃 Session 会话检查，以及受控吊销 Session 与创建组织邀请能力，零第三方运行时依赖。

## 鉴权与权限

- 环境变量：`CLERK_SECRET_KEY`（兼容 `CLERK_API_KEY`，通过 `Authorization: Bearer <key>` 鉴权，自动识别 `sk_test_` / `sk_live_` 环境并全程脱敏）。
- 可选：`CLERK_API_BASE_URL`（默认 `https://api.clerk.com/v1`，强制 HTTPS，仅本机回环允许 HTTP，纵深拦截云厂商元数据与保留地址）。
- 权限声明：`network:clerk`。

## 原生侧栏面板（`right_panel`）

- 插槽 ID：`panel`（挂载位置：`right_panel`，`order: 56`）
- 首屏零阻塞识别 `CLERK_SECRET_KEY` 就绪与 Test/Live 环境，支持点击「诊断 Clerk 连通性」抽样校验用户与组织接口，并提供快捷认证运维指令。

## 工具清单

- `list_users`（只读）：按关键词或邮箱分页检索 Clerk 用户摘要。
- `get_user`（只读）：获取单个用户的邮箱验证态、外部登录账号与公开元数据。
- `list_organizations`（只读）：列出与搜索组织及成员数量统计。
- `list_organization_members`（只读）：列出指定组织成员及其角色归属。
- `list_sessions`（只读）：按用户、客户端或状态筛选会话（绝不返回会话明文 Token）。
- `revoke_session`：受控吊销指定活跃 Session。
- `create_organization_invitation`：受控向指定邮箱发送组织邀请并指定角色。

## 账号授权与连接

支持在 Reeve **插件详情页 → 账号授权与连接** 中加密托管 `CLERK_SECRET_KEY`，仅注入 Clerk 插件隔离进程，同时兼容宿主机环境变量。

- **单插件隔离注入**：所有通过 Reeve 保存的密钥与 OAuth 令牌均加密托管于本机 Vault，运行时仅注入当前插件独立进程，绝不泄露给其他插件或回传明文。
- **热重载生效**：完成浏览器授权、更新凭据或断开连接后，正在运行的插件进程会自动热重载并立即生效。
