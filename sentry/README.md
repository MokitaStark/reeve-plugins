# Reeve Sentry 错误监控连接器

自动识别 `.sentryclirc` / `.env` 中的组织与项目配置，接入 Sentry REST API（支持 `sentry.io` 与自建实例），用于排查线上报错堆栈、追踪 Release 并更新 Issue 状态。

## 鉴权方式

- 读取环境变量 `SENTRY_AUTH_TOKEN`。
- 可选环境变量：`SENTRY_ORG`、`SENTRY_PROJECT`、`SENTRY_BASE_URL`。

## 工具清单

- `list_projects`（只读）：列出组织下的项目。
- `list_issues`（只读）：检索未解决/指定条件的 Issue。
- `get_issue_details`（只读）：查看 Issue 详情与最新 Event 堆栈帧。
- `list_releases`（只读）：列出最近 Release 版本。
- `update_issue_status`：更新 Issue 状态（`resolved` / `unresolved` / `ignored`）。

## 原生侧栏面板（Plugin Slots）

启用插件后，桌面端顶栏右侧工具区会自动挂载 **「Sentry 监控」**（`right_panel` 插槽）：

- **零阻塞即时概览**：打开面板即可查看本地工程配置与环境就绪状态，不会在后台静默发起外部阻塞请求。
- **按需一键诊断**：点击面板内的主操作按钮即可实时拉取最新状态摘要，并通过底部快捷指令一键将专业排查提示词填入对话输入框。
