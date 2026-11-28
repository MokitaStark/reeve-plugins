# Reeve Kubernetes 集群诊断连接器

封装本机 `kubectl` CLI，提供只读集群状态排查（Pod / Events / Describe / 日志自动脱敏）与受控 Deployment 滚动重启能力。

## 运行要求

- 本机已安装 `kubectl` 并配置有效的 kubeconfig。

## 原生侧栏面板（`right_panel`）

- 提供 `K8s 集群面板` 插槽（`id: "panel"`），首屏快速扫描工作区 `k8s/`、`helm/`、`Chart.yaml` 等编排特征及 `KUBECONFIG` 状态，支持输入目标命名空间并一键探测当前集群上下文与 Pod 健康摘要，内置常用排障提示词快捷填入按钮。

## 工具清单

- `cluster_context`（只读）：查看当前上下文与命名空间列表。
- `list_pods`（只读）：列出 Pod 状态、就绪度与重启次数。
- `get_pod_logs`（只读）：读取 Pod 容器日志（自动脱敏）。
- `describe_resource`（只读）：查看资源 `describe` 详情。
- `list_events`（只读）：查看集群调度与告警事件。
- `rollout_restart`：滚动重启指定 Deployment。
