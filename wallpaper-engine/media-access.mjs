import { execFile } from 'node:child_process';
import { lstat, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { SUPPORTED_MEDIA_EXTENSIONS } from './workshop.mjs';

const execFileAsync = promisify(execFile);

export const MAX_ANIMATED_MEDIA_BYTES = 64 * 1024 * 1024;
export const MAX_IMAGE_MEDIA_BYTES = 24 * 1024 * 1024;

const PICKER_DENIED_OR_HEADLESS_RE =
  /(cannot open display|no display|gtk-warning|no user interaction allowed|-1713|-1743|-600|-10810|operation not permitted|not authorized|permission denied|userinteractive|eacces|eperm)/i;

function isTruthyEnvFlag(val) {
  return ['1', 'true', 'yes', 'on'].includes(String(val ?? '').trim().toLowerCase());
}

/**
 * 判断当前是否运行在无头 / 远程服务环境（无法弹出系统原生 GUI 文件选择器）。
 */
export function isHeadlessGuiEnvironment(platform = os.platform(), env = process.env) {
  const safeEnv = env && typeof env === 'object' ? env : {};
  if (isTruthyEnvFlag(safeEnv.REEVE_STATION) || isTruthyEnvFlag(safeEnv.REEVE_HEADLESS)) {
    return {
      headless: true,
      reason: '检测到 Reeve Station / 无头运行模式（REEVE_STATION 或 REEVE_HEADLESS）',
    };
  }

  const hasSshSession = Boolean(String(safeEnv.SSH_CONNECTION || safeEnv.SSH_TTY || '').trim());
  if (platform === 'win32') {
    const sessionName = String(safeEnv.SESSIONNAME || '').trim().toLowerCase();
    if (sessionName === 'services') {
      return {
        headless: true,
        reason: '当前运行在 Windows 非交互式服务会话（SESSIONNAME=Services）',
      };
    }
    if (hasSshSession) {
      return {
        headless: true,
        reason: '当前运行在 Windows 远程 SSH 无桌面会话',
      };
    }
    return { headless: false, reason: '' };
  }

  if (platform === 'darwin') {
    if (hasSshSession) {
      return {
        headless: true,
        reason: '当前运行在 macOS 远程 SSH 会话，缺少交互式图形桌面权限',
      };
    }
    return { headless: false, reason: '' };
  }

  const hasDisplay = Boolean(String(safeEnv.DISPLAY || '').trim() || String(safeEnv.WAYLAND_DISPLAY || '').trim());
  if (!hasDisplay) {
    return {
      headless: true,
      reason: '当前 Linux/Unix 环境未设置 DISPLAY 或 WAYLAND_DISPLAY 图形会话变量',
    };
  }
  return { headless: false, reason: '' };
}

/**
 * 呼出系统原生文件选择器，让用户选择本地视频/GIF/图片壁纸文件。
 * 在无头环境（Linux 无 DISPLAY/WAYLAND_DISPLAY、Reeve Station、远程 SSH 或服务会话）与沙箱拒绝时快速给出清晰可读指引。
 */
export async function pickLocalMediaFile(options = {}) {
  const platform = options.platform || os.platform();
  const env = options.env || process.env;
  const execFn = typeof options.execFileFn === 'function' ? options.execFileFn : execFileAsync;
  const timeout = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Number(options.timeoutMs)
    : 60000;
  const wallDirLabel = String(options.wallpaperDir || '').trim() || '$REEVE_HOME/wallpapers';

  const headlessCheck = isHeadlessGuiEnvironment(platform, env);
  if (headlessCheck.headless) {
    throw new Error(
      `无法在当前无头/远程环境中打开系统文件选择器（${headlessCheck.reason}）。请直接填写项目工作区内的相对路径，或将壁纸文件放入 ${wallDirLabel} 目录后填写路径，也可直接使用内置动态皮肤预设。`,
    );
  }

  let pickerTool = 'zenity';
  try {
    if (platform === 'darwin') {
      pickerTool = 'osascript';
      const { stdout } = await execFn(
        'osascript',
        ['-e', 'POSIX path of (choose file with prompt "选择动态壁纸（MP4/MOV/WebM/GIF/PNG/JPG）" of type {"public.movie","public.image","com.compuserve.gif"})'],
        { timeout },
      );
      return String(stdout || '').trim();
    }
    if (platform === 'win32') {
      pickerTool = 'powershell';
      const psScript = [
        'Add-Type -AssemblyName System.Windows.Forms;',
        '$d = New-Object System.Windows.Forms.OpenFileDialog;',
        '$d.Filter = "Wallpaper Media|*.mp4;*.mov;*.m4v;*.webm;*.avi;*.mkv;*.gif;*.apng;*.png;*.jpg;*.jpeg;*.webp";',
        'if ($d.ShowDialog() -eq "OK") { Write-Output $d.FileName }',
      ].join(' ');
      const { stdout } = await execFn('powershell', ['-NoProfile', '-Command', psScript], { timeout });
      return String(stdout || '').trim();
    }
    pickerTool = 'zenity';
    const { stdout } = await execFn(
      'zenity',
      ['--file-selection', '--title=选择动态壁纸文件'],
      { timeout },
    );
    return String(stdout || '').trim();
  } catch (err) {
    const msg = String(err?.message || '').trim();
    const stderr = String(err?.stderr || '').trim();
    const combined = `${msg}\n${stderr}`;

    if (err?.killed || err?.code === 'ETIMEDOUT' || err?.signal === 'SIGTERM') {
      throw new Error(
        `系统文件选择器（${pickerTool}）响应超时或当前环境无法显示交互窗口。请直接填写项目工作区内的壁纸路径（或将文件放入 ${wallDirLabel}），也可改用内置动态皮肤预设。`,
      );
    }
    if (err?.code === 'ENOENT') {
      throw new Error(
        `未检测到系统文件选择器命令 ${pickerTool}。请安装对应组件或直接填写项目工作区 / ${wallDirLabel} 内的本地壁纸路径。`,
      );
    }
    if (err?.code === 'EACCES' || err?.code === 'EPERM' || PICKER_DENIED_OR_HEADLESS_RE.test(combined)) {
      throw new Error(
        `系统文件选择器（${pickerTool}）被插件安全沙箱或无桌面交互权限拦截。请将壁纸文件放入当前项目工作区或 ${wallDirLabel} 目录后直接输入路径，或在 Reeve 桌面端「设置 → 外观」中选择本地壁纸。`,
      );
    }
    if (platform === 'darwin' && (combined.includes('User canceled') || combined.includes('-128'))) {
      return '';
    }
    if (platform !== 'darwin' && err?.code === 1 && !stderr) {
      return '';
    }
    const detail = stderr || msg || '请直接在输入框填写本地文件路径';
    throw new Error(`无法打开系统文件选择器（${pickerTool}）：${detail}`);
  }
}

export function resolveInsideWorkspace(rootPath, subPath = '.') {
  const base = path.resolve(rootPath || '.');
  const resolved = path.resolve(base, subPath || '.');
  const rel = path.relative(base, resolved);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error('不允许访问项目工作区之外的路径');
  }
  return { base, resolved, relative: rel || '.' };
}

function isSubPath(baseReal, targetReal) {
  const rel = path.relative(baseReal, targetReal);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export function isSandboxAccessError(err) {
  return err?.code === 'EACCES' || err?.code === 'EPERM';
}

function isPathInsideDir(dirPath, targetPath) {
  if (!dirPath) return false;
  const base = path.resolve(dirPath);
  const target = path.resolve(targetPath);
  return isSubPath(base, target);
}

export function buildMediaAccessError(err, rawPath, { isOutsideAllowedDirs = false, wallpaperDir = '' } = {}) {
  const wallLabel = String(wallpaperDir || '').trim() || '$REEVE_HOME/wallpapers';
  if (isSandboxAccessError(err)) {
    const scopeHint = isOutsideAllowedDirs ? '该绝对路径位于当前项目工作区之外，' : '';
    return new Error(
      `无法读取壁纸文件（${rawPath}）：${scopeHint}访问被插件安全沙箱或系统权限拒绝（${err.code}）。请将该壁纸文件复制到当前项目工作区或壁纸目录（${wallLabel}）后重试，或在 Reeve 桌面端「设置 → 外观」中直接选择本地壁纸。`,
    );
  }
  if (err?.code === 'ENOENT' && isOutsideAllowedDirs) {
    return new Error(
      `未找到目标壁纸文件（${rawPath}）：文件不存在，或该路径位于当前项目工作区之外被插件安全沙箱隔离不可见。请确认路径无误，或将壁纸文件复制到当前项目工作区或壁纸目录（${wallLabel}）后重试。`,
    );
  }
  return new Error(`未找到目标壁纸文件：${rawPath}`);
}

export async function resolveSafeMediaSource(rawPath, rootPath, wallpaperDir = '') {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed) {
    throw new Error('mediaPath 不能为空');
  }
  const isAbs = path.isAbsolute(trimmed);
  let resolved;
  let restrictBaseReal = '';
  if (isAbs) {
    resolved = path.resolve(trimmed);
  } else {
    const inside = resolveInsideWorkspace(rootPath, trimmed);
    resolved = inside.resolved;
    restrictBaseReal = await realpath(inside.base);
  }

  const isOutsideAllowedDirs =
    isAbs &&
    !isPathInsideDir(rootPath, resolved) &&
    !isPathInsideDir(wallpaperDir, resolved);

  const ext = path.extname(resolved).toLowerCase();
  if (!SUPPORTED_MEDIA_EXTENSIONS.has(ext)) {
    throw new Error(`不支持的壁纸格式 ${ext || '(无扩展名)'}，支持 mp4/mov/m4v/webm/avi/mkv/gif/apng/png/jpg/webp`);
  }

  let lst;
  try {
    lst = await lstat(resolved);
  } catch (err) {
    throw buildMediaAccessError(err, trimmed, { isOutsideAllowedDirs, wallpaperDir });
  }
  if (restrictBaseReal && lst.isSymbolicLink()) {
    throw new Error('不允许通过工作区内符号链接读取外部壁纸文件');
  }

  let realTarget;
  let info;
  try {
    realTarget = await realpath(resolved);
    if (restrictBaseReal && !isSubPath(restrictBaseReal, realTarget)) {
      throw new Error('不允许访问项目工作区之外的路径');
    }
    info = await stat(realTarget);
  } catch (err) {
    if (isSandboxAccessError(err)) {
      throw buildMediaAccessError(err, trimmed, { isOutsideAllowedDirs, wallpaperDir });
    }
    throw err;
  }

  if (!info.isFile()) {
    throw new Error('目标壁纸路径不是有效文件');
  }
  if (info.size <= 0) {
    throw new Error('目标壁纸文件为空，无法应用');
  }
  if (['.gif', '.apng'].includes(ext) && info.size > MAX_ANIMATED_MEDIA_BYTES) {
    throw new Error('动态图片不能超过 64 MB（与桌面端解码上限一致）');
  }
  if (['.png', '.jpg', '.jpeg', '.webp'].includes(ext) && info.size > MAX_IMAGE_MEDIA_BYTES) {
    throw new Error('静态背景图片不能超过 24 MB（与桌面端解码上限一致）');
  }
  return { resolved: realTarget, ext, size: info.size };
}
