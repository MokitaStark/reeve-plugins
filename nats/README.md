# Reeve NATS 与 JetStream 诊断插件（`nats`）

零第三方依赖的 NATS 服务器监控与 JetStream 滞后诊断插件，支持 **NATS HTTP Monitoring（`/varz`、`/jsz`、`/connz`、`/subsz`）** 与本地 **`nats` CLI** 双模接入，所有工具均为只读操作并内置 SSRF 防护与凭据脱敏。

## 权限声明

- `network:nats`：请求配置的 NATS HTTP Monitoring 接口（默认仅允许 HTTPS，本机回环地址允许 HTTP，禁止云厂商元数据与保留地址）。
- `process:nats-cli`：通过 `execFile` 安全调用本机 `nats` CLI 查询 JetStream 账户、Stream 与 Consumer 状态（无 shell 拼接，限超时限输出）。

## 配置说明

| 环境变量 | 说明 |
| --- | --- |
| `NATS_MONITOR_URL` | NATS HTTP Monitoring 地址，例如 `https://nats-mon.example.com` 或 `http://127.0.0.1:8222` |
| `NATS_MONITOR_TOKEN` | 可选：监控代理层 Bearer 认证令牌 |
| `NATS_URL` | 可选：CLI 模式服务端地址，例如 `nats://127.0.0.1:4222` |
| `NATS_CONTEXT` | 可选：CLI 模式使用的 `nats context` 名称 |

## 原生侧栏面板（`right_panel`）

- 提供「NATS 诊断」右侧栏面板（`id: "panel"`，`order: 69`），首屏零阻塞展示配置状态，支持一键执行健康检查并汇总慢消费者与 JetStream 滞后消费者列表。

## 工具清单

| 工具名 | 只读 | 说明 |
| --- | --- | --- |
| `server_health` | 是 | 查询 `/varz` 与 `/healthz`，获取版本、连接数、订阅数、慢消费者告警与资源占用 |
| `list_connections` | 是 | 查询 `/connz`，按 pending 字节/订阅数排序，定位高积压与慢消费者客户端 |
| `list_subscriptions` | 是 | 查询 `/subsz`，按主题过滤并汇总订阅与队列组分布 |
| `jetstream_overview` | 是 | 汇总 JetStream 内存/文件存储用量、Stream/Consumer 数量与 API 错误数 |
| `list_streams` | 是 | 列出 JetStream Streams 消息数、字节量、主题与保留策略 |
| `inspect_consumers` | 是 | 诊断 JetStream Consumers 的 `numPending`、`numAckPending` 与 `numRedelivered` 滞后风险 |

## 内置技能

- `nats-jetstream-diagnostics`：指导智能体按「服务器全局健康 → 高 pending 慢消费者连接 → JetStream Streams 与 Consumers 滞后/重投递」有序排障。
