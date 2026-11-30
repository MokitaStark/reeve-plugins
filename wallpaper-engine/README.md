# Wallpaper Engine 动态皮肤插件

面向 **Reeve** 桌面工作台的官方 **Wallpaper Engine** 动态壁纸与液态玻璃皮肤引擎：零外部 `node_modules` 依赖、兼容 Bun 与 Node.js >= 20，与 Reeve 桌面端专属互斥「动态画布（`wallpaper`）」主题协议严格对齐。

## 核心能力

1. **零依赖程序化动态壁纸（GIF89a + 256 色自适应渐变 LUT）**：
   - 内置纯 JS GIF89a LZW 编码器与 16×16×16 调色板加速查找表（充分利用 216 立方体 + 40 级主题平滑渐变色与 Bayer 2×2 有序抖动，消除暗部色带断层）；
   - 开箱提供 5 套循环动态预设：**极光流动（`aurora`）**、**赛博霓虹（`cyberpunk`）**、**深空星云（`nebula`）**、**矩阵光雨（`matrix`）**、**落日余晖（`sunset`）**，支持自定义 `#RRGGBB` / `#RGB` 三色与分辨率。
2. **Steam Wallpaper Engine 创意工坊联动**：
   - 自动探测默认路径及 Steam `libraryfolders.vdf` 登记的副盘库（App ID `431960`）；
   - 解析 `project.json`，识别可直接播放的 `.mp4` / `.mov` / `.m4v` / `.webm` / `.avi` / `.mkv` / `.gif` / `.apng` / 静态图，并支持对 `scene`/`web` 类壁纸降级使用动态 `preview`；
   - 支持按工坊链接或数字 ID 唤起 Steam 订阅，并等待目标媒体文件写入稳定后自动持久化应用。
3. **与 Reeve 桌面端偏好协议严格一致**：
   - 配置文件与壁纸库路径严格遵循 `$REEVE_HOME`（未设置时与 Go `os.UserConfigDir()` 对齐：macOS `~/Library/Application Support/Reeve`、Windows `%APPDATA%\Reeve`、Linux `$XDG_CONFIG_HOME/Reeve`），所有壁纸持久化复制至 `$REEVE_HOME/wallpapers`（同名异源自动短哈希防覆盖）；
   - 原子落盘写入 `desktop-preferences.json`，严格按 Go `DesktopPreferences` 结构写入 `skin: "wallpaper"`、`backgroundMediaItems: [{ path, tone? }]`（最多 32 项）、`windowEffect`（`glass` / `transparent` / `none`，兼容别名 `opaque` → `none`）、`wallpaperTone`（`auto` / `light` / `dark`）、`backgroundMediaMode`（`fixed` / `random`）、`backgroundOpacity`（`10~100`）、`backgroundBlur`（`0~30`）与 `windowGlassStrength`（`0~100`）；
   - 一键还原（`restore_default_skin`）仅恢复外观/壁纸相关字段，不覆盖用户后续修改的字体、快捷键、灵动岛等其他设置。
4. **安全边界**：
   - 拦截工坊 `project.json` 中的 `../` 路径穿越与目录外符号链接；
   - 拦截工作区相对路径越界与符号链接逃逸；
   - 与桌面端解码限制对齐：拒绝空文件、超过 24 MB 的静态图片与超过 64 MB 的 GIF/APNG 动图。
5. **原生界面插槽**：
   - `main`（`studio`）：动态皮肤全幅工作台（材质/基调/轮播调节、5 套内置预设、自定义风格与双色生成、本机文件浏览与 Steam 工坊扫描/链接订阅）；
   - `sidebar.nav`（`studio`）：侧边栏入口；
   - `right_panel`（`quick-skin`）：快捷换肤伴随栏；
   - `conversation.header.utilities`（`skin-status`）：顶栏状态胶囊。

## 提供工具（6 个）

| 工具名 | 只读门禁 | 说明 |
| --- | --- | --- |
| `list_presets` | `readOnly: true` | 列出 5 套内置动态皮肤预设、`wallpaper` 原生皮肤标识与壁纸持久化目录 |
| `scan_workshop` | `readOnly: true` | 扫描本机及副盘 Steam 431960 创意工坊与本地壁纸目录 |
| `download_workshop_wallpaper` | `readOnly: false` | 按工坊链接/ID 下载或复用本机工坊壁纸并持久化应用到桌面 |
| `generate_animated_skin` | `readOnly: false` | 程序化渲染循环动态 GIF 并保存至 `$REEVE_HOME/wallpapers` |
| `apply_wallpaper_skin` | `readOnly: false` | 一键应用预设或本地视频/GIF/图片壁纸，并联动材质/可见度/模糊/基调/轮播参数 |
| `restore_default_skin` | `readOnly: false` | 清除动态壁纸并仅还原外观/壁纸字段，保留其他桌面偏好 |

## 本地验证

```bash
bun test ./plugins/wallpaper-engine
node -e 'import("./plugins/wallpaper-engine/index.mjs").then(m => console.error("tools:", Object.keys(m.tools).length, "slots:", Object.keys(m.slots)))'
```
