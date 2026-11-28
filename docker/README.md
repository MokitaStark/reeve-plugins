# Reeve Docker 连接插件

提供 Reeve 项目级的 Docker 守护进程接入与容器诊断编排能力，兼容 Bun 与 Node.js 运行时，无任何第三方 npm 依赖。

## 安装与启用

在 Reeve 的 **设置 → 插件** 或 **插件与扩展 → 本地插件** 中选择本目录（`/path/to/Reeve/plugins/docker`）安装并启用即可。

启用后会自动向智能体暴露以下能力：

- **工具目录**：`plugin_docker__status`、`plugin_docker__connect`、`plugin_docker__list_containers`、`plugin_docker__inspect_container`、`plugin_docker__container_logs`、`plugin_docker__container_stats`、`plugin_docker__start_container`、`plugin_docker__stop_container`、`plugin_docker__restart_container`、`plugin_docker__exec_container`、`plugin_docker__list_images`、`plugin_docker__list_networks`、`plugin_docker__list_volumes`、`plugin_docker__compose_status`、`plugin_docker__compose_up`、`plugin_docker__compose_down`。
- **内置技能**：`docker-connection`（智能体可通过 `read_skill` 按需加载）。
- **原生右侧栏面板（`right_panel`）**：提供 `Docker 容器面板` 插槽（`id: "panel"`），首屏零阻塞识别工作区 `Dockerfile` / `compose.yaml` 等编排特征，支持一键探测活跃 Docker 守护进程与运行中容器摘要，并内置常用排障提示词快捷填入按钮。
- **只读模式门控**：在 `plan` 只读模式下，仅放行标记为 `readOnly: true` 的探测与查看工具；变更型工具（`connect`、启停重启、`exec_container`、`compose_up`、`compose_down`）仅在执行模式下可用。

## 连接解析优先级

1. 单次调用参数显式传入 `endpoint` 或 `context`
2. 当前插件会话通过 `connect` 切换的活动连接
3. 项目目录配置文件 `.reeve/docker.json`（仅保存非密钥端点元数据）
4. 环境变量 `DOCKER_HOST`（及 `DOCKER_TLS_VERIFY`、`DOCKER_CERT_PATH`）
5. 本机 Docker CLI 当前上下文（`~/.docker/config.json` 与 `~/.docker/contexts/meta/`）
6. 本机常见套接字自动探测（`/var/run/docker.sock`、`~/.docker/run/docker.sock`、Colima、OrbStack、Rancher Desktop、Rootless Docker 或 Windows Named Pipe `//./pipe/docker_engine`）

## 安全边界

- **零凭据读取**：读取 `~/.docker/config.json` 时仅读取 `currentContext`，不读取或暴露 `auths` 仓库凭据。
- **自动脱敏**：`inspect_container` 对环境变量中的密码、Token、API Key、DSN 连接串自动打码为 `***`；日志与报错信息同样过滤 `Bearer` 与 URL 内嵌凭据。
- **工作区边界**：`compose_status` / `compose_up` / `compose_down` 的 `file` 参数限制在当前项目根目录内，禁止路径穿越。
