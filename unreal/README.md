# Reeve Unreal Engine（UE）插件

面向 Unreal Engine 4 / Unreal Engine 5 工程的官方 Reeve 插件：零外部 npm 依赖、兼容 Bun 与 Node.js，提供 `.uproject` 与 `Config/*.ini` 解析、C++ `.Build.cs` / `.Target.cs` 模块依赖自省、本机 UE 引擎发现、`Saved/Logs` 错误分析以及 UBT 编译、Automation 测试与 RunUAT 打包验证能力。

## 工具清单

- `detect_project`（只读）：解析 `*.uproject`、`EngineAssociation`、模块与插件列表及 `DefaultEngine.ini` / `DefaultGame.ini` 关键设置。
- `discover_engines`（只读）：跨平台探测本机安装的 UE4/UE5 根目录、`Build.version` 与 `UnrealEditor-Cmd` / `Build` / `RunUAT` 工具链。
- `connect`：绑定会话级或持久化（`.reeve/unreal.json`）的 Unreal Engine 根目录与工程子目录。
- `inspect_modules`（只读）：自动跳过 `Intermediate/`、`Saved/`、`Binaries/`、`DerivedDataCache/`，解析 `.Build.cs`、`.Target.cs`、`.uplugin`、C++ 文件与 `.umap` 关卡。
- `lint_project_integrity`（只读）：静态校验 `.uproject` 模块与 `.Build.cs` 对齐、`DefaultEngine.ini` 默认关卡存在性，以及 `UCLASS`/`USTRUCT` 头文件的 `*.generated.h` 与 `GENERATED_BODY()` 规范。
- `read_logs`（只读）：自动定位最新 `Saved/Logs/*.log` 或指定日志文件，提取 `LogCompile: Error`、`Fatal error`、`Ensure` 与 `LogAutomationController` 结果。
- `build_target`：调用 UBT 编译指定 Target（支持 `Mac` / `Win64` / `Linux`）。
- `run_automation_tests`：以 `-nullrhi -unattended` 无头模式调用 `UnrealEditor-Cmd` 运行 Automation 测试并解析 `index.json` 报告。
- `run_uat`：受控调用 `RunUAT BuildCookRun` 并在工作区内归档输出。

## 原生侧栏面板（Plugin Slots）

启用插件后，桌面端顶栏右侧工具区会自动挂载 **「Unreal 引擎」**（`right_panel` 插槽）：

- **零阻塞即时概览**：打开面板即可查看本地工程配置与环境就绪状态，不会在后台静默发起外部阻塞请求。
- **按需一键诊断**：点击面板内的主操作按钮即可实时拉取最新状态摘要，并通过底部快捷指令一键将专业排查提示词填入对话输入框。
