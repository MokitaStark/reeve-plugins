# Reeve Redis 缓存连接器

基于 Node/Bun 原生 `node:net` / `node:tls` 实现的零依赖 RESP2 协议客户端，支持 `redis://` 与 `rediss://`。

## 鉴权方式

- 读取环境变量 `REDIS_URL`（默认 `redis://127.0.0.1:6379`），或通过工具参数 `url` 传入（支持带密码与 DB 编号，如 `redis://:password@127.0.0.1:6379/0`）。
- 自动对含 `token`、`secret`、`password`、`api_key`、`session_id` 等敏感键名与 Hash 字段脱敏。

## 工具清单

- `ping_info`（只读）：检测连通性与服务端版本/内存/连接数摘要。
- `scan_keys`（只读）：非阻塞 `SCAN` 扫描键名、类型与 TTL。
- `get_value`（只读）：读取 `string`/`hash`/`list`/`set`/`zset` 值。
- `delete_keys`：删除指定 Redis Key 列表。

## 原生侧栏面板（Plugin Slots）

启用插件后，桌面端顶栏右侧工具区会自动挂载 **「Redis 缓存」**（`right_panel` 插槽）：

- **零阻塞即时概览**：打开面板即可查看本地工程配置与环境就绪状态，不会在后台静默发起外部阻塞请求。
- **按需一键诊断**：点击面板内的主操作按钮即可实时拉取最新状态摘要，并通过底部快捷指令一键将专业排查提示词填入对话输入框。
