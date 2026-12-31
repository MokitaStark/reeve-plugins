# Reeve Expo 与 EAS 构建连接插件（`expo-eas`）

零第三方依赖检查本地 `eas.json` 与 `app.json` 配置健康度（经 `lstat`/`realpath` 严防符号链接越界并自动脱敏 Profile 环境变量值），并支持 **Expo GraphQL API** 与 **本机 `eas` CLI（`execFile`）** 双通道，提供 Builds 构建列表与详情、EAS Update 渠道与分支状态、Submit 提审记录以及受控云端构建能力。

## 鉴权与环境配置

- **Expo GraphQL API 模式（推荐）**：配置环境变量 `EXPO_TOKEN`（可在 Expo 控制台 Access Tokens 页面生成）。
- **本机 `eas` CLI 回退模式**：未配置 `EXPO_TOKEN` 或参数指定 `source: "cli"` 时，自动通过原生 `execFile` 调用本机 `eas`（无 Shell 注入风险，强制 `--json --non-interactive`）。
- **项目 ID 解析顺序**：工具入参 `projectId` → 环境变量 `EXPO_PROJECT_ID` / `EAS_PROJECT_ID` → 本地 `app.json` 的 `expo.extra.eas.projectId`。
- 可选配置：
  - `EXPO_API_BASE_URL`：自定义 GraphQL 端点（默认 `https://api.expo.dev/graphql`，强制 HTTPS 且具备完整 SSRF 拦截，仅回环地址允许 HTTP 用于单测）；
  - `EXPO_EAS_CLI_PATH`：自定义 `eas` 可执行文件路径。

## 权限声明

- `network:api.expo.dev`、`network:expo.dev`、`network:*.expo.dev`：访问 Expo GraphQL API（`https://api.expo.dev/graphql`）与 EAS 云端服务。
- `fs:project-read`：只读解析工作区根目录的 `app.json`、`eas.json`、`package.json` 及动态配置文件存在性（拦截符号链接越界）。
- `process:eas`：通过 `execFile` 安全调用本机 `eas` CLI 执行只读查询或受控构建触发。

## 工具清单

| 工具名 | 只读 | 说明 |
| --- | --- | --- |
| `inspect_local_config` | 是 | 离线检查 `eas.json` 与 `app.json` 健康度（防符号链接、脱敏 `env` 值），检测 `projectId`、`runtimeVersion`/`updates.url` 与双端包标识完整性 |
| `list_builds` | 是 | 查询 EAS Builds 列表，支持按平台（`ios`/`android`/`all`）、状态与 `buildProfile` 过滤 |
| `get_build` | 是 | 获取单个 EAS Build 详情、产物元数据、构建日志链接与脱敏后的错误摘要 |
| `list_update_channels` | 是 | 查询 EAS Update Channels 与 Branches 映射及最新 OTA 发布组（`runtimeVersion`、平台与消息） |
| `list_submissions` | 是 | 查询 EAS Submit iOS/Android 提审记录、状态、关联 Build 与错误详情 |
| `trigger_build` | 否 | 通过受控本机 `eas build --non-interactive --no-wait --json`（`execFile`）发起云端构建 |

## 原生侧栏面板（`right_panel`）

- 挂载位置：`right_panel`（插槽 ID：`panel`，`order: 87`）。
- 首屏零阻塞：仅执行本地 `eas.json` / `app.json` 离线自检与 `EXPO_TOKEN` 存在性判断，不触发网络或子进程调用。
- 点击「同步 EAS 构建与配置状态」后拉取最近构建状态，高亮失败构建并提供快捷排障按钮。

## 内置技能

- `expo-eas-mobile-workflow`：指导智能体先做本地配置体检、再排查 Builds/Update/Submit 状态，并在触发构建前向用户二次确认。

## 账号授权与连接

支持在 Reeve **插件详情页 → 账号授权与连接** 中优先加密托管 `EXPO_TOKEN`（可选 `EXPO_PROJECT_ID`），亦可检测本机 `eas` CLI 登录态并查看终端登录指引，同时兼容宿主机环境变量。

- **单插件隔离注入**：所有通过 Reeve 保存的密钥与 OAuth 令牌均加密托管于本机 Vault，运行时仅注入当前插件独立进程，绝不泄露给其他插件或回传明文。
- **热重载生效**：完成浏览器授权、更新凭据或断开连接后，正在运行的插件进程会自动热重载并立即生效。
