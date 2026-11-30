# Reeve Kafka 消息队列诊断插件（`kafka`）

零第三方依赖的 Kafka 集群与消费滞后诊断插件，同时支持 **Kafka REST Proxy HTTP API（v2/v3）** 与本地 **`kcat` / `kafka-topics` / `kafka-consumer-groups` CLI** 双模接入，所有工具均为只读操作并内置凭据脱敏与 SSRF 防护。

## 权限声明

- `network:kafka`：连接配置的 Kafka REST Proxy HTTP/HTTPS 接口（默认仅允许 HTTPS，本机回环地址允许 HTTP，禁止云厂商元数据与保留地址）。
- `process:kafka-cli`：通过 `execFile` 安全调用本机 `kcat`、`kafka-topics`、`kafka-consumer-groups` CLI（严禁 shell 拼接，强制参数安全校验）。

## 配置说明

按实际环境任选其一（两者均配置时默认优先 REST Proxy，可通过参数 `mode: "rest" | "cli"` 显式切换）：

| 环境变量 | 说明 |
| --- | --- |
| `KAFKA_REST_URL` | Kafka REST Proxy 地址，例如 `https://kafka-rest.example.com` 或 `http://127.0.0.1:8082` |
| `KAFKA_REST_TOKEN` | 可选：REST Proxy Bearer 认证令牌 |
| `KAFKA_REST_USERNAME` / `KAFKA_REST_PASSWORD` | 可选：REST Proxy Basic Auth 账号与密码 |
| `KAFKA_BROKERS` | CLI 模式默认 Bootstrap Servers，例如 `127.0.0.1:9092` |

## 原生侧栏面板（`right_panel`）

- 提供「Kafka 诊断」右侧栏面板（`id: "panel"`，`order: 67`），首屏零网络/零子进程阻塞展示当前模式配置状态，支持一键探测 Brokers 与业务 Topics，并提供常用排障快捷提示词。

## 工具清单

| 工具名 | 只读 | 说明 |
| --- | --- | --- |
| `cluster_overview` | 是 | 探测 Kafka 集群连通性、连接模式、在线 Brokers 与 Topic 总数 |
| `list_topics` | 是 | 列出 Topics 与分区概况，支持按名称过滤及控制是否包含内部主题 |
| `describe_topic` | 是 | 检查指定 Topic 的分区 Leader、Replicas、ISR 同步集合与缺副本/无 Leader 告警 |
| `list_consumer_groups` | 是 | 列出消费者组及状态，支持按名称过滤 |
| `inspect_consumer_lag` | 是 | 诊断消费组各分区的 Current Offset、Log End Offset 与 Lag 滞后量 |
| `sample_messages` | 是 | 受控只读消息采样（最多 20 条，自动截断并脱敏敏感凭据；REST 模式临时只读实例用后即毁） |

## 内置技能

- `kafka-lag-diagnostics`：指导智能体按「集群拓扑 → Topic 副本健康 → 消费组 Lag 定位 → 受控只读采样」顺序排查消费滞后与消息异常。
