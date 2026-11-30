# Reeve gRPC 与 Protobuf 契约治理插件（`grpc`）

零外部依赖的本地 `.proto`（proto2 / proto3）解析、Service/RPC 清单提取与向后兼容性 Breaking Change 检测插件，并支持通过本机 `grpcurl`（`execFile` 参数数组）执行安全只读 Server Reflection 探测。

## 权限声明

- `fs:project-read`：只读扫描与解析工作区内的 `.proto` 文件（阻断路径穿越与越界符号链接）。
- `process:grpcurl`：仅在调用 `reflect_endpoint` 时通过 `execFile('grpcurl', [...])` 执行只读 `list` / `describe` 反射探测（严禁 Shell 拼接，未安装时自动优雅报错提示）。

## 原生界面插槽（Plugin Slots）

- `panel`（`right_panel`，`order: 82`）：首屏零阻塞识别项目 `.proto` 目录，支持一键扫描 Service/RPC/Message 数量与结构问题，并快捷填入 Breaking Change 检测与反射探测指令。

## 工具清单（全部 `readOnly: true`）

- `parse_protos`：解析 `.proto` 文件或目录，提取 `package`、`service`/`rpc`、`message`（含嵌套、`oneof`、`map`、`reserved`）、`enum`，检测重复字段编号与 `reserved` 冲突。
- `list_services`：按关键词或 `packageName` 列出所有 gRPC Service 与 RPC 流式签名（`unary` / `client_streaming` / `server_streaming` / `bidi_streaming`）。
- `check_breaking_changes`：对比新旧两个 `.proto` 版本，检测删字段（及是否加 `reserved`）、编号改类型/改名/改基数、删枚举值/改枚举编号、删服务/RPC、改流式签名等破坏性变更。
- `reflect_endpoint`：安全调用本机 `grpcurl` 执行只读 `list` / `describe` 反射探测（严格校验 `host:port`、拦截元数据保留地址与参数注入）。

## 内置技能

- `grpc-proto-governance`：指导智能体在 Protobuf 契约演进与发版前通过 `plugin_grpc__*` 守护线协议兼容性。
