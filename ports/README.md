# Reeve 端口与网络探针插件

提供纯只读的本地端口占用排查、TCP 端口探测、TLS 证书有效期检查与 DNS 解析诊断能力，可在 `plan` 只读模式与日常排障中直接使用。

## 原生侧栏面板（`right_panel`）

- 提供 `端口与网络面板` 插槽（`id: "panel"`），展示当前系统探测引擎模式，支持一键扫描本机监听端口或输入指定端口号核验冲突与回环连通性，并内置常用网络诊断提示词快捷按钮。

## 工具清单

- `list_listening`（只读）：列出本机监听中的 TCP 端口与进程 PID/命令名（支持 macOS/Linux `lsof`/`ss` 与 Windows `netstat`）。
- `check_port`（只读）：检查指定端口的占用进程与 `127.0.0.1` 连通性。
- `probe_tcp`（只读）：探测目标 `host:port` 的 TCP 连通性与耗时。
- `probe_tls`（只读）：检查 TLS 证书主体、SAN 域名、颁发者与剩余有效天数。
- `dns_lookup`（只读）：查询 `ALL`/`A`/`AAAA`/`CNAME`/`MX`/`TXT` 解析结果。
