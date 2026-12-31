# Reeve App Store Connect 连接插件（`app-store-connect`）

零第三方依赖，基于 Node.js 原生 `node:crypto` 使用 P-256（`.p8`）私钥动态签发符合 RFC 7515 IEEE P1363 编码规范的 ES256 JWT（内置内存缓存与自动续签），接入 Apple App Store Connect API v1，提供应用清单、TestFlight 构建处理状态、App Store 版本审核状态、Beta 测试组概览与受控构建下线能力。

## 鉴权与环境配置

请在系统环境变量中配置 Apple App Store Connect API 密钥（全程脱敏，绝不输出私钥正文或完整 JWT）：

- `APP_STORE_CONNECT_ISSUER_ID`：App Store Connect「密钥」页面的 Issuer ID（UUID）。
- `APP_STORE_CONNECT_KEY_ID`：10 位 API Key ID。
- 私钥三选一（按优先级读取）：
  1. `APP_STORE_CONNECT_PRIVATE_KEY`：`.p8` PEM 私钥文本（支持 `\n` 转义换行）；
  2. `APP_STORE_CONNECT_PRIVATE_KEY_BASE64`：Base64 编码的 `.p8` PEM 文本；
  3. `APP_STORE_CONNECT_PRIVATE_KEY_PATH`：本地独立常规 `.p8` 文件路径（拒绝符号链接，体积上限 64 KiB）。
- 可选配置：
  - `APP_STORE_CONNECT_DEFAULT_APP_ID`：默认查询的 App ID；
  - `APP_STORE_CONNECT_API_BASE_URL`：自定义 API 根地址（默认 `https://api.appstoreconnect.apple.com/v1`，强制 HTTPS 且具备完整 SSRF 拦截，仅回环地址允许 HTTP 用于单测）。

## 权限声明

- `network:api.appstoreconnect.apple.com`：访问 App Store Connect API v1。
- `fs:user-credentials`：按需只读加载本地 `.p8` 私钥文件。

## 工具清单

| 工具名 | 只读 | 说明 |
| --- | --- | --- |
| `check_auth_status` | 是 | 离线校验 Issuer ID、Key ID 与 `.p8` P-256 私钥可解析性及本地 ES256 签名自检（零明文泄露） |
| `list_apps` | 是 | 列出账号下的 iOS/macOS/tvOS/visionOS 应用，支持按 Bundle ID、SKU、名称过滤 |
| `list_builds` | 是 | 查询 Builds 列表与 TestFlight 处理状态（`PROCESSING`/`FAILED`/`INVALID`/`VALID`）、营销版本号与内外测分发状态 |
| `get_build_beta_detail` | 是 | 查询单个 Build 详情、TestFlight 审核/分发状态、加密合规声明与关联 Beta 测试组 |
| `list_app_store_versions` | 是 | 查询应用在 App Store 的历史与待审版本及 `appStoreState` 审核状态 |
| `list_beta_groups` | 是 | 查询 TestFlight 内部/外部 Beta 测试组、公开链接与测试人数上限 |
| `expire_build` | 否 | 受控将问题 TestFlight Build 标记为过期（`expired: true`）以停止测试分发 |

## 原生侧栏面板（`right_panel`）

- 挂载位置：`right_panel`（插槽 ID：`panel`，`order: 85`）。
- 首屏零阻塞：仅检查环境变量与私钥来源配置，不发起网络请求。
- 点击「同步应用与 TestFlight 状态」后展示最近构建处理与分发状态，并自动高亮异常构建。

## 内置技能

- `app-store-connect-release-ops`：指导智能体按「凭据自检 → 定位应用与审核版本 → 排查 TestFlight 构建与测试组」流程排障，写操作前必须人工确认。
