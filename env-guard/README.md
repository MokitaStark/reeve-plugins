# Reeve 环境变量与密钥守卫插件（`env-guard`）

零第三方依赖、纯本地离线的环境变量漂移治理与源码防泄密插件，兼容 Bun 与 Node.js，开箱即用，全程不向模型或外部网络泄露任何 `.env` 明文密钥。

## 权限声明

- `fs:project-read`：只读解析工作区内的 `.env*`、`.gitignore` 与多语言源码文件。
- `fs:project-write`：仅限 `sync_env_example` 向模板白名单文件（`*.example` / `*.sample` / `*.template` / `*.dist`）增量写入安全占位键。
- 零网络权限（无 `network:*`）、零子进程权限（无 `process:*`）。

## 原生界面插槽（Plugin Slots）

- `panel`（`right_panel`）：右侧「环境变量与密钥守卫」诊断面板，首屏零阻塞展示 `.env` / 模板 / `.gitignore` 状态，支持一键触发跨语言漂移扫描与离线密钥泄漏排查。
- `guard-capsule`（`conversation.header.utilities`）：主区顶栏安全胶囊，展示实时脱敏巡检徽标并支持快速全检或跳转右栏详情面板。

## 工具清单

- `scan_env_drift`（`readOnly: true`）：扫描 JS/TS、Go、Python、Rust、YAML/Compose 与 Shell 中的环境变量引用，比对 `.env*` 与 `.env.example`，输出缺失键、模板未登记键、冗余候选键以及 `.gitignore` 未保护告警（绝不输出任何 `.env` 明文值）。
- `scan_secrets`（`readOnly: true`）：离线检测云密钥、AI API Key、Webhook、PEM 私钥、带密码数据库连接串、JWT 与高熵敏感赋值，内置占位符低误报过滤，并对所有命中结果执行强制截断脱敏。
- `inspect_env_files`（`readOnly: true`）：自省项目内全部 `.env*` 文件的键清单、重复键、语法异常行、多环境覆盖矩阵及模板文件疑似误填真实密钥的风险（全程零明文值输出）。
- `sync_env_example`（`readOnly: false`）：根据代码引用增量同步 `.env.example` 等安全模板文件，保留原有注释结构，支持 `dryRun: true` 预览；硬拦截对 `.env` / `.env.local` 等真实环境文件及符号链接目标的写入。

## 内置技能

- `env-secret-hygiene`：指导智能体排查环境变量问题时避免直接 `read_file` 读取 `.env` 明文，优先通过 `plugin_env_guard__*` 完成脱敏诊断与提交前密钥审计。

## 通用插件配置（`configSchema`）

可在 Reeve **插件详情页 → 插件配置** 中调节扫描性能与模板命名（优先级：单次工具入参 > 插件配置 > 默认值）：

| 配置键 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `maxFileSizeKB` | `number` | `512` | 单文件读取体积上限（`64`–`2048` KB） |
| `strictEntropyCheck` | `boolean` | `true` | 是否开启高熵启发式敏感赋值检测 |
| `exampleTemplateName` | `string` | `.env.example` | 默认同步与比对的示例模板文件名（仅允许安全模板后缀） |
