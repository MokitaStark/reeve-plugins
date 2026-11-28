/**
 * Steam Wallpaper Engine 创意工坊与本地壁纸扫描模块
 */
import { readdir, readFile, stat } from 'node:fs/promises';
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

/**
 * 返回本机可能的 Steam Wallpaper Engine 创意工坊目录列表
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
 * 解析单个 Wallpaper Engine 创意工坊子目录中的 project.json
 */
export async function parseWorkshopItem(itemDir) {
  const projectJsonPath = path.join(itemDir, 'project.json');
  if (!(await existsFile(projectJsonPath))) {
    return null;
  }

  let meta;
  try {
    const raw = await readFile(projectJsonPath, 'utf8');
    meta = JSON.parse(raw);
  } catch {
    return null;
  }

  const folderId = path.basename(itemDir);
  const title = String(meta.title || folderId).trim() || folderId;
  const type = String(meta.type || 'unknown').toLowerCase();
  const fileRel = String(meta.file || '').trim();
  const previewRel = String(meta.preview || '').trim();
  const tags = Array.isArray(meta.tags) ? meta.tags.map((t) => String(t)) : [];

  const filePath = fileRel ? path.resolve(itemDir, fileRel) : '';
  const previewPath = previewRel ? path.resolve(itemDir, previewRel) : '';

  const fileExt = filePath ? path.extname(filePath).toLowerCase() : '';
  const previewExt = previewPath ? path.extname(previewPath).toLowerCase() : '';

  let playablePath = '';
  let mediaKind = 'unsupported';

  if (filePath && SUPPORTED_MEDIA_EXTENSIONS.has(fileExt) && (await existsFile(filePath))) {
    playablePath = filePath;
    mediaKind = ['.gif', '.apng'].includes(fileExt)
      ? 'animated'
      : ['.png', '.jpg', '.jpeg', '.webp'].includes(fileExt)
        ? 'image'
        : 'video';
  } else if (previewPath && SUPPORTED_MEDIA_EXTENSIONS.has(previewExt) && (await existsFile(previewPath))) {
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
 * 扫描 Wallpaper Engine 创意工坊目录
 */
export async function scanWorkshopDirectory(customDir = '', options = {}) {
  const limit = Math.max(1, Math.min(200, Number(options.limit) || 60));
  const query = String(options.query || '').trim().toLowerCase();
  const onlyPlayable = Boolean(options.onlyPlayable);

  const candidates = getCandidateWorkshopPaths(customDir);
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
      items: [],
    };
  }

  const entries = await readdir(activeRoot, { withFileTypes: true });
  const items = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const item = await parseWorkshopItem(path.join(activeRoot, entry.name));
    if (!item) continue;
    if (onlyPlayable && !item.playablePath) continue;
    if (query) {
      const hay = `${item.title} ${item.type} ${item.tags.join(' ')}`.toLowerCase();
      if (!hay.includes(query)) continue;
    }
    items.push(item);
    if (items.length >= limit) break;
  }

  return {
    found: true,
    searchedPaths: candidates,
    workshopRoot: activeRoot,
    totalMatched: items.length,
    items,
  };
}
