# Reeve GraphQL 契约与查询调试插件（`graphql`）

零外部依赖的 GraphQL SDL 本地静态解析、两版本 Schema 破坏性变更检测及远端安全只读调试插件，全部工具标记 `readOnly: true`，内置词法门禁硬拦截 `mutation` 与 `subscription`。

## 权限声明

- `fs:project-read`：只读读取项目工作区内的 `.graphql` / `.gql` SDL 文件（阻断路径穿越与越界符号链接）。
- `network:graphql`：按需向环境变量 `GRAPHQL_ENDPOINT` 发送 Introspection 自省或只读 Query 请求（支持完整 SSRF 纵深拦截、`redirect: 'error'` 与 2MB 响应体上限）。

## 环境变量（远端调试可选）

- `GRAPHQL_ENDPOINT`：目标 GraphQL HTTP(S) 端点（仅本机回环允许 HTTP）。
- `GRAPHQL_AUTH_TOKEN` / `GRAPHQL_API_KEY` / `GRAPHQL_AUTH_HEADER`：可选鉴权凭据，绝不通过工具参数覆盖远端域名，且全链路脱敏。

## 原生界面插槽（Plugin Slots）

- `panel`（`right_panel`，`order: 81`）：首屏零阻塞探测本地 SDL 与端点配置状态，支持一键解析本地 Schema 及快捷触发破坏性变更比对与远端自省。

## 工具清单（全部 `readOnly: true`）

- `parse_schema`：解析单个 `.graphql`/`.gql` 文件或目录，汇总 Query/Mutation/Subscription、类型清单与未定义类型引用告警。
- `diff_schemas`：对比新旧两版本 SDL，识别删类型/字段/参数/枚举值/联合体成员、新增非空必填入参、类型变更等 Breaking Changes。
- `introspect_endpoint`：向 `GRAPHQL_ENDPOINT` 发送标准 Introspection 查询并汇总根入口与自定义类型。
- `run_query`：执行严格只读 GraphQL `query`（词法级硬拦截所有 `mutation` 与 `subscription`），并对返回体敏感字段自动脱敏。

## 内置技能

- `graphql-contract-governance`：指导智能体完成本地 SDL 审查、Schema 破坏性变更检测与远端只读查询调试。
