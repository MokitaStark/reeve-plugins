# Reeve PostHog 产品分析与特性开关连接器

接入 PostHog REST 与 Query API，支持查询及切换 Feature Flags、执行只读 HogQL 事件指标查询以及列出项目 Insights 报表。

## 鉴权方式

- `POSTHOG_PERSONAL_API_KEY`（兼容 `POSTHOG_API_KEY`）。
- `POSTHOG_PROJECT_ID`：默认项目 ID（也可在各工具参数中传入 `projectId`）。
- 可选：`POSTHOG_HOST`（默认 `https://us.posthog.com`，EU Cloud 可设为 `https://eu.posthog.com` 或自部署地址）。

## 原生侧栏面板（`right_panel`）

- 插槽 ID：`panel`（挂载位置：`right_panel`）
- 自检 Key 与项目 ID 配置状态（全程脱敏），支持「立即诊断 PostHog 连通性」列举当前项目 Feature Flags 快照。

## 工具清单

- `list_feature_flags`（只读）：列出项目 Feature Flags。
- `toggle_feature_flag`：切换指定 Feature Flag 启停状态。
- `run_hogql`（只读）：执行受只读门禁保护的 HogQL 查询（仅允许单条 `SELECT` / `WITH`）。
- `list_insights`（只读）：列出已保存的 Insights 报表。
