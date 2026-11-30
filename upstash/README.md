# Reeve Upstash Redis / QStash 连接器（`upstash`）

零第三方依赖的 Upstash REST API 官方只读诊断插件，同时覆盖 **Serverless Redis**（只读状态、内存统计、非阻塞 SCAN 与脱敏键值查询）与 **QStash**（定时任务、投递事件流与死信队列 DLQ 排查）。

## 鉴权与环境变量配置

可独立配置以下任一或两项服务：

- **Serverless Redis REST API**：
  - `UPSTASH_REDIS_REST_URL`：Redis REST 地址（远程强制 HTTPS，本机回环允许 HTTP；禁止在 URL 中嵌入凭据）。
  - `UPSTASH_REDIS_REST_TOKEN`：Redis REST Token（推荐使用 Upstash 控制台生成的只读 Token）。
- **QStash REST API**：
  - `QSTASH_TOKEN`：QStash API Token。
  - `QSTASH_URL`：可选，默认 `https://qstash.upstash.io`。

## 安全门禁

- **Redis 命令硬白名单**：仅允许只读命令（`PING`、`DBSIZE`、`INFO`、`SCAN`、`TYPE`、`TTL`、`GET`、`HGETALL`、`LRANGE`、`SSCAN`、`SMEMBERS`、`ZRANGE`），绝不执行写入或删除命令。
- **敏感键与消息头全脱敏**：自动脱敏 Redis 中的敏感键/字段值，以及 QStash 目标 URL 敏感参数、请求头（`Authorization`/`Signature`/`Api-Key`/`Cookie` 等）和敏感 JSON 载荷字段。
- **SSRF 纵深拦截**：拦截云元数据、链路本地与保留 IP（`169.254.0.0/16`、`100.100.100.200`、`metadata.google.internal`、`metadata.goog`、`0.0.0.0`/`0.*`、`::`、`fe80::/10`、`::ffff:*`），禁重定向，限制响应体 2 MiB。

## 工具清单

| 工具名称 | 只读 | 说明 |
| --- | :---: | --- |
| `status_overview` | 是 | 汇总检查 Upstash Redis 与 QStash 配置就绪度及轻量连通性/DLQ 计数 |
| `redis_info` | 是 | 获取 Upstash Redis 的 `PING`、`DBSIZE` 与 `INFO` 内存/吞吐摘要 |
| `redis_scan_keys` | 是 | 非阻塞 `SCAN` 扫描匹配键名并返回各自类型与 TTL |
| `redis_get_value` | 是 | 只读读取指定 Key 的类型、TTL 与脱敏后的值（支持 string/hash/list/set/zset） |
| `qstash_list_schedules` | 是 | 列出 QStash 定时任务、Cron、暂停状态与脱敏目标 URL |
| `qstash_inspect_messages_and_dlq` | 是 | 按 `dlq` / `events` / `message` 模式排查死信队列与消息投递链路 |

## 原生侧栏面板（Plugin Slots）

启用后右侧工具栏挂载 **「Upstash」** 面板（`right_panel`，`order: 66`），首屏零阻塞展示 Redis 与 QStash 就绪状态，按需一键探测键数与死信队列积压。
