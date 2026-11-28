# Reeve 官方插件集

本目录存放面向 Reeve 本地插件宿主（`reeve.plugin.json`）的可安装插件包。每个子目录均为独立、无第三方 `node_modules` 依赖的自包含插件包，兼容 Bun 与 Node.js，配备专属纯矢量图标（`icon.svg`）与零阻塞原生声明式右侧诊断面板（`right_panel` 插槽），可直接在 Reeve 设置界面或插件市场中一键安装并启用。

## 已接入插件

| 插件 ID | 名称 | 说明 | 目录 |
| --- | --- | --- | --- |
| `docker` | Docker 连接 | 接入本地或远程 Docker 守护进程（Unix Socket / Docker Context / TCP / TLS / Named Pipe），提供容器、日志、资源统计、exec 与 Compose 编排工具。 | [plugins/docker](docker/README.md) |
| `database` | 数据库连接 | 接入 SQLite（内置零依赖）、PostgreSQL（原生 Wire v3 协议）与 MySQL，提供表结构自省、只读安全查询（含敏感列脱敏）与受控 SQL 执行。 | [plugins/database](database/README.md) |
| `http-client` | HTTP 接口调试 | 面向 REST 与 GraphQL 的接口调试、OpenAPI 规范摘要、环境预设（`${ENV_VAR}` 占位符）与响应凭据脱敏。 | [plugins/http-client](http-client/README.md) |
| `git-forge` | GitHub / GitLab 协同 | 自动识别项目 Git remote，提供远端仓库信息、PR/MR 详情与评论、Issue 查询、CI 流水线状态与创建 PR 能力。 | [plugins/git-forge](git-forge/README.md) |
| `ports` | 端口与网络探针 | 跨平台排查本机监听端口与占用进程、TCP 连通性、TLS 证书有效期与 DNS 解析（全部工具均为只读诊断）。 | [plugins/ports](ports/README.md) |
| `unity` | Unity 引擎 | 识别 Unity 工程与 Packages/URP/HDRP 配置，解析 `.unity`/`.prefab`/`.asmdef` 结构，发现本机 Unity Editor、分析 `Editor.log` 并执行 EditMode/PlayMode 无头测试与批处理构建。 | [plugins/unity](unity/README.md) |
| `unreal` | Unreal Engine（UE） | 识别 UE4/UE5 `.uproject` 与 `Config/*.ini`，解析 `.Build.cs`/`.Target.cs` 模块依赖与 `.uplugin`，发现本机引擎、分析 `Saved/Logs` 并触发 UBT 编译、Automation 测试与 RunUAT 打包。 | [plugins/unreal](unreal/README.md) |
| `godot` | Godot 引擎 | 解析 `project.godot`、`export_presets.cfg` 与 `.tscn` 场景树/信号连接，提供零依赖 `res://` 与 `class_name` 静态校验，探测 Godot CLI 并运行无头脚本检查、GUT/GdUnit4 测试与导出。 | [plugins/godot](godot/README.md) |
| `vercel` | Vercel 部署连接 | 识别 `.vercel/project.json`，提供项目信息、部署状态监控、构建日志排查、脱敏环境变量管理与受控重部署能力。 | [plugins/vercel](vercel/README.md) |
| `supabase` | Supabase 连接 | 识别 `supabase/config.toml` 与 `.env`，提供表结构自省、只读安全 SQL、Edge Functions 列表与调用、Storage 存储桶与脱敏 Auth 用户概览。 | [plugins/supabase](supabase/README.md) |
| `cloudflare` | Cloudflare 边缘连接 | 识别 `wrangler.toml` / `wrangler.jsonc`，提供 Workers 脚本、Pages 部署记录、DNS 记录、KV 命名空间查询与 CDN 缓存清理能力。 | [plugins/cloudflare](cloudflare/README.md) |
| `sentry` | Sentry 错误监控 | 接入 Sentry REST API，提供项目查询、未解决 Issue 检索、最新异常堆栈提取、Release 查询与状态更新。 | [plugins/sentry](sentry/README.md) |
| `datadog` | Datadog 可观测与日志 | 接入 Datadog REST API v1/v2，提供鉴权校验、Monitors 告警排查、Logs v2 检索、Metrics 指标与 Incidents 列表。 | [plugins/datadog](datadog/README.md) |
| `grafana` | Grafana 与 Prometheus | 接入 Grafana / Prometheus / Loki，提供看板与数据源列举、活跃告警查看及只读 PromQL / LogQL 查询。 | [plugins/grafana](grafana/README.md) |
| `pagerduty` | PagerDuty 事故响应 | 接入 PagerDuty REST v2，提供活跃 Incident 与值班表查询、Acknowledge/Resolve 流转与排障笔记写入。 | [plugins/pagerduty](pagerduty/README.md) |
| `posthog` | PostHog 产品分析与开关 | 接入 PostHog REST & Query API，提供 Feature Flags 查询/切换、只读 HogQL 指标查询与 Insights 列表。 | [plugins/posthog](posthog/README.md) |
| `redis` | Redis 缓存连接 | 零依赖原生 RESP2 协议客户端，提供 PING/INFO、非阻塞 SCAN 键扫描、多类型脱敏读取与受控删除。 | [plugins/redis](redis/README.md) |
| `linear` | Linear 研发协同 | 接入 Linear GraphQL API，提供团队状态查询、Issue 检索、详情/评论读取与创建/更新 Issue。 | [plugins/linear](linear/README.md) |
| `notion` | Notion 知识库连接 | 接入 Notion REST API，提供页面/数据库检索、页面正文 Markdown 提取、数据库查询与段落追加。 | [plugins/notion](notion/README.md) |
| `tencent-docs` | 腾讯文档连接 | 双模式授权接入腾讯文档（OAuth 2.0 自动刷新 + 微信/QQ 浏览器扫码只读直开），支持云盘浏览、检索、Markdown 提取、导出及新建/追加文本。 | [plugins/tencent-docs](tencent-docs/README.md) |
| `figma` | Figma 设计稿连接 | 接入 Figma REST API，支持从链接解析 `fileKey` 与 `node-id`、抽取 Design Tokens、导出切图与评论协同。 | [plugins/figma](figma/README.md) |
| `yuque` | 语雀知识库连接 | 接入语雀 OpenAPI v2，支持个人与团队知识库浏览、全文检索、Markdown 正文读取及新建/更新发布。 | [plugins/yuque](yuque/README.md) |
| `atlassian` | Jira 与 Confluence 协同 | 接入 Jira（REST v3/v2）与 Confluence，提供 JQL 检索、Issue 创建/评论/流转与 CQL 页面转 Markdown 读取。 | [plugins/atlassian](atlassian/README.md) |
| `tapd` | 腾讯 TAPD 研发管理 | 接入 TAPD REST API，支持项目迭代、需求（Story）与缺陷（Bug）检索、新建单据与状态/评论写回。 | [plugins/tapd](tapd/README.md) |
| `google-drive` | Google Drive / Docs / Sheets | 接入 Google Drive / Docs / Sheets（含 OAuth 2.0 自动刷新），支持云盘搜索、文档转 Markdown 与表格读写。 | [plugins/google-drive](google-drive/README.md) |
| `airtable` | Airtable 多维表连接 | 接入 Airtable Web API，提供 Base 与表结构自省、`filterByFormula` 检索以及记录新增与更新。 | [plugins/airtable](airtable/README.md) |
| `slack` | Slack 消息协同 | 接入 Slack Web API，提供频道浏览、消息历史读取与频道/线程通知发送。 | [plugins/slack](slack/README.md) |
| `discord` | Discord 协同连接 | 接入 Discord Bot v10 与 Webhook，支持服务器/频道浏览、消息读取与 Embed 卡片通知发送。 | [plugins/discord](discord/README.md) |
| `microsoft-teams` | Microsoft Teams 协同 | 接入 Microsoft Graph API 与 Teams Webhook，提供团队/频道消息读写与 Adaptive Card 通知推送。 | [plugins/microsoft-teams](microsoft-teams/README.md) |
| `feishu` | 飞书协同连接 | 接入飞书开放平台与群机器人 Webhook（支持签名校验），提供群聊消息读写、通知发送及 Docx/Wiki 云文档与多维表格协同。 | [plugins/feishu](feishu/README.md) |
| `wecom` | 企业微信协同连接 | 接入企业微信群机器人与自建应用 API，提供 Markdown 通知、应用消息推送及 WeDoc 微文档读取与创建。 | [plugins/wecom](wecom/README.md) |
| `dingtalk` | 钉钉协同连接 | 接入钉钉 HMAC-SHA256 加签群机器人与开放平台 v1.0，提供群通知、用户待办查询/创建与企业机器人群发。 | [plugins/dingtalk](dingtalk/README.md) |
| `s3-storage` | S3 兼容对象存储 | 零依赖原生 AWS SigV4 签名，兼容 S3 / R2 / MinIO / OSS，提供桶与对象查询、预签名链接与受控删除。 | [plugins/s3-storage](s3-storage/README.md) |
| `stripe` | Stripe 支付调试 | 接入 Stripe REST API，提供事件流、PaymentIntents、订阅与 Webhook 端点排查及受控退款。 | [plugins/stripe](stripe/README.md) |
| `kubernetes` | Kubernetes 集群诊断 | 封装 `kubectl` CLI，提供上下文查询、Pod 状态、容器日志（脱敏）、Describe、Warning 事件与滚动重启。 | [plugins/kubernetes](kubernetes/README.md) |
| `browser-probe` | 浏览器页面探针 | 探测本地/线上页面 HTTP 状态、标题、无头 Chrome DOM 与截图保存（无浏览器时自动降级 HTTP 探针）。 | [plugins/browser-probe](browser-probe/README.md) |
| `pkg-audit` | 依赖与安全审计 | 零依赖解析 `package.json` / `go.mod` / `Cargo.toml` / `requirements.txt` 并对接 OSV.dev 检索已知 CVE。 | [plugins/pkg-audit](pkg-audit/README.md) |
| `a2ui` | Google A2UI 生成式 UI | 兼容 Google A2UI（v0.8 / v0.9 / v1.0）协议解析校验、RFC 6901 数据绑定、原生画布实时渲染、render_ui 卡片编译与双向事件流。 | [plugins/a2ui](a2ui/README.md) |

## 扩展其他游戏引擎

需要接入 Cocos Creator、Bevy、Defold、O3DE 或团队自研引擎时，可参考 `unity` / `unreal` / `godot` 的插件结构按引擎拆分接入：
- 在 `reeve.plugin.json` 中声明工程探测（`readOnly: true`）、资产/场景解析（`readOnly: true`）与无头校验/构建工具（`readOnly: false`，可配置 `timeoutMs` 最高至 `600000` ms），并附带引擎专属 `skills`；
- 在自定义的 `registry.json` 市场源中发布，即可在 Reeve 原生桌面端「设置 → 插件」按项目按需安装启用。

## 插件市场与编写教程

- **官方市场索引**：[plugins/registry.json](registry.json) —— 后台自动识别本索引（也可通过 `REEVE_PLUGINS_DIR` 指定），在 Web / 桌面端的「插件市场」直接搜索、分类浏览并一键安装。
- **编写插件教程**：阅读完整中文开发手册 [39-插件开发教程与市场规范.md](https://github.com/MokitaStark/reeve-releases/blob/main/docs/plugin-development.md)，了解 `reeve.plugin.json`、Worker JSON-Line IPC、只读门禁、凭据脱敏与市场发布流程。
- **入门模板**：复制 [examples/plugins/quick-starter](https://github.com/MokitaStark/reeve-releases/tree/main/examples/plugins/quick-starter) 快速开始开发并运行单测（`bun test`）。

## 开发与校验约定

- 清单文件 `reeve.plugin.json` 需符合 Reeve 插件清单规范（含 `id`、`name`、`version`、`kind` 等必填字段）。
- JS/TS Worker 插件优先采用纯标准库 `.mjs`，确保在 `bun` 与 `node` 下均可无需 `node_modules` 直接运行，且严禁向 `stdout` 打印非协议文本。
- 只读查询类工具应显式声明 `"readOnly": true`，以配合 Reeve `plan` 只读模式安全门控。
- 校验市场索引与链接：`node verify.mjs`；运行全部插件测试：`bun test .`
- **同步到公开插件仓库**：修改 `plugins/` 后，执行 `bash scripts/sync-plugins-repo.sh --push --via-api`（或 `bun run plugins:sync`）单向同步至独立公开仓库 `MokitaStark/reeve-plugins`（与 Reeve 主仓库源码隔离）。

## 独立仓库校验与市场接入

- **市场索引校验**：`node verify.mjs`（或 `bun verify.mjs`）
- **插件单元测试**：`bun test .`
- **作为本地市场源接入**：克隆本仓库后，在 Reeve 设置中将本仓库目录或 `registry.json` 添加为插件市场源即可。
