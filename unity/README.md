# Reeve Unity 引擎插件

面向 Unity 工程的官方 Reeve 插件：零外部 npm 依赖、兼容 Bun 与 Node.js，提供工程结构探测、本机 Unity Editor 自动发现、场景/预制体 YAML 解析、`.asmdef` 分析、`Editor.log` 报错提取以及 EditMode/PlayMode 无头测试和批处理构建能力。

## 原生侧栏面板（`right_panel`）

- 插槽 ID：`panel`（挂载位置：`right_panel`）
- 首屏自动读取工作区 `ProjectVersion.txt`、`Packages/manifest.json` 与 `EditorBuildSettings.asset`，即时展示 Unity 版本、渲染管线（URP/HDRP/Built-in）与构建场景数；点击「扫描编辑器与工程完整性」可联动探测本机 Unity Editor 并静态校验 `.meta` / GUID 完整性。

## 工具清单

- `detect_project`（只读）：解析 `ProjectSettings/ProjectVersion.txt`、`ProjectSettings.asset`、`EditorBuildSettings.asset` 及 `Packages/manifest.json`（自动识别 URP/HDRP/Built-in 管线与 `com.unity.test-framework`）。
- `discover_editors`（只读）：跨平台（macOS / Windows / Linux）探测 Unity Hub 与本机 Unity Editor，并与工程目标版本核对。
- `connect`：绑定会话级或持久化（`.reeve/unity.json`）的 Unity Editor 路径与工程子目录。
- `inspect_assets`（只读）：自动跳过 `Library/`、`Temp/`、`Obj/`、`Logs/` 等缓存目录，扫描 `.cs`、`.unity`、`.prefab`、`.asmdef`、Shader 资源。
- `inspect_scene_or_prefab`（只读）：解析文本序列化 `.unity` / `.prefab` 的 `GameObject` 层级树与组件列表，并联动 `.meta` 解析 `MonoBehaviour` 脚本路径。
- `lint_project_integrity`（只读）：静态检查孤立 `.meta`、重复 GUID、失效的 `EditorBuildSettings` 场景路径及重复/损坏 `.asmdef`。
- `read_editor_logs`（只读）：读取系统 `Editor.log` 或 `.reeve/*.log`，提取 `error CSxxxx`、`Shader error`、异常与末尾日志。
- `run_tests`：以 `-batchmode -nographics -runTests` 执行 `EditMode` 或 `PlayMode` 测试并解析 NUnit `TestResults.xml`。
- `run_batchmode`：受控执行 `-executeMethod` / `-buildTarget` 批处理命令并汇总日志诊断。
