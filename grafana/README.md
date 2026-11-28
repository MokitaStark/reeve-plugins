# Reeve Grafana 与 Prometheus 监控连接器

接入 Grafana（Cloud 与自建实例）及 Prometheus / Loki，提供看板与数据源发现、活跃告警排查以及只读 PromQL 指标与 LogQL 日志查询能力。

## 鉴权方式

- **Grafana 模式**：配置 `GRAFANA_URL` 与服务账号令牌 `GRAFANA_TOKEN`（兼容 `GRAFANA_API_KEY`）。
- **直连模式**：未配置 Grafana 时也可独立配置 `PROMETHEUS_URL` / `LOKI_URL`。

## 原生侧栏面板（`right_panel`）

- 插槽 ID：`panel`（挂载位置：`right_panel`）
- 自检 Grafana / 直连数据源配置态，点击「立即诊断监控连通性」校验 `/api/health` 与当前活跃告警（全程脱敏）。

## 工具清单（全部只读）

- `list_dashboards`：检索看板列表。
- `list_datasources`：列出数据源与 UID。
- `list_alerts`：查看 Alertmanager 活跃告警。
- `query_promql`：执行 PromQL 查询（自动匹配 Prometheus 数据源或直连）。
- `query_loki`：执行 LogQL 区间日志查询（自动匹配 Loki 数据源或直连）。
