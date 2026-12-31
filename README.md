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
| `vercel` | Vercel 部署连接 | 识别 `.vercel/project.json` 与 `vercel.json`，提供项目与 Cron Jobs 配置概览、部署监控、构建日志排查、域名与 DNS/SSL 诊断、Edge Config、脱敏环境变量管理及受控重部署与 Instant Rollback / Promote。 | [plugins/vercel](vercel/README.md) |
| `supabase` | Supabase 连接 | 识别 `supabase/config.toml`、migrations 与 `.env`，提供表结构自省、RLS 安全策略审计、迁移历史与本地对比、Postgres 慢查询/日志诊断、Database Branching、Edge Functions、Storage、Auth 与只读安全 SQL。 | [plugins/supabase](supabase/README.md) |
| `cloudflare` | Cloudflare 边缘连接 | 识别 `wrangler.toml` / `wrangler.jsonc`，提供 Workers 脚本与部署版本、Pages 部署、D1 数据库列表与只读 SQL、R2 存储桶、Queues 队列、受控 KV 读写、DNS 记录管理与 CDN 缓存清理。 | [plugins/cloudflare](cloudflare/README.md) |
| `sentry` | Sentry 错误监控 | 接入 Sentry REST API，提供项目查询、未解决 Issue 检索、最新异常堆栈提取、Release 查询与状态更新。 | [plugins/sentry](sentry/README.md) |
| `datadog` | Datadog 可观测与日志 | 接入 Datadog REST API v1/v2，提供鉴权校验、Monitors 告警排查、Logs v2 检索、Metrics 指标与 Incidents 列表。 | [plugins/datadog](datadog/README.md) |
| `grafana` | Grafana 与 Prometheus | 接入 Grafana / Prometheus / Loki，提供看板与数据源列举、活跃告警查看及只读 PromQL / LogQL 查询。 | [plugins/grafana](grafana/README.md) |
| `pagerduty` | PagerDuty 事故响应 | 接入 PagerDuty REST v2，提供活跃 Incident 与值班表查询、Acknowledge/Resolve 流转与排障笔记写入。 | [plugins/pagerduty](pagerduty/README.md) |
| `posthog` | PostHog 产品分析与开关 | 接入 PostHog REST & Query API，提供 Feature Flags 查询/切换、只读 HogQL 指标查询与 Insights 列表。 | [plugins/posthog](posthog/README.md) |
| `redis` | Redis 缓存连接 | 零依赖原生 RESP2 协议客户端，提供 PING/INFO、非阻塞 SCAN 键扫描、多类型脱敏读取与受控删除。 | [plugins/redis](redis/README.md) |
| `linear` | Linear 研发协同 | 接入 Linear GraphQL API，提供团队状态查询、Issue 检索、详情/评论读取与创建/更新 Issue。 | [plugins/linear](linear/README.md) |
| `notion` | Notion 知识库连接 | 接入 Notion REST API，提供页面/数据库检索、页面正文 Markdown 提取、数据库查询与段落追加。 | [plugins/notion](notion/README.md) |
| `tencent-docs` | 腾讯文档连接 | 双模式授权接入腾讯文档（OAuth 2.0 自动刷新 + 微信/QQ 浏览器扫码只读直开），支持云盘浏览、检索、Markdown 提取、导出及新建/追加文本。 | [plugins/tencent-docs](tencent-docs/README.md) |
| `figma` | Figma 设计稿连接 | 接入 Figma REST API，支持从链接解析 `fileKey` 与 `node-id`、导出 `.reeve/design-tokens.json`、下载基线截图至 `.reeve/design-baselines/`、导出切图与评论协同。 | [plugins/figma](figma/README.md) |
| `design-tokens` | Design Tokens 治理与同步 | 扫描前端源码中的硬编码色值/尺寸漂移并给出语义 Token 建议，支持将 `.reeve/design-tokens.json` 导出为 CSS Variables、Tailwind v4 `@theme` 与 SwiftUI 颜色扩展。 | [plugins/design-tokens](design-tokens/README.md) |
| `design-engineer-kit` | Design Engineer Kit | 纯配置零进程设计规范套件（`kind: "config"`）：提供输入框快捷停靠条与新对话向导卡片，内置 Design DNA、UI 打磨、WCAG 无障碍与 UX 多视角评审 4 套 Skills。 | [plugins/design-engineer-kit](design-engineer-kit/README.md) |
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
| `browser-probe` | 浏览器页面探针 | 探测本地/线上页面 HTTP 状态、标题、无头 Chrome CDP 报错/失败请求采集与全页截图保存（无浏览器时自动降级 HTTP 探针）。 | [plugins/browser-probe](browser-probe/README.md) |
| `pkg-audit` | 依赖与安全审计 | 零依赖解析 Monorepo `package.json` / 锁文件 / `go.mod` / `Cargo.toml` / `pyproject.toml` / `requirements.txt` 并对接 OSV.dev 批量检索已知 CVE。 | [plugins/pkg-audit](pkg-audit/README.md) |
| `env-guard` | 环境变量与密钥守卫 | 零依赖纯离线脱敏比对跨语言源码与 `.env*` 配置漂移、校验 `.gitignore` 防护、扫描硬编码密钥并白名单安全同步 `.env.example` 模板（零明文密钥输出）。 | [plugins/env-guard](env-guard/README.md) |
| `arch-lens` | 代码架构与依赖透视 | 100% 纯只读离线的跨语言模块依赖图（JS/TS/Go/Python/Rust）、Tarjan 循环依赖检测、变更影响半径（Blast Radius）与耦合热点体检，原生适配 `plan` 模式。 | [plugins/arch-lens](arch-lens/README.md) |
| `a2ui` | Google A2UI 生成式 UI | 兼容 Google A2UI（v0.8 / v0.9 / v1.0）协议解析校验、RFC 6901 数据绑定、原生画布实时渲染、`render_ui` 卡片编译与双向事件流。 | [plugins/a2ui](a2ui/README.md) |
| `wallpaper-engine` | Wallpaper Engine 动态皮肤 | 零依赖内置 GIF89a 引擎程序化生成循环动态壁纸，支持联动本机 Steam Wallpaper Engine 创意工坊与桌面液态玻璃透明模糊材质一键换肤。 | [plugins/wallpaper-engine](wallpaper-engine/README.md) |
| `railway` | Railway 云托管 | 接入 Railway GraphQL API 与本地 `railway.json` / `railway.toml`，提供项目/服务/部署监控、构建与运行日志脱敏排查、环境变量键名核查及受控重部署。 | [plugins/railway](railway/README.md) |
| `fly-io` | Fly.io 边缘机器 | 接入 Fly.io Machines API 与本地 `fly.toml`，提供应用与多区域 Machines 状态巡检、单机健康检查、脱敏 Secrets 键名核查及受控启停重启。 | [plugins/fly-io](fly-io/README.md) |
| `netlify` | Netlify 部署连接 | 接入 Netlify REST API 与本地 `netlify.toml` / `.netlify/state.json`，提供站点与部署监控、构建日志脱敏排查、脱敏环境变量检查及受控构建与回滚。 | [plugins/netlify](netlify/README.md) |
| `render` | Render 云服务连接 | 接入 Render REST API v1 与本地 `render.yaml` 蓝图，提供蓝图解析、云服务与部署历史监控、环境变量键名脱敏巡检及受控重新部署。 | [plugins/render](render/README.md) |
| `clerk` | Clerk 身份认证连接 | 接入 Clerk Backend API v1，提供用户检索与详情、组织与成员列表、Session 会话排查及受控吊销 Session 与发起组织邀请。 | [plugins/clerk](clerk/README.md) |
| `auth0` | Auth0 身份治理连接 | 接入 Auth0 Management API v2（支持直接令牌与 M2M 自动换取缓存），提供只读用户检索、角色与权限审计、应用 Clients 脱敏列表及 Tenant 认证日志异常登录排查。 | [plugins/auth0](auth0/README.md) |
| `resend` | Resend 邮件与域名诊断 | 接入 Resend REST API，提供发信域名与 DKIM/SPF/DMARC 校验诊断、发信历史与投递/退信事件查询、脱敏 API Keys 元信息及受控发信。 | [plugins/resend](resend/README.md) |
| `lemonsqueezy` | Lemon Squeezy 支付与订阅 | 接入 Lemon Squeezy JSON:API v1，提供店铺、商品与价格变体、订单、订阅状态、脱敏 License Key 与 Webhook 端点只读排查。 | [plugins/lemonsqueezy](lemonsqueezy/README.md) |
| `paddle` | Paddle Billing 支付与订阅 | 接入 Paddle Billing API v2（支持 Sandbox 与 Live 环境），提供商品与价格、客户、订阅、交易账单及 Notification 投递日志只读排查。 | [plugins/paddle](paddle/README.md) |
| `mongodb` | MongoDB 连接 | 支持 MongoDB Atlas Admin/Data API 与本地 `mongosh` CLI（`execFile`），提供集群/库/集合自省、受控只读 `find`/`aggregate` 查询（拦截写操作符）及索引与慢查询诊断。 | [plugins/mongodb](mongodb/README.md) |
| `elasticsearch` | Elasticsearch / OpenSearch 连接 | 兼容 Elasticsearch 与 OpenSearch REST API，提供集群健康、索引与分片状态巡检、Mapping 自省、受控只读 `_search` DSL 查询与文档计数。 | [plugins/elasticsearch](elasticsearch/README.md) |
| `meilisearch` | Meilisearch 连接 | 零依赖接入 Meilisearch REST API，提供服务健康与全局统计、索引列表与 Settings 自省、受控只读全文检索及异步 Tasks 队列排障。 | [plugins/meilisearch](meilisearch/README.md) |
| `clickhouse` | ClickHouse 连接 | 零依赖原生 ClickHouse HTTP 接口，提供库表与分区自省、白名单 + `readonly=1` 双重防护只读 `SELECT` 查询及 `system.query_log` / `system.merges` 诊断。 | [plugins/clickhouse](clickhouse/README.md) |
| `neon` | Neon Postgres 连接 | 接入 Neon Serverless Postgres REST API v2，提供 Projects、Branches 分支拓扑、Endpoints 与 Databases 自省及受控创建/重置开发分支（硬保护主分支）。 | [plugins/neon](neon/README.md) |
| `upstash` | Upstash Redis / QStash 连接 | 接入 Upstash Serverless Redis 与 QStash REST API，提供 Redis 状态/非阻塞 SCAN/脱敏值查询及 QStash 定时任务、投递事件与死信队列（DLQ）排查。 | [plugins/upstash](upstash/README.md) |
| `kafka` | Kafka 消息队列诊断 | 支持 Kafka REST Proxy HTTP API 与本地 `kcat` / `kafka-*` CLI 双模诊断，提供 Brokers/Topics 分区副本健康、Consumer Groups Lag 滞后分析与只读消息采样。 | [plugins/kafka](kafka/README.md) |
| `rabbitmq` | RabbitMQ 队列诊断 | 接入 RabbitMQ Management HTTP API，提供节点告警巡检、Queues 积压与死信排查、Exchanges/Bindings 路由拓扑、阻塞连接诊断、只读 Peek 采样及受控 Purge。 | [plugins/rabbitmq](rabbitmq/README.md) |
| `nats` | NATS 与 JetStream 诊断 | 接入 NATS HTTP Monitoring（`/varz`/`/jsz`/`/connz`/`/subsz`）与本地 `nats` CLI，提供慢消费者诊断、连接订阅巡检与 JetStream Streams/Consumers 滞后分析。 | [plugins/nats](nats/README.md) |
| `terraform` | Terraform / OpenTofu IaC 审计 | 封装 `terraform`/`tofu` CLI 并内置零依赖本地 `.tf`/`.tfvars` 静态扫描（敏感值脱敏），提供工作区与 State 清单、只读 `validate`/`plan` 漂移检测与模块审计。 | [plugins/terraform](terraform/README.md) |
| `helm` | Helm Chart 与发布审计 | 封装 `helm` CLI 并内置本地 `Chart.yaml`/`values.yaml` 静态检查，提供 Releases 与历史修订追踪、脱敏 Values 审阅、`helm lint` 与 Secret 自动脱敏的模板渲染。 | [plugins/helm](helm/README.md) |
| `argocd` | ArgoCD GitOps 交付诊断 | 接入 ArgoCD REST API，提供 Applications 健康与同步巡检、资源树与 Live/Target Diff 漂移分析（Secret 脱敏）、同步历史追溯及受控 Refresh / Sync。 | [plugins/argocd](argocd/README.md) |
| `aws` | AWS 云诊断连接 | 零依赖原生 AWS SigV4 签名，提供 STS 身份自检、Lambda 函数与脱敏配置查看、CloudWatch Logs 检索、ECS 集群/服务概览及 EC2 实例状态诊断。 | [plugins/aws](aws/README.md) |
| `gcp` | Google Cloud（GCP）诊断 | 支持 GCP REST API 与本机 `gcloud` CLI（`execFile`）双路径，提供项目自检、Cloud Run 服务与修订版排查、Cloud Logging 日志检索、GKE 集群与 Compute Engine 概览。 | [plugins/gcp](gcp/README.md) |
| `aliyun` | 阿里云诊断连接 | 零依赖原生阿里云 ACS3-HMAC-SHA256 签名，提供 STS 账号自检、ECS 实例状态查询、函数计算 FC 列表、SLS 日志检索及云解析 DNS 与 CDN 域名概览。 | [plugins/aliyun](aliyun/README.md) |
| `tencent-cloud` | 腾讯云诊断连接 | 零依赖原生腾讯云 TC3-HMAC-SHA256 签名，提供 STS 账号自检、云函数 SCF 列表、CLS 日志检索、CVM 实例状态查询与 DNSPod 域名解析诊断。 | [plugins/tencent-cloud](tencent-cloud/README.md) |
| `langfuse` | Langfuse LLM 可观测 | 接入 Langfuse REST API v2，提供连通性检查、Traces 检索与详情脱敏、Observations 耗时与 Token 统计、Prompts 版本查询与 Scores 评测指标聚合。 | [plugins/langfuse](langfuse/README.md) |
| `langsmith` | LangSmith 链路与评测 | 接入 LangSmith REST API，提供连通校验、Tracing Projects 统计、Runs 链路与异常堆栈脱敏查询、Datasets 评测集与 Feedback 评分聚合分析。 | [plugins/langsmith](langsmith/README.md) |
| `huggingface` | Hugging Face 模型与空间 | 接入 Hugging Face Hub 与 Inference Endpoints REST API（无 Token 也可检索公开资源），提供模型与 Model Card 摘要、数据集检索、Spaces 运行态与 Endpoints 概览。 | [plugins/huggingface](huggingface/README.md) |
| `openapi` | OpenAPI 契约治理 | 零依赖纯本地 OpenAPI 3.x / Swagger 2.0 治理（支持 JSON 与内建 YAML 解析），提供规范结构与 `$ref` 校验、端点检索、两版本 Breaking Change 检测与文档体检。 | [plugins/openapi](openapi/README.md) |
| `graphql` | GraphQL 契约与查询调试 | 零依赖本地 GraphQL SDL 静态解析与两版本 Breaking Change 检测，并支持远端 Introspection 与严格只读 Query 调试（硬拦截 mutation/subscription）。 | [plugins/graphql](graphql/README.md) |
| `grpc` | gRPC 与 Protobuf 契约治理 | 零依赖纯本地 `.proto`（proto2/proto3）解析、Service/RPC/Message 清单提取、向后兼容性 Breaking Change 检测及可选本机 `grpcurl` 反射探测。 | [plugins/grpc](grpc/README.md) |
| `db-migrations` | 数据库迁移安全审计 | 100% 只读零依赖本地迁移审计（支持 Prisma/Drizzle/Goose/Flyway/Alembic/TypeORM/Knex/SQL），检测锁表与破坏性 DDL、版本序号冲突及回滚脚本覆盖率。 | [plugins/db-migrations](db-migrations/README.md) |
| `firebase` | Firebase 移动与后端连接 | 自动识别本地 `firebase.json`/`.firebaserc` 并接入 Firebase REST API，提供 Firestore 只读查询、Hosting 发布版本、脱敏 Remote Config 模板与 Auth 用户概览。 | [plugins/firebase](firebase/README.md) |
| `app-store-connect` | App Store Connect 连接 | 零依赖原生 ES256 JWT（P-256 `.p8` 签名）接入 App Store Connect API v1，提供 Apps、TestFlight Builds 状态、App Store 审核版本、Beta 组概览与受控构建下线。 | [plugins/app-store-connect](app-store-connect/README.md) |
| `google-play` | Google Play 发布连接 | 零依赖原生 Service Account RS256 JWT 接入 Android Publisher API v3，提供发布轨道与版本码检查、App Bundles 检查、零残留只读 Edit 巡检与受控灰度暂停。 | [plugins/google-play](google-play/README.md) |
| `expo-eas` | Expo 与 EAS 构建连接 | 零依赖检查本地 `eas.json`/`app.json` 健康度并结合 Expo GraphQL API / `eas` CLI，提供 Builds 列表与详情、EAS Update 渠道分支、Submit 提审记录与受控构建。 | [plugins/expo-eas](expo-eas/README.md) |

### 官方外观主题插件（`kind: "theme"`）

| 插件 ID | 名称 | 说明 | 目录 |
| --- | --- | --- | --- |
| `blue-gradient-theme` | 蔚蓝渐变 | 通透清澈的晴空天蓝渐变主题，支持浅色晨雾与深色星空靛蓝双模式及悬浮玻璃侧栏。 | [plugins/blue-gradient-theme](blue-gradient-theme/README.md) |
| `ocean-teal-theme` | 碧海青澜 | 清冽海盐青调渐变主题，结合深海琉璃微光，呈现舒展透亮的专注空间。 | [plugins/ocean-teal-theme](ocean-teal-theme/README.md) |
| `aurora-mint-theme` | 极光翠雾 | 柔和护眼的极光松青渐变主题，兼顾长时间编码与写作的清新呼吸感。 | [plugins/aurora-mint-theme](aurora-mint-theme/README.md) |
| `sunset-amber-theme` | 落日鎏金 | 温润暖杏与暮色琥珀渐变主题，带来纸感阅读的柔和暖意。 | [plugins/sunset-amber-theme](sunset-amber-theme/README.md) |
| `sakura-rose-theme` | 绯樱晨露 | 柔和玫樱渐层主题，轻盈晨雾粉与低饱和暮玫瑰调让灵感空间更具情绪表达。 | [plugins/sakura-rose-theme](sakura-rose-theme/README.md) |
| `twilight-violet-theme` | 暮光星紫 | 克制静谧的暮光薰衣紫渐变主题，兼顾夜间深邃星空紫与日间丁香浅雾质感。 | [plugins/twilight-violet-theme](twilight-violet-theme/README.md) |

## 扩展其他游戏引擎

需要接入 Cocos Creator、Bevy、Defold、O3DE 或团队自研引擎时，可参考 `unity` / `unreal` / `godot` 的插件结构按引擎拆分接入：
- 在 `reeve.plugin.json` 中声明工程探测（`readOnly: true`）、资产/场景解析（`readOnly: true`）与无头校验/构建工具（`readOnly: false`，可配置 `timeoutMs` 最高至 `600000` ms），并附带引擎专属 `skills`；
- 在自定义的 `registry.json` 市场源中发布，即可在 Reeve 原生桌面端「设置 → 插件」按项目按需安装启用。

## 插件市场与编写教程

- **官方市场索引**：[plugins/registry.json](registry.json) —— 后台自动识别本索引（也可通过 `REEVE_PLUGINS_DIR` 指定），在 Web / 桌面端的「插件市场」直接搜索、分类浏览并一键安装。
- **编写插件教程**：阅读完整中文开发手册 [plugin-development.md](https://github.com/MokitaStark/reeve-releases/blob/main/docs/plugin-development.md)，了解 `reeve.plugin.json`、Worker JSON-Line IPC、只读门禁、凭据脱敏与市场发布流程。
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
