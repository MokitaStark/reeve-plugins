# Reeve Resend 邮件与域名诊断连接器

接入 Resend REST API，提供发信域名与 DKIM/SPF/DMARC DNS 记录验证诊断、发信历史与退信事件排查、API Keys 脱敏元信息以及受控发送测试/通知邮件能力，零第三方运行时依赖。

## 鉴权与权限

- 环境变量：`RESEND_API_KEY`（兼容 `RESEND_TOKEN`，使用 `Authorization: Bearer <key>` 鉴权，全程脱敏）。
- 可选：`RESEND_FROM_EMAIL`（作为 `send_email` 默认发件人）、`RESEND_API_BASE_URL`（默认 `https://api.resend.com`）。
- 权限声明：`network:resend`。

## 原生侧栏面板（`right_panel`）

- 插槽 ID：`panel`（挂载位置：`right_panel`，`order: 58`）
- 首屏零阻塞检查密钥与默认发件人配置态，支持一键诊断域名验证覆盖率与近期退信/投诉邮件数量，并提供快捷排查与发信指令。

## 工具清单

- `list_domains`（只读）：列出全部发信域名；传入 `domainId` 时返回 DKIM/SPF/DMARC 记录明细与异常项诊断。
- `list_emails`（只读）：分页查询发信历史与最新投递事件状态。
- `get_email`（只读）：读取单封邮件投递详情与脱敏正文预览。
- `list_api_keys`（只读）：列出 API Keys 的 ID、名称与创建时间（绝不泄露密钥明文）。
- `send_email`：受控发送测试或告警通知邮件（校验邮箱头防 CRLF 注入，限制单次最多 20 位收件人）。

## 账号授权与连接

支持在 Reeve **插件详情页 → 账号授权与连接** 中加密托管 `RESEND_API_KEY`（可选 `RESEND_FROM_EMAIL`），仅注入 Resend 插件隔离进程，同时兼容宿主机环境变量。

- **单插件隔离注入**：所有通过 Reeve 保存的密钥与 OAuth 令牌均加密托管于本机 Vault，运行时仅注入当前插件独立进程，绝不泄露给其他插件或回传明文。
- **热重载生效**：完成浏览器授权、更新凭据或断开连接后，正在运行的插件进程会自动热重载并立即生效。
