# Reeve 代码架构与依赖透视插件（`arch-lens`）

零第三方依赖、100% 纯只读离线的跨语言模块依赖图谱、循环依赖检测与变更爆炸半径（Blast Radius）分析插件，兼容 Bun 与 Node.js，全部工具均标记 `readOnly: true`，天然适配 Reeve `plan` 规划模式。

## 权限声明

- `fs:project-read`：仅只读扫描项目工作区源码与模块配置文件（`tsconfig.json` / `go.mod`）。
- 零写入权限（无 `fs:project-write`）、零网络权限（无 `network:*`）、零子进程权限（无 `process:*`）。

## 原生界面插槽（Plugin Slots）

- `panel`（`right_panel`）：右侧「代码架构透视」伴随面板，首屏零阻塞识别项目语言栈，支持输入相对路径即时查询变更爆炸半径及一键跳转全幅工作台。
- `studio`（`main` + `sidebar.nav`）：全幅「架构图谱工作台」，内置纯静态合规内联 `<svg>` 耦合热点条形图、Tarjan 循环依赖列表、影响半径查询与一键复制 Mermaid 依赖图源码。

## 工具清单（全部只读）

- `build_dependency_graph`（`readOnly: true`）：解析 JS/TS（ESM / CJS / Barrel 重导出 / 动态 `import()` / `tsconfig.json` `paths` 别名）、Go（`go.mod` 内部包）、Python（相对与根模块导入）及 Rust（`mod` / `use crate::`）内部依赖图，支持按目录或文件聚合输出 Fan-in/Fan-out 排行与 Mermaid 图源码。
- `analyze_impact`（`readOnly: true`）：给定 1~N 个目标文件或目录，沿反向依赖边执行有界 BFS，输出直接/多跳上游调用者、自动归类的受影响测试文件清单、下游依赖与风险评级。
- `find_circular_deps`（`readOnly: true`）：基于迭代版 Tarjan 强连通分量算法精准识别循环依赖闭环，并优先标注低成本断环边（如 TypeScript `import type` 边）。
- `scan_code_hotspots`（`readOnly: true`）：统计大文件、高扇入核心枢纽、高扇出高耦合文件、疑似无入边孤立模块（自动排除常见入口与测试）及分模块 `TODO`/`FIXME`/`HACK`/`XXX` 技术债分布。

## 内置技能

- `architecture-impact-review`：指导智能体在 `plan` 规划或核心重构前通过 `plugin_arch_lens__analyze_impact` 确认波及范围与需补跑的测试，再结合循环依赖与耦合热点制定分步重构计划。

## 通用插件配置（`configSchema`）

可在 Reeve **插件详情页 → 插件配置** 中按仓库规模调节索引规模与分析深度（优先级：单次工具入参 > 插件配置 > 默认值）：

| 配置键 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `maxFiles` | `number` | `1500` | 依赖图构建的最大扫描文件数（`100`–`5000`） |
| `defaultImpactDepth` | `number` | `4` | `analyze_impact` 默认反向依赖扩散深度（`1`–`10`） |
| `includeTestsInGraph` | `boolean` | `true` | 构建依赖图时是否纳入测试文件 |
