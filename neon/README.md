# Reeve Neon Postgres 连接器（`neon`）

零第三方依赖的 Neon Serverless Postgres REST API v2 官方插件，提供 Projects、Branches 分支拓扑、Endpoints 计算节点、Databases 数据库自省，以及受控创建/重置开发分支能力。

## 鉴权与环境变量配置

- `NEON_API_KEY`：必填，Neon Personal / Organization API Key（通过 `Authorization: Bearer` 发送）。
- `NEON_PROJECT_ID`：可选，默认 Neon Project ID（未传 `projectId` 参数时自动回退）。
- `NEON_ORG_ID`：可选，默认组织 ID（筛选 `list_projects`）。
- `NEON_API_BASE_URL`：可选，默认 `https://console.neon.tech/api/v2`（远程强制 HTTPS，本机回环允许 HTTP）。

## 安全门禁

- **主分支与受保护分支硬拦截**：`reset_dev_branch` 在调用 `/restore` 前会先拉取目标分支元数据，严格拦截任何 `primary` / `default` / `protected` 分支的重置操作。
- **凭据脱敏与防高配误开**：`create_dev_branch` 将计算节点上限控制在 `0.25~4 CU` 并强制 `protected: false`，返回中的所有 Postgres 连接串均自动脱敏密码，错误消息自动脱敏 `NEON_API_KEY`。
- **SSRF 纵深拦截**：拦截云元数据、链路本地与保留 IP（`169.254.0.0/16`、`100.100.100.200`、`metadata.google.internal`、`metadata.goog`、`0.0.0.0`/`0.*`、`::`、`fe80::/10`、`::ffff:*`），禁重定向，限制响应体 2 MiB。

## 工具清单

| 工具名称 | 只读 | 说明 |
| --- | :---: | --- |
| `list_projects` | 是 | 列出 Neon 项目、区域、PG 版本与默认项目配置 |
| `list_branches` | 是 | 列出全部分支并构造父子拓扑树，标注主分支与受保护标记 |
| `list_endpoints` | 是 | 查看计算节点状态、CU 扩缩容区间、自动挂起时长与连接主机名 |
| `list_databases` | 是 | 列出分支下的数据库与可选角色名称概览（不含密码） |
| `create_dev_branch` | 否 | 受控创建隔离开发分支与低规格计算节点（连接串密码脱敏） |
| `reset_dev_branch` | 否 | 受控将非受保护开发分支重置到父分支状态（支持保留备份分支） |

## 原生侧栏面板（Plugin Slots）

启用后右侧工具栏挂载 **「Neon Postgres」** 面板（`right_panel`，`order: 65`），首屏零阻塞显示 API Key 与默认项目状态，按需一键同步项目或分支拓扑。
