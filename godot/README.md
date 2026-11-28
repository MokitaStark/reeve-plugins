# Reeve Godot 引擎插件

面向 Godot 3 / Godot 4 工程的官方 Reeve 插件：零外部 npm 依赖、兼容 Bun 与 Node.js，提供 `project.godot` 与 `export_presets.cfg` 解析、`.tscn` 场景树与信号分析、纯静态 `res://` 引用与 `class_name` 校验、本机 Godot CLI 探测及无头脚本检查、GUT/GdUnit4 测试与导出构建能力。

## 工具清单

- `detect_project`（只读）：解析 `project.godot`（版本特性、主场景、Autoload、Input 动作、已启用插件）、`export_presets.cfg` 并自动探测 GUT / GdUnit4。
- `discover_editors`（只读）：跨平台探测本机 Godot CLI 并查询 `--version` 与 Mono/C# 支持。
- `connect`：绑定会话级或持久化（`.reeve/godot.json`）的 Godot CLI 路径与工程子目录。
- `inspect_project_files`（只读）：自动跳过 `.godot/`、`.import/`、`bin/`、`obj/`，分类列出脚本、场景、资源、Shader、GDExtension 与 Addons。
- `inspect_scene`（只读）：解析 `.tscn` 场景树层级、挂载脚本、PackedScene 实例与 `[connection]` 信号连接。
- `lint_project_references`（只读）：无需启动 Godot 即可静态检查 `.tscn`/`.tres`/`project.godot`/`.gd` 中断链的 `res://` 路径、重复 `class_name` 及 `.tscn` 失效信号节点路径。
- `read_logs`（只读）：读取工作区日志或本机 Godot 默认 `app_userdata/<ProjectName>/logs/godot.log`，提取错误、警告与末尾日志。
- `check_scripts`：调用 `godot --headless --check-only` 检查 `.gd` 脚本语法与解析错误。
- `run_tests`：自动调度 GUT、GdUnit4 或指定测试场景/脚本在 `--headless` 下执行并解析通过/失败统计。
- `export_build`：校验 `export_presets.cfg` 预设并在工作区内执行 `--export-release` / `--export-debug` / `--export-pack`。

## 原生侧栏面板（Plugin Slots）

启用插件后，桌面端顶栏右侧工具区会自动挂载 **「Godot 引擎」**（`right_panel` 插槽）：

- **零阻塞即时概览**：打开面板即可查看本地工程配置与环境就绪状态，不会在后台静默发起外部阻塞请求。
- **按需一键诊断**：点击面板内的主操作按钮即可实时拉取最新状态摘要，并通过底部快捷指令一键将专业排查提示词填入对话输入框。
