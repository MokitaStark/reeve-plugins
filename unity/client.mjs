import { execFile } from 'node:child_process';
import { constants as fsConstants, existsSync, lstatSync, realpathSync } from 'node:fs';
import { access, mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const UNITY_SKIP_DIRS = new Set([
  '.git',
  '.vs',
  '.idea',
  '.vscode',
  '.reeve',
  'Library',
  'Temp',
  'Obj',
  'Logs',
  'UserSettings',
  'Build',
  'Builds',
  'node_modules',
]);

const UNITY_CLASS_NAMES = {
  1: 'GameObject',
  4: 'Transform',
  20: 'Camera',
  23: 'MeshRenderer',
  33: 'MeshFilter',
  54: 'Rigidbody',
  64: 'MeshCollider',
  65: 'BoxCollider',
  81: 'AudioListener',
  82: 'AudioSource',
  95: 'Animator',
  108: 'Light',
  114: 'MonoBehaviour',
  135: 'SphereCollider',
  136: 'CapsuleCollider',
  198: 'ParticleSystem',
  212: 'SpriteRenderer',
  222: 'CanvasRenderer',
  223: 'Canvas',
  224: 'RectTransform',
};

const SECRET_PATTERNS = [
  /(\b(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /(\b(?:password|passwd|secret|token|api[_-]?key|unity_serial|license)\s*[=:]\s*)([^\s"',;]+)/gi,
];

/** 脱敏日志与输出中的凭据片段，防止密钥泄露。 */
export function redactSecretText(text) {
  let out = String(text || '');
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, '$1***');
  }
  return out;
}

function pathExistsOrSymlink(targetPath) {
  try {
    lstatSync(targetPath);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
}

function assertNotDanglingOrOutsideSymlink(targetPath, base) {
  let st = null;
  try {
    st = lstatSync(targetPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    let realTarget;
    try {
      realTarget = realpathSync(targetPath);
    } catch {
      throw new Error('不允许通过悬空或越界符号链接访问项目工作区之外的路径');
    }
    const relTarget = path.relative(base, realTarget);
    if (relTarget.startsWith('..') || path.isAbsolute(relTarget)) {
      throw new Error('不允许通过符号链接访问项目工作区之外的路径');
    }
  }
}

function resolveNearestRealpath(targetPath, base) {
  let cursor = path.resolve(targetPath);
  const tail = [];
  while (!pathExistsOrSymlink(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(path.basename(cursor));
    cursor = parent;
  }
  if (pathExistsOrSymlink(cursor)) {
    assertNotDanglingOrOutsideSymlink(cursor, base);
  }
  const realBase = existsSync(cursor) ? realpathSync(cursor) : cursor;
  return tail.length ? path.join(realBase, ...tail) : realBase;
}

/** 校验并解析项目工作区内的安全路径，拦截目录穿越、越界及悬空符号链接。 */
export function resolveInsideWorkspace(rootPath, subPath = '.') {
  const rawBase = path.resolve(rootPath || '.');
  const base = existsSync(rawBase) ? realpathSync(rawBase) : rawBase;
  const raw = String(subPath || '.').trim() || '.';
  if (raw.includes('\0')) {
    throw new Error('路径禁止包含空字节');
  }
  const candidate = path.resolve(base, raw);
  const relCand = path.relative(base, candidate);
  if (relCand.startsWith('..') || path.isAbsolute(relCand)) {
    throw new Error('不允许访问项目工作区之外的路径');
  }
  const resolved = resolveNearestRealpath(candidate, base);
  assertNotDanglingOrOutsideSymlink(candidate, base);
  const rel = path.relative(base, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('不允许访问项目工作区之外的路径');
  }
  return {
    base,
    resolved,
    relative: rel ? rel.split(path.sep).join('/') : '.',
  };
}

async function pathExists(targetPath) {
  try {
    await access(targetPath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function isExecutableFile(targetPath) {
  try {
    const info = await stat(targetPath);
    if (!info.isFile()) return false;
    if (process.platform !== 'win32') {
      await access(targetPath, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/** 判断候选路径（含符号链接解引用）是否位于项目工作区内。 */
export async function isPathInsideRoot(candidatePath, projectRoot) {
  if (!projectRoot || !candidatePath) return false;
  const resolvedRoot = path.resolve(projectRoot);
  const resolvedCandidate = path.resolve(candidatePath);
  const realRoot = await realpath(resolvedRoot).catch(() => resolvedRoot);
  const realCandidate = await realpath(resolvedCandidate).catch(() => resolvedCandidate);
  const relResolved = path.relative(resolvedRoot, resolvedCandidate);
  if (!relResolved.startsWith('..') && !path.isAbsolute(relResolved)) {
    return true;
  }
  const relReal = path.relative(realRoot, realCandidate);
  return !relReal.startsWith('..') && !path.isAbsolute(relReal);
}

/** 校验可执行文件名是否为受允许的 Unity Editor 名称。 */
export function isAllowedUnityBinaryName(filePath) {
  return /^unity(\.exe)?$/i.test(path.basename(String(filePath || '').trim()));
}

/** 读取项目 `.reeve/unity.json` 持久化配置（忽略仓库中不可信的 editorPath）。 */
export async function loadProjectUnityConfig(projectRoot) {
  if (!projectRoot) return {};
  try {
    const cfgPath = resolveInsideWorkspace(projectRoot, '.reeve/unity.json').resolved;
    const raw = await readFile(cfgPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    return {
      projectSubDir: typeof parsed.projectSubDir === 'string' ? parsed.projectSubDir : '',
    };
  } catch {
    return {};
  }
}

/** 保存项目 `.reeve/unity.json` 配置（仅持久化工程子目录，禁止写入可执行路径）。 */
export async function saveProjectUnityConfig(projectRoot, config) {
  if (!projectRoot) {
    throw new Error('缺少项目工作区路径');
  }
  const { base, resolved: reeveDir } = resolveInsideWorkspace(projectRoot, '.reeve');
  await mkdir(reeveDir, { recursive: true });
  const realDir = await realpath(reeveDir);
  const relDir = path.relative(base, realDir);
  if (relDir.startsWith('..') || path.isAbsolute(relDir)) {
    throw new Error('目标目录符号链接越界，拒绝保存 Unity 配置');
  }
  const cfgPath = resolveInsideWorkspace(projectRoot, '.reeve/unity.json').resolved;
  assertNotDanglingOrOutsideSymlink(cfgPath, base);
  const safeCfg = {
    projectSubDir: typeof config?.projectSubDir === 'string' ? config.projectSubDir : '',
  };
  await writeFile(cfgPath, JSON.stringify(safeCfg, null, 2) + '\n', 'utf8');
  return '.reeve/unity.json';
}

/** 在工作区根目录或一级子目录定位 Unity 工程根目录。 */
export async function locateUnityProjectRoot(projectRoot, subDir = '') {
  if (!projectRoot) {
    throw new Error('当前项目未配置工作区根目录');
  }
  const candidates = [];
  if (subDir) {
    candidates.push(resolveInsideWorkspace(projectRoot, subDir));
  } else {
    candidates.push(resolveInsideWorkspace(projectRoot, '.'));
    const entries = await readdir(path.resolve(projectRoot), { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || UNITY_SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) {
        continue;
      }
      candidates.push(resolveInsideWorkspace(projectRoot, entry.name));
    }
  }

  for (const candidate of candidates) {
    const versionFile = path.join(candidate.resolved, 'ProjectSettings', 'ProjectVersion.txt');
    const manifestFile = path.join(candidate.resolved, 'Packages', 'manifest.json');
    const assetsDir = path.join(candidate.resolved, 'Assets');
    if ((await pathExists(versionFile)) || ((await pathExists(manifestFile)) && (await pathExists(assetsDir)))) {
      return candidate;
    }
  }
  return null;
}

/** 解析 `ProjectSettings/ProjectVersion.txt`。 */
export function parseProjectVersionText(raw) {
  const result = {
    editorVersion: '',
    editorVersionWithRevision: '',
  };
  for (const line of String(raw || '').split(/\r?\n/)) {
    const m1 = line.match(/^\s*m_EditorVersion\s*:\s*(.+)$/);
    if (m1) result.editorVersion = m1[1].trim();
    const m2 = line.match(/^\s*m_EditorVersionWithRevision\s*:\s*(.+)$/);
    if (m2) result.editorVersionWithRevision = m2[1].trim();
  }
  return result;
}

/** 解析 `ProjectSettings/ProjectSettings.asset` 关键工程属性。 */
export function parseProjectSettingsAsset(raw) {
  const text = String(raw || '');
  const pick = (key) => {
    const escapedKey = String(key).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = text.match(new RegExp(`^\\s*${escapedKey}\\s*:\\s*(.+)$`, 'm'));
    return m ? m[1].trim().replace(/^['"]|['"]$/g, '') : '';
  };
  return {
    productName: pick('productName'),
    companyName: pick('companyName'),
    bundleVersion: pick('bundleVersion'),
    activeInputHandler: pick('activeInputHandler'),
    colorSpace: pick('m_ActiveColorSpace'),
  };
}

/** 解析 `ProjectSettings/EditorBuildSettings.asset` 中的场景列表。 */
export function parseEditorBuildSettings(raw) {
  const scenes = [];
  const lines = String(raw || '').split(/\r?\n/);
  let current = null;
  for (const line of lines) {
    const enabledMatch = line.match(/^\s*-\s*enabled\s*:\s*(\d+)/);
    if (enabledMatch) {
      if (current) scenes.push(current);
      current = { enabled: enabledMatch[1] === '1', path: '', guid: '' };
      continue;
    }
    if (!current) continue;
    const pathMatch = line.match(/^\s*path\s*:\s*(.+)$/);
    if (pathMatch) current.path = pathMatch[1].trim();
    const guidMatch = line.match(/^\s*guid\s*:\s*([0-9a-fA-F]+)/);
    if (guidMatch) current.guid = guidMatch[1].trim();
  }
  if (current) scenes.push(current);
  return scenes.filter((s) => s.path || s.guid);
}

/** 分析 `Packages/manifest.json`，识别渲染管线与常用核心包。 */
export function analyzeUnityPackages(manifestJson) {
  const deps = manifestJson?.dependencies && typeof manifestJson.dependencies === 'object'
    ? manifestJson.dependencies
    : {};
  let renderPipeline = 'Built-in';
  if (deps['com.unity.render-pipelines.universal']) {
    renderPipeline = `URP (${deps['com.unity.render-pipelines.universal']})`;
  } else if (deps['com.unity.render-pipelines.high-definition']) {
    renderPipeline = `HDRP (${deps['com.unity.render-pipelines.high-definition']})`;
  }
  return {
    dependencyCount: Object.keys(deps).length,
    renderPipeline,
    hasTestFramework: Boolean(deps['com.unity.test-framework']),
    hasInputSystem: Boolean(deps['com.unity.inputsystem']),
    hasAddressables: Boolean(deps['com.unity.addressables']),
    hasNetcode: Boolean(deps['com.unity.netcode.gameobjects']),
    hasTextMeshPro: Boolean(deps['com.unity.textmeshpro'] || deps['com.unity.ugui']),
    dependencies: deps,
  };
}

/** 规范化用户输入的 Unity Editor 路径（兼容 macOS `.app` 包）。 */
export async function normalizeUnityEditorPath(rawPath) {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed) return '';
  if (trimmed.endsWith('.app')) {
    const inner = path.join(trimmed, 'Contents', 'MacOS', 'Unity');
    if (await isExecutableFile(inner)) return inner;
  }
  return trimmed;
}

function unityHubConfigDir() {
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'UnityHub');
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'UnityHub');
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'UnityHub');
}

function editorBinaryFromVersionDir(versionDir) {
  if (process.platform === 'darwin') {
    return path.join(versionDir, 'Unity.app', 'Contents', 'MacOS', 'Unity');
  }
  if (process.platform === 'win32') {
    return path.join(versionDir, 'Editor', 'Unity.exe');
  }
  return path.join(versionDir, 'Editor', 'Unity');
}

/** 跨平台探测本机 Unity Editor 安装路径（仅探测受信任环境变量、Unity Hub 与系统目录）。 */
export async function discoverUnityEditors(_unusedOverridePath = '', options = {}) {
  const candidates = [];
  const addCandidate = (binPath, versionHint, source) => {
    if (binPath) candidates.push({ path: binPath, versionHint: versionHint || '', source });
  };
  const scanHubDir = async (hubDir, source) => {
    if (!(await pathExists(hubDir))) return;
    const dirs = await readdir(hubDir, { withFileTypes: true }).catch(() => []);
    for (const d of dirs) {
      if (d.isDirectory()) {
        addCandidate(editorBinaryFromVersionDir(path.join(hubDir, d.name)), d.name, source);
      }
    }
  };

  if (process.env.UNITY_EDITOR_PATH) {
    addCandidate(await normalizeUnityEditorPath(process.env.UNITY_EDITOR_PATH), '', 'env:UNITY_EDITOR_PATH');
  }
  if (process.env.UNITY_HUB_EDITORS_PATH) {
    await scanHubDir(process.env.UNITY_HUB_EDITORS_PATH, 'env:UNITY_HUB_EDITORS_PATH');
  }

  const hubCfgDir = options.hubConfigDir || unityHubConfigDir();
  const secondaryJsonPath = path.join(hubCfgDir, 'secondaryInstallPath.json');
  if (await pathExists(secondaryJsonPath)) {
    try {
      const parsed = JSON.parse(await readFile(secondaryJsonPath, 'utf8'));
      const customHubs = Array.isArray(parsed) ? parsed : typeof parsed === 'string' ? [parsed] : [];
      for (const h of customHubs) {
        if (typeof h === 'string' && h.trim()) {
          await scanHubDir(h.trim(), 'unity-hub:secondary');
        }
      }
    } catch {
      // 忽略无效的 secondaryInstallPath.json
    }
  }

  if (process.platform === 'darwin') {
    await scanHubDir('/Applications/Unity/Hub/Editor', 'unity-hub');
    addCandidate('/Applications/Unity/Unity.app/Contents/MacOS/Unity', '', 'standard-app');
  } else if (process.platform === 'win32') {
    await scanHubDir('C:\\Program Files\\Unity\\Hub\\Editor', 'unity-hub');
    await scanHubDir(path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Unity', 'Hub', 'Editor'), 'unity-hub');
    addCandidate('C:\\Program Files\\Unity\\Editor\\Unity.exe', '', 'standard-install');
  } else {
    await scanHubDir(path.join(os.homedir(), 'Unity', 'Hub', 'Editor'), 'unity-hub');
    await scanHubDir('/opt/unity/Editor', 'unity-hub');
  }

  const seen = new Set();
  const discovered = [];
  const projectRoot = options.projectRoot || '';
  for (const c of candidates) {
    const resolved = path.resolve(c.path);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    if (!isAllowedUnityBinaryName(resolved)) continue;
    if (await isPathInsideRoot(resolved, projectRoot)) continue;
    if (await isExecutableFile(resolved)) {
      const versionMatch = resolved.match(/(\d{4}\.\d+\.\d+[a-z]\d+|\d+\.\d+\.\d+[a-z]\d+)/i);
      discovered.push({
        path: resolved,
        version: c.versionHint || (versionMatch ? versionMatch[1] : ''),
        source: c.source,
      });
    }
  }
  return discovered;
}

/** 扫描 Unity 工程内的脚本、场景、预制体、Shader 与 .asmdef 程序集（跳过 Library 等缓存目录）。 */
export async function scanUnityAssets(unityRoot, options = {}) {
  const kind = options.kind || 'all';
  const limit = Math.min(Math.max(Number(options.limit) || 100, 1), 500);
  const startTarget = options.pathPrefix
    ? resolveInsideWorkspace(unityRoot, options.pathPrefix).resolved
    : unityRoot;

  const result = {
    scripts: [],
    scenes: [],
    prefabs: [],
    asmdef: [],
    shaders: [],
    counts: { scripts: 0, scenes: 0, prefabs: 0, asmdef: 0, shaders: 0 },
    truncated: false,
  };

  const want = (bucket) => kind === 'all' || kind === bucket;
  const queue = [startTarget];
  let visitedDirs = 0;

  while (queue.length > 0 && visitedDirs < 2000) {
    const dirPath = queue.shift();
    visitedDirs++;
    const entries = await readdir(dirPath, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (UNITY_SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        queue.push(path.join(dirPath, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      const fullPath = path.join(dirPath, entry.name);
      const rel = path.relative(unityRoot, fullPath).split(path.sep).join('/');
      const lower = entry.name.toLowerCase();

      if (lower.endsWith('.cs')) {
        result.counts.scripts++;
        if (want('scripts') && result.scripts.length < limit) result.scripts.push(rel);
      } else if (lower.endsWith('.unity')) {
        result.counts.scenes++;
        if (want('scenes') && result.scenes.length < limit) result.scenes.push(rel);
      } else if (lower.endsWith('.prefab')) {
        result.counts.prefabs++;
        if (want('prefabs') && result.prefabs.length < limit) result.prefabs.push(rel);
      } else if (lower.endsWith('.asmdef') || lower.endsWith('.asmref')) {
        result.counts.asmdef++;
        if (want('asmdef') && result.asmdef.length < limit) {
          let meta = { path: rel };
          try {
            const parsed = JSON.parse(await readFile(fullPath, 'utf8'));
            meta = {
              path: rel,
              name: parsed.name || path.basename(rel),
              rootNamespace: parsed.rootNamespace || '',
              references: Array.isArray(parsed.references) ? parsed.references : [],
              includePlatforms: Array.isArray(parsed.includePlatforms) ? parsed.includePlatforms : [],
              excludePlatforms: Array.isArray(parsed.excludePlatforms) ? parsed.excludePlatforms : [],
            };
          } catch {
            meta.parseError = true;
          }
          result.asmdef.push(meta);
        }
      } else if (
        lower.endsWith('.shader') ||
        lower.endsWith('.shadergraph') ||
        lower.endsWith('.hlsl') ||
        lower.endsWith('.compute')
      ) {
        result.counts.shaders++;
        if (want('shaders') && result.shaders.length < limit) result.shaders.push(rel);
      }
    }
  }

  if (visitedDirs >= 2000) result.truncated = true;
  result.scripts.sort();
  result.scenes.sort();
  result.prefabs.sort();
  result.shaders.sort();
  result.asmdef.sort((a, b) => a.path.localeCompare(b.path));
  return result;
}

/** 静态检查 Unity 工程完整性（孤立 .meta、重复 GUID、失效 BuildSettings 场景、损坏 .asmdef）。 */
export async function lintUnityProjectIntegrity(unityRoot) {
  const issues = [];
  const guidOwners = new Map();
  const assetsDir = path.join(unityRoot, 'Assets');
  let checkedMetaCount = 0;

  if (await pathExists(assetsDir)) {
    const queue = [assetsDir];
    let visited = 0;
    while (queue.length > 0 && visited < 2000) {
      const dirPath = queue.shift();
      visited++;
      const entries = await readdir(dirPath, { withFileTypes: true }).catch(() => []);
      const entryNames = new Set(entries.map((e) => e.name));
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (!UNITY_SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) {
            queue.push(path.join(dirPath, entry.name));
          }
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith('.meta')) continue;
        checkedMetaCount++;
        const metaPath = path.join(dirPath, entry.name);
        const relMeta = path.relative(unityRoot, metaPath).split(path.sep).join('/');
        const targetName = entry.name.slice(0, -5);
        if (!entryNames.has(targetName)) {
          issues.push({
            severity: 'error',
            kind: 'orphan_meta',
            file: relMeta,
            message: `孤立的 .meta 文件，对应资产或目录不存在: ${targetName}`,
          });
        }
        const raw = await readFile(metaPath, 'utf8').catch(() => '');
        const guidMatch = raw.match(/^\s*guid\s*:\s*([0-9a-fA-F]{32})/m);
        if (guidMatch) {
          const guid = guidMatch[1].toLowerCase();
          if (guidOwners.has(guid)) {
            issues.push({
              severity: 'error',
              kind: 'duplicate_guid',
              file: relMeta,
              target: guid,
              message: `重复 GUID ${guid}（与 ${guidOwners.get(guid)} 冲突，将破坏 Unity AssetDatabase）`,
            });
          } else {
            guidOwners.set(guid, relMeta);
          }
        }
      }
    }
  }

  const buildSettingsRaw = await readFile(path.join(unityRoot, 'ProjectSettings', 'EditorBuildSettings.asset'), 'utf8').catch(() => '');
  const buildScenes = parseEditorBuildSettings(buildSettingsRaw);
  for (const scene of buildScenes) {
    if (scene.enabled && scene.path && !(await pathExists(path.join(unityRoot, scene.path)))) {
      issues.push({
        severity: 'error',
        kind: 'missing_build_scene',
        file: 'ProjectSettings/EditorBuildSettings.asset',
        target: scene.path,
        message: `EditorBuildSettings 中已启用的场景文件不存在: ${scene.path}`,
      });
    }
  }

  const assetsScan = await scanUnityAssets(unityRoot, { kind: 'asmdef', limit: 300 });
  const asmNames = new Map();
  for (const asm of assetsScan.asmdef) {
    if (asm.parseError) {
      issues.push({
        severity: 'error',
        kind: 'invalid_asmdef',
        file: asm.path,
        message: `.asmdef/.asmref JSON 解析失败: ${asm.path}`,
      });
      continue;
    }
    if (asm.path.endsWith('.asmdef') && asm.name) {
      if (asmNames.has(asm.name)) {
        issues.push({
          severity: 'error',
          kind: 'duplicate_asmdef',
          file: asm.path,
          target: asm.name,
          message: `重复的 asmdef 程序集名称 "${asm.name}"（与 ${asmNames.get(asm.name)} 冲突）`,
        });
      } else {
        asmNames.set(asm.name, asm.path);
      }
    }
  }

  return {
    checkedMetaCount,
    checkedBuildScenes: buildScenes.length,
    checkedAsmdefCount: assetsScan.asmdef.length,
    issueCount: issues.length,
    ok: issues.length === 0,
    issues,
  };
}

/** 扫描 Unity Assets 目录构建脚本 GUID -> 脚本路径映射表。 */
export async function buildUnityGuidMap(unityRoot) {
  const guidMap = new Map();
  const assetsDir = path.join(unityRoot, 'Assets');
  if (!(await pathExists(assetsDir))) return guidMap;

  const queue = [assetsDir];
  let scanned = 0;
  while (queue.length > 0 && scanned < 1500) {
    const dirPath = queue.shift();
    scanned++;
    const entries = await readdir(dirPath, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!UNITY_SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) {
          queue.push(path.join(dirPath, entry.name));
        }
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.cs.meta')) continue;
      const metaPath = path.join(dirPath, entry.name);
      const raw = await readFile(metaPath, 'utf8').catch(() => '');
      const m = raw.match(/^\s*guid\s*:\s*([0-9a-fA-F]{32})/m);
      if (m) {
        const scriptPath = path.relative(unityRoot, metaPath.slice(0, -5)).split(path.sep).join('/');
        guidMap.set(m[1].toLowerCase(), scriptPath);
      }
    }
  }
  return guidMap;
}

/** 解析 Unity YAML (.unity / .prefab) 为结构化 GameObject 层级树与组件列表。 */
export function parseUnityYamlScene(rawText, guidToScript = new Map(), maxObjects = 200) {
  const docs = String(rawText || '').split(/^--- !u!(\d+) &(-?\d+)(?:\s+stripped)?\s*$/m);
  const gameObjects = new Map();
  const transforms = new Map();
  const components = new Map();

  for (let i = 1; i + 2 < docs.length; i += 3) {
    const classId = Number(docs[i]);
    const fileId = docs[i + 1];
    const body = docs[i + 2];

    if (classId === 1) {
      const nameMatch = body.match(/^\s*m_Name\s*:\s*(.*)$/m);
      const activeMatch = body.match(/^\s*m_IsActive\s*:\s*(\d+)/m);
      const tagMatch = body.match(/^\s*m_TagString\s*:\s*(.*)$/m);
      const layerMatch = body.match(/^\s*m_Layer\s*:\s*(\d+)/m);
      const compIds = [];
      const compRegex = /-\s*component\s*:\s*\{\s*fileID\s*:\s*(-?\d+)\s*\}/g;
      let cm;
      while ((cm = compRegex.exec(body)) !== null) {
        compIds.push(cm[1]);
      }
      gameObjects.set(fileId, {
        fileId,
        name: nameMatch ? nameMatch[1].trim() : '(Unnamed)',
        active: activeMatch ? activeMatch[1] !== '0' : true,
        tag: tagMatch ? tagMatch[1].trim() : 'Untagged',
        layer: layerMatch ? Number(layerMatch[1]) : 0,
        componentIds: compIds,
      });
    } else if (classId === 4 || classId === 224) {
      const goMatch = body.match(/^\s*m_GameObject\s*:\s*\{\s*fileID\s*:\s*(-?\d+)\s*\}/m);
      const fatherMatch = body.match(/^\s*m_Father\s*:\s*\{\s*fileID\s*:\s*(-?\d+)\s*\}/m);
      transforms.set(fileId, {
        fileId,
        type: UNITY_CLASS_NAMES[classId],
        gameObjectId: goMatch ? goMatch[1] : '',
        parentTransformId: fatherMatch ? fatherMatch[1] : '0',
      });
    } else {
      const goMatch = body.match(/^\s*m_GameObject\s*:\s*\{\s*fileID\s*:\s*(-?\d+)\s*\}/m);
      let script = '';
      if (classId === 114) {
        const scriptMatch = body.match(/^\s*m_Script\s*:\s*\{[^}]*guid\s*:\s*([0-9a-fA-F]{32})/m);
        if (scriptMatch) {
          const guid = scriptMatch[1].toLowerCase();
          script = guidToScript.get(guid) || `guid:${guid}`;
        }
      }
      components.set(fileId, {
        fileId,
        type: UNITY_CLASS_NAMES[classId] || `ClassID_${classId}`,
        gameObjectId: goMatch ? goMatch[1] : '',
        script,
      });
    }
  }

  const goIdToPath = new Map();
  const transformToGoId = new Map();
  for (const tr of transforms.values()) {
    if (tr.gameObjectId) transformToGoId.set(tr.fileId, tr.gameObjectId);
  }

  const computePath = (goId, seen = new Set()) => {
    if (goIdToPath.has(goId)) return goIdToPath.get(goId);
    const go = gameObjects.get(goId);
    if (!go) return '';
    if (seen.has(goId)) return go.name;
    seen.add(goId);

    let parentGoId = '';
    for (const cid of go.componentIds) {
      const tr = transforms.get(cid);
      if (tr && tr.parentTransformId && tr.parentTransformId !== '0') {
        parentGoId = transformToGoId.get(tr.parentTransformId) || '';
        break;
      }
    }
    const fullPath = parentGoId ? `${computePath(parentGoId, seen)}/${go.name}` : go.name;
    goIdToPath.set(goId, fullPath);
    return fullPath;
  };

  const objects = [];
  for (const go of gameObjects.values()) {
    if (objects.length >= maxObjects) break;
    const comps = [];
    for (const cid of go.componentIds) {
      const tr = transforms.get(cid);
      if (tr) {
        comps.push({ type: tr.type });
        continue;
      }
      const comp = components.get(cid);
      if (comp) {
        comps.push(comp.script ? { type: comp.type, script: comp.script } : { type: comp.type });
      }
    }
    objects.push({
      name: go.name,
      hierarchyPath: computePath(go.fileId),
      active: go.active,
      tag: go.tag,
      layer: go.layer,
      components: comps,
    });
  }

  return {
    totalGameObjects: gameObjects.size,
    returnedObjects: objects.length,
    truncated: gameObjects.size > objects.length,
    objects,
  };
}

/** 获取本机平台默认的 Unity Editor.log 路径。 */
export function defaultUnityEditorLogPath() {
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Logs', 'Unity', 'Editor.log');
  }
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Unity', 'Editor', 'Editor.log');
  }
  return path.join(os.homedir(), '.config', 'unity3d', 'Editor.log');
}

/** 解析 Unity Editor.log 文本，提取编译错误、Shader 错误、异常与尾部摘要。 */
export function parseUnityEditorLog(rawText, tailLines = 120) {
  const lines = String(rawText || '').split(/\r?\n/);
  const compileErrors = [];
  const shaderErrors = [];
  const exceptions = [];
  const warnings = [];

  for (let i = 0; i < lines.length; i++) {
    const line = redactSecretText(lines[i]);
    if (/:\s*error\s+CS\d+/i.test(line) || /\berror\s+CS\d+/i.test(line)) {
      if (compileErrors.length < 80) compileErrors.push({ line: i + 1, text: line.trim() });
    } else if (/Shader error in/i.test(line)) {
      if (shaderErrors.length < 40) shaderErrors.push({ line: i + 1, text: line.trim() });
    } else if (/\bException\b|\bNullReferenceException\b|\bArgumentException\b/.test(line)) {
      if (exceptions.length < 40) exceptions.push({ line: i + 1, text: line.trim() });
    } else if (/:\s*warning\s+CS\d+/i.test(line)) {
      if (warnings.length < 60) warnings.push({ line: i + 1, text: line.trim() });
    }
  }

  const tail = lines.slice(-tailLines).map((l) => redactSecretText(l)).join('\n');
  return {
    totalLines: lines.length,
    compileErrorCount: compileErrors.length,
    shaderErrorCount: shaderErrors.length,
    exceptionCount: exceptions.length,
    warningCount: warnings.length,
    compileErrors,
    shaderErrors,
    exceptions,
    warnings,
    tail,
  };
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function parseXmlAttributes(attrStr) {
  const attrs = {};
  const re = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
  let m;
  while ((m = re.exec(attrStr)) !== null) {
    attrs[m[1]] = decodeXmlEntities(m[2]);
  }
  return attrs;
}

/** 解析 Unity Test Runner 生成的 NUnit3 TestResults.xml。 */
export function parseNUnitTestResultsXml(xmlText) {
  const raw = String(xmlText || '');
  const runMatch = raw.match(/<test-run\b([^>]*)>/);
  if (!runMatch) {
    return { parsed: false, total: 0, passed: 0, failed: 0, skipped: 0, inconclusive: 0, failures: [] };
  }
  const runAttrs = parseXmlAttributes(runMatch[1]);
  const failures = [];
  const caseRegex = /<test-case\b([^>]*)(?:\/>|>([\s\S]*?)<\/test-case>)/g;
  let m;
  while ((m = caseRegex.exec(raw)) !== null) {
    const attrs = parseXmlAttributes(m[1]);
    if (attrs.result === 'Failed') {
      const body = m[2] || '';
      const msgMatch = body.match(/<message>(?:<!\[CDATA\[([\s\S]*?)\]\]>|([\s\S]*?))<\/message>/);
      const stackMatch = body.match(/<stack-trace>(?:<!\[CDATA\[([\s\S]*?)\]\]>|([\s\S]*?))<\/stack-trace>/);
      failures.push({
        name: attrs.fullname || attrs.name || '(unknown)',
        duration: Number(attrs.duration) || 0,
        message: redactSecretText(decodeXmlEntities(msgMatch ? (msgMatch[1] ?? msgMatch[2] ?? '') : '').trim()),
        stackTrace: redactSecretText(decodeXmlEntities(stackMatch ? (stackMatch[1] ?? stackMatch[2] ?? '') : '').trim()).slice(0, 1500),
      });
    }
  }

  return {
    parsed: true,
    result: runAttrs.result || '',
    total: Number(runAttrs.total) || 0,
    passed: Number(runAttrs.passed) || 0,
    failed: Number(runAttrs.failed) || 0,
    skipped: Number(runAttrs.skipped) || 0,
    inconclusive: Number(runAttrs.inconclusive) || 0,
    durationSec: Number(runAttrs.duration) || 0,
    failures,
  };
}

/** 校验执行方法名格式（如 Namespace.Class.Method）。 */
export function validateExecuteMethod(methodName) {
  const trimmed = String(methodName || '').trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+$/.test(trimmed)) {
    throw new Error('executeMethod 格式无效，应为 Namespace.Class.Method 形式');
  }
  return trimmed;
}

/** 安全执行 Unity CLI（参数数组直传，不经过 shell）。 */
export function runUnityProcess(editorBin, args, cwd, timeoutMs = 240000) {
  const boundedTimeout = Math.min(Math.max(Number(timeoutMs) || 240000, 5000), 600000);
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    execFile(
      editorBin,
      args,
      {
        cwd,
        timeout: boundedTimeout,
        maxBuffer: 8 * 1024 * 1024,
        killSignal: 'SIGTERM',
      },
      (err, stdout, stderr) => {
        if (err && err.code === 'ENOENT') {
          reject(new Error(`未找到 Unity 可执行文件: ${editorBin}`));
          return;
        }
        const exitCode = err && typeof err.code === 'number' ? err.code : err ? -1 : 0;
        resolve({
          exitCode,
          timedOut: Boolean(err && err.killed),
          durationMs: Date.now() - startedAt,
          stdout: redactSecretText(String(stdout || '')).slice(-8000),
          stderr: redactSecretText(String(stderr || '')).slice(-8000),
        });
      },
    );
  });
}
