# Google A2UI 生成式 UI 插件

面向 **Reeve** 的官方 **Google A2UI（Agent-to-User Interface）** 生成式 UI 插件：零外部 `node_modules` 依赖、兼容 Bun 与 Node.js >= 20，完整支持 A2UI `v0.8`、`v0.9` 与 `v1.0` 协议消息流，并可将 A2UI Surface 实时编译为 Reeve 原生 Liquid Glass 插槽组件与对话 `render_ui` 卡片。

## 核心能力

1. **多版本 A2UI 协议归一化**：
   - **v0.8**：`beginRendering`、`surfaceUpdate`、`dataModelUpdate`（支持 adjacency `contents` 解码）、`userAction`；
   - **v0.9**：`createSurface`、`updateComponents`、`updateDataModel`、`deleteSurface`、`action`、`itemTemplate`；
   - **v1.0**：`agent_to_renderer` / `renderer_to_agent` 信封、`@path` / `@catalogId`、RPC 函数消息识别。
2. **Basic Catalog 标准组件支持**：覆盖 `Column`、`Row`、`Card`、`List`、`ListView`、`Tabs`、`Modal`、`Divider`、`Text`、`Image`、`Icon`、`Video`、`AudioPlayer`、`Button`、`TextField`、`CheckBox`、`Slider`、`ChoicePicker`、`MultipleChoice`、`DateTimeInput`。
3. **双目标原生渲染**：
   - **原生插槽画布**（`right_panel` 伴随面板 + `main` / `sidebar.nav` 全幅工作台）：支持直接输入文本、切换开关、下拉选择、滑块步进、标签页切换，并生成带实时数据模型上下文的 `userAction`；
   - **`render_ui` 卡片编译**：通过 `compile_to_render_ui` 将任意 Surface 转换为 Reeve 内置 `render_ui` 工具兼容的 `GenUISpec`。
4. **安全与隔离保障**：
   - RFC 6901 JSON Pointer 解析严格拦截 `__proto__`、`constructor`、`prototype`；
   - 组件图 DFS 循环引用检测、节点数量与渲染深度封顶；
   - 工作区文件读写严格限制在 `project.rootPath` 内部；
   - 远端端点仅放行 HTTPS 与本机回环 HTTP，禁用重定向（`redirect: 'error'`）并自动脱敏 `A2UI_API_KEY`。

## 可选环境变量（对接远端 A2UI Agent）

| 变量名 | 说明 | 默认值 |
| --- | --- | --- |
| `A2UI_ENDPOINT_URL` | 远端 A2UI Agent 回调端点（仅支持 `https://` 或本机回环 `http://`） | 无（纯本地模式） |
| `A2UI_API_KEY` | 远端请求鉴权令牌（自动脱敏，不回显） | 无 |
| `A2UI_AUTH_HEADER` | 鉴权请求头名称 | `Authorization` |

## 提供工具（13 个）

| 工具名 | 只读门禁 | 说明 |
| --- | --- | --- |
| `get_catalog` | `readOnly: true` | 获取 A2UI 标准组件目录、版本与内置模板清单 |
| `validate_stream` | `readOnly: true` | 静态校验 JSON / JSONL / Markdown 代码块 A2UI 消息流 |
| `apply_messages` | `readOnly: false` | 应用 A2UI 消息流到运行时 Surface 画布 |
| `list_surfaces` | `readOnly: true` | 列出当前所有活跃 Surface 摘要 |
| `get_surface` | `readOnly: true` | 获取指定 Surface 的完整组件树、数据模型与事件日志 |
| `update_data_model` | `readOnly: false` | 按 JSON Pointer 路径增量更新或删除数据模型字段 |
| `delete_surface` | `readOnly: false` | 移除指定 Surface |
| `compile_to_render_ui` | `readOnly: true` | 将 Surface 编译为 Reeve `render_ui` 卡片规范 |
| `export_jsonl` | `readOnly: true` | 将 Surface 导出为 `v0.8` / `v0.9` / `v1.0` JSONL |
| `dispatch_user_action` | `readOnly: false` | 触发并记录 `userAction`，可选转发远端端点 |
| `load_template` | `readOnly: false` | 一键加载内置演示模板（行程预订/发布看板/故障工单） |
| `save_surface_file` | `readOnly: false` | 安全导出 Surface JSONL 到项目工作区 |
| `load_surface_file` | `readOnly: true` | 只读读取并校验工作区内 `.a2ui.jsonl` 文件 |

## 本地验证

```bash
bun test ./plugins/a2ui
node -e 'import("./plugins/a2ui/index.mjs").then(m => console.error("tools:", Object.keys(m.tools).length, "slots:", Object.keys(m.slots)))'
```
