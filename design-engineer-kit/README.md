# Reeve Design Engineer Kit（设计工程规范套件）

面向 AI 设计工程师的纯声明式、零后台进程插件（`kind: "config"`）：不启动任何 Node/Bun Worker 子进程，即装即用提供输入框快捷停靠条、新对话向导卡片与 4 套高可执行度的设计工程 Skills。

## 权限与兼容声明

- 运行形态：`kind: "config"`（纯静态声明式配置，零后台进程、零文件系统或网络权限，`permissions: []`）。
- 兼容版本：`engines.reeve: ">=0.1.020"`。

## 插槽挂载（Plugin Slots）

- `composer-dock`（`conversation.composer.dock`）：在对话输入框上方提供一行紧凑按钮，一键插入调用 4 套设计工程 Skills 的标准指令（基于本地 `insert_text` 动作，零后端进程调用）。
- `starter-cards`（`conversation.starter`）：在新对话初始页提供 Design Engineer Studio 引导卡片。

## 内置 Skills 清单

- `design-dna-bootstrap`：勘察项目技术栈与现有样式，生成或重构符合 Prompt Cache 稳定性的 `.reeve/DESIGN.md` 与初始 `.reeve/design-tokens.json`。
- `ui-craft-polish`：从视觉层级、留白节奏、表面对比、完整状态与 Token 一致性五个维度系统打磨界面质感。
- `wcag-a11y-fix`：结合静态检查与 `browser_design_audit`，修复色彩对比度、语义 HTML、ARIA、键盘焦点环与 `44×44px` 触控热区问题。
- `ux-persona-critique`：从首次新用户、高频重度用户、移动端单手用户与辅助技术/边界用户四个视角输出带 P0/P1/P2 优先级的可执行 UX 评审报告。

## 调用方式

- 点击对话输入框上方停靠条或欢迎页卡片按钮一键填入指令；
- 在对话中通过 `@design-engineer-kit` 引用整套规范，或直接让智能体调用 `read_skill` 读取具体技能名。
