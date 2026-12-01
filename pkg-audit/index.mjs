import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';

let pluginContext = null;
const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_LOCKFILE_BYTES = 8 * 1024 * 1024;
const MAX_DISCOVERED_FILES = 40;
const OSV_BATCH_SIZE = 100;
const MAX_AUDIT_PACKAGES = 500;

const SKIP_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  '.reeve',
  'node_modules',
  'dist',
  'build',
  'out',
  'target',
  'vendor',
  '.venv',
  'venv',
  '__pycache__',
  '.next',
  '.nuxt',
  '.turbo',
  'coverage',
]);

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost');
}

function isBlockedMetadataOrLinkLocalIP(rawIp) {
  const cleaned = String(rawIp || '').trim().toLowerCase().split('%')[0];
  if (!cleaned) return true;
  if (cleaned.startsWith('::ffff:')) {
    const tail = cleaned.slice('::ffff:'.length);
    if (net.isIPv4(tail)) {
      return isBlockedMetadataOrLinkLocalIP(tail);
    }
    const hexParts = tail.split(':');
    if (hexParts.length === 2 && /^[0-9a-f]{1,4}$/.test(hexParts[0]) && /^[0-9a-f]{1,4}$/.test(hexParts[1])) {
      const hi = parseInt(hexParts[0], 16);
      const lo = parseInt(hexParts[1], 16);
      const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isBlockedMetadataOrLinkLocalIP(ipv4);
    }
  }
  if (net.isIPv4(cleaned)) {
    return cleaned.startsWith('169.254.') || cleaned.startsWith('0.') || cleaned === '100.100.100.200';
  }
  if (net.isIPv6(cleaned)) {
    return cleaned === '::' || cleaned === 'fd00:ec2::254' || /^fe[89ab][0-9a-f]:/.test(cleaned);
  }
  return false;
}

export function assertSafeHttpBaseUrl(rawUrl, label = 'OSV_API_URL') {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error(`${label} 格式无效`);
  }
  if (u.username || u.password) {
    throw new Error(`${label} 禁止包含 URL 凭据`);
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === '169.254.169.254' ||
    host === '100.100.100.200' ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog' ||
    host === 'metadata.azure.internal' ||
    host === 'instance-data' ||
    host === 'instance-data.ec2.internal' ||
    isBlockedMetadataOrLinkLocalIP(host)
  ) {
    throw new Error(`${label} 禁止指向云厂商元数据或链路本地地址`);
  }
  if (u.protocol === 'https:') {
    return u.toString().replace(/\/+$/, '');
  }
  if (u.protocol === 'http:' && isLoopbackHost(host)) {
    return u.toString().replace(/\/+$/, '');
  }
  throw new Error(`${label} 仅支持 HTTPS（仅本机回环地址允许 HTTP）`);
}

async function readBoundedText(res, maxBytes = MAX_HTTP_RESPONSE_BYTES) {
  if (!res?.body || typeof res.body.getReader !== 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`响应体超过 ${maxBytes} 字节安全上限`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : Buffer.from(value);
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`响应体超过 ${maxBytes} 字节安全上限`);
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

export async function readBoundedJson(res, maxBytes = MAX_HTTP_RESPONSE_BYTES) {
  const text = await readBoundedText(res, maxBytes);
  if (res.status === 204 || !text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    const preview = text.trim().slice(0, 120).replace(/\s+/g, ' ');
    throw new Error(`OSV.dev 返回非合法 JSON 响应（HTTP ${res.status}）：${preview}`);
  }
}

function projectRootFrom(ctx) {
  return ctx?.project?.rootPath || pluginContext?.project?.rootPath || '';
}

function isOutsideRelative(rel) {
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

export function resolveInsideWorkspace(rootPath, subPath = '.') {
  const base = path.resolve(rootPath || '.');
  const rawSub = String(subPath || '.').trim() || '.';
  if (path.isAbsolute(rawSub)) {
    throw new Error('不允许使用绝对路径，请提供相对于项目根目录的子目录路径');
  }
  const resolved = path.resolve(base, rawSub);
  const rel = path.relative(base, resolved);
  if (isOutsideRelative(rel)) {
    throw new Error('不允许访问项目工作区之外的路径');
  }
  const realRoot = existsSync(base) ? realpathSync(base) : base;
  // 逐级检查是否经过指向工作区外的符号链接或悬空符号链接
  const segs = rel && rel !== '.' ? rel.split(path.sep).filter(Boolean) : [];
  let cur = realRoot;
  for (const seg of segs) {
    cur = path.join(cur, seg);
    let lst = null;
    try {
      lst = lstatSync(cur);
    } catch {
      lst = null;
    }
    if (lst?.isSymbolicLink()) {
      throw new Error('不允许通过符号链接访问项目工作区之外的路径');
    }
  }
  let probe = resolved;
  while (probe && probe !== path.dirname(probe) && !existsSync(probe)) {
    probe = path.dirname(probe);
  }
  const realProbe = existsSync(probe) ? realpathSync(probe) : probe;
  const relReal = path.relative(realRoot, realProbe);
  if (isOutsideRelative(relReal)) {
    throw new Error('不允许通过符号链接访问项目工作区之外的路径');
  }
  return resolved;
}

function cleanSemver(raw) {
  const s = String(raw || '').trim();
  if (!s || /^(workspace:|file:|link:|portal:|patch:|git\+|https?:|catalog:|\*|latest|next)/i.test(s)) {
    return '';
  }
  const cleaned = s.replace(/^[\^~>=<v\s]+/, '').split(/[\s|,]+/)[0];
  if (!cleaned || cleaned.includes('*') || cleaned.toLowerCase() === 'x') {
    return '';
  }
  return cleaned;
}

export function parsePackageJson(raw) {
  const pkg = JSON.parse(raw);
  const deps = [];
  for (const [section, isDev] of [
    ['dependencies', false],
    ['devDependencies', true],
    ['optionalDependencies', false],
  ]) {
    for (const [name, version] of Object.entries(pkg[section] || {})) {
      const cleaned = cleanSemver(version);
      deps.push({
        ecosystem: 'npm',
        name,
        version: cleaned,
        rawVersion: String(version),
        dev: isDev,
        source: 'manifest',
      });
    }
  }
  return { name: pkg.name || null, dependencies: deps };
}

export function parsePackageLockJson(raw) {
  const lock = JSON.parse(raw);
  const deps = [];
  const seen = new Set();
  const pushDep = (name, version, isDev = false) => {
    const n = String(name || '').trim();
    const v = cleanSemver(version);
    if (!n || !v) return;
    const key = `${n}@${v}`;
    if (seen.has(key)) return;
    seen.add(key);
    deps.push({ ecosystem: 'npm', name: n, version: v, rawVersion: v, dev: Boolean(isDev), source: 'lockfile' });
  };

  if (lock.packages && typeof lock.packages === 'object') {
    for (const [pkgPath, entry] of Object.entries(lock.packages)) {
      if (!pkgPath || !entry || typeof entry !== 'object') continue;
      let pkgName = entry.name || '';
      if (!pkgName) {
        const idx = pkgPath.lastIndexOf('node_modules/');
        if (idx >= 0) pkgName = pkgPath.slice(idx + 'node_modules/'.length);
      }
      pushDep(pkgName, entry.version, Boolean(entry.dev));
    }
  } else if (lock.dependencies && typeof lock.dependencies === 'object') {
    const walkV1 = (obj, depth = 0) => {
      if (depth > 8 || !obj || typeof obj !== 'object') return;
      for (const [name, entry] of Object.entries(obj)) {
        if (!entry || typeof entry !== 'object') continue;
        pushDep(name, entry.version, Boolean(entry.dev));
        if (entry.dependencies) walkV1(entry.dependencies, depth + 1);
      }
    };
    walkV1(lock.dependencies);
  }
  return deps;
}

export function parseBunLock(raw) {
  // bun.lock 为带尾随逗号的 JSONC，去除尾逗号后安全解析
  const normalized = String(raw || '').replace(/,\s*([}\]])/g, '$1');
  const lock = JSON.parse(normalized);
  const deps = [];
  const seen = new Set();
  if (lock?.packages && typeof lock.packages === 'object') {
    for (const [key, entry] of Object.entries(lock.packages)) {
      const spec = Array.isArray(entry) ? String(entry[0] || '') : '';
      const atIdx = spec.lastIndexOf('@');
      if (atIdx <= 0) continue;
      const name = spec.slice(0, atIdx).trim() || key;
      const version = cleanSemver(spec.slice(atIdx + 1));
      if (!name || !version) continue;
      const uniq = `${name}@${version}`;
      if (seen.has(uniq)) continue;
      seen.add(uniq);
      deps.push({ ecosystem: 'npm', name, version, rawVersion: version, dev: false, source: 'lockfile' });
    }
  }
  return deps;
}

export function parseGoMod(raw) {
  const deps = [];
  let inBlock = false;
  for (const lineRaw of String(raw || '').split(/\r?\n/)) {
    const line = lineRaw.replace(/\/\/.*$/, '').trim();
    if (!line) continue;
    if (/^require\s*\($/.test(line)) {
      inBlock = true;
      continue;
    }
    if (inBlock && line === ')') {
      inBlock = false;
      continue;
    }
    const reqLine = line.startsWith('require ') ? line.slice('require '.length).trim() : inBlock ? line : '';
    if (!reqLine) continue;
    const parts = reqLine.split(/\s+/);
    if (parts.length >= 2) {
      deps.push({
        ecosystem: 'Go',
        name: parts[0],
        version: cleanSemver(parts[1]),
        rawVersion: parts[1],
        dev: false,
        source: 'manifest',
      });
    }
  }
  return deps;
}

export function parseGoSum(raw) {
  const deps = [];
  const seen = new Set();
  for (const lineRaw of String(raw || '').split(/\r?\n/)) {
    const line = lineRaw.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 3) continue;
    const mod = parts[0];
    const rawVer = parts[1].replace(/\/go\.mod$/, '');
    const version = cleanSemver(rawVer);
    if (!mod || !version) continue;
    const key = `${mod}@${version}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deps.push({ ecosystem: 'Go', name: mod, version, rawVersion: rawVer, dev: false, source: 'lockfile' });
  }
  return deps;
}

export function parseRequirementsTxt(raw) {
  const deps = [];
  for (const lineRaw of String(raw || '').split(/\r?\n/)) {
    const line = lineRaw.replace(/#.*$/, '').trim();
    if (!line || line.startsWith('-')) continue;
    const m = line.match(/^([A-Za-z0-9_.\-]+)(?:\[[^\]]+\])?\s*(?:===|==|>=|<=|~=|!=)\s*([^\s;,]+)/);
    if (m) {
      const version = cleanSemver(m[2]);
      deps.push({ ecosystem: 'PyPI', name: m[1], version, rawVersion: line, dev: false, source: 'manifest' });
    }
  }
  return deps;
}

export function parsePyprojectToml(raw) {
  const deps = [];
  const seen = new Set();
  const lines = String(raw || '').split(/\r?\n/);
  let section = '';
  let inDepsArray = false;

  const pushSpec = (specStr, isDev = false) => {
    const clean = String(specStr || '').trim();
    const m = clean.match(/^([A-Za-z0-9_.\-]+)(?:\[[^\]]+\])?\s*(?:===|==|>=|<=|~=|!=)\s*([^\s;,"']+)/);
    if (!m) return;
    const version = cleanSemver(m[2]);
    if (!version) return;
    const uniq = `${m[1]}@${version}`;
    if (seen.has(uniq)) return;
    seen.add(uniq);
    deps.push({ ecosystem: 'PyPI', name: m[1], version, rawVersion: clean, dev: isDev, source: 'manifest' });
  };

  for (const lineRaw of lines) {
    const line = lineRaw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const secM = line.match(/^\[([^\]]+)\]$/);
    if (secM) {
      section = secM[1].trim();
      inDepsArray = false;
      continue;
    }

    if (section === 'project') {
      if (/^dependencies\s*=\s*\[/.test(line)) {
        inDepsArray = !line.includes(']');
        for (const strM of line.matchAll(/["']([^"']+)["']/g)) {
          pushSpec(strM[1], false);
        }
        continue;
      }
      if (inDepsArray) {
        for (const strM of line.matchAll(/["']([^"']+)["']/g)) {
          pushSpec(strM[1], false);
        }
        if (line.includes(']')) inDepsArray = false;
        continue;
      }
    }

    if (section === 'tool.poetry.dependencies' || section === 'tool.poetry.dev-dependencies' || section === 'tool.poetry.group.dev.dependencies') {
      const kv = line.match(/^([A-Za-z0-9_.\-]+)\s*=\s*(.+)$/);
      if (!kv || kv[1].toLowerCase() === 'python') continue;
      const verM = kv[2].match(/(?:version\s*=\s*)?["']([^"']+)["']/);
      if (verM) {
        const version = cleanSemver(verM[1]);
        if (version) {
          const uniq = `${kv[1]}@${version}`;
          if (!seen.has(uniq)) {
            seen.add(uniq);
            deps.push({
              ecosystem: 'PyPI',
              name: kv[1],
              version,
              rawVersion: verM[1],
              dev: section !== 'tool.poetry.dependencies',
              source: 'manifest',
            });
          }
        }
      }
    }
  }
  return deps;
}

export function parseCargoToml(raw) {
  const deps = [];
  let section = '';
  for (const lineRaw of String(raw || '').split(/\r?\n/)) {
    const line = lineRaw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const secM = line.match(/^\[([^\]]+)\]$/);
    if (secM) {
      section = secM[1].trim();
      continue;
    }
    if (section !== 'dependencies' && section !== 'dev-dependencies') continue;
    const kv = line.match(/^([A-Za-z0-9_\-]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    const verM = kv[2].match(/(?:version\s*=\s*)?["']([^"']+)["']/);
    const ver = verM ? cleanSemver(verM[1]) : '';
    if (ver) {
      deps.push({
        ecosystem: 'crates.io',
        name: kv[1],
        version: ver,
        rawVersion: verM[1],
        dev: section === 'dev-dependencies',
        source: 'manifest',
      });
    }
  }
  return deps;
}

export function parseCargoLock(raw) {
  const deps = [];
  const seen = new Set();
  const blocks = String(raw || '').split(/\[\[package\]\]/);
  for (let i = 1; i < blocks.length; i++) {
    const block = blocks[i];
    const nameM = block.match(/^\s*name\s*=\s*"([^"]+)"/m);
    const verM = block.match(/^\s*version\s*=\s*"([^"]+)"/m);
    const sourceM = block.match(/^\s*source\s*=\s*"([^"]+)"/m);
    // 跳过无 source 的本地 workspace 成员包
    if (!nameM || !verM || !sourceM) continue;
    const version = cleanSemver(verM[1]);
    if (!version) continue;
    const key = `${nameM[1]}@${version}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deps.push({
      ecosystem: 'crates.io',
      name: nameM[1],
      version,
      rawVersion: version,
      dev: false,
      source: 'lockfile',
    });
  }
  return deps;
}

const SUPPORTED_FILES = {
  'package.json': { ecosystem: 'npm', source: 'manifest', maxBytes: MAX_MANIFEST_BYTES, parse: (raw) => parsePackageJson(raw).dependencies },
  'package-lock.json': { ecosystem: 'npm', source: 'lockfile', maxBytes: MAX_LOCKFILE_BYTES, parse: parsePackageLockJson },
  'bun.lock': { ecosystem: 'npm', source: 'lockfile', maxBytes: MAX_LOCKFILE_BYTES, parse: parseBunLock },
  'go.mod': { ecosystem: 'Go', source: 'manifest', maxBytes: MAX_MANIFEST_BYTES, parse: parseGoMod },
  'go.sum': { ecosystem: 'Go', source: 'lockfile', maxBytes: MAX_LOCKFILE_BYTES, parse: parseGoSum },
  'requirements.txt': { ecosystem: 'PyPI', source: 'manifest', maxBytes: MAX_MANIFEST_BYTES, parse: parseRequirementsTxt },
  'pyproject.toml': { ecosystem: 'PyPI', source: 'manifest', maxBytes: MAX_MANIFEST_BYTES, parse: parsePyprojectToml },
  'Cargo.toml': { ecosystem: 'crates.io', source: 'manifest', maxBytes: MAX_MANIFEST_BYTES, parse: parseCargoToml },
  'Cargo.lock': { ecosystem: 'crates.io', source: 'lockfile', maxBytes: MAX_LOCKFILE_BYTES, parse: parseCargoLock },
};

function isPlainConfigObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function clampIntConfig(raw, fallback, min, max) {
  if (
    raw === null ||
    raw === undefined ||
    typeof raw === 'boolean' ||
    typeof raw === 'object' ||
    (typeof raw === 'string' && raw.trim() === '')
  ) {
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), min), max);
}

/** 合并 ctx.config / activate(ctx.config) 与默认依赖扫描和审计配置。 */
export function resolvePluginConfig(ctx) {
  const baseCfg = isPlainConfigObject(pluginContext?.config) ? pluginContext.config : {};
  const callCfg = isPlainConfigObject(ctx?.config) ? ctx.config : {};
  const raw = { ...baseCfg, ...callCfg };
  return {
    maxDepth: clampIntConfig(raw.maxDepth, 4, 1, 10),
    maxPackages: clampIntConfig(raw.maxPackages, 300, 50, 2000),
    preferLockfiles: typeof raw.preferLockfiles === 'boolean' ? raw.preferLockfiles : true,
  };
}

async function collectManifests(targetDir, options = {}) {
  const recursive = options.recursive !== false;
  const maxDepth = recursive ? clampIntConfig(options.maxDepth, 4, 0, 10) : 0;
  const preferLockfiles = options.preferLockfiles !== false;

  const manifests = [];
  const rawDeps = [];
  const parseWarnings = [];

  const walkDir = async (dir, depth) => {
    if (manifests.length >= MAX_DISCOVERED_FILES) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    const subDirs = [];
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < maxDepth && !SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) {
          subDirs.push(full);
        }
        continue;
      }
      if (!e.isFile()) continue;
      const spec = SUPPORTED_FILES[e.name];
      if (!spec) continue;
      if (manifests.length >= MAX_DISCOVERED_FILES) break;

      const relFile = path.relative(targetDir, full) || e.name;
      try {
        const lst = await lstat(full);
        if (lst.isSymbolicLink() || !lst.isFile()) continue;
        if (lst.size > spec.maxBytes) {
          parseWarnings.push(`${relFile} 超过 ${Math.round(spec.maxBytes / (1024 * 1024))}MB 限制，已跳过`);
          continue;
        }
        const raw = await readFile(full, 'utf8');
        const parsedDeps = spec.parse(raw);
        manifests.push({
          file: relFile,
          ecosystem: spec.ecosystem,
          source: spec.source,
          count: parsedDeps.length,
        });
        for (const d of parsedDeps) {
          rawDeps.push({ ...d, manifest: relFile, dirKey: path.dirname(relFile) });
        }
      } catch (err) {
        parseWarnings.push(`解析 ${relFile} 失败：${err?.message || String(err)}`);
      }
    }

    for (const sd of subDirs) {
      if (manifests.length >= MAX_DISCOVERED_FILES) break;
      await walkDir(sd, depth + 1);
    }
  };

  await walkDir(targetDir, 0);

  // 同目录同生态下：preferLockfiles=true 时优先以锁文件精确版本覆盖 manifest 范围版本；
  // preferLockfiles=false 时保留 manifest 声明优先，不覆盖 manifest，同时仍保留纯 lockfile 仓库与传递依赖
  const lockedNamesByDirEco = new Set();
  const manifestNamesByDirEco = new Set();
  for (const d of rawDeps) {
    const scopeKey = `${d.dirKey}|${d.ecosystem}|${d.name}`;
    if (d.source === 'lockfile' && d.version) {
      lockedNamesByDirEco.add(scopeKey);
    } else if (d.source === 'manifest') {
      manifestNamesByDirEco.add(scopeKey);
    }
  }

  const deduped = [];
  const seenDep = new Set();
  for (const d of rawDeps) {
    const scopeKey = `${d.dirKey}|${d.ecosystem}|${d.name}`;
    if (preferLockfiles) {
      if (d.source === 'manifest' && lockedNamesByDirEco.has(scopeKey)) {
        continue;
      }
    } else if (d.source === 'lockfile' && manifestNamesByDirEco.has(scopeKey)) {
      continue;
    }
    const key = `${d.ecosystem}|${d.name}|${d.version || d.rawVersion}`;
    if (seenDep.has(key)) continue;
    seenDep.add(key);
    deduped.push({
      ecosystem: d.ecosystem,
      name: d.name,
      version: d.version,
      rawVersion: d.rawVersion,
      dev: Boolean(d.dev),
      source: d.source,
      manifest: d.manifest,
    });
  }

  const ecosystemBreakdown = {};
  for (const d of deduped) {
    ecosystemBreakdown[d.ecosystem] = (ecosystemBreakdown[d.ecosystem] || 0) + 1;
  }

  return { manifests, dependencies: deduped, ecosystemBreakdown, warnings: parseWarnings };
}

function classifyOsvSeverity(vuln) {
  const dbSev = String(vuln?.database_specific?.severity || '').toUpperCase();
  if (dbSev === 'CRITICAL') return 'critical';
  if (dbSev === 'HIGH') return 'high';
  if (dbSev === 'MODERATE' || dbSev === 'MEDIUM') return 'medium';
  if (dbSev === 'LOW') return 'low';
  if (Array.isArray(vuln?.severity)) {
    for (const s of vuln.severity) {
      const num = Number(s?.score);
      if (Number.isFinite(num)) {
        if (num >= 9.0) return 'critical';
        if (num >= 7.0) return 'high';
        if (num >= 4.0) return 'medium';
        if (num > 0) return 'low';
      }
    }
  }
  return 'unknown';
}

export async function activate(context) {
  pluginContext = context || null;
}

export async function deactivate() {
  pluginContext = null;
}

export const tools = {
  async scan_dependencies(args = {}, ctx = {}) {
    const rootPath = projectRootFrom(ctx);
    if (!rootPath) throw new Error('缺少项目工作区路径 context.project.rootPath');
    const dir = resolveInsideWorkspace(rootPath, args.subDir || '.');
    const dirInfo = await stat(dir);
    if (!dirInfo.isDirectory()) {
      throw new Error('subDir 必须是工作区内的有效目录');
    }
    const cfg = resolvePluginConfig(ctx);
    const maxDepth =
      args.maxDepth !== undefined && args.maxDepth !== null
        ? clampIntConfig(args.maxDepth, cfg.maxDepth, 0, 10)
        : cfg.maxDepth;
    const { manifests, dependencies, ecosystemBreakdown, warnings } = await collectManifests(dir, {
      recursive: args.recursive,
      maxDepth,
      preferLockfiles: cfg.preferLockfiles,
    });
    return {
      directory: args.subDir || '.',
      manifests,
      ecosystemBreakdown,
      totalDependencies: dependencies.length,
      truncated: dependencies.length > cfg.maxPackages,
      dependencies: dependencies.slice(0, cfg.maxPackages),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  },

  async audit_vulnerabilities(args = {}, ctx = {}) {
    const rootPath = projectRootFrom(ctx);
    if (!rootPath) throw new Error('缺少项目工作区路径 context.project.rootPath');
    const dir = resolveInsideWorkspace(rootPath, args.subDir || '.');
    const dirInfo = await stat(dir);
    if (!dirInfo.isDirectory()) {
      throw new Error('subDir 必须是工作区内的有效目录');
    }
    const cfg = resolvePluginConfig(ctx);
    const maxDepth =
      args.maxDepth !== undefined && args.maxDepth !== null
        ? clampIntConfig(args.maxDepth, cfg.maxDepth, 0, 10)
        : cfg.maxDepth;
    const { manifests, dependencies, ecosystemBreakdown, warnings } = await collectManifests(dir, {
      recursive: args.recursive,
      maxDepth,
      preferLockfiles: cfg.preferLockfiles,
    });
    const allQueryable = dependencies.filter((d) => d.version && !d.rawVersion.includes('*'));
    const queryable = allQueryable.slice(0, cfg.maxPackages);
    if (queryable.length === 0) {
      return {
        manifests,
        ecosystemBreakdown,
        auditedCount: 0,
        totalQueryable: 0,
        vulnerableCount: 0,
        severityBreakdown: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
        findings: [],
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    }

    const osvUrl = assertSafeHttpBaseUrl(
      process.env.OSV_API_URL || 'https://api.osv.dev/v1/querybatch',
      'OSV_API_URL',
    );

    const findings = [];
    const severityBreakdown = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 };
    let batchCount = 0;

    for (let offset = 0; offset < queryable.length; offset += OSV_BATCH_SIZE) {
      const batch = queryable.slice(offset, offset + OSV_BATCH_SIZE);
      batchCount += 1;
      let res;
      try {
        res = await fetch(osvUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            queries: batch.map((d) => ({
              version: d.version,
              package: { name: d.name, ecosystem: d.ecosystem },
            })),
          }),
          redirect: 'error',
          signal: AbortSignal.timeout(15_000),
        });
      } catch (err) {
        throw new Error(`OSV.dev 网络请求失败：${String(err?.message || err)}`);
      }

      if (!res.ok) {
        const errText = await readBoundedText(res, 1024).catch(() => '');
        throw new Error(`OSV.dev 查询失败 (${res.status})：${errText.trim().slice(0, 160) || res.statusText}`);
      }
      const parsed = await readBoundedJson(res);
      if (parsed !== null && !Array.isArray(parsed?.results)) {
        throw new Error('OSV.dev 响应格式异常：缺少 results 数组');
      }
      const results = Array.isArray(parsed?.results) ? parsed.results : [];

      for (let i = 0; i < batch.length; i += 1) {
        const vulns = Array.isArray(results[i]?.vulns) ? results[i].vulns : [];
        if (vulns.length > 0) {
          const normalizedVulns = vulns.map((v) => {
            const sev = classifyOsvSeverity(v);
            severityBreakdown[sev] = (severityBreakdown[sev] || 0) + 1;
            return {
              id: v.id,
              severity: sev,
              ...(v.summary ? { summary: String(v.summary).slice(0, 200) } : {}),
              ...(Array.isArray(v.aliases) && v.aliases.length > 0 ? { aliases: v.aliases.slice(0, 5) } : {}),
              modified: v.modified || null,
            };
          });
          findings.push({
            ecosystem: batch[i].ecosystem,
            package: batch[i].name,
            version: batch[i].version,
            source: batch[i].source,
            manifest: batch[i].manifest,
            vulnerabilities: normalizedVulns,
          });
        }
      }
    }

    return {
      manifests,
      ecosystemBreakdown,
      auditedCount: queryable.length,
      totalQueryable: allQueryable.length,
      batchCount,
      truncated: allQueryable.length > cfg.maxPackages,
      vulnerableCount: findings.length,
      severityBreakdown,
      findings,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  },
};

async function renderPkgAuditPanel(ctx = {}) {
  const state = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
  const subDir = String(state.subDir || '.').trim() || '.';
  const rootPath = projectRootFrom(ctx);
  let localManifests = [];
  let totalDeps = 0;
  let ecosystemBreakdown = {};
  if (rootPath) {
    try {
      const cfg = resolvePluginConfig(ctx);
      const scanDir = resolveInsideWorkspace(rootPath, subDir);
      const collected = await collectManifests(scanDir, {
        recursive: true,
        maxDepth: cfg.maxDepth,
        preferLockfiles: cfg.preferLockfiles,
      });
      localManifests = collected.manifests;
      totalDeps = collected.dependencies.length;
      ecosystemBreakdown = collected.ecosystemBreakdown;
    } catch {
      // 忽略不存在或不可读的工作区子目录
    }
  }
  const probe = state.lastProbe || null;
  const vulnCount = probe?.vulnerableCount ?? null;

  const listNodes = [];
  if (probe && !probe.ok) {
    listNodes.push({ type: 'text', text: `审计异常：${probe.error}`, size: 'sm', tone: 'danger', wrap: true });
  } else if (probe?.findings?.length > 0) {
    for (const item of probe.findings.slice(0, 6)) {
      listNodes.push({
        type: 'list_item',
        title: `${item.package}@${item.version}`,
        subtitle: item.vulnerabilities.map((v) => `${v.id}${v.severity && v.severity !== 'unknown' ? `(${v.severity})` : ''}`).join(', '),
        meta: item.ecosystem,
        tone: 'danger',
      });
    }
  } else if (localManifests.length > 0) {
    for (const m of localManifests.slice(0, 8)) {
      listNodes.push({
        type: 'list_item',
        title: m.file,
        subtitle: `${m.ecosystem} · ${m.source === 'lockfile' ? '锁文件精确版本' : '声明清单'}`,
        meta: `${m.count} 项`,
        tone: m.source === 'lockfile' ? 'accent' : 'default',
      });
    }
  } else {
    listNodes.push({
      type: 'empty',
      title: '未发现依赖清单或锁文件',
      subtitle: '支持递归扫描 package.json / package-lock.json / bun.lock / go.mod / go.sum / Cargo.toml / Cargo.lock / pyproject.toml / requirements.txt',
    });
  }

  const ecoSummary = Object.keys(ecosystemBreakdown).join(' / ') || '无清单';

  return {
    badgeText: vulnCount !== null ? (vulnCount > 0 ? `${vulnCount} 风险` : '安全') : `${totalDeps}`,
    state: { ...state, subDir },
    view: {
      type: 'column',
      gap: 10,
      children: [
        {
          type: 'row',
          justify: 'between',
          align: 'center',
          children: [
            {
              type: 'row',
              gap: 8,
              align: 'center',
              children: [
                { type: 'text', text: 'Monorepo 锁文件盘点 · OSV 分片漏洞核验', size: 'xs', tone: 'muted' },
              ],
            },
            {
              type: 'badge',
              text: vulnCount !== null ? (vulnCount > 0 ? `发现 ${vulnCount} 个风险包` : 'OSV 零已知风险') : `${localManifests.length} 份清单`,
              tone: vulnCount !== null ? (vulnCount > 0 ? 'danger' : 'success') : 'accent',
            },
          ],
        },
        {
          type: 'row',
          gap: 8,
          children: [
            {
              type: 'stat',
              grow: 1,
              label: '去重依赖总数',
              value: `${totalDeps}`,
              meta: ecoSummary,
            },
            {
              type: 'stat',
              label: 'OSV 漏洞排查',
              value: vulnCount !== null ? `${vulnCount}` : '待审计',
              meta: probe?.updatedAt || '点击下方联网核验',
              tone: vulnCount && vulnCount > 0 ? 'danger' : 'default',
            },
          ],
        },
        {
          type: 'input',
          field: 'subDir',
          label: '扫描目录（相对工作区）',
          placeholder: '.（递归扫描全仓 Monorepo）或 apps/backend',
          value: subDir,
          action: { type: 'dispatch', handler: 'probe' },
        },
        {
          type: 'button',
          label: '联网执行 OSV 漏洞审计',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        ...listNodes,
        { type: 'divider' },
        {
          type: 'card',
          title: '安全治理快捷指令',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '生成 CVE 修复与升级建议',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: `请调用 pkg-audit 审计工作区目录 "${subDir}" 的全部依赖与锁文件漏洞，按严重度列出受影响包及最小破坏升级方案。`,
              },
            },
            {
              type: 'button',
              label: '盘点子模块与多语言依赖',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请结合 pkg-audit 递归盘点仓库根目录与各 Monorepo 子模块的依赖结构，检查是否存在过时或冗余依赖。',
              },
            },
          ],
        },
      ],
    },
  };
}

export const slots = {
  panel: {
    async render(ctx = {}) {
      return renderPkgAuditPanel(ctx);
    },
    async action(handler, payload = {}, ctx = {}) {
      const nextState = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      const submittedSubDir = payload?.field === 'subDir' ? payload.value : payload?.subDir;
      const subDir = String(submittedSubDir || nextState.subDir || '.').trim() || '.';
      nextState.subDir = subDir;
      if (handler === 'probe') {
        try {
          const res = await tools.audit_vulnerabilities({ subDir }, ctx);
          nextState.lastProbe = {
            ok: true,
            auditedCount: res.auditedCount,
            vulnerableCount: res.vulnerableCount,
            severityBreakdown: res.severityBreakdown,
            findings: res.findings || [],
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = await renderPkgAuditPanel({ ...ctx, state: nextState });
          return {
            ...rendered,
            toast: res.vulnerableCount > 0 ? `发现 ${res.vulnerableCount} 个存在已知漏洞的依赖` : `已审计 ${res.auditedCount} 项依赖，未发现已知漏洞`,
          };
        } catch (err) {
          nextState.lastProbe = {
            ok: false,
            error: err?.message || String(err),
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = await renderPkgAuditPanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `审计失败：${nextState.lastProbe.error}` };
        }
      }
      return renderPkgAuditPanel({ ...ctx, state: nextState });
    },
  },
};
