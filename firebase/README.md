# Reeve Firebase 移动与后端连接插件（`firebase`）

零第三方依赖接入本地 `firebase.json` / `.firebaserc` 与 Firebase 官方 REST API，为移动端与全栈研发提供只读配置自检、Firestore 文档与集合查询、Hosting 站点与发布版本核对、Remote Config 模板拉取以及 Auth 用户元数据概览。

## 鉴权与环境配置

按以下优先级自动解析云端鉴权凭据（全程脱敏，绝不输出私钥或 Bearer 令牌）：

1. **直接访问令牌**：环境变量 `FIREBASE_ACCESS_TOKEN`（兼容 `GOOGLE_ACCESS_TOKEN` / `FIREBASE_TOKEN`）。
2. **Google Service Account（原生 RS256 JWT 自动换取 OAuth2 Access Token 并内存缓存）**：
   - `FIREBASE_SERVICE_ACCOUNT_JSON`：Service Account JSON 字符串；
   - 或 `FIREBASE_SERVICE_ACCOUNT_PATH` / `GOOGLE_APPLICATION_CREDENTIALS`：独立常规 JSON 文件路径（拒绝符号链接）。
3. **默认项目 ID 解析顺序**：工具入参 `projectId` → `FIREBASE_PROJECT_ID` / `GCLOUD_PROJECT` / `GOOGLE_CLOUD_PROJECT` → 项目根目录 `.firebaserc` → Service Account `project_id`。

可选测试/代理端点覆盖环境变量（强制校验 HTTPS，仅回环地址允许 HTTP，并拦截元数据与保留地址 SSRF）：
- `FIREBASE_MANAGEMENT_API_BASE_URL`、`FIRESTORE_API_BASE_URL`、`FIREBASE_HOSTING_API_BASE_URL`、`FIREBASE_REMOTE_CONFIG_API_BASE_URL`、`FIREBASE_AUTH_API_BASE_URL`、`FIREBASE_OAUTH_TOKEN_URL`。

## 权限声明

- `network:firebase.googleapis.com`、`network:firestore.googleapis.com`、`network:firebasehosting.googleapis.com`、`network:firebaseremoteconfig.googleapis.com`、`network:identitytoolkit.googleapis.com`、`network:oauth2.googleapis.com`：访问 Firebase Management / Firestore / Hosting / Remote Config / Identity Toolkit / OAuth2 REST API。
- `fs:project-read`：只读解析项目工作区内的 `firebase.json`、`.firebaserc` 及所引用的规则文件存在性（经 `lstat`/`realpath` 拦截符号链接越界）。
- `fs:user-credentials`：按需只读加载本地 Service Account JSON 凭据文件。

## 工具清单

| 工具名 | 只读 | 说明 |
| --- | --- | --- |
| `inspect_local_config` | 是 | 离线自检 `firebase.json` 与 `.firebaserc`（防符号链接越界），汇总项目别名、Firestore/Hosting/Functions/Emulators 模块与配置告警 |
| `get_project_overview` | 是 | 查询 Firebase 云端项目详情、托管资源与 iOS/Android/Web 客户端应用列表 |
| `query_firestore` | 是 | 通过 Firestore REST API v1 只读获取单个文档或分页查询集合文档，自动解包类型值并对敏感字段名脱敏 |
| `list_hosting_releases` | 是 | 查询项目 Hosting 站点清单与指定站点的最近发布版本（Releases）和文件数 |
| `get_remote_config` | 是 | 拉取当前生效 Remote Config 模板版本号、条件表达式、参数分组与参数键（疑似密钥参数强制脱敏） |
| `list_auth_users` | 是 | 只读列出项目用户或按邮箱定向查询用户元数据，严格剥离密码哈希与 Refresh Token |

## 原生侧栏面板（`right_panel`）

- 挂载位置：`right_panel`（插槽 ID：`panel`，`order: 84`）。
- 首屏零阻塞：仅读取本地 `firebase.json` / `.firebaserc` 与凭据存在性状态，不触发任何网络请求。
- 点击「同步 Firebase 项目概览」后拉取云端应用清单与 Remote Config 版本号，并提供快捷只读排查提示词按钮。

## 内置技能

- `firebase-mobile-diagnostics`：指导智能体按「先本地自检 → 再项目核对 → 后分模块只读排障」流程安全诊断 Firebase 移动后端。

## 账号授权与连接

支持在 Reeve **插件详情页 → 账号授权与连接** 中通过 **Firebase CLI 浏览器授权** 一键登录，或加密托管 `FIREBASE_ACCESS_TOKEN` / `FIREBASE_SERVICE_ACCOUNT_JSON` / `GOOGLE_APPLICATION_CREDENTIALS`（可选 `FIREBASE_PROJECT_ID`），同时兼容宿主机环境变量。

- **单插件隔离注入**：所有通过 Reeve 保存的密钥与 OAuth 令牌均加密托管于本机 Vault，运行时仅注入当前插件独立进程，绝不泄露给其他插件或回传明文。
- **热重载生效**：完成浏览器授权、更新凭据或断开连接后，正在运行的插件进程会自动热重载并立即生效。
