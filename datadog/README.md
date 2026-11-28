# Reeve Datadog 可观测与日志连接器

接入 Datadog REST API v1/v2，支持只读校验账号连通性、查看告警中的 Monitors、检索 Logs v2 报错日志、查询 Metrics 时序指标与 Incidents 列表。

## 鉴权方式

- `DATADOG_API_KEY`（兼容 `DD_API_KEY`）
- `DATADOG_APP_KEY`（兼容 `DD_APP_KEY`）
- 可选区域：`DATADOG_SITE`（默认 `datadoghq.com`，例如欧盟区可设 `datadoghq.eu`）或显式指定 `DATADOG_API_BASE_URL`。

## 原生侧栏面板（`right_panel`）

- 插槽 ID：`panel`（挂载位置：`right_panel`）
- 自检双 Key 就绪态与区域配置，点击「立即诊断 Datadog 连通性」核验 `/validate` 并统计异常 Monitor 数量。

## 工具清单（全部只读）

- `validate_auth`：验证 API Key 连通性。
- `list_monitors`：查看 Monitors 监控器及告警状态。
- `search_logs`：按 Logs v2 语法检索线上日志事件。
- `query_metrics`：查询指定时间窗口内的时序指标数据。
- `list_incidents`：列出线上事故单。
