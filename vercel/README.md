# Reeve Vercel 部署连接器

自动识别项目根目录 `.vercel/project.json`（`projectId` / `orgId`），接入 Vercel REST API，提供项目查看、部署监控、构建日志排查、脱敏环境变量管理与受控重部署能力。

## 鉴权方式

- 读取环境变量 `VERCEL_TOKEN`（或 `VERCEL_ACCESS_TOKEN`）。
- 团队上下文优先读取参数 `teamId`，其次读取 `VERCEL_ORG_ID` / `VERCEL_TEAM_ID` 或 `.vercel/project.json` 中的 `orgId`。
- 所有环境变量接口严格脱敏，绝不回传明文 `value`。

## 工具清单

- `list_projects`（只读）：列出账号或团队下的项目。
- `get_project`（只读）：查看项目详情、框架配置与绑定域名。
- `list_deployments`（只读）：查看最近部署记录，支持按环境与状态过滤。
- `get_deployment`（只读）：查看指定部署详情与错误摘要。
- `get_deployment_events`（只读）：获取构建日志事件排查报错。
- `list_env_vars`（只读）：列出环境变量键名、类型与生效环境（值已脱敏）。
- `trigger_redeploy`：基于源部署 ID 触发重新部署。
- `upsert_env_var`：新增或更新项目环境变量。

## 原生侧栏面板（`right_panel`）

- 挂载位置：`right_panel`（插槽 ID：`panel`）。
- 首屏极速检查本地 `.vercel/project.json` 项目绑定与 `VERCEL_TOKEN` 布尔存在性（严格脱敏）。
- 支持点击「拉取部署概览」同步最近部署记录与失败构建告警，并提供一键排障与环境变量核验提示词按钮。
