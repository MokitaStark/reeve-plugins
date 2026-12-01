# Reeve 依赖与安全审计插件

零外部依赖的跨语言依赖盘点与安全审计插件：支持有界递归发现 Monorepo 子包清单与精确锁文件，并对接 OSV.dev 开放漏洞库进行分片批量 CVE 排查（无需 API Key）。

## 支持生态与清单/锁文件

- **npm / JavaScript / TypeScript**：`package.json`、`package-lock.json`（v1/v2/v3）、`bun.lock`（JSONC）；自动跳过 `workspace:` / `file:` / `link:` 本地协议。
- **Go**：`go.mod`、`go.sum`。
- **Rust / crates.io**：`Cargo.toml`、`Cargo.lock`（自动排除本地 workspace 成员包）。
- **Python / PyPI**：`requirements.txt`、`pyproject.toml`（PEP 621 `[project].dependencies` 与 Poetry 依赖段）。
- **精确优先策略**：同目录同生态存在锁文件时自动优先采用锁文件精确版本，避免 `^`/`~` 范围声明引发误报。

## 核心安全与容错机制

- **OSV 分片批量查询**：每批 ≤100 项、单次最多审计 500 个去重依赖，按 `critical` / `high` / `medium` / `low` / `unknown` 汇总严重度；
- **严防静默误报“安全”**：HTTP 204/空体保留契约，但 HTTP 200 返回非 JSON（如代理/SSO HTML 登录页）时显式抛错，绝不静默返回“0 漏洞”；
- **纵深 SSRF 与工作区隔离**：拦截云元数据（`169.254.0.0/16`、`100.100.100.200`、`fd00:ec2::254`、`metadata.google.internal`）、`0.0.0.0`、`::`、`fe80::/10` 与 `::ffff:*`；`resolveInsideWorkspace` 严格拦截 `../` 越界与目录/文件符号链接逃逸，递归扫描自动跳过 `.git`/`node_modules`/`vendor`/`target` 及符号链接。

## 工具清单（2 个）

| 工具名 | 只读门禁 | 说明 |
| --- | --- | --- |
| `scan_dependencies` | `readOnly: true` | 有界递归扫描工作区及子包清单/锁文件，返回生态分布与去重依赖列表（支持 `subDir` / `recursive` / `maxDepth`） |
| `audit_vulnerabilities` | `readOnly: true` | 分片批量查询 OSV.dev 并按严重度输出风险包清单（支持 `subDir` / `recursive` / `maxDepth`） |

## 原生侧栏面板（`right_panel`）

- 挂载位置：`right_panel`（插槽 ID：`panel`）。
- 支持填写相对工作区子目录（默认 `.` 递归全仓），一键执行 OSV 联网核验并展示清单来源、锁文件标记及按严重度标注的风险包。

## 本地验证

```bash
bun test ./plugins/pkg-audit
node -e 'import("./plugins/pkg-audit/index.mjs").then(m => console.error("tools:", Object.keys(m.tools).length, "slots:", Object.keys(m.slots)))'
```

## 通用插件配置（`configSchema`）

可在 Reeve **插件详情页 → 插件配置** 中自定义扫描范围与版本解析策略（优先级：单次工具入参 > 插件配置 > 默认值）：

| 配置键 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `maxDepth` | `number` | `4` | Monorepo 递归发现清单与锁文件的最大深度（`1`–`10`） |
| `maxPackages` | `number` | `300` | 单次依赖扫描返回与 OSV 漏洞审计的最大包数（`50`–`2000`） |
| `preferLockfiles` | `boolean` | `true` | 是否优先使用锁文件精确版本覆盖范围版本声明 |
