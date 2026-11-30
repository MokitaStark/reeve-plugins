# Reeve Langfuse LLM 可观测插件

接入 Langfuse REST API v2（支持 Langfuse Cloud 与自部署实例），提供全只读的 LLM 链路追踪、Observation 耗时与 Token/费用汇总、Prompt 模板版本读取及 Scores 评测指标聚合能力（分类：AI 工程）。

## 鉴权与环境变量

- `LANGFUSE_PUBLIC_KEY`（必填）：Langfuse 项目 Public Key（通常以 `pk-lf-` 开头）。
- `LANGFUSE_SECRET_KEY`（必填）：Langfuse 项目 Secret Key（通常以 `sk-lf-` 开头）。
- `LANGFUSE_BASE_URL`（可选）：Langfuse 服务基准地址，默认 `https://cloud.langfuse.com`（自部署实例需使用 HTTPS，仅本机回环地址允许 HTTP）。

## 原生侧栏面板（`right_panel`）

- 插槽 ID：`panel`（挂载位置：`right_panel`，`order: 77`）
- 首屏零阻塞检查环境变量就绪状态；点击「立即检查 Langfuse 连通性」可核验 Basic Auth 并展示最近 5 条 Traces 快照，点击条目即可一键填入链路分析指令。

## 工具清单（全部只读）

- `check_connection`：核验 Basic Auth 凭据与端点连通性。
- `list_traces`：按名称、用户、会话、标签与时间窗口查询 Traces 列表。
- `get_trace`：获取单条 Trace 详情与自动脱敏的输入输出摘要。
- `list_observations`：按 `traceId`、`type`（`GENERATION` / `SPAN` / `EVENT`）、`name`、`level` 查询节点，并统计总耗时与 Prompt/Completion/Total Token 与总费用。
- `list_prompts`：分页列出托管的 Prompts 及其版本与发布标签。
- `get_prompt`：按名称与可选 `version` / `label` 获取 Prompt 模板与模型配置。
- `list_scores`：按 `traceId`、`name`、`source` 查询评测打分明细，并按指标名称分组计算计数与均值。
