# Reeve 浏览器页面探针插件

零外部依赖的本地与线上 Web 页面诊断探针：自动检测本机 Chrome/Chromium/Edge（或通过 `CHROME_PATH` 指定）并经原生 CDP 采集 DOM、Console 报错、未捕获 JS 异常与失败网络请求；未安装浏览器时平滑降级为有界 HTTP + HTML 诊断。

## 核心能力

- **真实 CDP 诊断采集**：启用 `Runtime` / `Log` / `Network` 监听，真实捕获并脱敏输出 `consoleErrors`、`pageExceptions`（含源码位置）、`failedRequests`（4xx/5xx 与网络加载失败），以及 `title`、`h1`、`metaDescription`、`domLength`、`loadTimeMs` 与可选 `selectorMatched`。
- **可控无头截图**：`capture_screenshot` 支持自定义视口尺寸、`deviceScaleFactor`、`fullPage`（整页截图）与 `waitMs` 渲染稳定等待，安全落盘至项目 `.reeve/screenshots/`。
- **纵深安全防护**：
  - 逐跳手动跟随重定向并校验 DNS 解析与目标主机，阻断云元数据（`169.254.0.0/16`、`100.100.100.200`、`fd00:ec2::254`、`metadata.google.internal`）、未指定地址（`0.0.0.0`、`::`）、IPv6 链路本地与映射地址；
  - CDP 启用 `Fetch.enable` 拦截子资源/iframe 跳转 SSRF，默认不启用 `--no-sandbox`（仅 `REEVE_ALLOW_CHROME_NO_SANDBOX=1` 显式开启）；
  - 截图输出目录与目标文件均执行 `lstat` + `realpath` 校验，阻断符号链接越界覆盖；
  - 控制台/异常/URL 输出自动脱敏 `Bearer`、`Basic`、`token`、`api_key` 等敏感片段。

## 工具清单（2 个）

| 工具名 | 只读门禁 | 说明 |
| --- | --- | --- |
| `probe_page` | `readOnly: true` | 探测目标 URL 的 HTTP 状态、加载耗时、DOM/Meta 摘要、Console 报错、JS 异常与失败网络请求（支持 `waitMs` / `selector` / `timeoutMs`） |
| `capture_screenshot` | `readOnly: false` | 使用无头 Chrome/Chromium 截取 PNG 并安全保存至 `.reeve/screenshots/`（支持 `width` / `height` / `deviceScaleFactor` / `fullPage` / `waitMs` / `timeoutMs`） |

## 原生侧栏面板（`right_panel`）

- 挂载位置：`right_panel`（插槽 ID：`panel`）。
- 支持输入目标 URL 一键执行「立即探测页面」与「保存页面截图」，实时展示 HTTP 状态、加载耗时、JS 异常、Console 报错、失败网络请求及最近截图路径。

## 本地验证

```bash
bun test ./plugins/browser-probe
node -e 'import("./plugins/browser-probe/index.mjs").then(m => console.error("tools:", Object.keys(m.tools).length, "slots:", Object.keys(m.slots)))'
```

## 通用插件配置（`configSchema`）

可在 Reeve **插件详情页 → 插件配置** 中自定义默认视口与探测策略（优先级：单次工具入参 > 插件配置 > 默认值）：

| 配置键 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `defaultViewportWidth` | `number` | `1280` | 默认截图视口宽度（`320`–`3840` px） |
| `defaultViewportHeight` | `number` | `800` | 默认截图视口高度（`320`–`2160` px） |
| `defaultTimeoutMs` | `number` | `15000` | 页面探测与截图默认超时（`3000`–`60000` ms） |
| `defaultFullPage` | `boolean` | `false` | 是否默认启用整页滚动长图模式 |
