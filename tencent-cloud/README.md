# Reeve 腾讯云诊断连接器

零外部依赖实现腾讯云 API 3.0（`TC3-HMAC-SHA256`）原生签名，提供 STS 账号配置自检、云函数 SCF 列表、日志服务 CLS 日志检索、CVM 云服务器实例查询与 DNSPod 域名解析只读诊断能力。

## 环境变量配置

| 变量名 | 是否必填 | 说明 |
| --- | --- | --- |
| `TENCENTCLOUD_SECRET_ID` / `QCLOUD_SECRET_ID` | 是 | 腾讯云访问密钥 SecretId |
| `TENCENTCLOUD_SECRET_KEY` / `QCLOUD_SECRET_KEY` | 是 | 腾讯云访问密钥 SecretKey（仅用于本地 TC3 签名，绝不外泄） |
| `TENCENTCLOUD_TOKEN` / `QCLOUD_TOKEN` | 否 | STS 临时安全令牌（配置后自动写入 `X-TC-Token` 请求头） |
| `TENCENTCLOUD_REGION` / `QCLOUD_REGION` | 否 | 默认地域，缺省 `ap-guangzhou` |

### 自定义 Endpoint 配置（私有代理 / 内网网关 / 本地 Mock 测试）

所有自定义 Endpoint 均受 SSRF 纵深防护校验：生产环境强制 `https://`，仅本机回环地址（`127.0.0.1` / `localhost` / `::1`）允许 `http://`，严格拦截 `169.254.0.0/16`、`100.100.100.200`、`metadata.google.internal`、`metadata.goog`、`0.0.0.0`、`::`、`fe80::/10`、`::ffff:*`。

- 全局覆盖：`TENCENTCLOUD_ENDPOINT_URL`
- 按服务单独覆盖：`TENCENTCLOUD_STS_ENDPOINT`、`TENCENTCLOUD_SCF_ENDPOINT`、`TENCENTCLOUD_CLS_ENDPOINT`、`TENCENTCLOUD_CVM_ENDPOINT`、`TENCENTCLOUD_DNSPOD_ENDPOINT`

## 工具清单

| 工具名 | 权限属性 | 说明 |
| --- | --- | --- |
| `account_self_check` | 只读 | 调用腾讯云 STS `GetCallerIdentity` 校验主账号与 CAM 身份 |
| `list_scf_functions` | 只读 | 按命名空间与关键词列出云函数 SCF 状态与运行时 |
| `search_cls_logs` | 只读 | 按 `topicId` 与检索语句查询日志服务 CLS 日志（自动脱敏） |
| `describe_cvm_instances` | 只读 | 按地域、可用区或实例 ID 列表查询 CVM 实例状态与 IP |
| `diagnose_dnspod_records` | 只读 | 查询 DNSPod 账号域名列表或指定域名的 DNS 解析记录 |

## 原生侧栏面板（Plugin Slots）

启用插件后，桌面端顶栏右侧工具区会自动挂载 **「腾讯云诊断」**（`right_panel` 插槽，`order: 76`）：

- **首屏零阻塞**：首次渲染仅检查本地环境变量与缓存结果，不静默发包。
- **按需一键自检**：点击主操作按钮实时校验 STS 身份并拉取 CVM 实例概览。

## 账号授权与连接

支持在 Reeve **插件详情页 → 账号授权与连接** 中加密托管 `TENCENTCLOUD_SECRET_ID`、`TENCENTCLOUD_SECRET_KEY` 及可选 `TENCENTCLOUD_REGION` / `TENCENTCLOUD_TOKEN`，同时兼容宿主机环境变量。

- **单插件隔离注入**：所有通过 Reeve 保存的密钥与 OAuth 令牌均加密托管于本机 Vault，运行时仅注入当前插件独立进程，绝不泄露给其他插件或回传明文。
- **热重载生效**：完成浏览器授权、更新凭据或断开连接后，正在运行的插件进程会自动热重载并立即生效。
