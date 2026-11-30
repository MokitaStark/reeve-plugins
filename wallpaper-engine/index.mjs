import { execFile } from 'node:child_process';
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { renderPresetGif, SKIN_PRESETS } from './gif-encoder.mjs';
import {
  buildWorkshopUrl,
  locateWorkshopItem,
  openWorkshopInSteam,
  parseWorkshopId,
  parseWorkshopItem,
  scanWorkshopDirectory,
  SUPPORTED_MEDIA_EXTENSIONS,
  waitForWorkshopDownload,
} from './workshop.mjs';

const execFileAsync = promisify(execFile);

// 安全解析单个工坊目录，解析失败时返回 null 而不抛出。
async function parseWorkshopItemSafe(itemDir) {
  if (!itemDir) return null;
  try {
    return await parseWorkshopItem(itemDir);
  } catch {
    return null;
  }
}

/**
 * 呼出系统原生文件选择器，让用户选择本地视频/GIF/图片壁纸文件
 */
export async function pickLocalMediaFile() {
  const platform = os.platform();
  try {
    if (platform === 'darwin') {
      const { stdout } = await execFileAsync(
        'osascript',
        ['-e', 'POSIX path of (choose file with prompt "选择动态壁纸（MP4/MOV/WebM/GIF/PNG/JPG）" of type {"public.movie","public.image","com.compuserve.gif"})'],
        { timeout: 60000 },
      );
      return String(stdout || '').trim();
    }
    if (platform === 'win32') {
      const psScript = [
        'Add-Type -AssemblyName System.Windows.Forms;',
        '$d = New-Object System.Windows.Forms.OpenFileDialog;',
        '$d.Filter = "Wallpaper Media|*.mp4;*.mov;*.m4v;*.webm;*.avi;*.mkv;*.gif;*.apng;*.png;*.jpg;*.jpeg;*.webp";',
        'if ($d.ShowDialog() -eq "OK") { Write-Output $d.FileName }',
      ].join(' ');
      const { stdout } = await execFileAsync('powershell', ['-NoProfile', '-Command', psScript], { timeout: 60000 });
      return String(stdout || '').trim();
    }
    const { stdout } = await execFileAsync(
      'zenity',
      ['--file-selection', '--title=选择动态壁纸文件'],
      { timeout: 60000 },
    );
    return String(stdout || '').trim();
  } catch (err) {
    const msg = String(err?.message || '');
    if (msg.includes('User canceled') || msg.includes('-128') || err?.code === 1) {
      return '';
    }
    throw new Error(`无法打开系统文件选择器：${msg || '请直接在输入框填写本地文件路径'}`);
  }
}

const PREFS_BACKUP_NAME = 'desktop-preferences.wallpaper-backup.json';

export function resolveInsideWorkspace(rootPath, subPath = '.') {
  const base = path.resolve(rootPath || '.');
  const resolved = path.resolve(base, subPath || '.');
  const rel = path.relative(base, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('不允许访问项目工作区之外的路径');
  }
  return { base, resolved, relative: rel || '.' };
}

export function sanitizeFileName(name, fallback = 'skin.gif') {
  const clean = String(name || '')
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '-')
    .replace(/^\.+/, '');
  if (!clean) return fallback;
  // 保留受支持的媒体扩展名（mp4/webm/...）；仅当缺失或非媒体类型时才补 .gif
  const ext = path.extname(clean).toLowerCase();
  if (SUPPORTED_MEDIA_EXTENSIONS.has(ext)) return clean;
  return `${clean}.gif`;
}

// 与 apps/desktop/internal/desktop/paths.go 的 ResolveHomeDir 保持严格一致：
// 1) REEVE_HOME 环境变量优先；
// 2) 否则使用各平台的"用户配置目录"（对齐 Go 的 os.UserConfigDir 语义）；
// macOS   -> ~/Library/Application Support/Reeve
// Windows -> %APPDATA%\Reeve
// Linux   -> $XDG_CONFIG_HOME/Reeve 或 ~/.config/Reeve
export function resolveReeveHome() {
  const envHome = String(process.env.REEVE_HOME || '').trim();
  if (envHome) return path.resolve(envHome);

  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Reeve');
  }
  if (process.platform === 'win32') {
    const appData = String(process.env.APPDATA || '').trim()
      || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'Reeve');
  }
  const xdg = String(process.env.XDG_CONFIG_HOME || '').trim();
  const base = xdg || path.join(os.homedir(), '.config');
  return path.join(base, 'Reeve');
}

// 桌面端（apps/desktop/internal/workbench/settings_preferences.go）使用 0~100 刻度：
//   windowGlassStrength : 0~100，默认 65
//   backgroundOpacity   : clamp 到 10~100，默认 55
//   backgroundBlur      : 0~30，默认 8
// 插件对外仍暴露直观的 0~1 / 0~48 区间，写盘前统一换算，避免被桌面端 clip 成废值。
export const GLASS_STRENGTH_MIN = 0;
export const GLASS_STRENGTH_MAX = 100;
export const GLASS_STRENGTH_DEFAULT = 65;
export const BACKGROUND_OPACITY_MIN = 10;
export const BACKGROUND_OPACITY_MAX = 100;
export const BACKGROUND_OPACITY_DEFAULT = 55;
export const BACKGROUND_BLUR_MIN = 0;
export const BACKGROUND_BLUR_MAX = 30;
export const BACKGROUND_BLUR_DEFAULT = 8;

function clampNumber(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

// 把 0~1 的小数换算成桌面端 0~100 刻度；已经是百分数（>1）则原样保留。
export function toPercentScale(value, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  const normalized = num >= 0 && num <= 1 ? num * 100 : num;
  return Math.round(clampNumber(normalized, 0, 100, fallback) * 100) / 100;
}

// 模糊强度：桌面端范围 0~30 px，统一取整并夹紧。
export function toBlurScale(value, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return clampNumber(Math.round(num), BACKGROUND_BLUR_MIN, BACKGROUND_BLUR_MAX, fallback);
}

export function getDesktopPreferencesPath() {
  return path.join(resolveReeveHome(), 'desktop-preferences.json');
}

// 稳定壁纸目录：$REEVE_HOME/wallpapers
// 旧实现把壁纸写在插件安装目录下（.../plugins/@reeve/wallpaper-engine/<version>/.reeve/wallpapers），
// 插件一升级版本目录就变，导致 backgroundMediaPath 指向已失效路径。改到 REEVE_HOME 下可避免。
export function getWallpaperDir() {
  return path.join(resolveReeveHome(), 'wallpapers');
}

// 把任意来源的壁纸文件复制到稳定目录，返回稳定目录内的绝对路径。
export async function persistWallpaperFile(sourcePath, options = {}) {
  const wallDir = getWallpaperDir();
  await mkdir(wallDir, { recursive: true });
  const fallbackName = `wallpaper-${Date.now()}${path.extname(sourcePath || '') || '.gif'}`;
  const targetName = options.fileName
    ? sanitizeFileName(options.fileName)
    : sanitizeFileName(path.basename(sourcePath || '') || fallbackName, fallbackName);
  const destPath = path.join(wallDir, targetName);

  // 已经在稳定目录内则直接复用，避免自我覆盖
  if (path.resolve(sourcePath) === path.resolve(destPath)) {
    return { path: destPath, dir: wallDir, copied: false };
  }
  await copyFile(sourcePath, destPath);
  return { path: destPath, dir: wallDir, copied: true };
}

async function readDesktopPreferences(prefsPath) {
  try {
    const raw = await readFile(prefsPath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function writeDesktopPreferences(prefsPath, nextPrefs) {
  await mkdir(path.dirname(prefsPath), { recursive: true });
  const backupPath = path.join(path.dirname(prefsPath), PREFS_BACKUP_NAME);
  try {
    await stat(backupPath);
  } catch {
    try {
      await stat(prefsPath);
      await copyFile(prefsPath, backupPath);
    } catch {
      // 原文件不存在时无需备份
    }
  }
  await writeFile(prefsPath, `${JSON.stringify(nextPrefs, null, 2)}\n`, 'utf8');
  return { prefsPath, backupPath };
}

async function listWorkspaceWallpapers(rootPath) {
  const dirs = [];
  // 新位置：$REEVE_HOME/wallpapers（稳定，不随插件版本变化）
  dirs.push({ dir: getWallpaperDir(), relativePrefix: null, absolute: true });
  // 旧位置：项目内 .reeve/wallpapers（保留向后兼容）
  if (rootPath) {
    try {
      dirs.push({
        dir: resolveInsideWorkspace(rootPath, '.reeve/wallpapers').resolved,
        relativePrefix: '.reeve/wallpapers',
        absolute: false,
      });
    } catch {
      // 工作区路径非法时忽略旧位置
    }
  }

  const files = [];
  const seen = new Set();
  for (const { dir, relativePrefix } of dirs) {
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (!SUPPORTED_MEDIA_EXTENSIONS.has(ext)) continue;
        const fullPath = path.join(dir, entry.name);
        if (seen.has(fullPath)) continue;
        seen.add(fullPath);
        const info = await stat(fullPath);
        files.push({
          name: entry.name,
          path: fullPath,
          relativePath: relativePrefix ? `${relativePrefix}/${entry.name}` : fullPath,
          sizeKB: Math.max(1, Math.round(info.size / 1024)),
          ext,
        });
      }
    } catch {
      // 目录不存在时跳过
    }
  }
  return files;
}

async function generatePresetFile(presetId, options = {}, context = {}) {
  const preset = SKIN_PRESETS.find((p) => p.id === presetId) || SKIN_PRESETS[0];
  // 落到 $REEVE_HOME/wallpapers，避免插件升级换版本目录后路径失效
  const wallDir = getWallpaperDir();
  await mkdir(wallDir, { recursive: true });
  const fileName = sanitizeFileName(options.filename || `${preset.id}-skin.gif`);
  const outPath = path.join(wallDir, fileName);
  const gifBytes = renderPresetGif(preset.id, options);
  await writeFile(outPath, gifBytes);
  return {
    preset,
    fileName,
    outPath,
    relativePath: fileName,
    bytes: gifBytes.length,
  };
}

async function applySkinToDesktop({ mediaPath, presetMeta, options = {} }) {
  const prefsPath = getDesktopPreferencesPath();
  const current = await readDesktopPreferences(prefsPath);

  const opacity = options.backgroundOpacity ?? presetMeta?.recommendedOpacity
    ?? current.backgroundOpacity ?? (BACKGROUND_OPACITY_DEFAULT / 100);
  const blur = options.backgroundBlur ?? presetMeta?.recommendedBlur
    ?? current.backgroundBlur ?? BACKGROUND_BLUR_DEFAULT;
  const windowEffect = options.windowEffect ?? presetMeta?.recommendedWindowEffect ?? 'glass';
  const glassStrength = options.windowGlassStrength ?? presetMeta?.recommendedGlassStrength
    ?? current.windowGlassStrength ?? (GLASS_STRENGTH_DEFAULT / 100);

  const existingItems = Array.isArray(current.backgroundMediaItems)
    ? current.backgroundMediaItems.map((item) => String(item || '').trim()).filter(Boolean)
    : [];
  if (mediaPath && !existingItems.includes(mediaPath)) {
    existingItems.push(mediaPath);
  }

  const nextPrefs = {
    ...current,
    version: Number(current.version) > 0 ? Number(current.version) : 1,
    skin: options.skin ?? 'wallpaper',
    windowEffect,
    // 桌面端刻度为 0~100，插件入参为 0~1，写盘前统一换算
    windowGlassStrength: toPercentScale(glassStrength, GLASS_STRENGTH_DEFAULT),
    backgroundMediaPath: mediaPath,
    backgroundMediaItems: existingItems.slice(-32),
    backgroundOpacity: clampNumber(
      toPercentScale(opacity, BACKGROUND_OPACITY_DEFAULT),
      BACKGROUND_OPACITY_MIN,
      BACKGROUND_OPACITY_MAX,
      BACKGROUND_OPACITY_DEFAULT,
    ),
    backgroundBlur: toBlurScale(blur, BACKGROUND_BLUR_DEFAULT),
  };

  await writeDesktopPreferences(prefsPath, nextPrefs);
  return {
    prefsPath,
    applied: {
      backgroundMediaPath: mediaPath,
      backgroundOpacity: nextPrefs.backgroundOpacity,
      backgroundBlur: nextPrefs.backgroundBlur,
      windowEffect: nextPrefs.windowEffect,
      windowGlassStrength: nextPrefs.windowGlassStrength,
    },
  };
}

export async function activate() {
  // 严禁调用 console.log
}

export async function deactivate() {}

export const tools = {
  async list_presets() {
    return {
      presets: SKIN_PRESETS,
      recommendedThemePlugin: '.reeve/plugins/wallpaper-engine-theme/reeve.plugin.json',
    };
  },

  async scan_workshop(args = {}, context = {}) {
    const workshop = await scanWorkshopDirectory(args.workshopDir || '', {
      query: args.query,
      onlyPlayable: args.onlyPlayable,
      limit: args.limit,
    });
    const workspaceWallpapers = await listWorkspaceWallpapers(context.project?.rootPath);
    return {
      ...workshop,
      workspaceWallpapers,
    };
  },

  /**
   * 直接下载并使用 Steam 创意工坊壁纸。
   *
   * 工坊内容是 Steam 账号资产，下载必须经 Steam 授权，因此流程是：
   * 1) 解析工坊 ID；2) 若本机已下载则直接应用；
   * 3) 否则唤起 Steam 客户端打开订阅页，轮询等待客户端下载完成；
   * 4) 下载完成后复制进 $REEVE_HOME/wallpapers 并写入桌面端偏好。
   */
  async download_workshop_wallpaper(args = {}, context = {}) {
    const rawId = args.id || args.url || '';
    const workshopId = parseWorkshopId(rawId);
    if (!workshopId) {
      return {
        ok: false,
        error: 'invalid_workshop_id',
        message: '请提供创意工坊链接或纯数字 ID，例如 .../filedetails/?id=123456789',
      };
    }

    const customDir = args.workshopDir || '';
    const timeoutMs = Number(args.timeoutMs) || 120000;

    // 已下载：直接使用，避免重复唤起 Steam
    let located = await locateWorkshopItem(workshopId, customDir);
    let opened = false;

    if (!located.found) {
      if (args.openOnly) {
        await openWorkshopInSteam(workshopId);
        return {
          ok: true,
          opened: true,
          downloaded: false,
          workshopId,
          url: buildWorkshopUrl(workshopId),
          message: '已唤起 Steam 订阅页，订阅后客户端会自动下载。下载完成后再次调用本工具即可应用。',
        };
      }
      await openWorkshopInSteam(workshopId);
      opened = true;
      located = await waitForWorkshopDownload(workshopId, { timeoutMs, customDir });
    } else {
      located = { ...located, item: await parseWorkshopItemSafe(located.itemDir), timedOut: false };
    }

    if (!located.found || !located.item) {
      return {
        ok: false,
        opened,
        downloaded: false,
        workshopId,
        url: buildWorkshopUrl(workshopId),
        searchedPaths: located.candidates || [],
        message: located.timedOut
          ? '等待下载超时。请在 Steam 客户端点击“订阅”，确认 Wallpaper Engine 已完成下载后重试。'
          : '已唤起 Steam，但未在本机找到该工坊内容。请先在 Steam 中订阅并等待下载完成。',
      };
    }

    if (!located.item.playablePath) {
      return {
        ok: false,
        opened,
        downloaded: true,
        workshopId,
        title: located.item.title,
        type: located.item.type,
        message: `该壁纸类型为 ${located.item.type}，需要 Wallpaper Engine 运行时渲染，暂不支持直接作为视频/图片播放。`,
      };
    }

    // 复制进稳定目录，避免引用工坊目录（Steam 更新/退订会清理）
    const persisted = await persistWallpaperFile(located.item.playablePath, {
      fileName: `${workshopId}${path.extname(located.item.playablePath)}`,
    });
    const applied = await applySkinToDesktop({ mediaPath: persisted.path, options: args.options || {} });

    return {
      ok: true,
      opened,
      downloaded: true,
      workshopId,
      title: located.item.title,
      mediaKind: located.item.mediaKind,
      sourcePath: located.item.playablePath,
      appliedPath: persisted.path,
      prefsPath: getDesktopPreferencesPath(),
      preferences: applied,
      message: '工坊壁纸已下载并应用。',
    };
  },

  async generate_animated_skin(args = {}, context = {}) {
    const presetId = String(args.preset || 'aurora');
    const result = await generatePresetFile(presetId, args, context);
    return {
      ok: true,
      presetId: result.preset.id,
      presetName: result.preset.name,
      filePath: result.outPath,
      relativePath: result.relativePath,
      sizeKB: Math.round(result.bytes / 1024),
    };
  },

  async apply_wallpaper_skin(args = {}, context = {}) {
    let targetMediaPath = '';
    let presetMeta = null;

    if (args.preset) {
      const generated = await generatePresetFile(args.preset, args, context);
      targetMediaPath = generated.outPath;
      presetMeta = generated.preset;
    } else if (args.mediaPath) {
      const rawPath = String(args.mediaPath).trim();
      const resolved = path.isAbsolute(rawPath)
        ? rawPath
        : resolveInsideWorkspace(context.project?.rootPath, rawPath).resolved;
      const ext = path.extname(resolved).toLowerCase();
      if (!SUPPORTED_MEDIA_EXTENSIONS.has(ext)) {
        throw new Error(`不支持的壁纸格式 ${ext || '(无扩展名)'}，支持 mp4/mov/webm/gif/apng/png/jpg/webp`);
      }
      const info = await stat(resolved);
      if (!info.isFile()) {
        throw new Error('目标壁纸路径不是有效文件');
      }
      // 复制进 $REEVE_HOME/wallpapers，避免引用临时目录/版本目录导致后续失效
      const persisted = await persistWallpaperFile(resolved);
      targetMediaPath = persisted.path;
    } else {
      throw new Error('请提供 preset 或 mediaPath 参数');
    }

    const applied = await applySkinToDesktop({
      mediaPath: targetMediaPath,
      presetMeta,
      options: args,
    });

    return {
      ok: true,
      ...applied,
      presetThemeId: presetMeta?.themeId || '',
      hint: '已写入桌面端偏好设置。若当前已打开桌面端，可在「设置 → 通用 → 窗口材质与动态背景」或重启桌面端立即生效。',
    };
  },

  async restore_default_skin() {
    const prefsPath = getDesktopPreferencesPath();
    const backupPath = path.join(path.dirname(prefsPath), PREFS_BACKUP_NAME);
    const current = await readDesktopPreferences(prefsPath);
    let restoredFromBackup = false;

    let nextPrefs = {
      ...current,
      backgroundMediaPath: '',
    };

    try {
      const rawBackup = await readFile(backupPath, 'utf8');
      const parsed = JSON.parse(rawBackup);
      if (parsed && typeof parsed === 'object') {
        nextPrefs = parsed;
        restoredFromBackup = true;
      }
    } catch {
      // 无备份时直接清空 backgroundMediaPath
    }

    await mkdir(path.dirname(prefsPath), { recursive: true });
    await writeFile(prefsPath, `${JSON.stringify(nextPrefs, null, 2)}\n`, 'utf8');
    return {
      ok: true,
      prefsPath,
      restoredFromBackup,
      backgroundMediaPath: nextPrefs.backgroundMediaPath || '',
    };
  },
};

function buildCurrentSkinSummary(prefs) {
  const activePath = String(prefs.backgroundMediaPath || '').trim();
  const fileName = activePath ? path.basename(activePath) : '未启用动态壁纸';
  const opacity = Number(prefs.backgroundOpacity ?? 0.4).toFixed(2);
  const blur = Number(prefs.backgroundBlur ?? 16).toFixed(0);
  return { activePath, fileName, opacity, blur };
}

function buildPresetPreviewSvg(preset) {
  return `<svg viewBox="0 0 120 56" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="g-${preset.id}" x1="0" y1="0" x2="120" y2="56" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="${preset.bgHex}"/><stop offset="55%" stop-color="${preset.primaryHex}" stop-opacity="0.72"/><stop offset="100%" stop-color="${preset.secondaryHex}" stop-opacity="0.85"/></linearGradient></defs><rect width="120" height="56" rx="10" fill="url(#g-${preset.id})"/><circle cx="32" cy="24" r="14" fill="${preset.primaryHex}" fill-opacity="0.35"/><circle cx="88" cy="34" r="18" fill="${preset.secondaryHex}" fill-opacity="0.32"/><path d="M8 42 C32 22, 58 46, 112 20" stroke="#FFFFFF" stroke-opacity="0.45" stroke-width="2" fill="none"/></svg>`;
}

export const slots = {
  studio: {
    async render(ctx) {
      const prefs = await readDesktopPreferences(getDesktopPreferencesPath());
      const { activePath, fileName, opacity, blur } = buildCurrentSkinSummary(prefs);
      const workshopItems = Array.isArray(ctx.state?.workshopItems) ? ctx.state.workshopItems : [];
      const workshopRoot = String(ctx.state?.workshopRoot || '');
      const localFiles = await listWorkspaceWallpapers(ctx.project?.rootPath);

      return {
        badgeText: activePath ? '已启用' : '',
        state: {
          ...ctx.state,
          opacity: String(ctx.state?.opacity ?? opacity),
          blur: String(ctx.state?.blur ?? blur),
          customMediaPath: String(ctx.state?.customMediaPath || ''),
          customPrimaryHex: String(ctx.state?.customPrimaryHex || '#38BDF8'),
          customSecondaryHex: String(ctx.state?.customSecondaryHex || '#EC4899'),
          workshopDir: String(ctx.state?.workshopDir || ''),
        },
        view: {
          type: 'column',
          gap: 12,
          children: [
            {
              type: 'row',
              gap: 10,
              children: [
                {
                  type: 'stat',
                  label: '当前动态壁纸',
                  value: fileName,
                  meta: activePath ? `材质 ${prefs.windowEffect || 'glass'}` : '默认静态背景',
                  tone: activePath ? 'accent' : 'neutral',
                  grow: 1,
                },
                {
                  type: 'stat',
                  label: '玻璃参数',
                  value: `${Math.round(Number(opacity) * 100)}% / ${blur}px`,
                  meta: `已生成 ${localFiles.length} 个本地皮肤`,
                  tone: 'default',
                  grow: 1,
                },
              ],
            },
            {
              type: 'card',
              title: '内置动态皮肤预设（零依赖程序化生成）',
              subtitle: '点击即可实时渲染循环动态 GIF 并应用到 Reeve 液态玻璃背景',
              children: [
                {
                  type: 'row',
                  gap: 8,
                  wrap: true,
                  children: [
                    {
                      type: 'input',
                      field: 'opacity',
                      label: '不透明度 (0.1~1.0)',
                      value: String(ctx.state?.opacity ?? opacity),
                      grow: 1,
                    },
                    {
                      type: 'input',
                      field: 'blur',
                      label: '模糊度 (0~48)',
                      value: String(ctx.state?.blur ?? blur),
                      grow: 1,
                    },
                    {
                      type: 'button',
                      label: '还原默认背景',
                      variant: 'quiet',
                      action: { type: 'dispatch', handler: 'restore_default' },
                    },
                  ],
                },
                ...SKIN_PRESETS.map((preset) => ({
                  type: 'row',
                  gap: 10,
                  align: 'center',
                  children: [
                    { type: 'svg', svg: buildPresetPreviewSvg(preset), width: 72, height: 34 },
                    {
                      type: 'column',
                      gap: 2,
                      grow: 1,
                      children: [
                        { type: 'text', text: preset.name, weight: 'semibold', size: 'sm' },
                        { type: 'text', text: preset.description, tone: 'muted', size: 'xs' },
                      ],
                    },
                    {
                      type: 'button',
                      label: '应用皮肤',
                      variant: 'primary',
                      action: { type: 'dispatch', handler: 'apply_preset', payload: { presetId: preset.id } },
                    },
                  ],
                })),
              ],
            },
            {
              type: 'card',
              title: '自定义本地壁纸与专属配色',
              subtitle: '选择自己电脑上的 MP4 / MOV / WebM / GIF / 图片文件，或自定义双色生成动态壁纸',
              children: [
                {
                  type: 'row',
                  gap: 8,
                  children: [
                    {
                      type: 'input',
                      field: 'customMediaPath',
                      placeholder: '输入或浏览本地视频/动图/图片路径…',
                      value: String(ctx.state?.customMediaPath || ''),
                      grow: 1,
                      action: { type: 'dispatch', handler: 'apply_custom_media' },
                    },
                    {
                      type: 'button',
                      label: '浏览本地文件…',
                      variant: 'default',
                      action: { type: 'dispatch', handler: 'browse_local_file' },
                    },
                    {
                      type: 'button',
                      label: '应用本地文件',
                      variant: 'primary',
                      action: { type: 'dispatch', handler: 'apply_custom_media' },
                    },
                  ],
                },
                {
                  type: 'row',
                  gap: 8,
                  wrap: true,
                  children: [
                    {
                      type: 'input',
                      field: 'customPrimaryHex',
                      label: '自定义主色 (#RRGGBB)',
                      value: String(ctx.state?.customPrimaryHex || '#38BDF8'),
                      grow: 1,
                    },
                    {
                      type: 'input',
                      field: 'customSecondaryHex',
                      label: '自定义副色 (#RRGGBB)',
                      value: String(ctx.state?.customSecondaryHex || '#EC4899'),
                      grow: 1,
                    },
                    {
                      type: 'button',
                      label: '生成自定义动态皮肤',
                      variant: 'default',
                      action: { type: 'dispatch', handler: 'generate_custom_skin' },
                    },
                  ],
                },
                ...(localFiles.length === 0
                  ? []
                  : localFiles.slice(0, 8).map((file) => ({
                      type: 'list_item',
                      title: file.name,
                      subtitle: `${file.relativePath} · ${file.sizeKB} KB`,
                      meta: activePath === file.path ? '当前使用' : '切换',
                      tone: activePath === file.path ? 'accent' : 'neutral',
                      action: { type: 'dispatch', handler: 'apply_media', payload: { mediaPath: file.path, title: file.name } },
                    }))),
              ],
            },
            {
              type: 'card',
              title: 'Steam Wallpaper Engine 创意工坊导入',
              subtitle: workshopRoot ? `已定位目录: ${workshopRoot}` : '自动探测 Steam 431960 创意工坊或指定本地目录',
              children: [
                {
                  type: 'row',
                  gap: 8,
                  children: [
                    {
                      type: 'input',
                      field: 'workshopDir',
                      placeholder: '留空自动探测 Steam 创意工坊，或输入目录路径…',
                      value: String(ctx.state?.workshopDir || ''),
                      grow: 1,
                      action: { type: 'dispatch', handler: 'scan_workshop' },
                    },
                    {
                      type: 'button',
                      label: '扫描工坊',
                      variant: 'default',
                      action: { type: 'dispatch', handler: 'scan_workshop' },
                    },
                  ],
                },
                ...(workshopItems.length === 0
                  ? [{ type: 'empty', title: '尚未扫描到创意工坊壁纸', subtitle: '点击「扫描工坊」检测本机 Steam Wallpaper Engine 视频壁纸' }]
                  : workshopItems.slice(0, 8).map((item) => ({
                      type: 'list_item',
                      title: item.title,
                      subtitle: `${item.type} · ${item.mediaKind}`,
                      meta: item.playablePath ? '一键应用' : '仅预览',
                      tone: item.directlyPlayable ? 'accent' : 'neutral',
                      action: item.playablePath
                        ? { type: 'dispatch', handler: 'apply_media', payload: { mediaPath: item.playablePath, title: item.title } }
                        : undefined,
                    }))),
              ],
            },
          ],
        },
      };
    },

    async action(handler, payload = {}, ctx = {}) {
      if (handler === 'apply_preset') {
        const presetId = String(payload.presetId || 'aurora');
        const opacity = Number(ctx.state?.opacity);
        const blur = Number(ctx.state?.blur);
        const res = await tools.apply_wallpaper_skin(
          {
            preset: presetId,
            ...(Number.isFinite(opacity) && opacity >= 0.08 && opacity <= 1 ? { backgroundOpacity: opacity } : {}),
            ...(Number.isFinite(blur) && blur >= 0 && blur <= 48 ? { backgroundBlur: blur } : {}),
          },
          ctx,
        );
        return {
          state: { ...ctx.state, lastApplied: res.applied.backgroundMediaPath },
          toast: `已应用动态皮肤 (${presetId})`,
        };
      }

      if (handler === 'apply_media') {
        const mediaPath = String(payload.mediaPath || '').trim();
        if (!mediaPath) return { state: ctx.state, toast: '缺少壁纸文件路径' };
        const opacity = Number(ctx.state?.opacity);
        const blur = Number(ctx.state?.blur);
        await tools.apply_wallpaper_skin(
          {
            mediaPath,
            ...(Number.isFinite(opacity) && opacity >= 0.08 && opacity <= 1 ? { backgroundOpacity: opacity } : {}),
            ...(Number.isFinite(blur) && blur >= 0 && blur <= 48 ? { backgroundBlur: blur } : {}),
          },
          ctx,
        );
        return {
          state: { ...ctx.state, customMediaPath: mediaPath, lastApplied: mediaPath },
          toast: `已应用壁纸：${payload.title || path.basename(mediaPath)}`,
        };
      }

      if (handler === 'browse_local_file') {
        const picked = await pickLocalMediaFile();
        if (!picked) {
          return { state: ctx.state, toast: '未选择本地文件' };
        }
        const opacity = Number(ctx.state?.opacity);
        const blur = Number(ctx.state?.blur);
        await tools.apply_wallpaper_skin(
          {
            mediaPath: picked,
            ...(Number.isFinite(opacity) && opacity >= 0.08 && opacity <= 1 ? { backgroundOpacity: opacity } : {}),
            ...(Number.isFinite(blur) && blur >= 0 && blur <= 48 ? { backgroundBlur: blur } : {}),
          },
          ctx,
        );
        return {
          state: { ...ctx.state, customMediaPath: picked, lastApplied: picked },
          toast: `已选择并应用：${path.basename(picked)}`,
        };
      }

      if (handler === 'apply_custom_media') {
        const rawPath = payload?.field === 'customMediaPath'
          ? payload.value
          : (payload?.mediaPath ?? ctx.state?.customMediaPath ?? '');
        const mediaPath = String(rawPath).trim();
        if (!mediaPath) {
          return { state: ctx.state, toast: '请先输入或浏览本地壁纸文件路径' };
        }
        const opacity = Number(ctx.state?.opacity);
        const blur = Number(ctx.state?.blur);
        const res = await tools.apply_wallpaper_skin(
          {
            mediaPath,
            ...(Number.isFinite(opacity) && opacity >= 0.08 && opacity <= 1 ? { backgroundOpacity: opacity } : {}),
            ...(Number.isFinite(blur) && blur >= 0 && blur <= 48 ? { backgroundBlur: blur } : {}),
          },
          ctx,
        );
        return {
          state: { ...ctx.state, customMediaPath: res.applied.backgroundMediaPath, lastApplied: res.applied.backgroundMediaPath },
          toast: `已应用本地壁纸：${path.basename(res.applied.backgroundMediaPath)}`,
        };
      }

      if (handler === 'generate_custom_skin') {
        const primaryHex = String(ctx.state?.customPrimaryHex || '#38BDF8').trim();
        const secondaryHex = String(ctx.state?.customSecondaryHex || '#EC4899').trim();
        const opacity = Number(ctx.state?.opacity);
        const blur = Number(ctx.state?.blur);
        const res = await tools.apply_wallpaper_skin(
          {
            preset: 'aurora',
            filename: 'custom-skin.gif',
            primaryHex,
            secondaryHex,
            ...(Number.isFinite(opacity) && opacity >= 0.08 && opacity <= 1 ? { backgroundOpacity: opacity } : {}),
            ...(Number.isFinite(blur) && blur >= 0 && blur <= 48 ? { backgroundBlur: blur } : {}),
          },
          ctx,
        );
        return {
          state: { ...ctx.state, customMediaPath: res.applied.backgroundMediaPath, lastApplied: res.applied.backgroundMediaPath },
          toast: '已生成并应用自定义配色动态皮肤',
        };
      }

      if (handler === 'scan_workshop') {
        const customDir = payload?.field === 'workshopDir'
          ? payload.value
          : (ctx.state?.workshopDir || '');
        const result = await scanWorkshopDirectory(customDir, { onlyPlayable: true, limit: 20 });
        return {
          state: {
            ...ctx.state,
            workshopDir: String(customDir || result.workshopRoot || ''),
            workshopRoot: result.workshopRoot || '',
            workshopItems: result.items || [],
          },
          toast: result.found
            ? `扫描完成，发现 ${result.items.length} 个可用壁纸`
            : '未检测到本机 Steam Wallpaper Engine 创意工坊目录',
        };
      }

      if (handler === 'restore_default') {
        await tools.restore_default_skin();
        return {
          state: { ...ctx.state, lastApplied: '' },
          toast: '已恢复默认桌面背景',
        };
      }

      return { state: ctx.state };
    },
  },

  'quick-skin': {
    async render(ctx) {
      const prefs = await readDesktopPreferences(getDesktopPreferencesPath());
      const { activePath, fileName } = buildCurrentSkinSummary(prefs);
      return {
        badgeText: activePath ? 'ON' : '',
        state: ctx.state,
        view: {
          type: 'column',
          gap: 10,
          children: [
            {
              type: 'card',
              title: '当前动态皮肤',
              subtitle: fileName,
              children: [
                {
                  type: 'row',
                  gap: 8,
                  children: [
                    {
                      type: 'button',
                      label: '打开皮肤工作台',
                      variant: 'primary',
                      action: { type: 'open_slot', target: 'studio' },
                    },
                    {
                      type: 'button',
                      label: '选择本地文件',
                      variant: 'default',
                      action: { type: 'dispatch', handler: 'browse_local_file' },
                    },
                    {
                      type: 'button',
                      label: '还原默认',
                      variant: 'quiet',
                      action: { type: 'dispatch', handler: 'restore_default' },
                    },
                  ],
                },
              ],
            },
            ...SKIN_PRESETS.map((preset) => ({
              type: 'list_item',
              title: preset.name,
              subtitle: preset.description,
              meta: '切换',
              tone: 'accent',
              action: { type: 'dispatch', handler: 'apply_preset', payload: { presetId: preset.id } },
            })),
          ],
        },
      };
    },

    async action(handler, payload = {}, ctx = {}) {
      return slots.studio.action(handler, payload, ctx);
    },
  },

  'skin-status': {
    async render() {
      const prefs = await readDesktopPreferences(getDesktopPreferencesPath());
      const { activePath, fileName } = buildCurrentSkinSummary(prefs);
      return {
        badgeText: activePath ? '动态皮肤' : '默认',
        view: {
          type: 'column',
          gap: 8,
          children: [
            { type: 'text', text: `当前背景：${fileName}`, weight: 'semibold', size: 'sm' },
            {
              type: 'row',
              gap: 8,
              children: [
                {
                  type: 'button',
                  label: '打开动态皮肤工作台',
                  variant: 'primary',
                  action: { type: 'open_slot', target: 'studio' },
                },
                {
                  type: 'button',
                  label: '极光流动',
                  variant: 'quiet',
                  action: { type: 'dispatch', handler: 'apply_preset', payload: { presetId: 'aurora' } },
                },
              ],
            },
          ],
        },
      };
    },

    async action(handler, payload = {}, ctx = {}) {
      return slots.studio.action(handler, payload, ctx);
    },
  },
};
