# Reeve 数据库连接插件

为 Reeve 项目提供 SQLite（内置零依赖）、PostgreSQL（内置原生 Wire v3 协议，支持 Trust/Cleartext/MD5/SCRAM-SHA-256 与 TLS）及 MySQL（CLI 适配）的连接探测、表结构查看、只读安全查询与受控 SQL 执行能力。

## 工具清单

- `status`（只读）：探测当前活跃连接、发现项目中的 SQLite 文件或 `DATABASE_URL`。
- `connect`：连接并切换数据库配置（推荐通过 `dsnEnv` / `passwordEnv` 引用环境变量，启用 `persist: true` 时自动剥离明文密码再保存到 `.reeve/database.json`）。
- `list_tables`（只读）：列出表和视图。
- `describe_table`（只读）：查看列定义、类型、主键、索引与外键。
- `query`（只读）：仅放行单条只读 SQL（`SELECT` / `WITH` / `EXPLAIN` / `SHOW` / 只读 `PRAGMA`），强制限制返回行数并对敏感列脱敏为 `***`。
- `execute`：在执行模式下运行单条 DDL/DML 变更语句。

## 原生侧栏面板（Plugin Slots）

启用插件后，桌面端顶栏右侧工具区会自动挂载 **「数据库连接」**（`right_panel` 插槽）：

- **零阻塞即时概览**：打开面板即可查看本地工程配置与环境就绪状态，不会在后台静默发起外部阻塞请求。
- **按需一键诊断**：点击面板内的主操作按钮即可实时拉取最新状态摘要，并通过底部快捷指令一键将专业排查提示词填入对话输入框。
