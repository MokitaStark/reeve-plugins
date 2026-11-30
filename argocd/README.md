# Reeve ArgoCD GitOps 交付诊断插件（`argocd`）

零第三方依赖的 ArgoCD REST API 官方插件，使用 Bearer Token 鉴权，覆盖 Applications 健康与同步状态巡检、Kubernetes 资源树与 Live/Target Diff 漂移排查（Secret 自动脱敏）、部署修订历史与同步操作日志追溯以及受控触发 Refresh / Sync。

## 权限声明

- `network:argocd`：连接配置的 ArgoCD REST API（默认仅允许 HTTPS，本机回环地址允许 HTTP，内置完整 SSRF 纵深拦截，禁止 URL 明文凭据）。

## 配置说明

| 环境变量 | 说明 |
| --- | --- |
| `ARGOCD_SERVER`（或 `ARGOCD_URL`） | ArgoCD 服务器地址，例如 `https://argocd.example.com` 或 `http://127.0.0.1:8080` |
| `ARGOCD_AUTH_TOKEN`（或 `ARGOCD_TOKEN`） | ArgoCD API Bearer Token（全程自动脱敏） |

## 原生侧栏面板（`right_panel`）

- 提供「ArgoCD GitOps」右侧栏面板（`id: "panel"`，`order: 72`），首屏零阻塞展示连接配置状态，支持按 AppProject 过滤并一键探测所有应用的 `OutOfSync` 与 `Degraded` 统计。

## 工具清单

| 工具名 | 只读 | 说明 |
| --- | --- | --- |
| `list_applications` | 是 | 列出 Applications 同步与健康状态，支持按项目、状态或仅异常应用过滤 |
| `get_application` | 是 | 查看单个应用的 Git 源、目标集群/命名空间、Conditions 告警与资源状态汇总 |
| `get_resource_tree_diff` | 是 | 查询资源树与托管资源 Live/Target Diff 漂移（`Secret` 差异自动脱敏为 `[Secret Diff Redacted]`） |
| `get_sync_history` | 是 | 查看应用部署修订历史与最近一次同步操作阶段及各资源同步结果日志 |
| `refresh_application` | 否 | 受控触发 `normal` 或 `hard` Refresh 刷新 Git 状态比对 |
| `sync_application` | 否 | 受控触发应用 Sync 同步（支持 `dryRun`、`prune`、`revision`、资源子集；非 `dryRun` 需 `confirmAppName` 二次确认） |

## 内置技能

- `argocd-gitops-workflow`：引导智能体按「全局异常巡检 → 资源树与 Diff 漂移 → 同步历史追踪 → 受控 Refresh / Dry-Run Sync」顺序完成 GitOps 交付排障。
