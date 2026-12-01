# Reeve Slack 消息协同连接器

接入 Slack Web API，提供频道浏览、消息历史读取与通知发送能力。

## 鉴权方式

- 读取环境变量 `SLACK_BOT_TOKEN`（如 `xoxb-...`）。

## 原生侧栏面板（`right_panel`）

- 插槽 ID：`panel`（挂载位置：`right_panel`）
- 首屏极速自检 `SLACK_BOT_TOKEN` 环境变量就绪态（绝不暴露令牌明文），支持一键探测可访问频道列表，并提供频道讨论汇总、告警排查与进度通知快捷指令。

## 工具清单

- `list_channels`（只读）：列出可访问的频道。
- `read_messages`（只读）：读取频道最近消息。
- `post_message`：向频道或线程发送消息。

## 账号授权与连接

支持在 Reeve **插件详情页 → 账号授权与连接** 中默认加密托管 `SLACK_BOT_TOKEN`，亦支持通过 **Slack OAuth 2.0**（预注册回调地址 `http://127.0.0.1:43825/callback`，自动采用逗号分隔 Scope 并覆盖私有频道 `groups:read`/`groups:history`）完成浏览器授权。

- **单插件隔离注入**：所有通过 Reeve 保存的密钥与 OAuth 令牌均加密托管于本机 Vault，运行时仅注入当前插件独立进程，绝不泄露给其他插件或回传明文。
- **热重载生效**：完成浏览器授权、更新凭据或断开连接后，正在运行的插件进程会自动热重载并立即生效。
