# Reeve AWS 云诊断连接器

零外部依赖实现原生 AWS SigV4 签名，面向日常排障与只读巡检，提供 STS 身份自检、Lambda 函数列表与脱敏配置查看、CloudWatch Logs 日志检索、ECS 集群/服务概览以及 EC2 实例状态诊断能力。

## 环境变量配置

| 变量名 | 是否必填 | 说明 |
| --- | --- | --- |
| `AWS_ACCESS_KEY_ID` | 是 | AWS IAM 访问密钥 ID |
| `AWS_SECRET_ACCESS_KEY` | 是 | AWS IAM 密钥（仅用于本地 SigV4 签名，绝不回传或打印） |
| `AWS_SESSION_TOKEN` | 否 | STS 临时安全令牌（配置后自动参与 `x-amz-security-token` 签名） |
| `AWS_REGION` / `AWS_DEFAULT_REGION` | 否 | 目标 AWS 区域，默认 `us-east-1` |

### 自定义 Endpoint 配置（私有代理 / LocalStack / 本地 Mock 测试）

所有自定义 Endpoint 均受 SSRF 纵深防护校验：生产环境仅允许 `https://`，仅本机回环地址（`127.0.0.1` / `localhost` / `::1`）允许 `http://`，且严格拦截 `169.254.0.0/16`、`100.100.100.200`、`metadata.google.internal`、`metadata.goog`、`0.0.0.0`、`::`、`fe80::/10`、`::ffff:*` 等云元数据与保留地址。

- 全局覆盖：`AWS_ENDPOINT_URL`
- 按服务单独覆盖：`AWS_ENDPOINT_URL_STS`、`AWS_ENDPOINT_URL_LAMBDA`、`AWS_ENDPOINT_URL_LOGS`、`AWS_ENDPOINT_URL_ECS`、`AWS_ENDPOINT_URL_EC2`

## 工具清单

| 工具名 | 权限属性 | 说明 |
| --- | --- | --- |
| `get_caller_identity` | 只读 | 调用 AWS STS `GetCallerIdentity` 校验 IAM 凭据与账号归属 |
| `list_lambda_functions` | 只读 | 列出指定区域的 Lambda 函数概览（运行时、内存、超时、状态） |
| `get_lambda_config` | 只读 | 查看 Lambda 函数详细配置与环境变量键名（环境变量值自动脱敏隐藏） |
| `list_log_groups` | 只读 | 列出 CloudWatch Logs 日志组、保留天数与存储量 |
| `filter_log_events` | 只读 | 按过滤模式与时间范围检索 CloudWatch Logs 日志（日志正文自动脱敏） |
| `list_ecs_overview` | 只读 | 查询 ECS 集群概览以及服务期望/运行任务副本数 |
| `describe_ec2_instances` | 只读 | 按实例 ID 或运行状态查询 EC2 实例规格、可用区与内外网 IP |

## 原生侧栏面板（Plugin Slots）

启用插件后，桌面端顶栏右侧工具区会自动挂载 **「AWS 诊断」**（`right_panel` 插槽，`order: 73`）：

- **首屏零阻塞**：打开面板仅读取环境变量就绪状态与本地缓存结果，不在后台静默发包。
- **按需一键自检**：点击主操作按钮实时调用 STS 身份校验并拉取 Lambda 概览，支持快捷填入排障提示词。

## 账号授权与连接

支持在 Reeve **插件详情页 → 账号授权与连接** 中加密托管 `AWS_ACCESS_KEY_ID`、`AWS_SECRET_ACCESS_KEY` 及可选 `AWS_REGION` / `AWS_SESSION_TOKEN`，仅注入 AWS 插件隔离进程，同时兼容宿主机环境变量。

- **单插件隔离注入**：所有通过 Reeve 保存的密钥与 OAuth 令牌均加密托管于本机 Vault，运行时仅注入当前插件独立进程，绝不泄露给其他插件或回传明文。
- **热重载生效**：完成浏览器授权、更新凭据或断开连接后，正在运行的插件进程会自动热重载并立即生效。
