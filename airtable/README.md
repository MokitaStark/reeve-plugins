# Reeve Airtable 多维表连接器

接入 Airtable Web API，提供 Base 列表查询、数据表与字段 Schema 自省、`filterByFormula` 条件记录检索以及记录新增/更新能力。

## 鉴权方式

- 配置环境变量 `AIRTABLE_TOKEN`（Personal Access Token，兼容 `AIRTABLE_API_KEY`）。
- 可选：`AIRTABLE_API_BASE_URL`（默认 `https://api.airtable.com/v0`）。

## 原生侧栏面板（`right_panel`）

- 插槽 ID：`panel`（挂载位置：`right_panel`）
- 自检令牌状态并点击「立即诊断 Airtable 连通性」列举可见 Base（全程脱敏）。

## 工具清单

- `list_bases`（只读）：列出授权 Base。
- `get_base_schema`（只读）：获取 Base 下表与字段 Schema。
- `list_records`（只读）：查询数据表记录（支持视图与 `filterByFormula`）。
- `create_record`：新增一条记录。
- `update_record`：局部更新一条记录。
