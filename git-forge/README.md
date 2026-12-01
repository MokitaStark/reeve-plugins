# Reeve GitHub / GitLab 远端协同插件

零外部依赖的 GitHub / GitLab 远端代码仓协同插件：自动读取工作区 Git remote（支持 `github.com`、GitHub Enterprise、`gitlab.com` 与自建 GitLab），提供仓库元数据、PR/MR 列表与详情、Issue 查询、CI/Pipeline 流水线诊断以及创建 PR/MR 与评论能力。

## 鉴权与自建实例配置

- **GitHub**：优先读取 `GITHUB_TOKEN` / `GH_TOKEN`；若未设置且访问官方 `api.github.com`，自动尝试复用本机 `gh auth token`。
- **GitLab**：读取 `GITLAB_TOKEN` / `GL_TOKEN`。
- **自建实例**：出于防凭据外泄限制，非官方远端域名需显式配置 `GITHUB_API_BASE_URL`、`GITLAB_API_BASE_URL` 或 `GIT_FORGE_API_BASE_URL`（仅允许 HTTPS 或本机回环 HTTP）。
- 明文 Token 仅在内存请求头中使用，绝不写入配置文件或回显到错误与面板中。

## 安全边界

- **SSRF 纵深防护**：拦截云元数据（`169.254.0.0/16`、`100.100.100.200`、`fd00:ec2::254`、`metadata.google.internal`）、未指定地址（`0.0.0.0`、`::`）、IPv6 链路本地与映射地址，禁用重定向（`redirect: 'error'`）并校验同源路径无目录穿越。
- **非 JSON 响应防静默**：HTTP 204/空体保持兼容，HTTP 200 返回非 JSON（如代理/SSO 登录页）时抛出脱敏后的明确错误。
- **本地配置安全读取**：读取工作区 `.git/config` 前执行 `lstat` 与 `realpath` 边界校验，拒绝符号链接逃逸。

## 提供工具（7 个）

| 工具名 | 只读门禁 | 说明 |
| --- | --- | --- |
| `repo_info` | `readOnly: true` | 自动识别 Git 远端平台与仓库坐标，查询仓库元数据与鉴权状态 |
| `list_pull_requests` | `readOnly: true` | 列出远端仓库的 Pull Requests（GitHub）或 Merge Requests（GitLab） |
| `get_pull_request` | `readOnly: true` | 查看指定 PR / MR 的详细描述、分支状态、改动统计与最近评论 |
| `list_issues` | `readOnly: true` | 按状态与标签列出远端仓库的 Issue（GitHub 自动过滤 PR 条目） |
| `list_ci_runs` | `readOnly: true` | 查看最近的 GitHub Actions Workflow Runs 或 GitLab Pipelines 运行状态 |
| `create_pull_request` | `readOnly: false` | 创建 PR / MR（支持草稿模式），需要已配置访问令牌 |
| `comment_issue_or_pr` | `readOnly: false` | 向指定 Issue 或 PR/MR 发表评论（GitLab 支持 `targetType: "pr" \| "issue"`） |

## 原生侧栏面板（`right_panel`）

- 挂载位置：`right_panel`（插槽 ID：`panel`）。
- 首屏极速自省本地工作区 `.git/config` 的远端仓库坐标与环境变量令牌就绪状态（不泄露密钥）。
- 支持点击「同步远端状态」拉取仓库元数据与开放 PR/MR 摘要，并提供 CI 排查、PR 评审与 Issue 梳理快捷指令。

## 本地验证

```bash
bun test ./plugins/git-forge
node -e 'import("./plugins/git-forge/index.mjs").then(m => console.error("tools:", Object.keys(m.tools).length, "slots:", Object.keys(m.slots)))'
```

## 账号授权与连接

支持在 Reeve **插件详情页 → 账号授权与连接** 中通过 **GitHub CLI（无交互网页授权）**、**GitHub OAuth 2.0**（固定回调地址 `http://127.0.0.1:43825/callback`）或加密表单托管 `GITHUB_TOKEN` / `GITLAB_TOKEN`（含可选自建 `GITLAB_API_BASE_URL`），同时兼容宿主机环境变量。

- **单插件隔离注入**：所有通过 Reeve 保存的密钥与 OAuth 令牌均加密托管于本机 Vault，运行时仅注入当前插件独立进程，绝不泄露给其他插件或回传明文。
- **热重载生效**：完成浏览器授权、更新凭据或断开连接后，正在运行的插件进程会自动热重载并立即生效。
