# Reeve LangSmith 链路与评测插件

接入 LangSmith REST API（支持 LangSmith Cloud 与自部署实例），提供全只读的 Tracing Projects 统计、Runs 链路与异常堆栈检索、Datasets 评测集查询及 Feedback 评分聚合分析能力（分类：AI 工程）。

## 鉴权与环境变量

- `LANGSMITH_API_KEY`（必填，自动兼容回退 `LANGCHAIN_API_KEY`）：通过 `x-api-key` 请求头鉴权。
- `LANGSMITH_BASE_URL`（可选，自动兼容回退 `LANGCHAIN_ENDPOINT`）：服务端点地址，默认 `https://api.smith.langchain.com`（仅支持 HTTPS，本机回环地址允许 HTTP）。

## 原生侧栏面板（`right_panel`）

- 插槽 ID：`panel`（挂载位置：`right_panel`，`order: 78`）
- 首屏零阻塞检查凭据就绪状态；点击「立即检查 LangSmith 连通性」可验证 API Key 并拉取近期 Tracing Projects 快照，点击项目即可一键排查报错 Runs。

## 工具清单（全部只读）

- `check_connection`：验证 API Key 与端点连通性。
- `list_projects`：查询 Tracing Projects 列表及运行数、错误率、P50/P99 延迟与 Token 统计摘要。
- `query_runs`：按 `sessionId` / `projectName`、`runType`、`error`、`filter`（FQL）检索 Runs，输出脱敏状态、耗时、错误与 Token 汇总。
- `get_run`：获取单条 Run 详情，自动脱敏返回输入输出摘要与异常堆栈。
- `list_datasets`：列出评测 Datasets 及其样例数与创建时间。
- `list_feedback`：按 `runIds` / `key` 查询 Feedback 记录并按 `key` 分组计算平均分与计数。
