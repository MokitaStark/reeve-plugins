import { execFile } from 'node:child_process';
import { constants as fsConstants, existsSync, lstatSync, realpathSync } from 'node:fs';
import { access, mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const GODOT_SKIP_DIRS = new Set([
  '.git',
  '.godot',
  '.import',
  '.mono',
  '.reeve',
  'bin',
  'obj',
  'node_modules',
]);

const SECRET_PATTERNS = [
  /(\b(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /(\b(?:password|passwd|secret|token|api[_-]?key|keystore_password)\s*[=:]\s*)([^\s"',;]+)/gi,
];

/** 脱敏日志与命令输出中的凭据片段。 */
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

/** 将 `res://...` 转换为 Godot 工程根目录内的相对安全路径。 */
export function resolveGodotResPath(godotRoot, resOrRelPath) {
  let cleaned = String(resOrRelPath || '').trim();
  if (cleaned.startsWith('res://')) {
    cleaned = cleaned.slice('res://'.length);
  }
  cleaned = cleaned.replace(/^\/+/, '');
  return resolveInsideWorkspace(godotRoot, cleaned || '.');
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

/** 校验可执行文件名是否为受允许的 Godot 二进制名称。 */
export function isAllowedGodotBinaryName(filePath) {
  const base = path.basename(String(filePath || '').trim());
  return /^godot([34]|-mono|_console)?(\.exe)?$/i.test(base);
}

/** 读取 `.reeve/godot.json`（出于安全策略忽略工作区内的可执行路径字段）。 */
export async function loadProjectGodotConfig(projectRoot) {
  if (!projectRoot) return {};
  try {
    const cfgPath = resolveInsideWorkspace(projectRoot, '.reeve/godot.json').resolved;
    const parsed = JSON.parse(await readFile(cfgPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return {};
    return {
      projectSubDir: typeof parsed.projectSubDir === 'string' ? parsed.projectSubDir : '',
    };
  } catch {
    return {};
  }
}

/** 保存 `.reeve/godot.json`（仅持久化工程子目录，禁止将可执行文件路径写入仓库配置）。 */
export async function saveProjectGodotConfig(projectRoot, config) {
  if (!projectRoot) throw new Error('缺少项目工作区路径');
  const { base, resolved: reeveDir } = resolveInsideWorkspace(projectRoot, '.reeve');
  await mkdir(reeveDir, { recursive: true });
  const realDir = await realpath(reeveDir);
  const relDir = path.relative(base, realDir);
  if (relDir.startsWith('..') || path.isAbsolute(relDir)) {
    throw new Error('目标目录符号链接越界，拒绝保存 Godot 配置');
  }
  const cfgPath = resolveInsideWorkspace(projectRoot, '.reeve/godot.json').resolved;
  assertNotDanglingOrOutsideSymlink(cfgPath, base);
  const safeCfg = {
    projectSubDir: typeof config?.projectSubDir === 'string' ? config.projectSubDir : '',
  };
  await writeFile(cfgPath, JSON.stringify(safeCfg, null, 2) + '\n', 'utf8');
  return '.reeve/godot.json';
}

/** 在工作区根目录或一级子目录定位 `project.godot`。 */
export async function locateGodotProjectRoot(projectRoot, subDir = '') {
  if (!projectRoot) {
    throw new Error('当前项目未配置工作区根目录');
  }
  const candidates = [];
  if (subDir) {
    candidates.push(resolveInsideWorkspace(projectRoot, subDir));
  } else {
    candidates.push(resolveInsideWorkspace(projectRoot, '.'));
    const entries = await readdir(path.resolve(projectRoot), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || GODOT_SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) {
        continue;
      }
      candidates.push(resolveInsideWorkspace(projectRoot, entry.name));
    }
  }

  for (const candidate of candidates) {
    if (await pathExists(path.join(candidate.resolved, 'project.godot'))) {
      return candidate;
    }
  }
  return null;
}

/** 解析 `project.godot` 或 `export_presets.cfg` INI 配置。 */
export function parseGodotIni(rawText) {
  const sections = {};
  let currentSection = '_root';
  sections[currentSection] = {};

  const lines = String(rawText || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith(';') || trimmed.startsWith('#')) continue;
    const secMatch = trimmed.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      currentSection = secMatch[1].trim();
      if (!sections[currentSection]) sections[currentSection] = {};
      continue;
    }
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();

    // 处理多行 `{ ... }` 或 `[ ... ]` 值
    let depth = countBraceBalance(val);
    while (depth > 0 && i + 1 < lines.length) {
      i++;
      const nextLine = lines[i].trim();
      val += '\n' + nextLine;
      depth += countBraceBalance(nextLine);
    }
    sections[currentSection][key] = val;
  }
  return sections;
}

function countBraceBalance(line) {
  let balance = 0;
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"' && line[i - 1] !== '\\') inQuotes = !inQuotes;
    if (inQuotes) continue;
    if (ch === '{' || ch === '[') balance++;
    else if (ch === '}' || ch === ']') balance--;
  }
  return balance;
}

function unquote(val) {
  const s = String(val || '').trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    return s.slice(1, -1);
  }
  return s;
}

/** 解析 `project.godot` 的关键项目元数据。 */
export function parseProjectGodot(rawText) {
  const ini = parseGodotIni(rawText);
  const app = ini.application || {};
  const autoloadSec = ini.autoload || {};
  const inputSec = ini.input || {};
  const pluginsSec = ini.editor_plugins || {};
  const layerSec = ini.layer_names || {};

  const featuresRaw = app['config/features'] || '';
  const features = [];
  const featRegex = /"([^"]+)"/g;
  let fm;
  while ((fm = featRegex.exec(featuresRaw)) !== null) {
    features.push(fm[1]);
  }

  const autoloads = Object.entries(autoloadSec).map(([name, rawVal]) => {
    const clean = unquote(rawVal);
    return {
      name,
      enabled: clean.startsWith('*'),
      path: clean.replace(/^\*/, ''),
    };
  });

  const enabledPlugins = [];
  const enabledRaw = pluginsSec.enabled || '';
  let pm;
  const pluginRegex = /"([^"]+)"/g;
  while ((pm = pluginRegex.exec(enabledRaw)) !== null) {
    enabledPlugins.push(pm[1]);
  }

  const rendering = ini.rendering || {};
  return {
    configVersion: Number(ini._root?.config_version) || null,
    name: unquote(app['config/name'] || ''),
    description: unquote(app['config/description'] || ''),
    mainScene: unquote(app['run/main_scene'] || ''),
    renderingMethod: unquote(
      rendering['renderer/rendering_method'] || rendering['renderer/rendering_method.mobile'] || '',
    ),
    features,
    autoloads,
    inputActions: Object.keys(inputSec),
    enabledPlugins,
    layerNames: layerSec,
  };
}

/** 解析 `export_presets.cfg` 导出预设列表。 */
export function parseExportPresets(rawText) {
  const ini = parseGodotIni(rawText);
  const presets = [];
  for (const [secName, fields] of Object.entries(ini)) {
    if (!/^preset\.\d+$/.test(secName)) continue;
    presets.push({
      index: Number(secName.split('.')[1]),
      name: unquote(fields.name || ''),
      platform: unquote(fields.platform || ''),
      runnable: fields.runnable === 'true',
      exportPath: unquote(fields.export_path || ''),
    });
  }
  return presets.sort((a, b) => a.index - b.index);
}

function parseHeaderAttrs(attrText) {
  const attrs = {};
  const re = /([a-zA-Z0-9_]+)\s*=\s*("([^"]*)"|\[[^\]]*\]|[^\s]+)/g;
  let m;
  while ((m = re.exec(String(attrText || ''))) !== null) {
    attrs[m[1]] = m[3] !== undefined ? m[3] : m[2];
  }
  return attrs;
}

/** 解析 Godot `.tscn` 文本场景文件（外部资源、节点层级树、信号连接）。 */
export function parseTscnScene(rawText) {
  const lines = String(rawText || '').split(/\r?\n/);
  let sceneMeta = {};
  const extResources = [];
  const extById = new Map();
  const nodes = [];
  const connections = [];

  let currentBlock = null;
  const flushBlock = () => {
    if (!currentBlock) return;
    if (currentBlock.kind === 'node') {
      const n = currentBlock.data;
      const scriptProp = n.properties.script || '';
      const scriptExtMatch = scriptProp.match(/ExtResource\(\s*"?([^"\s)]+)"?\s*\)/);
      if (scriptExtMatch && extById.has(scriptExtMatch[1])) {
        n.script = extById.get(scriptExtMatch[1]).path;
      }
      nodes.push(n);
    }
    currentBlock = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';')) continue;
    const headerMatch = line.match(/^\[([a-zA-Z0-9_]+)(?:\s+(.*))?\]$/);
    if (headerMatch) {
      flushBlock();
      const tag = headerMatch[1];
      const attrs = parseHeaderAttrs(headerMatch[2] || '');
      if (tag === 'gd_scene') {
        sceneMeta = {
          format: Number(attrs.format) || null,
          uid: attrs.uid || '',
          loadSteps: Number(attrs.load_steps) || null,
        };
      } else if (tag === 'ext_resource') {
        const res = {
          id: attrs.id || '',
          type: attrs.type || '',
          path: attrs.path || '',
          uid: attrs.uid || '',
        };
        extResources.push(res);
        if (res.id) extById.set(res.id, res);
      } else if (tag === 'node') {
        let instancePath = '';
        if (attrs.instance) {
          const im = attrs.instance.match(/ExtResource\(\s*"?([^"\s)]+)"?\s*\)/);
          if (im && extById.has(im[1])) instancePath = extById.get(im[1]).path;
        }
        const groups = [];
        if (attrs.groups) {
          const gm = attrs.groups.matchAll(/"([^"]+)"/g);
          for (const g of gm) groups.push(g[1]);
        }
        currentBlock = {
          kind: 'node',
          data: {
            name: attrs.name || '',
            type: attrs.type || (instancePath ? 'PackedSceneInstance' : ''),
            parent: attrs.parent ?? null,
            instance: instancePath || undefined,
            groups,
            properties: {},
          },
        };
      } else if (tag === 'connection') {
        connections.push({
          signal: attrs.signal || '',
          from: attrs.from || '',
          to: attrs.to || '',
          method: attrs.method || '',
          flags: attrs.flags ? Number(attrs.flags) : undefined,
        });
      }
      continue;
    }

    if (currentBlock && currentBlock.kind === 'node') {
      const eqIdx = line.indexOf('=');
      if (eqIdx > 0) {
        const key = line.slice(0, eqIdx).trim();
        const val = line.slice(eqIdx + 1).trim();
        if (Object.keys(currentBlock.data.properties).length < 40) {
          currentBlock.data.properties[key] = val;
        }
      }
    }
  }
  flushBlock();

  // 计算节点完整场景路径
  const pathNodes = nodes.map((n) => {
    let scenePath = n.name;
    if (n.parent === null) {
      scenePath = '.';
    } else if (n.parent === '.') {
      scenePath = n.name;
    } else if (n.parent) {
      scenePath = `${n.parent}/${n.name}`;
    }
    return {
      ...n,
      scenePath,
    };
  });

  return {
    meta: sceneMeta,
    extResources,
    nodeCount: pathNodes.length,
    nodes: pathNodes,
    connections,
  };
}

/** 规范化 Godot 可执行路径（支持 macOS `.app`）。 */
export async function normalizeGodotBinPath(rawPath) {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed) return '';
  if (trimmed.endsWith('.app')) {
    const inner = path.join(trimmed, 'Contents', 'MacOS', 'Godot');
    if (await isExecutableFile(inner)) return inner;
  }
  return trimmed;
}

function queryGodotVersion(binPath) {
  return new Promise((resolve) => {
    execFile(binPath, ['--version'], { timeout: 5000, maxBuffer: 256 * 1024 }, (err, stdout) => {
      if (err) {
        resolve('');
        return;
      }
      resolve(String(stdout || '').trim().split(/\r?\n/)[0] || '');
    });
  });
}

async function lookPath(cmd) {
  const pathEnv = process.env.PATH || '';
  const sep = process.platform === 'win32' ? ';' : ':';
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of pathEnv.split(sep)) {
    if (!dir) continue;
    for (const ext of exts) {
      const full = path.join(dir, cmd + ext);
      if (await isExecutableFile(full)) return full;
    }
  }
  return '';
}

/** 跨平台探测本机 Godot CLI（仅探测受信任环境变量、PATH 与系统标准目录，禁止指向工作区内二进制）。 */
export async function discoverGodotEditors(projectRoot = '') {
  const candidates = [];
  const add = async (p, source) => {
    const norm = await normalizeGodotBinPath(p);
    if (norm) candidates.push({ path: norm, source });
  };

  if (process.env.GODOT_BIN) await add(process.env.GODOT_BIN, 'env:GODOT_BIN');
  if (process.env.GODOT4_BIN) await add(process.env.GODOT4_BIN, 'env:GODOT4_BIN');

  for (const name of ['godot', 'godot4', 'godot-mono']) {
    const found = await lookPath(name);
    if (found) candidates.push({ path: found, source: `PATH:${name}` });
  }

  if (process.platform === 'darwin') {
    const apps = await readdir('/Applications', { withFileTypes: true }).catch(() => []);
    for (const entry of apps) {
      if (entry.isDirectory() && /^Godot.*\.app$/i.test(entry.name)) {
        await add(path.join('/Applications', entry.name), 'Applications');
      }
    }
  } else if (process.platform === 'linux') {
    await add('/usr/bin/godot', 'system');
    await add('/usr/local/bin/godot', 'system');
  }

  const seen = new Set();
  const discovered = [];
  for (const c of candidates) {
    const resolved = path.resolve(c.path);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    if (!isAllowedGodotBinaryName(resolved)) continue;
    if (await isPathInsideRoot(resolved, projectRoot)) continue;
    if (await isExecutableFile(resolved)) {
      const version = await queryGodotVersion(resolved);
      discovered.push({
        path: resolved,
        version,
        mono: /mono/i.test(version) || /mono/i.test(resolved),
        source: c.source,
      });
    }
  }
  return discovered;
}

/** 扫描 Godot 工程脚本、场景、资源、着色器与 addons（跳过 .godot/.import 等缓存）。 */
export async function scanGodotFiles(godotRoot, options = {}) {
  const kind = options.kind || 'all';
  const limit = Math.min(Math.max(Number(options.limit) || 150, 1), 500);

  const result = {
    scripts: [],
    scenes: [],
    resources: [],
    shaders: [],
    addons: [],
    gdextensions: [],
    counts: { scripts: 0, scenes: 0, resources: 0, shaders: 0, addons: 0 },
  };

  const addonsDir = path.join(godotRoot, 'addons');
  if (await pathExists(addonsDir)) {
    const addonEntries = await readdir(addonsDir, { withFileTypes: true }).catch(() => []);
    for (const e of addonEntries) {
      if (e.isDirectory()) {
        result.counts.addons++;
        if ((kind === 'all' || kind === 'addons') && result.addons.length < limit) {
          result.addons.push(`addons/${e.name}`);
        }
      }
    }
  }

  const want = (bucket) => kind === 'all' || kind === bucket;
  const queue = [godotRoot];
  let visited = 0;
  while (queue.length > 0 && visited < 2000) {
    const dir = queue.shift();
    visited++;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (GODOT_SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        queue.push(path.join(dir, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      const fullPath = path.join(dir, entry.name);
      const rel = path.relative(godotRoot, fullPath).split(path.sep).join('/');
      const lower = entry.name.toLowerCase();

      if (lower.endsWith('.gd') || lower.endsWith('.cs')) {
        result.counts.scripts++;
        if (want('scripts') && result.scripts.length < limit) result.scripts.push(rel);
      } else if (lower.endsWith('.tscn') || lower.endsWith('.scn')) {
        result.counts.scenes++;
        if (want('scenes') && result.scenes.length < limit) result.scenes.push(rel);
      } else if (lower.endsWith('.tres') || lower.endsWith('.res')) {
        result.counts.resources++;
        if (want('resources') && result.resources.length < limit) result.resources.push(rel);
      } else if (lower.endsWith('.gdshader') || lower.endsWith('.shader')) {
        result.counts.shaders++;
        if (want('shaders') && result.shaders.length < limit) result.shaders.push(rel);
      } else if (lower.endsWith('.gdextension') || lower.endsWith('.gdnlib')) {
        result.gdextensions.push(rel);
      }
    }
  }

  result.scripts.sort();
  result.scenes.sort();
  result.resources.sort();
  result.shaders.sort();
  result.addons.sort();
  result.gdextensions.sort();
  return result;
}

/** 静态检查 Godot 工程内的 res:// 引用完整性、重复 class_name 与场景信号节点路径。 */
export async function lintGodotProjectReferences(godotRoot) {
  const issues = [];
  const classNames = new Map();
  const projectRaw = await readFile(path.join(godotRoot, 'project.godot'), 'utf8');
  const proj = parseProjectGodot(projectRaw);

  const checkResExists = async (resPath, sourceFile, reason) => {
    if (!resPath || !resPath.startsWith('res://')) return;
    try {
      const target = resolveGodotResPath(godotRoot, resPath);
      if (!(await pathExists(target.resolved))) {
        issues.push({
          severity: 'error',
          kind: 'missing_res',
          file: sourceFile,
          target: resPath,
          message: `${reason} 引用的资源不存在: ${resPath}`,
        });
      }
    } catch {
      issues.push({
        severity: 'error',
        kind: 'invalid_res_path',
        file: sourceFile,
        target: resPath,
        message: `${reason} 包含非法路径: ${resPath}`,
      });
    }
  };

  if (proj.mainScene) {
    await checkResExists(proj.mainScene, 'project.godot', 'application/run/main_scene');
  }
  for (const al of proj.autoloads) {
    await checkResExists(al.path, 'project.godot', `autoload "${al.name}"`);
  }

  const files = await scanGodotFiles(godotRoot, { kind: 'all', limit: 500 });
  for (const sceneRel of files.scenes) {
    const raw = await readFile(path.join(godotRoot, sceneRel), 'utf8').catch(() => '');
    const parsed = parseTscnScene(raw);
    for (const ext of parsed.extResources) {
      await checkResExists(ext.path, sceneRel, `ext_resource(${ext.type || 'Resource'})`);
    }
    const validPaths = new Set(['.', ...parsed.nodes.map((n) => n.scenePath)]);
    for (const conn of parsed.connections) {
      if (conn.from && !validPaths.has(conn.from)) {
        issues.push({
          severity: 'error',
          kind: 'broken_signal_node',
          file: sceneRel,
          target: conn.from,
          message: `信号 "${conn.signal}" 源节点路径不存在: ${conn.from}`,
        });
      }
      if (conn.to && !validPaths.has(conn.to)) {
        issues.push({
          severity: 'error',
          kind: 'broken_signal_node',
          file: sceneRel,
          target: conn.to,
          message: `信号 "${conn.signal}" 目标节点路径不存在: ${conn.to}`,
        });
      }
    }
  }

  for (const resRel of files.resources) {
    if (!resRel.endsWith('.tres')) continue;
    const raw = await readFile(path.join(godotRoot, resRel), 'utf8').catch(() => '');
    const parsed = parseTscnScene(raw);
    for (const ext of parsed.extResources) {
      await checkResExists(ext.path, resRel, `ext_resource(${ext.type || 'Resource'})`);
    }
  }

  for (const scriptRel of files.scripts) {
    if (!scriptRel.endsWith('.gd')) continue;
    const raw = await readFile(path.join(godotRoot, scriptRel), 'utf8').catch(() => '');
    const classMatch = raw.match(/^\s*class_name\s+([A-Za-z_][A-Za-z0-9_]*)/m);
    if (classMatch) {
      const cls = classMatch[1];
      if (classNames.has(cls)) {
        issues.push({
          severity: 'error',
          kind: 'duplicate_class_name',
          file: scriptRel,
          target: cls,
          message: `重复的 class_name "${cls}"（已在 ${classNames.get(cls)} 定义）`,
        });
      } else {
        classNames.set(cls, scriptRel);
      }
    }
    const resRefs = raw.matchAll(/(?:preload|load)\(\s*["'](res:\/\/[^"']+)["']\s*\)/g);
    for (const m of resRefs) {
      await checkResExists(m[1], scriptRel, 'preload/load');
    }
  }

  return {
    checkedScenes: files.scenes.length,
    checkedResources: files.resources.filter((r) => r.endsWith('.tres')).length,
    checkedScripts: files.scripts.filter((s) => s.endsWith('.gd')).length,
    issueCount: issues.length,
    ok: issues.length === 0,
    issues,
  };
}

/** 获取本机平台默认的 Godot 用户日志目录（防御恶意 project.godot 名称穿越）。 */
export function defaultGodotLogDir(projectName) {
  const safeName = String(projectName || '').trim();
  if (!safeName || safeName === '.' || safeName === '..' || /[/\\\0]/.test(safeName) || safeName.includes('..')) {
    return '';
  }
  let appUserDataBase = '';
  if (process.platform === 'darwin') {
    appUserDataBase = path.join(os.homedir(), 'Library', 'Application Support', 'Godot', 'app_userdata');
  } else if (process.platform === 'win32') {
    appUserDataBase = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Godot', 'app_userdata');
  } else {
    appUserDataBase = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'godot', 'app_userdata');
  }
  const target = path.resolve(appUserDataBase, safeName, 'logs');
  const rel = path.relative(path.resolve(appUserDataBase), target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return '';
  }
  return target;
}

/** 解析 Godot CLI 输出的语法错误、脚本错误与 GUT/GdUnit4 测试统计。 */
export function parseGodotCliOutput(rawOutput) {
  const lines = String(rawOutput || '').split(/\r?\n/);
  const errors = [];
  const warnings = [];
  let gutSummary = null;

  for (let i = 0; i < lines.length; i++) {
    const line = redactSecretText(lines[i]);
    if (/\b(?:SCRIPT ERROR|Parse Error|ERROR):/i.test(line)) {
      if (errors.length < 100) errors.push({ line: i + 1, text: line.trim() });
    } else if (/\bWARNING:/i.test(line)) {
      if (warnings.length < 60) warnings.push({ line: i + 1, text: line.trim() });
    }
  }

  // 解析 GUT 常见输出汇总：Tests: X, Passing: Y, Failing: Z, Pending: W 或 Passing tests: Y / Failing tests: Z
  const text = redactSecretText(rawOutput);
  const gutTestsMatch = text.match(/Tests\s*:\s*(\d+)/i);
  const gutPassMatch = text.match(/(?:Passing|Passed)(?:\s+tests)?\s*:\s*(\d+)/i);
  const gutFailMatch = text.match(/(?:Failing|Failed)(?:\s+tests)?\s*:\s*(\d+)/i);
  const assertsMatch = text.match(/Asserts\s*:\s*(\d+)\s*\/\s*(\d+)/i);
  if (gutTestsMatch || gutPassMatch || gutFailMatch) {
    gutSummary = {
      tests: gutTestsMatch ? Number(gutTestsMatch[1]) : null,
      passed: gutPassMatch ? Number(gutPassMatch[1]) : null,
      failed: gutFailMatch ? Number(gutFailMatch[1]) : null,
      assertsPassed: assertsMatch ? Number(assertsMatch[1]) : null,
      assertsTotal: assertsMatch ? Number(assertsMatch[2]) : null,
    };
  }

  return {
    errorCount: errors.length,
    warningCount: warnings.length,
    errors,
    warnings,
    testSummary: gutSummary,
  };
}

/** 安全执行 Godot CLI。 */
export function runGodotProcess(binPath, args, cwd, timeoutMs = 180000) {
  const boundedTimeout = Math.min(Math.max(Number(timeoutMs) || 180000, 5000), 600000);
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    execFile(
      binPath,
      args,
      {
        cwd,
        timeout: boundedTimeout,
        maxBuffer: 8 * 1024 * 1024,
        killSignal: 'SIGTERM',
      },
      (err, stdout, stderr) => {
        if (err && err.code === 'ENOENT') {
          reject(new Error(`未找到 Godot 可执行文件: ${binPath}`));
          return;
        }
        const exitCode = err && typeof err.code === 'number' ? err.code : err ? -1 : 0;
        resolve({
          exitCode,
          timedOut: Boolean(err && err.killed),
          durationMs: Date.now() - startedAt,
          stdout: redactSecretText(String(stdout || '')),
          stderr: redactSecretText(String(stderr || '')),
        });
      },
    );
  });
}
