# Reeve PagerDuty 事故响应连接器

接入 PagerDuty REST API v2，支持拉取触发/确认中的告警单、读取事故详情与时间线笔记、查询值班人员以及更新事故状态（`acknowledged`/`resolved`）与写回笔记。

## 鉴权方式

- `PAGERDUTY_API_KEY`（兼容 `PAGERDUTY_TOKEN`）。
- 写操作需补充 `PAGERDUTY_FROM_EMAIL`（PagerDuty 操作人邮箱，作为 `From` 请求头）。
- 可选：`PAGERDUTY_API_BASE_URL`（默认 `https://api.pagerduty.com`）。

## 原生侧栏面板（`right_panel`）

- 插槽 ID：`panel`（挂载位置：`right_panel`）
- 自检 Key 与操作人邮箱配置状态（全程脱敏），支持点击「立即诊断 PagerDuty 告警」拉取活跃告警列表。

## 工具清单

- `list_incidents`（只读）：列出活跃或指定状态的告警单。
- `get_incident`（只读）：查看告警单详情与备注历史。
- `list_oncalls`（只读）：查看当前值班人员。
- `update_incident_status`：确认（`acknowledged`）或关闭（`resolved`）告警单。
- `add_incident_note`：追加排障时间线笔记。
