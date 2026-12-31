# Reeve Google Play 发布连接插件（`google-play`）

零第三方依赖，基于 Node.js 原生 `node:crypto` 使用 Google Service Account RSA 私钥签发 RS256 JWT 并自动换取 OAuth2 Access Token（内置内存缓存，提前 60 秒自动续期），接入 Android Publisher API v3，提供应用发布轨道查询、版本号与 `versionCode` 聚合检查、App Bundles 检查、只读编辑态巡检以及受控灰度暂停能力。

## 鉴权与环境配置

请在系统环境变量中配置 Google Play Developer API 凭据（全程脱敏，绝不泄露私钥或 Access Token）：

- Service Account 凭据三选一（按优先级读取）：
  1. `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`：Service Account JSON 字符串；
  2. `GOOGLE_PLAY_SERVICE_ACCOUNT_PATH`：本地独立常规 Service Account JSON 文件路径（拒绝符号链接，体积上限 256 KiB）；
  3. `GOOGLE_APPLICATION_CREDENTIALS`：标准 Google Cloud Service Account 文件路径。
- 也可直接配置 `GOOGLE_PLAY_ACCESS_TOKEN` 使用外部已换取的 OAuth2 Access Token。
- `GOOGLE_PLAY_PACKAGE_NAME`：可选，默认 Android 应用包名（如 `com.example.app`）。
- 可选端点覆盖（强制 HTTPS 与完整 SSRF 拦截，仅回环地址允许 HTTP 用于单测）：
  - `GOOGLE_PLAY_API_BASE_URL`（默认 `https://androidpublisher.googleapis.com/androidpublisher/v3`）
  - `GOOGLE_PLAY_OAUTH_TOKEN_URL`（默认 `https://oauth2.googleapis.com/token`）

## 权限声明

- `network:androidpublisher.googleapis.com`、`network:oauth2.googleapis.com`：访问 Google OAuth2 与 Android Publisher API v3。
- `fs:user-credentials`：按需只读加载本地 Service Account JSON 文件。

## 工具清单

| 工具名 | 只读 | 说明 |
| --- | --- | --- |
| `check_service_account` | 是 | 离线检查 Service Account 凭据完整性、RS256 本地签名自检与令牌缓存状态（零明文泄露） |
| `list_tracks` | 是 | 创建临时只读 Edit 查询 `internal`/`alpha`/`beta`/`production` 等发布轨道状态并自动销毁 Edit |
| `get_track` | 是 | 查询单个指定轨道的详细发布版本、灰度比例与发布说明（只读 Edit 自动清理） |
| `inspect_version_codes` | 是 | 聚合扫描所有轨道的最高 `versionCode`、下一个建议递增版本号及灰度/暂停列表 |
| `list_bundles` | 是 | 查询已上传的 Android App Bundles（`.aab`）列表及 SHA-256 / SHA-1 指纹 |
| `inspect_edit_overview` | 是 | 执行完整编辑态只读巡检（`details` + `tracks` + `bundles`），结束后强制删除临时 Edit（零提交） |
| `halt_track_release` | 否 | 受控暂停（`halted`）指定轨道上正在灰度推送（`inProgress`）的版本发布并提交 Edit，异常自动回滚 |

## 原生侧栏面板（`right_panel`）

- 挂载位置：`right_panel`（插槽 ID：`panel`，`order: 86`）。
- 首屏零阻塞：仅读取环境变量存在性与包名配置，不触发网络换票。
- 点击「只读巡检发布轨道与 Bundles」后执行零提交只读 Edit 巡检，展示轨道发布状态与最高 `versionCode`。

## 内置技能

- `google-play-release-ops`：指导智能体按只读 Edit 原则核对发布轨道、versionCode 与 `.aab` 包体，执行紧急暂停灰度前先做人工确认与版本码校验。
