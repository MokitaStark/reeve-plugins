# Google A2UI 生成式 UI 插件

面向 **Reeve** 的官方 **Google A2UI（Agent-to-User Interface）** 生成式 UI 插件：零外部 `node_modules` 依赖、兼容 Bun 与 Node.js >= 20，完整支持 A2UI `v0.8`、`v0.9` 与 `v1.0` 协议消息流，并可将 A2UI Surface 实时编译为 Reeve 原生 Liquid Glass 插槽组件与对话 `render_ui` 卡片。

## 核心能力

1. **多版本 A2UI 协议归一化与跨版本导出**：
   - **v0.8**：`beginRendering`、`surfaceUpdate`、`dataModelUpdate`（支持 adjacency `contents` 编解码）、`userAction`、数组格式 `action.context`；
   - **v0.9**：`createSurface`、`updateComponents`、`updateDataModel`（支持省略 `value` 或置 `null` 删除非根路径）、`deleteSurface`、`action`、`itemTemplate`；
   - **v1.0**：`agent_to_renderer` / `renderer_to_agent` 信封、`@path` / `@catalogId`、RPC 函数消息识别；
   - **容错解析**：自动提取带自然语言前后缀的 Markdown fenced JSON / JSONL 代码块及 SSE `data:` 行流。
2. **20 种标准与兼容目录组件**：覆盖 `Column`、`Row`、`Card`、`List`、`ListView`、`Tabs`、`Modal`、`Divider`、`Text`、`Image`、`Icon`、`Video`、`AudioPlayer`、`Button`、`TextField`、`CheckBox`、`Slider`、`ChoicePicker`、`MultipleChoice`、`DateTimeInput`。
3. **双目标原生渲染**：
   - **原生插槽画布**（`right_panel` 伴随面板 + `main` / `sidebar.nav` 全幅工作台）：支持直接输入文本（含 `validationRegexp` 实时提示）、切换复选框开关、下拉选择、列表内嵌套滑块步进、多 `Tabs` 独立状态切换、多 Surface 切换/载入编辑/静态校验/保存与移除，并生成带实时数据模型上下文的 `userAction`；
   - **`render_ui` 卡片编译**：通过 `compile_to_render_ui` 将任意 Surface 递归编译为 Reeve 内置 `render_ui` 兼容的 `GenUISpec`（完整支持递归 `tabs`、交互 `form` / `multiselect` / `slider`、`table`、`image`、`accordion`、`callout` 以及 v0.8/v0.9/v1.0 按钮动作上下文）。
4. **安全与隔离保障**：
   - 严格 RFC 6901 JSON Pointer 解析：拦截 `__proto__`、`constructor`、`prototype`，严格校验数组索引格式并限制稀疏数组写入上限；
   - 组件图 DFS 循环引用检测、正则长度与语法校验、节点数量与渲染深度封顶；
   - 工作区文件读写严格限制在 `project.rootPath` 内部，拒绝绝对路径与符号链接逃逸；
   - 远端端点仅放行 HTTPS 与本机回环 HTTP，拦截云元数据/未指定地址/IPv6 链路本地地址，禁用重定向（`redirect: 'error'`），校验 `A2UI_AUTH_HEADER` 防止头注入，并自动脱敏 `A2UI_API_KEY` 与自定义鉴权头。

## 可选环境变量（对接远端 A2UI Agent）

| 变量名 | 说明 | 默认值 |
| --- | --- | --- |
| `A2UI_ENDPOINT_URL` | 远端 A2UI Agent 回调端点（仅支持 `https://` 或本机回环 `http://`） | 无（纯本地模式） |
| `A2UI_API_KEY` | 远端请求鉴权令牌（自动脱敏，不回显） | 无 |
| `A2UI_AUTH_HEADER` | 鉴权请求头名称（仅允许 ASCII 字母、数字与连字符） | `Authorization` |

## 提供工具（13 个）

| 工具名 | 只读门禁 | 说明 |
| --- | --- | --- |
| `get_catalog` | `readOnly: true` | 获取 A2UI 20 种组件目录、协议版本、内置模板清单与远端环境状态 |
| `validate_stream` | `readOnly: true` | 静态校验 JSON / JSONL / Markdown 代码块 A2UI 消息流（支持 `strictCatalog`） |
| `apply_messages` | `readOnly: false` | 应用 A2UI 消息流到运行时 Surface 画布并返回结构告警 |
| `list_surfaces` | `readOnly: true` | 列出当前所有活跃 Surface 摘要 |
| `get_surface` | `readOnly: true` | 获取指定 Surface 的完整组件树、数据模型与事件日志 |
| `update_data_model` | `readOnly: false` | 按 RFC 6901 JSON Pointer 路径增量更新或删除数据模型字段 |
| `delete_surface` | `readOnly: false` | 移除指定 Surface |
| `compile_to_render_ui` | `readOnly: true` | 将 Surface 递归编译为 Reeve `render_ui` 卡片规范 |
| `export_jsonl` | `readOnly: true` | 将 Surface 跨版本导出为 `v0.8` / `v0.9` / `v1.0` 标准 JSONL |
| `dispatch_user_action` | `readOnly: false` | 触发并记录 `userAction`，可选转发远端端点并回流更新 |
| `load_template` | `readOnly: false` | 一键加载内置演示模板（行程预订 / 发布看板 / 故障工单） |
| `save_surface_file` | `readOnly: false` | 安全导出 Surface JSONL 到项目工作区（默认 `.reeve/a2ui/<surfaceId>.a2ui.jsonl`） |
| `load_surface_file` | `readOnly: true` | 只读读取并校验工作区内 `.a2ui.jsonl` / `.a2ui.json` 文件 |

## 本地验证

```bash
bun test ./plugins/a2ui
node -e 'import("./plugins/a2ui/index.mjs").then(m => console.error("tools:", Object.keys(m.tools).length, "slots:", Object.keys(m.slots)))'
```
