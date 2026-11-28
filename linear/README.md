# Reeve Linear 研发协同连接器

接入 Linear GraphQL API，提供团队与工作流状态查询、Issue 检索、详情与评论读取及状态更新能力。

## 鉴权方式

- 读取环境变量 `LINEAR_API_KEY`。

## 工具清单

- `list_teams`（只读）：列出团队与工作流状态。
- `list_issues`（只读）：按团队、状态或关键字检索 Issue。
- `get_issue`（只读）：读取 Issue 完整描述与最近评论。
- `create_issue`：创建新 Issue。
- `update_issue`：更新 Issue 状态/标题/优先级并支持附带评论。

## 原生侧栏面板（Plugin Slots）

启用插件后，桌面端顶栏右侧工具区会自动挂载 **「Linear 协同」**（`right_panel` 插槽）：

- **零阻塞即时概览**：打开面板即可查看本地工程配置与环境就绪状态，不会在后台静默发起外部阻塞请求。
- **按需一键诊断**：点击面板内的主操作按钮即可实时拉取最新状态摘要，并通过底部快捷指令一键将专业排查提示词填入对话输入框。
