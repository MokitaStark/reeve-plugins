# Reeve Helm Chart 与发布审计插件（`helm`）

零第三方依赖的 Helm 3 运维与 Chart 审阅插件：内置纯本地离线 `Chart.yaml` / `values.yaml` 静态检查器，同时通过 `execFile` 安全封装本机 `helm` CLI，提供 Releases 状态追踪、历史修订查询、自动脱敏 Values 审阅、`helm lint` 校验与 Secret 自动脱敏的 Manifest 渲染预览。

## 权限声明

- `fs:project-read`：只读读取工作区内的 `Chart.yaml`、`Chart.lock`、`values.yaml` 与 `templates/`，经 `lstatSync` + `realpathSync` 严格拦截越界或悬空符号链接。
- `process:helm`：通过 `execFile` 安全调用本机 `helm` CLI（无 shell 拼接、限超时限输出，所有工具均为只读诊断）。

## 运行要求

- 离线静态检查（`inspect_local_chart`）：**开箱即用，无需安装 `helm` CLI**。
- 集群 Releases 与模板渲染（`list_releases` / `release_history` / `get_release_values` / `lint_chart` / `render_template`）：需本机已安装 Helm 3 CLI 并配置有效 kubeconfig。

## 原生侧栏面板（`right_panel`）

- 提供「Helm 发布审计」右侧栏面板（`id: "panel"`，`order: 71`），首屏零阻塞识别项目内的 `Chart.yaml` 目录，支持一键执行 Chart 静态巡检并展示风险条目。

## 工具清单

| 工具名 | 只读 | 说明 |
| --- | --- | --- |
| `inspect_local_chart` | 是 | 零依赖静态检查 `Chart.yaml`、`Chart.lock`、`values.yaml` 与 `templates/`，识别 `:latest` 镜像与硬编码敏感默认值 |
| `list_releases` | 是 | 列出集群 Helm Releases、修订号与部署状态，标注 `failed`/`pending-*` 异常 |
| `release_history` | 是 | 查看指定 Release 的历史修订记录与回滚线索 |
| `get_release_values` | 是 | 读取 Release Values 并递归自动脱敏所有敏感键（password/secret/token/key/tls/dsn 等） |
| `lint_chart` | 是 | 对工作区 Chart 执行 `helm lint` 校验并结构化解析 ERROR/WARNING/INFO |
| `render_template` | 是 | 本地只读执行 `helm template` 渲染 Manifest 预览，汇总资源列表并自动遮蔽 `Secret` 明文数据 |

## 内置技能

- `helm-release-review`：指导智能体在发布前完成本地静态审计、lint 校验与模板渲染预览，并在排查线上发布异常时安全审阅脱敏 Values 与修订历史。
