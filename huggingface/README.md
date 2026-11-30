# Reeve Hugging Face 模型与空间插件

接入 Hugging Face Hub 与 Inference Endpoints REST API，提供全只读的开源/私有模型检索、Model Card 摘要读取、数据集查询、Spaces 运行态检查与 Inference Endpoints 算力概览能力（分类：AI 工程）。

## 鉴权与环境变量

- `HF_TOKEN`（可选，自动兼容回退 `HUGGINGFACE_HUB_TOKEN`）：**不配置也可正常检索公开模型、公开数据集与公开 Spaces**；访问受限/私有仓库或调用 `list_inference_endpoints` 时需配置。
- `HF_NAMESPACE`（可选）：查询 Inference Endpoints 时使用的默认组织或个人命名空间。
- `HF_BASE_URL`（可选）：Hub 基准地址，默认 `https://huggingface.co`（仅支持 HTTPS，本机回环地址允许 HTTP）。
- `HF_ENDPOINTS_BASE_URL`（可选）：Inference Endpoints API 基准地址，默认 `https://api.endpoints.huggingface.cloud`。

## 原生侧栏面板（`right_panel`）

- 插槽 ID：`panel`（挂载位置：`right_panel`，`order: 79`）
- 首屏零阻塞显示访问模式（公开免鉴权 / Token 已就绪）；点击「快速检查 Hub 连通性与热门模型」可探测 Hub 并展示 Top 模型快照，点击条目即可一键查看 Model Card 详情。

## 工具清单（全部只读）

- `search_models`：按关键字、作者、标签与排序检索模型列表，返回下载量、点赞数、标签与 `pipelineTag`。
- `get_model_info`：获取模型完整元信息，并可在 `includeReadme: true` 时自动拉取并截断 `README.md`（Model Card）摘要。
- `search_datasets`：检索公开或私有数据集列表。
- `list_spaces`：列出 Spaces 或传入 `repoId` 查看单个 Space 的 `runtime.stage`、`hardware` 与 `sdk` 运行态。
- `list_inference_endpoints`：查询指定命名空间下的 Inference Endpoints 状态与算力规格（需 `HF_TOKEN` 与 `namespace` 或 `HF_NAMESPACE`）。
