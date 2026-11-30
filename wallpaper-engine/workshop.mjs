/**
 * Steam Wallpaper Engine 创意工坊与本地壁纸扫描模块
 */
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const SUPPORTED_MEDIA_EXTENSIONS = new Set([
  '.mp4',
  '.mov',
  '.m4v',
  '.webm',
  '.avi',
  '.mkv',
  '.gif',
  '.apng',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
]);

function isSubPath(baseReal, targetReal) {
  const rel = path.relative(baseReal, targetReal);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function getSteamRootCandidates() {
  const home = os.homedir();
  const platform = os.platform();
  if (platform === 'darwin') {
    return [path.join(home, 'Library/Application Support/Steam')];
  }
  if (platform === 'win32') {
    return ['C:\\Program Files (x86)\\Steam', 'C:\\Program Files\\Steam'];
  }
  return [
    path.join(home, '.local/share/Steam'),
    path.join(home, '.steam/steam'),
  ];
}

/**
 * 解析 Steam libraryfolders.vdf 中登记的所有 Steam 库路径，自动发现副盘创意工坊目录。
 */
export function parseSteamLibraryFoldersVdf(rawContent) {
  const paths = [];
  const regex = /"path"\s+"([^"]+)"/gi;
  let match;
  while ((match = regex.exec(String(rawContent || ''))) !== null) {
    const unescaped = match[1].replace(/\\\\/g, '\\').trim();
    if (unescaped) paths.push(unescaped);
  }
  return [...new Set(paths)];
}

/**
 * 返回本机可能的 Steam Wallpaper Engine 创意工坊目录列表（同步基线）
 */
export function getCandidateWorkshopPaths(customDir = '') {
  const candidates = [];
  if (customDir && String(customDir).trim()) {
    candidates.push(path.resolve(String(customDir).trim()));
  }
  const home = os.homedir();
  const platform = os.platform();

  if (platform === 'darwin') {
    candidates.push(
      path.join(home, 'Library/Application Support/Steam/steamapps/workshop/content/431960'),
    );
  } else if (platform === 'win32') {
    candidates.push(
      'C:\\Program Files (x86)\\Steam\\steamapps\\workshop\\content\\431960',
      'C:\\Program Files\\Steam\\steamapps\\workshop\\content\\431960',
      'D:\\SteamLibrary\\steamapps\\workshop\\content\\431960',
      'E:\\SteamLibrary\\steamapps\\workshop\\content\\431960',
    );
  } else {
    candidates.push(
      path.join(home, '.local/share/Steam/steamapps/workshop/content/431960'),
      path.join(home, '.steam/steam/steamapps/workshop/content/431960'),
    );
  }
  return [...new Set(candidates)];
}

/**
 * 异步探测本机全部候选创意工坊目录（在默认路径基础上额外读取 Steam libraryfolders.vdf）。
 */
export async function discoverWorkshopPaths(customDir = '') {
  const candidates = getCandidateWorkshopPaths(customDir);
  for (const steamRoot of getSteamRootCandidates()) {
    const vdfPaths = [
      path.join(steamRoot, 'steamapps', 'libraryfolders.vdf'),
      path.join(steamRoot, 'config', 'libraryfolders.vdf'),
    ];
    for (const vdfPath of vdfPaths) {
      try {
        const raw = await readFile(vdfPath, 'utf8');
        for (const libRoot of parseSteamLibraryFoldersVdf(raw)) {
          candidates.push(path.join(libRoot, 'steamapps', 'workshop', 'content', '431960'));
        }
      } catch {
        // 未安装 Steam 或 VDF 不存在时静默跳过
      }
    }
  }
  return [...new Set(candidates)];
}

async function existsDir(dirPath) {
  try {
    const info = await stat(dirPath);
    return info.isDirectory();
  } catch {
    return false;
  }
}

async function existsFile(filePath) {
  try {
    const info = await stat(filePath);
    return info.isFile();
  } catch {
    return false;
  }
}

/**
 * 安全解析工坊子目录内的媒体文件，拦截 `../` 越界与指向目录外的符号链接，并要求文件非空。
 */
async function resolveSafeWorkshopAsset(itemDirReal, relPath) {
  const cleanRel = String(relPath || '').trim();
  if (!cleanRel || path.isAbsolute(cleanRel)) return '';
  const candidate = path.resolve(itemDirReal, cleanRel);
  if (!isSubPath(itemDirReal, candidate)) return '';
  try {
    const lst = await lstat(candidate);
    if (lst.isSymbolicLink()) return '';
    if (!lst.isFile() || lst.size <= 0) return '';
    const real = await realpath(candidate);
    if (!isSubPath(itemDirReal, real)) return '';
    return real;
  } catch {
    return '';
  }
}

/**
 * 解析单个 Wallpaper Engine 创意工坊子目录中的 project.json
 */
export async function parseWorkshopItem(itemDir) {
  let itemDirReal;
  try {
    itemDirReal = await realpath(itemDir);
  } catch {
    return null;
  }
  const projectJsonPath = path.join(itemDirReal, 'project.json');
  if (!(await existsFile(projectJsonPath))) {
    return null;
  }

  let meta;
  try {
    const raw = await readFile(projectJsonPath, 'utf8');
    meta = JSON.parse(raw);
    if (!meta || typeof meta !== 'object') return null;
  } catch {
    return null;
  }

  const folderId = path.basename(itemDir);
  const title = String(meta.title || folderId).trim() || folderId;
  const type = String(meta.type || 'unknown').toLowerCase();
  const fileRel = String(meta.file || '').trim();
  const previewRel = String(meta.preview || '').trim();
  const tags = Array.isArray(meta.tags) ? meta.tags.map((t) => String(t)) : [];

  const filePath = await resolveSafeWorkshopAsset(itemDirReal, fileRel);
  const previewPath = await resolveSafeWorkshopAsset(itemDirReal, previewRel);

  const fileExt = filePath ? path.extname(filePath).toLowerCase() : '';
  const previewExt = previewPath ? path.extname(previewPath).toLowerCase() : '';

  let playablePath = '';
  let mediaKind = 'unsupported';

  if (filePath && SUPPORTED_MEDIA_EXTENSIONS.has(fileExt)) {
    playablePath = filePath;
    mediaKind = ['.gif', '.apng'].includes(fileExt)
      ? 'animated'
      : ['.png', '.jpg', '.jpeg', '.webp'].includes(fileExt)
        ? 'image'
        : 'video';
  } else if (previewPath && SUPPORTED_MEDIA_EXTENSIONS.has(previewExt)) {
    // 对于 scene / web 类型壁纸，可降级使用其动态 preview.gif / preview.jpg
    playablePath = previewPath;
    mediaKind = ['.gif', '.apng'].includes(previewExt) ? 'preview-animated' : 'preview-image';
  }

  return {
    id: folderId,
    title,
    type,
    tags,
    directory: itemDir,
    file: fileRel,
    preview: previewRel,
    playablePath,
    mediaKind,
    directlyPlayable: mediaKind === 'video' || mediaKind === 'animated' || mediaKind === 'image',
  };
}

/**
 * 从用户输入中解析 Steam 创意工坊 ID。
 * 支持纯数字 ID、完整链接、以及带 ?id= 的分享链接。
 */
export function parseWorkshopId(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  // 形如 .../sharedfiles/filedetails/?id=123456789
  const urlMatch = raw.match(/[?&]id=(\d+)/i);
  if (urlMatch) return urlMatch[1];
  // 形如 .../sharedfiles/filedetails/123456789
  const pathMatch = raw.match(/filedetails\/(\d+)/i);
  if (pathMatch) return pathMatch[1];
  // 纯数字
  if (/^\d{3,}$/.test(raw)) return raw;
  return '';
}

/**
 * 构造 Steam 订阅/查看链接。
 */
export function buildWorkshopUrl(id) {
  const wid = parseWorkshopId(id);
  if (!wid) return '';
  return `https://steamcommunity.com/sharedfiles/filedetails/?id=${wid}`;
}

/**
 * 在本机工坊目录中定位某个工坊 ID 的已下载目录。
 * 返回 { found, itemDir, candidates }，未下载时 found=false。
 */
export async function locateWorkshopItem(id, customDir = '') {
  const wid = parseWorkshopId(id);
  const candidates = await discoverWorkshopPaths(customDir);
  if (!wid) {
    return { found: false, id: '', itemDir: '', candidates };
  }
  for (const root of candidates) {
    const itemDir = path.join(root, wid);
    if (await existsDir(itemDir)) {
      return { found: true, id: wid, itemDir, candidates };
    }
  }
  return { found: false, id: wid, itemDir: '', candidates };
}

/**
 * 唤起 Steam 客户端打开工坊页面，让用户点击“订阅”。
 * 订阅后 Steam 会自动下载到 431960 目录。
 */
export async function openWorkshopInSteam(id) {
  const url = buildWorkshopUrl(id);
  if (!url) {
    throw new Error('无效的创意工坊 ID 或链接');
  }
  const steamUrl = `steam://url/CommunityFilePage/${parseWorkshopId(id)}`;
  const platform = os.platform();
  // 优先用 steam:// 协议直接唤起客户端；失败则退回系统默认浏览器。
  const attempts = platform === 'darwin'
    ? [['open', [steamUrl]], ['open', [url]]]
    : platform === 'win32'
      ? [['cmd', ['/c', 'start', '', steamUrl]], ['cmd', ['/c', 'start', '', url]]]
      : [['xdg-open', [steamUrl]], ['xdg-open', [url]]];

  let lastError = '';
  for (const [cmd, args] of attempts) {
    try {
      const { execFile, spawn } = await import('node:child_process');
      // macOS 的 open 与 Windows 的 cmd /c start 会快速退出并通过退出码反映协议是否注册；
      // 若仅监听 spawn 事件，未安装 Steam 时仍会误判成功而无法回退到浏览器链接。
      const ok = await new Promise((resolve) => {
        if (platform === 'darwin' || platform === 'win32') {
          execFile(cmd, args, { timeout: 5000 }, (err) => {
            if (err) {
              lastError = err.message || String(err);
              resolve(false);
              return;
            }
            resolve(true);
          });
          return;
        }
        const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
        let settled = false;
        const finish = (val) => {
          if (settled) return;
          settled = true;
          resolve(val);
        };
        const timer = setTimeout(() => {
          child.unref();
          finish(true);
        }, 1200);
        child.on('error', (err) => {
          clearTimeout(timer);
          lastError = err?.message || String(err);
          finish(false);
        });
        child.on('exit', (code) => {
          clearTimeout(timer);
          finish(code === 0);
        });
      });
      if (ok) {
        return { opened: true, url, steamUrl, transport: cmd };
      }
    } catch (err) {
      lastError = err?.message || String(err);
    }
  }
  throw new Error(`无法唤起 Steam 或浏览器：${lastError || '未知错误'}`);
}

/**
 * 等待工坊项目下载完成。
 * Steam 订阅后由客户端异步下载，这里轮询目录、project.json 以及视频/媒体文件大小稳定后再返回，
 * 避免 project.json 先落盘而视频主体仍在写入时误判就绪。
 */
export async function waitForWorkshopDownload(id, options = {}) {
  const timeoutMs = Math.max(1000, Math.min(600000, Number(options.timeoutMs) || 120000));
  const intervalMs = Math.max(200, Math.min(5000, Number(options.intervalMs) || 1000));
  const customDir = options.customDir || '';
  const deadline = Date.now() + timeoutMs;
  let lastSeenPath = '';
  let lastSeenSize = -1;

  while (Date.now() < deadline) {
    const located = await locateWorkshopItem(id, customDir);
    if (located.found) {
      const item = await parseWorkshopItem(located.itemDir);
      if (item) {
        const expectsDirectMedia = Boolean(item.file) && SUPPORTED_MEDIA_EXTENSIONS.has(path.extname(item.file).toLowerCase());
        // 若 project.json 声明了视频/动图主文件但主文件尚未下载落盘，继续等待
        if (expectsDirectMedia && !item.directlyPlayable) {
          lastSeenPath = '';
          lastSeenSize = -1;
        } else if (item.playablePath) {
          try {
            const st = await stat(item.playablePath);
            if (st.isFile() && st.size > 0) {
              if (lastSeenPath === item.playablePath && lastSeenSize === st.size) {
                return { ...located, item, timedOut: false };
              }
              lastSeenPath = item.playablePath;
              lastSeenSize = st.size;
            }
          } catch {
            lastSeenPath = '';
            lastSeenSize = -1;
          }
        } else {
          return { ...located, item, timedOut: false };
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  const located = await locateWorkshopItem(id, customDir);
  const finalItem = located.found ? await parseWorkshopItem(located.itemDir) : null;
  return { ...located, item: finalItem, timedOut: true };
}

/**
 * 扫描 Wallpaper Engine 创意工坊目录
 */
export async function scanWorkshopDirectory(customDir = '', options = {}) {
  const limit = Math.max(1, Math.min(200, Number(options.limit) || 60));
  const query = String(options.query || '').trim().toLowerCase();
  const onlyPlayable = Boolean(options.onlyPlayable);

  const candidates = await discoverWorkshopPaths(customDir);
  let activeRoot = '';
  for (const dir of candidates) {
    if (await existsDir(dir)) {
      activeRoot = dir;
      break;
    }
  }

  if (!activeRoot) {
    return {
      found: false,
      searchedPaths: candidates,
      workshopRoot: '',
      totalMatched: 0,
      items: [],
    };
  }

  const entries = await readdir(activeRoot, { withFileTypes: true });
  const matched = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const item = await parseWorkshopItem(path.join(activeRoot, entry.name));
    if (!item) continue;
    if (onlyPlayable && !item.playablePath) continue;
    if (query) {
      const hay = `${item.title} ${item.type} ${item.tags.join(' ')}`.toLowerCase();
      if (!hay.includes(query)) continue;
    }
    matched.push(item);
  }

  // 直接可播放（视频/动图/原图）优先展示，其次是 preview 降级项
  matched.sort((a, b) => {
    if (a.directlyPlayable !== b.directlyPlayable) return a.directlyPlayable ? -1 : 1;
    return a.title.localeCompare(b.title);
  });

  const items = matched.slice(0, limit);
  return {
    found: true,
    searchedPaths: candidates,
    workshopRoot: activeRoot,
    totalMatched: matched.length,
    items,
  };
}
