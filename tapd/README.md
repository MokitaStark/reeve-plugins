# Reeve 腾讯 TAPD 研发管理连接器

接入腾讯 TAPD 开放平台 REST API（Basic Auth），提供项目迭代查询、需求（Story）与缺陷（Bug）检索、新建单据以及状态流转与评论写回能力。

## 鉴权方式

- `TAPD_API_USER`：TAPD API 账号（Basic Auth 用户名）。
- `TAPD_API_PASSWORD`：TAPD API 口令（Basic Auth 密码）。
- `TAPD_WORKSPACE_ID`：可选但推荐配置的默认 TAPD 项目 ID。
- `TAPD_API_BASE_URL`：可选，自定义私有化 API 地址（默认 `https://api.tapd.cn`）。

## 原生侧栏面板（`right_panel`）

- 插槽 ID：`panel`（挂载位置：`right_panel`）
- 首屏极速自检 API 凭据与默认项目 ID 状态（全程脱敏，不回显口令明文），点击「立即诊断 TAPD 连通性」可拉取当前项目迭代列表，并提供查缺陷、查需求与写回评论快捷指令。

## 工具清单（共 6 项）

- `list_iterations`（只读）：列出项目迭代排期。
- `search_stories`（只读）：按标题、状态、处理人或迭代检索需求。
- `search_bugs`（只读）：按标题、状态、处理人或严重度检索缺陷。
- `create_story`：新建 TAPD 需求（Story）。
- `create_bug`：新建 TAPD 缺陷（Bug）。
- `update_work_item`：更新需求或缺陷的状态/处理人并可选附加评论。
