# Reeve Design Tokens 治理与同步插件

面向 Reeve 项目级 `.reeve/design-tokens.json` 的令牌工程工具，提供前端样式漂移扫描与多框架代码生成能力，零外部依赖，开箱即用。

## 权限声明

- `fs:project-read`：读取 `.reeve/design-tokens.json` 与扫描项目工作区源码。
- `fs:project-write`：将同步生成的令牌代码写入工作区目标路径（默认 `.reeve/tokens/`）。

## 原生侧栏面板（`right_panel`）

- 插槽 ID：`panel`（挂载位置：`right_panel`）
- 实时展示项目 `.reeve/design-tokens.json` 各分类计数与最近一次漂移扫描结果，支持一键触发 `scan_token_drift` 或插入同步 CSS Variables / Tailwind v4 / SwiftUI 的指令。

## 工具清单

- `scan_token_drift`（只读）：扫描工作区目录或单个源码文件（CSS / SCSS / TSX / Vue / Svelte / HTML）中的硬编码色值（Hex / RGB 逗号与空格语法 / HSL / Tailwind 任意值）与非标字号、间距（含 CSS Logical Properties）、圆角，自动跳过 JS/CSS/HTML 注释、URL 锚点、CSS ID 选择器与 `--var:` 自定义属性定义行，并按感知色差与 `px` 差值推荐最接近的语义 Token。
- `sync_tokens_to_code`：将 `.reeve/design-tokens.json` 安全净化并导出为：
  - `css`：标准 `:root` CSS Custom Properties
  - `tailwind`：Tailwind CSS v4 `@theme` 命名空间变量（携带 `prefix` 时自动保持 `--<namespace>-<prefix>-<name>` 规范顺序）
  - `swiftui`：SwiftUI `Color` Extensions 与 `DesignTokens` 尺寸常量枚举（兼容 Hex / RGB / HSL 色值）
