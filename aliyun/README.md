# Reeve 阿里云诊断连接器

零外部依赖实现阿里云 OpenAPI V3（`ACS3-HMAC-SHA256`）原生签名，提供 STS 账号配置自检、ECS 实例状态查询、函数计算 FC 函数列表、日志服务 SLS 日志检索以及云解析 DNS 与 CDN 域名只读概览能力。

## 环境变量配置

| 变量名 | 是否必填 | 说明 |
| --- | --- | --- |
| `ALIBABA_CLOUD_ACCESS_KEY_ID` / `ALIYUN_ACCESS_KEY_ID` | 是 | 阿里云 AccessKey ID |
| `ALIBABA_CLOUD_ACCESS_KEY_SECRET` / `ALIYUN_ACCESS_KEY_SECRET` | 是 | 阿里云 AccessKey Secret（仅用于本地 ACS3 签名，绝不外泄） |
| `ALIBABA_CLOUD_SECURITY_TOKEN` / `ALIYUN_SECURITY_TOKEN` | 否 | STS 临时安全令牌（配置后自动写入 `x-acs-security-token` 并参与签名） |
| `ALIBABA_CLOUD_REGION_ID` / `ALIYUN_REGION` | 否 | 默认地域 ID，缺省 `cn-hangzhou` |
| `ALIBABA_CLOUD_ACCOUNT_ID` / `ALIYUN_ACCOUNT_ID` | 否 | 主账号 ID（函数计算 FC 拼接账号专属域名时可选配置） |

### 自定义 Endpoint 配置（私有网关 / 内网代理 / 本地 Mock 测试）

所有自定义 Endpoint 均受 SSRF 纵深防护校验：生产环境强制 `https://`，仅本机回环地址（`127.0.0.1` / `localhost` / `::1`）允许 `http://`，严格拦截 `169.254.0.0/16`、`100.100.100.200`、`metadata.google.internal`、`metadata.goog`、`0.0.0.0`、`::`、`fe80::/10`、`::ffff:*`。

- 全局覆盖：`ALIYUN_ENDPOINT_URL`
- 按服务单独覆盖：`ALIYUN_STS_ENDPOINT`、`ALIYUN_ECS_ENDPOINT`、`ALIYUN_FC_ENDPOINT`、`ALIYUN_SLS_ENDPOINT`、`ALIYUN_DNS_ENDPOINT`、`ALIYUN_CDN_ENDPOINT`

## 工具清单

| 工具名 | 权限属性 | 说明 |
| --- | --- | --- |
| `account_self_check` | 只读 | 调用阿里云 STS `GetCallerIdentity` 校验账号归属与凭据状态 |
| `describe_ecs_instances` | 只读 | 按地域、状态或实例 ID 列表查询 ECS 实例运行状态与 IP |
| `list_fc_functions` | 只读 | 列出函数计算 FC（3.0）函数列表、运行时与资源配置 |
| `query_sls_logs` | 只读 | 按 SLS Project / Logstore 与查询语句检索日志（自动脱敏） |
| `describe_dns_domains` | 只读 | 查询云解析 DNS 域名列表或指定域名的解析记录 |
| `describe_cdn_domains` | 只读 | 查询 CDN 加速域名列表、CNAME、HTTPS 与加速状态 |

## 原生侧栏面板（Plugin Slots）

启用插件后，桌面端顶栏右侧工具区会自动挂载 **「阿里云诊断」**（`right_panel` 插槽，`order: 75`）：

- **首屏零阻塞**：首次打开仅读取环境变量状态与缓存摘要，不发起外部网络请求。
- **按需一键自检**：点击主操作按钮实时执行 STS 身份校验并拉取 ECS 实例概览。

## 账号授权与连接

支持在 Reeve **插件详情页 → 账号授权与连接** 中加密托管 `ALIBABA_CLOUD_ACCESS_KEY_ID`、`ALIBABA_CLOUD_ACCESS_KEY_SECRET` 及可选 `ALIBABA_CLOUD_REGION_ID` / `ALIBABA_CLOUD_SECURITY_TOKEN` / `ALIBABA_CLOUD_ACCOUNT_ID`，同时兼容宿主机环境变量。

- **单插件隔离注入**：所有通过 Reeve 保存的密钥与 OAuth 令牌均加密托管于本机 Vault，运行时仅注入当前插件独立进程，绝不泄露给其他插件或回传明文。
- **热重载生效**：完成浏览器授权、更新凭据或断开连接后，正在运行的插件进程会自动热重载并立即生效。
