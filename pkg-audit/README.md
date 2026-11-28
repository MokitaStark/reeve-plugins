# Reeve 依赖与安全审计插件

零外部依赖解析 `package.json`、`go.mod`、`Cargo.toml` 与 `requirements.txt` 依赖清单，并对接 OSV.dev 开放漏洞库进行批量 CVE 排查（无需 API Key）。

## 工具清单

- `scan_dependencies`（只读）：扫描项目依赖清单与生态汇总。
- `audit_vulnerabilities`（只读）：通过 OSV.dev 批量检索已知漏洞。

## 原生侧栏面板（Plugin Slots）

启用插件后，桌面端顶栏右侧工具区会自动挂载 **「依赖安全审计」**（`right_panel` 插槽）：

- **零阻塞即时概览**：打开面板即可查看本地工程配置与环境就绪状态，不会在后台静默发起外部阻塞请求。
- **按需一键诊断**：点击面板内的主操作按钮即可实时拉取最新状态摘要，并通过底部快捷指令一键将专业排查提示词填入对话输入框。
