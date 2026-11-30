# Reeve RabbitMQ 队列诊断插件（`rabbitmq`）

零第三方依赖的 RabbitMQ Management HTTP API 诊断插件，覆盖集群节点健康与告警、队列积压与死信排查、Exchange/Binding 路由拓扑、阻塞连接检查、只读 Peek 采样及带二次确认的受控 Purge 清空。

## 权限声明

- `network:rabbitmq`：访问配置的 RabbitMQ Management HTTP/HTTPS 接口（默认仅允许 HTTPS，本机回环地址允许 HTTP，内置 SSRF 纵深防护，禁止 URL 明文凭据）。

## 配置说明

| 环境变量 | 说明 |
| --- | --- |
| `RABBITMQ_URL` | Management API 基地址，例如 `https://mq.example.com:15671` 或 `http://127.0.0.1:15672` |
| `RABBITMQ_USERNAME` | Management API 用户名（Basic Auth） |
| `RABBITMQ_PASSWORD` | Management API 密码（Basic Auth，全程自动脱敏） |
| `RABBITMQ_TOKEN` | 可选：Bearer Token 认证（若使用网关/OAuth 令牌） |
| `RABBITMQ_VHOST` | 可选：默认 vhost，例如 `/` 或 `prod` |

## 原生侧栏面板（`right_panel`）

- 提供「RabbitMQ 诊断」右侧栏面板（`id: "panel"`，`order: 68`），首屏零阻塞展示连接配置状态，支持指定 vhost 一键探测集群告警与 Top 积压/死信队列。

## 工具清单

| 工具名 | 只读 | 说明 |
| --- | --- | --- |
| `cluster_overview` | 是 | 查询集群概览、节点运行态、内存/磁盘告警、收发速率及对象总数 |
| `list_queues` | 是 | 按积压量降序查看队列，标注无消费者积压队列与死信队列（DLQ / DLX） |
| `list_exchanges_bindings` | 是 | 查看指定 vhost 的 Exchanges 与 Bindings 路由绑定关系 |
| `list_connections` | 是 | 列出客户端连接及 `running` / `blocked` / `blocking` 状态 |
| `peek_messages` | 是 | 受控只读 Peek 采样（强制 `ack_requeue_true` 不消费不丢消息，自动脱敏并截断载荷） |
| `purge_queue` | 否 | 受控清空指定队列就绪消息，强制校验 `confirmQueueName === queue` 防误删 |

## 内置技能

- `rabbitmq-queue-diagnostics`：引导智能体按「节点资源告警 → 积压与死信队列 → 路由与阻塞连接 → 只读 Peek 采样」顺序排障，并严格约束 `purge_queue` 二次确认。
