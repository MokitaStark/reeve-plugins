# Reeve GitHub / GitLab 远端协同插件

自动读取项目 Git remote（支持 `github.com`、GitHub Enterprise、`gitlab.com` 与自建 GitLab），提供仓库概览、PR/MR 详情与评论、Issue 列表、CI/Pipeline 状态查询与创建 PR 能力。

## 鉴权方式

- GitHub：读取环境变量 `GITHUB_TOKEN` / `GH_TOKEN`，若未设置且本机已登录 `gh` CLI 则自动复用 `gh auth token`。
- GitLab：读取环境变量 `GITLAB_TOKEN` / `GL_TOKEN`。
- 明文 Token 仅在内存请求头中使用，绝不写入配置文件或回传给模型。

## 原生侧栏面板（`right_panel`）

- 挂载位置：`right_panel`（插槽 ID：`panel`）。
- 首屏极速自省本地工作区 `.git/config` 的 `origin` 仓库坐标与环境变量令牌布尔就绪状态（不泄露任何密钥原文）。
- 支持点击「同步远端状态」一键拉取仓库元数据与最近开放的 PR/MR 摘要，并提供 CI 排查、PR 评审与 Issue 梳理快捷提示词按钮。
