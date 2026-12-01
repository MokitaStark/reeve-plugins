import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  extractGoImports,
  extractJsTsImports,
  extractPythonImports,
  extractRustImports,
  stripCStyleComments,
  stripPythonCommentsAndDocstrings,
} from './parsers.mjs';
import {
  buildMermaidDiagram,
  buildPanelView,
  buildStudioView,
  dirGroupForFile,
  quickDetectProjectMarkers,
  summarizeForUi,
} from './views.mjs';

const MAX_SCAN_FILE_BYTES = 512 * 1024;
const DEFAULT_MAX_FILES = 1500;
const MAX_ALLOWED_FILES = 5000;
const DEFAULT_MAX_DEPTH = 4;
const MAX_ALLOWED_DEPTH = 10;
const DEFAULT_TOP_N = 10;
const DEFAULT_LARGE_FILE_LINES = 400;
const DEFAULT_MAX_CYCLES = 50;
const DEFAULT_MAX_MERMAID_EDGES = 40;

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.reeve',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.output',
  'coverage',
  'vendor',
  'target',
  '.venv',
  'venv',
  '__pycache__',
  '.cache',
  '.turbo',
  'out',
  '.idea',
  '.vscode',
]);

const JS_TS_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.vue',
  '.svelte',
]);

const SUPPORTED_EXTENSIONS = new Set([...JS_TS_EXTENSIONS, '.go', '.py', '.rs']);

const JS_RESOLVE_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte', '.json'];

const DEBT_MARKER_RE = /\b(TODO|FIXME|HACK|XXX)\b[:\s-]*(.*)/i;

let pluginContext = null;
const workspaceArchCache = new Map();

function projectRootFrom(ctx) {
  return ctx?.project?.rootPath || pluginContext?.project?.rootPath || '';
}

function toPosixPath(relPath) {
  return String(relPath || '').split(path.sep).join('/');
}

function isPlainConfigObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function clampInt(raw, fallback, min, max) {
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

function pathExistsOrSymlink(targetPath) {
  try {
    lstatSync(targetPath);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
}

function assertNotOutsideOrDanglingSymlinkSync(targetPath, realRoot, errorMsg) {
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
    } catch (err) {
      if (err?.code === 'ENOENT') {
        throw new Error(errorMsg);
      }
      throw err;
    }
    const relTarget = path.relative(realRoot, realTarget);
    if (relTarget.startsWith('..') || path.isAbsolute(relTarget)) {
      throw new Error(errorMsg);
    }
  }
}

export function resolveInsideWorkspace(rootPath, subPath = '.') {
  if (!rootPath || !String(rootPath).trim()) {
    throw new Error('缺少项目工作区路径 context.project.rootPath');
  }
  const rawSub = String(subPath || '.');
  if (rawSub.includes('\0') || String(rootPath).includes('\0')) {
    throw new Error('路径包含非法空字节');
  }
  const base = path.resolve(String(rootPath));
  const resolved = path.resolve(base, rawSub);
  const rel = path.relative(base, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('不允许访问项目工作区之外的路径');
  }
  const realRoot = existsSync(base) ? realpathSync(base) : base;
  let probe = resolved;
  while (probe && probe !== path.dirname(probe) && !pathExistsOrSymlink(probe)) {
    probe = path.dirname(probe);
  }
  if (pathExistsOrSymlink(probe)) {
    assertNotOutsideOrDanglingSymlinkSync(
      probe,
      realRoot,
      '不允许通过符号链接访问项目工作区之外的路径',
    );
    const realProbe = realpathSync(probe);
    const relReal = path.relative(realRoot, realProbe);
    if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
      throw new Error('不允许通过符号链接访问项目工作区之外的路径');
    }
  }
  assertNotOutsideOrDanglingSymlinkSync(
    resolved,
    realRoot,
    '不允许通过符号链接访问项目工作区之外的路径',
  );
  return { base, realRoot, resolved, relative: toPosixPath(rel || '.') };
}

function isProbablyBinaryBuffer(buf) {
  const sampleLen = Math.min(buf.length, 1024);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

async function readTextFileSafe(filePath) {
  const st = await stat(filePath);
  if (!st.isFile() || st.size > MAX_SCAN_FILE_BYTES) return null;
  const buf = await readFile(filePath);
  if (isProbablyBinaryBuffer(buf)) return null;
  return { text: buf.toString('utf8'), bytes: st.size };
}

export function isTestFile(relPath) {
  const norm = toPosixPath(relPath).toLowerCase();
  const base = path.posix.basename(norm);
  if (/\.(?:test|spec)\.[a-z0-9]+$/.test(base)) return true;
  if (base.endsWith('_test.go')) return true;
  if (/^test_.*\.py$/.test(base) || /_test\.py$/.test(base)) return true;
  if (norm.includes('/__tests__/') || norm.startsWith('__tests__/')) return true;
  if (norm.includes('/tests/') || norm.startsWith('tests/')) return true;
  return false;
}

function isEntrypointOrConfigFile(relPath) {
  const norm = toPosixPath(relPath).toLowerCase();
  const base = path.posix.basename(norm);
  if (isTestFile(norm)) return true;
  if (
    /^(?:main|index|app|server|cli|mod|lib|__init__|__main__|setup|manage|wsgi|asgi|route|page|layout|loading|error|middleware)\.[a-z0-9]+$/.test(
      base,
    )
  ) {
    return true;
  }
  if (/\.config\.[a-z0-9]+$/.test(base) || base.startsWith('vite.') || base.startsWith('next.') || base.startsWith('tailwind.')) {
    return true;
  }
  if (norm.includes('/cmd/') || norm.startsWith('cmd/') || norm.includes('/bin/') || norm.startsWith('bin/')) {
    return true;
  }
  return false;
}

function parseJsoncLoose(raw) {
  const noComments = stripCStyleComments(raw);
  const noTrailingCommas = noComments.replace(/,\s*([}\]])/g, '$1');
  return JSON.parse(noTrailingCommas);
}

function collectAncestorDirs(baseRoot, startDir) {
  const base = path.resolve(baseRoot);
  const dirs = [];
  let cur = path.resolve(startDir);
  while (true) {
    const rel = path.relative(base, cur);
    if (rel.startsWith('..') || path.isAbsolute(rel)) break;
    dirs.push(cur);
    if (cur === base) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return dirs;
}

async function loadTsPathAliases(baseRoot, scanDir) {
  const aliases = [];
  const searchDirs = collectAncestorDirs(baseRoot, scanDir);
  for (const dir of searchDirs) {
    const dirRel = toPosixPath(path.relative(baseRoot, dir)) || '.';
    for (const cfgName of ['tsconfig.json', 'jsconfig.json']) {
      const cfgPath = path.join(dir, cfgName);
      if (!existsSync(cfgPath)) continue;
      try {
        const raw = await readFile(cfgPath, 'utf8');
        const parsed = parseJsoncLoose(raw);
        const co = parsed?.compilerOptions;
        if (!co || typeof co !== 'object') continue;
        const rawBaseUrl = typeof co.baseUrl === 'string' ? co.baseUrl : '.';
        const resolvedBaseUrl =
          dirRel === '.' ? rawBaseUrl : path.posix.join(dirRel, rawBaseUrl);
        const pathsObj = co.paths && typeof co.paths === 'object' ? co.paths : {};
        for (const [pattern, targets] of Object.entries(pathsObj)) {
          if (!Array.isArray(targets) || targets.length === 0) continue;
          const starIdx = pattern.indexOf('*');
          aliases.push({
            pattern,
            prefix: starIdx >= 0 ? pattern.slice(0, starIdx) : pattern,
            suffix: starIdx >= 0 ? pattern.slice(starIdx + 1) : '',
            hasWildcard: starIdx >= 0,
            baseUrl: resolvedBaseUrl,
            targets: targets.filter((t) => typeof t === 'string'),
          });
        }
        if (aliases.length > 0) return aliases;
      } catch {
        // 忽略无法解析的 tsconfig/jsconfig
      }
    }
  }
  return aliases;
}

function parseGoModulePath(goModContent) {
  const m = String(goModContent || '').match(/^\s*module\s+([^\s]+)\s*$/m);
  return m ? m[1].replace(/^"|"$/g, '').trim() : '';
}

function resolveJsCandidate(candidateRel, allFileSet) {
  const clean = toPosixPath(path.posix.normalize(candidateRel)).replace(/^\.\//, '');
  if (!clean || clean.startsWith('..')) return null;
  if (allFileSet.has(clean)) return clean;

  // TypeScript NodeNext ESM 习惯：import './foo.js' 实际指向 './foo.ts' / './foo.tsx'
  const ext = path.posix.extname(clean).toLowerCase();
  if (ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs') {
    const stem = clean.slice(0, -ext.length);
    const swapExts =
      ext === '.mjs'
        ? ['.mts', '.ts', '.tsx']
        : ext === '.cjs'
          ? ['.cts', '.ts']
          : ['.ts', '.tsx', '.mts', '.vue', '.svelte'];
    for (const alt of swapExts) {
      if (allFileSet.has(`${stem}${alt}`)) return `${stem}${alt}`;
    }
  }

  for (const tryExt of JS_RESOLVE_EXTS) {
    if (allFileSet.has(`${clean}${tryExt}`)) return `${clean}${tryExt}`;
  }
  for (const tryExt of JS_RESOLVE_EXTS) {
    const indexPath = `${clean}/index${tryExt}`;
    if (allFileSet.has(indexPath)) return indexPath;
  }
  return null;
}

function resolveJsImport(sourceRel, specifier, allFileSet, tsAliases) {
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    const joined = path.posix.join(path.posix.dirname(sourceRel), specifier);
    return resolveJsCandidate(joined, allFileSet);
  }
  for (const alias of tsAliases) {
    if (alias.hasWildcard) {
      if (specifier.startsWith(alias.prefix) && specifier.endsWith(alias.suffix)) {
        const matched = specifier.slice(alias.prefix.length, specifier.length - alias.suffix.length);
        for (const targetPat of alias.targets) {
          const replaced = targetPat.replace('*', matched);
          const joined = path.posix.join(alias.baseUrl || '.', replaced);
          const hit = resolveJsCandidate(joined, allFileSet);
          if (hit) return hit;
        }
      }
    } else if (specifier === alias.pattern) {
      for (const targetPat of alias.targets) {
        const joined = path.posix.join(alias.baseUrl || '.', targetPat);
        const hit = resolveJsCandidate(joined, allFileSet);
        if (hit) return hit;
      }
    }
  }
  return null;
}

function resolvePythonImport(sourceRel, imp, allFileSet) {
  const hits = [];
  const tryPy = (modPath) => {
    const clean = toPosixPath(path.posix.normalize(modPath)).replace(/^\.\//, '');
    if (!clean || clean.startsWith('..')) return null;
    if (allFileSet.has(`${clean}.py`)) return `${clean}.py`;
    if (allFileSet.has(`${clean}/__init__.py`)) return `${clean}/__init__.py`;
    return null;
  };

  if (imp.dots) {
    let baseDir = path.posix.dirname(sourceRel);
    for (let d = 1; d < imp.dots.length; d += 1) {
      baseDir = path.posix.dirname(baseDir);
    }
    const modParts = imp.module ? imp.module.split('.').filter(Boolean) : [];
    const baseCandidate = modParts.length > 0 ? path.posix.join(baseDir, ...modParts) : baseDir;
    const direct = tryPy(baseCandidate);
    if (direct) {
      hits.push(direct);
    } else if (imp.names.length > 0) {
      for (const name of imp.names) {
        const subHit = tryPy(path.posix.join(baseCandidate, name));
        if (subHit) hits.push(subHit);
      }
    }
    return hits;
  }

  const modParts = imp.module.split('.').filter(Boolean);
  if (modParts.length === 0) return hits;
  const rootCandidate = path.posix.join(...modParts);
  const direct = tryPy(rootCandidate) || tryPy(path.posix.join('src', rootCandidate));
  if (direct) {
    hits.push(direct);
  } else if (imp.names.length > 0) {
    for (const name of imp.names) {
      const sub = tryPy(path.posix.join(rootCandidate, name)) || tryPy(path.posix.join('src', rootCandidate, name));
      if (sub) hits.push(sub);
    }
  }
  return hits;
}

function resolveRustImport(sourceRel, imp, allFileSet) {
  const sourceDir = path.posix.dirname(sourceRel);
  if (imp.kind === 'mod') {
    const c1 = toPosixPath(path.posix.join(sourceDir, `${imp.target}.rs`));
    if (allFileSet.has(c1)) return c1;
    const c2 = toPosixPath(path.posix.join(sourceDir, imp.target, 'mod.rs'));
    if (allFileSet.has(c2)) return c2;
    return null;
  }
  if (imp.kind === 'crate') {
    const segs = sourceRel.split('/');
    const srcIdx = segs.lastIndexOf('src');
    const crateSrcRoot = srcIdx >= 0 ? segs.slice(0, srcIdx + 1).join('/') : 'src';
    const parts = imp.target.split('::').filter(Boolean);
    for (let len = parts.length; len >= 1; len -= 1) {
      const prefix = path.posix.join(crateSrcRoot, ...parts.slice(0, len));
      if (allFileSet.has(`${prefix}.rs`)) return `${prefix}.rs`;
      if (allFileSet.has(`${prefix}/mod.rs`)) return `${prefix}/mod.rs`;
    }
  }
  return null;
}

function countLinesAndDebt(text, ext) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const stripped = ext === '.py' ? stripPythonCommentsAndDocstrings(text) : stripCStyleComments(text);
  const strippedLines = stripped.replace(/\r\n/g, '\n').split('\n');

  let codeLines = 0;
  for (const l of strippedLines) {
    if (l.trim().length > 0) codeLines += 1;
  }

  const debtSamples = [];
  let debtCount = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const m = line.match(DEBT_MARKER_RE);
    if (m) {
      debtCount += 1;
      if (debtSamples.length < 3) {
        debtSamples.push({
          line: i + 1,
          tag: m[1].toUpperCase(),
          text: String(m[2] || '').trim().slice(0, 80),
        });
      }
    }
  }

  return {
    totalLines: lines.length,
    codeLines,
    debtCount,
    debtSamples,
  };
}

/** 合并 ctx.config / activate(ctx.config) 与默认架构扫描和影响分析配置。 */
export function resolvePluginConfig(ctx) {
  const baseCfg = isPlainConfigObject(pluginContext?.config) ? pluginContext.config : {};
  const callCfg = isPlainConfigObject(ctx?.config) ? ctx.config : {};
  const raw = { ...baseCfg, ...callCfg };
  return {
    maxFiles: clampInt(raw.maxFiles, DEFAULT_MAX_FILES, 100, MAX_ALLOWED_FILES),
    defaultImpactDepth: clampInt(raw.defaultImpactDepth, DEFAULT_MAX_DEPTH, 1, MAX_ALLOWED_DEPTH),
    includeTestsInGraph: typeof raw.includeTestsInGraph === 'boolean' ? raw.includeTestsInGraph : true,
  };
}

/**
 * 扫描并构建项目内部模块依赖图（零外部依赖、纯只读）。
 */
export async function buildProjectGraph(rootPath, options = {}) {
  const target = resolveInsideWorkspace(rootPath, options.subDir || '.');
  const maxFiles = clampInt(options.maxFiles, DEFAULT_MAX_FILES, 1, MAX_ALLOWED_FILES);
  const includeTestsInGraph = options.includeTestsInGraph !== false;

  const sourceFiles = [];
  const goMods = [];

  async function walk(dir) {
    if (sourceFiles.length >= maxFiles) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (sourceFiles.length >= maxFiles) break;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        await walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase();
      if (lower === 'go.mod') {
        goMods.push(full);
        continue;
      }
      if (lower.includes('.min.') || lower.endsWith('.d.ts')) continue;
      const ext = path.extname(lower);
      if (!SUPPORTED_EXTENSIONS.has(ext)) continue;
      if (!includeTestsInGraph && isTestFile(toPosixPath(path.relative(target.base, full)))) continue;
      sourceFiles.push(full);
    }
  }

  await walk(target.resolved);

  // 向上收集从 subDir 到项目根之间所有祖先目录中的 go.mod（支持 Monorepo 子目录扫描）
  for (const ancDir of collectAncestorDirs(target.base, target.resolved)) {
    const ancGoMod = path.join(ancDir, 'go.mod');
    if (existsSync(ancGoMod) && !goMods.includes(ancGoMod)) {
      goMods.push(ancGoMod);
    }
  }

  const tsAliases = await loadTsPathAliases(target.base, target.resolved);

  const goModules = [];
  for (const modFile of goMods) {
    try {
      const content = await readFile(modFile, 'utf8');
      const modulePath = parseGoModulePath(content);
      if (modulePath) {
        const modDirRel = toPosixPath(path.relative(target.base, path.dirname(modFile))) || '.';
        goModules.push({ modDirRel, modulePath });
      }
    } catch {
      // 忽略无法读取的 go.mod
    }
  }
  goModules.sort((a, b) => b.modDirRel.length - a.modDirRel.length);

  const fileContents = new Map();
  const fileMeta = new Map();
  const allFileSet = new Set();
  const goPkgNonTestFiles = new Map();

  for (const fullPath of sourceFiles) {
    const readRes = await readTextFileSafe(fullPath);
    if (!readRes) continue;
    const rel = toPosixPath(path.relative(target.base, fullPath));
    const ext = path.extname(rel).toLowerCase();
    allFileSet.add(rel);
    fileContents.set(rel, readRes.text);
    const metrics = countLinesAndDebt(readRes.text, ext);
    fileMeta.set(rel, {
      file: rel,
      ext,
      bytes: readRes.bytes,
      isTest: isTestFile(rel),
      ...metrics,
    });
    if (ext === '.go' && !isTestFile(rel)) {
      const pkgDir = path.posix.dirname(rel);
      if (!goPkgNonTestFiles.has(pkgDir)) goPkgNonTestFiles.set(pkgDir, []);
      goPkgNonTestFiles.get(pkgDir).push(rel);
    }
  }

  for (const list of goPkgNonTestFiles.values()) {
    list.sort();
  }

  const nodes = [...allFileSet].sort();
  const adj = new Map();
  const revAdj = new Map();
  const edgeMeta = new Map();
  const goPackageImporters = new Map();
  const goFileInternalPkgImports = new Map();

  for (const n of nodes) {
    adj.set(n, new Set());
    revAdj.set(n, new Set());
  }

  const addEdge = (from, to, typeOnly = false) => {
    if (!from || !to || !allFileSet.has(to)) return;
    const key = `${from}->${to}`;
    if (!adj.get(from).has(to)) {
      adj.get(from).add(to);
      revAdj.get(to).add(from);
      edgeMeta.set(key, { from, to, typeOnly: Boolean(typeOnly) });
    } else if (!typeOnly && edgeMeta.get(key)?.typeOnly) {
      edgeMeta.get(key).typeOnly = false;
    }
  };

  // 先提取每个 Go 文件的内部包导入，方便后续精准连边
  for (const rel of nodes) {
    if (!rel.endsWith('.go')) continue;
    const sourceMod = goModules.find(
      (m) => m.modDirRel === '.' || rel === m.modDirRel || rel.startsWith(`${m.modDirRel}/`),
    );
    if (!sourceMod) continue;
    const rawImports = extractGoImports(fileContents.get(rel));
    const pkgTargets = [];
    for (const impPath of rawImports) {
      const matchedMod = goModules.find(
        (m) => impPath === m.modulePath || impPath.startsWith(`${m.modulePath}/`),
      );
      if (!matchedMod) continue;
      const suffix = impPath === matchedMod.modulePath ? '' : impPath.slice(matchedMod.modulePath.length + 1);
      const targetPkgDir =
        matchedMod.modDirRel === '.'
          ? suffix || '.'
          : suffix
            ? `${matchedMod.modDirRel}/${suffix}`
            : matchedMod.modDirRel;
      if (targetPkgDir === path.posix.dirname(rel)) continue;
      pkgTargets.push(targetPkgDir);
    }
    goFileInternalPkgImports.set(rel, [...new Set(pkgTargets)]);
  }

  for (const rel of nodes) {
    const ext = path.extname(rel).toLowerCase();
    const text = fileContents.get(rel);

    if (JS_TS_EXTENSIONS.has(ext)) {
      const imports = extractJsTsImports(text, ext);
      for (const imp of imports) {
        const resolved = resolveJsImport(rel, imp.specifier, allFileSet, tsAliases);
        if (resolved && resolved !== rel) {
          addEdge(rel, resolved, imp.typeOnly);
        }
      }
    } else if (ext === '.go') {
      const pkgTargets = goFileInternalPkgImports.get(rel) || [];
      for (const pkgDir of pkgTargets) {
        if (!goPackageImporters.has(pkgDir)) goPackageImporters.set(pkgDir, new Set());
        goPackageImporters.get(pkgDir).add(rel);

        const pkgFiles = goPkgNonTestFiles.get(pkgDir) || [];
        if (pkgFiles.length === 0) continue;
        // 优先连向目标包中的主文件 + 存在出边的代表文件（上限 10 个），兼顾精确成环检测与防边爆炸
        const pkgBase = path.posix.basename(pkgDir);
        const canonical =
          pkgFiles.find((f) => path.posix.basename(f) === `${pkgBase}.go`) ||
          pkgFiles.find((f) => path.posix.basename(f) === 'main.go') ||
          pkgFiles[0];
        const linked = new Set([canonical]);
        for (const f of pkgFiles) {
          if (linked.size >= 10) break;
          if ((goFileInternalPkgImports.get(f) || []).length > 0) {
            linked.add(f);
          }
        }
        for (const targetFile of linked) {
          addEdge(rel, targetFile, false);
        }
      }
    } else if (ext === '.py') {
      const imports = extractPythonImports(text);
      for (const imp of imports) {
        const hits = resolvePythonImport(rel, imp, allFileSet);
        for (const targetFile of hits) {
          if (targetFile !== rel) addEdge(rel, targetFile, false);
        }
      }
    } else if (ext === '.rs') {
      const imports = extractRustImports(text);
      for (const imp of imports) {
        const hit = resolveRustImport(rel, imp, allFileSet);
        if (hit && hit !== rel) addEdge(rel, hit, false);
      }
    }
  }

  return {
    subDir: target.relative,
    nodes,
    adj,
    revAdj,
    edgeMeta,
    fileMeta,
    goPackageImporters,
    truncated: sourceFiles.length >= maxFiles,
  };
}

/**
 * 迭代版 Tarjan 强连通分量算法（防止深层依赖链递归爆栈）。
 */
export function tarjanSCC(nodes, adj) {
  let indexCounter = 0;
  const indices = new Map();
  const lowlink = new Map();
  const onStack = new Set();
  const tarjanStack = [];
  const sccs = [];

  for (const start of nodes) {
    if (indices.has(start)) continue;

    const callStack = [{ node: start, neighbors: [...(adj.get(start) || [])].sort(), nextIdx: 0 }];
    indices.set(start, indexCounter);
    lowlink.set(start, indexCounter);
    indexCounter += 1;
    tarjanStack.push(start);
    onStack.add(start);

    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1];
      const v = frame.node;

      if (frame.nextIdx < frame.neighbors.length) {
        const w = frame.neighbors[frame.nextIdx];
        frame.nextIdx += 1;
        if (!indices.has(w)) {
          indices.set(w, indexCounter);
          lowlink.set(w, indexCounter);
          indexCounter += 1;
          tarjanStack.push(w);
          onStack.add(w);
          callStack.push({ node: w, neighbors: [...(adj.get(w) || [])].sort(), nextIdx: 0 });
        } else if (onStack.has(w)) {
          lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
        }
      } else {
        callStack.pop();
        if (callStack.length > 0) {
          const parent = callStack[callStack.length - 1].node;
          lowlink.set(parent, Math.min(lowlink.get(parent), lowlink.get(v)));
        }
        if (lowlink.get(v) === indices.get(v)) {
          const component = [];
          while (tarjanStack.length > 0) {
            const w = tarjanStack.pop();
            onStack.delete(w);
            component.push(w);
            if (w === v) break;
          }
          component.sort();
          sccs.push(component);
        }
      }
    }
  }

  return sccs;
}

function extractRepresentativeCycle(component, adj) {
  const compSet = new Set(component);
  const start = component[0];
  const queue = [[start]];
  const visited = new Set([start]);

  while (queue.length > 0) {
    const currentPath = queue.shift();
    const last = currentPath[currentPath.length - 1];
    const neighbors = [...(adj.get(last) || [])].filter((n) => compSet.has(n)).sort();
    for (const next of neighbors) {
      if (next === start) {
        return [...currentPath, start];
      }
      if (!visited.has(next)) {
        visited.add(next);
        queue.push([...currentPath, next]);
      }
    }
  }
  return [...component, component[0]];
}

function findCyclesInGraph(graph, options = {}) {
  const includeTypeOnly = options.includeTypeOnly !== false;
  const maxCycles = clampInt(options.maxCycles, DEFAULT_MAX_CYCLES, 1, 200);

  const filteredAdj = new Map();
  for (const n of graph.nodes) {
    const nextSet = new Set();
    for (const to of graph.adj.get(n) || []) {
      const meta = graph.edgeMeta.get(`${n}->${to}`);
      if (!includeTypeOnly && meta?.typeOnly) continue;
      nextSet.add(to);
    }
    filteredAdj.set(n, nextSet);
  }

  const sccs = tarjanSCC(graph.nodes, filteredAdj);
  const cycles = [];

  for (const comp of sccs) {
    const hasSelfLoop = comp.length === 1 && filteredAdj.get(comp[0])?.has(comp[0]);
    if (comp.length < 2 && !hasSelfLoop) continue;

    const chain = hasSelfLoop ? [comp[0], comp[0]] : extractRepresentativeCycle(comp, filteredAdj);
    const compSet = new Set(comp);

    // 分析环内每条边，优先推荐断开 typeOnly 或目标环内入度最小的边
    let bestBreak = null;
    for (let i = 0; i < chain.length - 1; i += 1) {
      const from = chain[i];
      const to = chain[i + 1];
      const meta = graph.edgeMeta.get(`${from}->${to}`);
      const typeOnly = Boolean(meta?.typeOnly);
      let inCompDegree = 0;
      for (const node of comp) {
        if (filteredAdj.get(node)?.has(to)) inCompDegree += 1;
      }
      const score = (typeOnly ? 0 : 100) + inCompDegree;
      if (!bestBreak || score < bestBreak.score) {
        bestBreak = {
          from,
          to,
          typeOnly,
          score,
          reason: typeOnly
            ? '该边为仅类型导入（type-only），抽离共享类型定义或反转接口依赖的解耦成本最低'
            : '该边位于闭环最弱连接处，建议通过接口抽象或下沉公共模块断环',
        };
      }
    }

    cycles.push({
      size: comp.length,
      nodes: comp,
      chain,
      suggestedBreakEdge: bestBreak
        ? {
            from: bestBreak.from,
            to: bestBreak.to,
            typeOnly: bestBreak.typeOnly,
            reason: bestBreak.reason,
          }
        : null,
    });
  }

  cycles.sort((a, b) => b.size - a.size || a.chain[0].localeCompare(b.chain[0]));
  return {
    totalCycles: cycles.length,
    truncated: cycles.length > maxCycles,
    cycles: cycles.slice(0, maxCycles),
  };
}

export async function activate(context) {
  pluginContext = context || null;
}

export async function deactivate() {
  pluginContext = null;
  workspaceArchCache.clear();
}

function formatDependencyGraphResult(graph, options = {}) {
  const groupBy = options.groupBy === 'file' ? 'file' : 'directory';
  const directoryDepth = clampInt(options.directoryDepth, 2, 1, 6);
  const maxMermaidEdges = clampInt(options.maxMermaidEdges, DEFAULT_MAX_MERMAID_EDGES, 1, 120);

  if (groupBy === 'file') {
    const nodeSummaries = graph.nodes.map((n) => ({
      id: n,
      fanIn: graph.revAdj.get(n)?.size || 0,
      fanOut: graph.adj.get(n)?.size || 0,
      codeLines: graph.fileMeta.get(n)?.codeLines || 0,
      isTest: Boolean(graph.fileMeta.get(n)?.isTest),
    }));
    const edges = [...graph.edgeMeta.values()].sort(
      (a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to),
    );
    const mermaid = buildMermaidDiagram(graph.nodes, edges, maxMermaidEdges);

    return {
      ok: true,
      subDir: graph.subDir,
      groupBy,
      truncatedFiles: graph.truncated,
      summary: {
        nodeCount: nodeSummaries.length,
        edgeCount: edges.length,
      },
      topFanIn: [...nodeSummaries].sort((a, b) => b.fanIn - a.fanIn || a.id.localeCompare(b.id)).slice(0, 15),
      topFanOut: [...nodeSummaries].sort((a, b) => b.fanOut - a.fanOut || a.id.localeCompare(b.id)).slice(0, 15),
      nodes: nodeSummaries.slice(0, 300),
      edges: edges.slice(0, 400),
      truncatedOutput: nodeSummaries.length > 300 || edges.length > 400,
      mermaid,
    };
  }

  // 目录聚合视图
  const groupFileCount = new Map();
  for (const n of graph.nodes) {
    const g = dirGroupForFile(n, directoryDepth);
    groupFileCount.set(g, (groupFileCount.get(g) || 0) + 1);
  }

  const groupEdgeWeights = new Map();
  const groupIn = new Map();
  const groupOut = new Map();
  for (const g of groupFileCount.keys()) {
    groupIn.set(g, new Set());
    groupOut.set(g, new Set());
  }

  for (const edge of graph.edgeMeta.values()) {
    const fromG = dirGroupForFile(edge.from, directoryDepth);
    const toG = dirGroupForFile(edge.to, directoryDepth);
    if (fromG === toG) continue;
    const key = `${fromG}->${toG}`;
    groupEdgeWeights.set(key, (groupEdgeWeights.get(key) || 0) + 1);
    groupOut.get(fromG).add(toG);
    groupIn.get(toG).add(fromG);
  }

  const groupNodes = [...groupFileCount.keys()]
    .sort()
    .map((id) => ({
      id,
      fileCount: groupFileCount.get(id),
      fanIn: groupIn.get(id).size,
      fanOut: groupOut.get(id).size,
    }));
  const groupEdges = [...groupEdgeWeights.entries()]
    .map(([k, weight]) => {
      const [from, to] = k.split('->');
      return { from, to, weight };
    })
    .sort((a, b) => b.weight - a.weight || a.from.localeCompare(b.from) || a.to.localeCompare(b.to));

  const mermaid = buildMermaidDiagram(
    groupNodes.map((g) => g.id),
    groupEdges,
    maxMermaidEdges,
  );

  return {
    ok: true,
    subDir: graph.subDir,
    groupBy,
    directoryDepth,
    truncatedFiles: graph.truncated,
    summary: {
      sourceFileCount: graph.nodes.length,
      sourceEdgeCount: graph.edgeMeta.size,
      groupCount: groupNodes.length,
      groupEdgeCount: groupEdges.length,
    },
    topFanIn: [...groupNodes].sort((a, b) => b.fanIn - a.fanIn || a.id.localeCompare(b.id)).slice(0, 15),
    topFanOut: [...groupNodes].sort((a, b) => b.fanOut - a.fanOut || a.id.localeCompare(b.id)).slice(0, 15),
    nodes: groupNodes,
    edges: groupEdges.slice(0, 300),
    mermaid,
  };
}

function computeHotspotsFromGraph(graph, options = {}) {
  const topN = clampInt(options.topN, DEFAULT_TOP_N, 1, 50);
  const largeFileLines = clampInt(options.largeFileLines, DEFAULT_LARGE_FILE_LINES, 50, 10000);

  const stats = [];
  const debtByModule = new Map();
  let totalDebtMarkers = 0;

  for (const rel of graph.nodes) {
    const meta = graph.fileMeta.get(rel);
    const fanIn = graph.revAdj.get(rel)?.size || 0;
    const fanOut = graph.adj.get(rel)?.size || 0;
    const couplingScore = fanIn * 2 + fanOut;
    const item = {
      file: rel,
      codeLines: meta.codeLines,
      totalLines: meta.totalLines,
      bytes: meta.bytes,
      fanIn,
      fanOut,
      couplingScore,
      debtCount: meta.debtCount,
      debtSamples: meta.debtSamples,
      isTest: meta.isTest,
    };
    stats.push(item);

    if (meta.debtCount > 0) {
      totalDebtMarkers += meta.debtCount;
      const modKey = dirGroupForFile(rel, 2);
      debtByModule.set(modKey, (debtByModule.get(modKey) || 0) + meta.debtCount);
    }
  }

  const nonTestStats = stats.filter((s) => !s.isTest);
  const largeFiles = nonTestStats
    .filter((s) => s.codeLines >= largeFileLines)
    .sort((a, b) => b.codeLines - a.codeLines || a.file.localeCompare(b.file))
    .slice(0, topN);

  const highFanIn = [...nonTestStats]
    .filter((s) => s.fanIn > 0)
    .sort((a, b) => b.fanIn - a.fanIn || a.file.localeCompare(b.file))
    .slice(0, topN);

  const highFanOut = [...nonTestStats]
    .filter((s) => s.fanOut > 0)
    .sort((a, b) => b.fanOut - a.fanOut || a.file.localeCompare(b.file))
    .slice(0, topN);

  const mostCoupled = [...nonTestStats]
    .filter((s) => s.couplingScore > 0)
    .sort((a, b) => b.couplingScore - a.couplingScore || a.file.localeCompare(b.file))
    .slice(0, topN);

  const orphanCandidates = nonTestStats
    .filter((s) => s.fanIn === 0 && !isEntrypointOrConfigFile(s.file))
    .sort((a, b) => b.codeLines - a.codeLines || a.file.localeCompare(b.file))
    .slice(0, topN * 2)
    .map((s) => ({ file: s.file, codeLines: s.codeLines, fanOut: s.fanOut }));

  const debtModules = [...debtByModule.entries()]
    .map(([module, count]) => ({ module, count }))
    .sort((a, b) => b.count - a.count || a.module.localeCompare(b.module))
    .slice(0, topN);

  const debtFiles = stats
    .filter((s) => s.debtCount > 0)
    .sort((a, b) => b.debtCount - a.debtCount || a.file.localeCompare(b.file))
    .slice(0, topN)
    .map((s) => ({ file: s.file, debtCount: s.debtCount, samples: s.debtSamples }));

  return {
    ok: true,
    subDir: graph.subDir,
    scannedFiles: graph.nodes.length,
    truncatedFiles: graph.truncated,
    summary: {
      totalFiles: graph.nodes.length,
      nonTestFiles: nonTestStats.length,
      largeFileThreshold: largeFileLines,
      largeFileCount: largeFiles.length,
      orphanCandidateCount: orphanCandidates.length,
      totalDebtMarkers,
    },
    largeFiles,
    highFanIn,
    highFanOut,
    mostCoupled,
    orphanCandidates,
    debtByModule: debtModules,
    debtFiles,
  };
}

export const tools = {
  async build_dependency_graph(args = {}, context = {}) {
    const rootPath = projectRootFrom(context);
    const cfg = resolvePluginConfig(context);
    const maxFiles =
      args.maxFiles !== undefined && args.maxFiles !== null
        ? clampInt(args.maxFiles, cfg.maxFiles, 1, MAX_ALLOWED_FILES)
        : cfg.maxFiles;
    const graph = await buildProjectGraph(rootPath, {
      subDir: args.subDir,
      maxFiles,
      includeTestsInGraph: cfg.includeTestsInGraph,
    });
    return formatDependencyGraphResult(graph, args);
  },

  async analyze_impact(args = {}, context = {}) {
    const rootPath = projectRootFrom(context);
    const cfg = resolvePluginConfig(context);
    const rawTargets = Array.isArray(args.targets) ? args.targets : [];
    if (rawTargets.length === 0) {
      throw new Error('targets 不能为空，请提供至少一个工作区相对文件或目录路径');
    }
    const maxDepth =
      args.maxDepth !== undefined && args.maxDepth !== null
        ? clampInt(args.maxDepth, cfg.defaultImpactDepth, 1, MAX_ALLOWED_DEPTH)
        : cfg.defaultImpactDepth;
    const maxFiles =
      args.maxFiles !== undefined && args.maxFiles !== null
        ? clampInt(args.maxFiles, cfg.maxFiles, 1, MAX_ALLOWED_FILES)
        : cfg.maxFiles;

    const validatedTargets = [];
    for (const raw of rawTargets) {
      const r = resolveInsideWorkspace(rootPath, String(raw || '').trim());
      validatedTargets.push(r.relative);
    }

    const graph = await buildProjectGraph(rootPath, {
      subDir: args.subDir,
      maxFiles,
      includeTestsInGraph: cfg.includeTestsInGraph,
    });

    const nodeSet = new Set(graph.nodes);
    const matchedSeeds = new Set();
    const unmatchedTargets = [];

    for (const rel of validatedTargets) {
      if (nodeSet.has(rel)) {
        matchedSeeds.add(rel);
      } else {
        const prefix = rel === '.' ? '' : `${rel.replace(/\/+$/, '')}/`;
        let matchedAny = false;
        for (const n of graph.nodes) {
          if (prefix === '' || n.startsWith(prefix)) {
            matchedSeeds.add(n);
            matchedAny = true;
          }
        }
        if (!matchedAny) unmatchedTargets.push(rel);
      }
    }

    const seedList = [...matchedSeeds].sort();
    const visited = new Set(seedList);
    const queue = [];

    // 第一跳：反向依赖边 + Go 同包外部导入方
    const enqueueReverseNeighbors = (node, depth) => {
      const nexts = new Set(graph.revAdj.get(node) || []);
      if (node.endsWith('.go') && !isTestFile(node)) {
        const pkgDir = path.posix.dirname(node);
        for (const imp of graph.goPackageImporters.get(pkgDir) || []) {
          nexts.add(imp);
        }
      }
      for (const caller of [...nexts].sort()) {
        if (!visited.has(caller)) {
          visited.add(caller);
          queue.push({ file: caller, depth, via: node });
        }
      }
    };

    for (const seed of seedList) {
      enqueueReverseNeighbors(seed, 1);
    }

    const directDependents = [];
    const transitiveDependents = [];

    let cursor = 0;
    while (cursor < queue.length) {
      const item = queue[cursor];
      cursor += 1;
      const entry = {
        file: item.file,
        depth: item.depth,
        via: item.via,
        isTest: isTestFile(item.file),
      };
      if (item.depth === 1) {
        directDependents.push(entry);
      } else {
        transitiveDependents.push(entry);
      }
      if (item.depth < maxDepth) {
        enqueueReverseNeighbors(item.file, item.depth + 1);
      }
    }

    const allAffected = [...directDependents, ...transitiveDependents];
    const affectedTests = allAffected.filter((a) => a.isTest).map((a) => a.file);
    // 也纳入与目标同目录/同名的配套测试文件（例如 Go 同包 *_test.go）
    for (const seed of seedList) {
      if (seed.endsWith('.go')) {
        const dir = path.posix.dirname(seed);
        for (const n of graph.nodes) {
          if (n.endsWith('_test.go') && path.posix.dirname(n) === dir && !affectedTests.includes(n)) {
            affectedTests.push(n);
          }
        }
      }
    }
    affectedTests.sort();

    const downstreamSet = new Set();
    for (const seed of seedList) {
      for (const dep of graph.adj.get(seed) || []) {
        if (!matchedSeeds.has(dep)) downstreamSet.add(dep);
      }
    }

    const totalAffected = allAffected.length;
    const impactRatio =
      graph.nodes.length > 0 ? Math.round((totalAffected / graph.nodes.length) * 1000) / 10 : 0;
    const riskLevel =
      totalAffected >= 15 || impactRatio >= 25
        ? 'high'
        : totalAffected >= 5 || impactRatio >= 10
          ? 'medium'
          : 'low';

    return {
      ok: true,
      subDir: graph.subDir,
      targets: validatedTargets,
      matchedSeedCount: seedList.length,
      unmatchedTargets,
      maxDepth,
      includeTestsInGraph: cfg.includeTestsInGraph,
      summary: {
        totalRepoFiles: graph.nodes.length,
        directDependentCount: directDependents.length,
        transitiveDependentCount: transitiveDependents.length,
        totalAffected,
        affectedTestCount: affectedTests.length,
        impactRatio,
        riskLevel,
      },
      directDependents: directDependents.slice(0, 150),
      transitiveDependents: transitiveDependents.slice(0, 200),
      affectedTests,
      downstreamDependencies: [...downstreamSet].sort().slice(0, 100),
    };
  },

  async find_circular_deps(args = {}, context = {}) {
    const rootPath = projectRootFrom(context);
    const cfg = resolvePluginConfig(context);
    const maxFiles =
      args.maxFiles !== undefined && args.maxFiles !== null
        ? clampInt(args.maxFiles, cfg.maxFiles, 1, MAX_ALLOWED_FILES)
        : cfg.maxFiles;
    const graph = await buildProjectGraph(rootPath, {
      subDir: args.subDir,
      maxFiles,
      includeTestsInGraph: cfg.includeTestsInGraph,
    });
    const res = findCyclesInGraph(graph, {
      includeTypeOnly: args.includeTypeOnly,
      maxCycles: args.maxCycles,
    });
    return {
      ok: true,
      subDir: graph.subDir,
      scannedFiles: graph.nodes.length,
      edgeCount: graph.edgeMeta.size,
      includeTypeOnly: args.includeTypeOnly !== false,
      ...res,
    };
  },

  async scan_code_hotspots(args = {}, context = {}) {
    const rootPath = projectRootFrom(context);
    const cfg = resolvePluginConfig(context);
    const maxFiles =
      args.maxFiles !== undefined && args.maxFiles !== null
        ? clampInt(args.maxFiles, cfg.maxFiles, 1, MAX_ALLOWED_FILES)
        : cfg.maxFiles;
    const graph = await buildProjectGraph(rootPath, {
      subDir: args.subDir,
      maxFiles,
      includeTestsInGraph: cfg.includeTestsInGraph,
    });
    return computeHotspotsFromGraph(graph, args);
  },
};

async function runFullArchSnapshot(rootPath, ctx = {}) {
  const cfg = resolvePluginConfig(ctx);
  const graph = await buildProjectGraph(rootPath, {
    maxFiles: cfg.maxFiles,
    includeTestsInGraph: cfg.includeTestsInGraph,
  });
  const cycleRes = findCyclesInGraph(graph, { includeTypeOnly: true, maxCycles: 20 });
  const hotspotRes = computeHotspotsFromGraph(graph, { topN: 6 });
  const graphRes = formatDependencyGraphResult(graph, { groupBy: 'directory', directoryDepth: 2 });
  const summary = summarizeForUi(graph, cycleRes, hotspotRes, graphRes.mermaid);
  workspaceArchCache.set(rootPath, summary);
  return summary;
}

async function handleSlotAction(handler, payload = {}, ctx = {}) {
  const rootPath = projectRootFrom(ctx);
  if (handler === 'scan_arch') {
    const summary = await runFullArchSnapshot(rootPath, ctx);
    return {
      state: { ...(ctx.state || {}), arch: summary },
      toast: `架构扫描完成：${summary.nodeCount} 模块、${summary.edgeCount} 条依赖边、${summary.cycleCount} 处循环依赖`,
    };
  }
  if (handler === 'analyze_impact') {
    const rawTarget =
      payload?.field === 'impactTarget'
        ? payload.value
        : payload?.impactTarget ?? ctx.state?.impactTarget ?? '';
    const cleaned = String(rawTarget || '').trim();
    if (!cleaned) {
      return {
        state: ctx.state || {},
        toast: '请先输入要评估影响半径的相对文件或目录路径',
      };
    }
    const res = await tools.analyze_impact({ targets: [cleaned] }, ctx);
    const compactImpact = {
      targets: res.targets,
      riskLevel: res.summary.riskLevel,
      totalAffected: res.summary.totalAffected,
      directCount: res.summary.directDependentCount,
      transitiveCount: res.summary.transitiveDependentCount,
      affectedTestCount: res.summary.affectedTestCount,
      impactRatio: res.summary.impactRatio,
      topDependents: [...res.directDependents, ...res.transitiveDependents].slice(0, 6),
    };
    return {
      state: {
        ...(ctx.state || {}),
        impactTarget: cleaned,
        lastImpact: compactImpact,
      },
      toast:
        res.matchedSeedCount === 0
          ? `未在已索引源码中匹配到路径：${cleaned}`
          : `影响半径分析完成：风险 ${res.summary.riskLevel.toUpperCase()}，波及 ${res.summary.totalAffected} 个文件（含 ${res.summary.affectedTestCount} 个测试）`,
    };
  }
  return { state: ctx.state || {} };
}

export const slots = {
  panel: {
    async render(ctx = {}) {
      const rootPath = projectRootFrom(ctx);
      const markers = quickDetectProjectMarkers(rootPath);
      const cached = workspaceArchCache.get(rootPath) || null;
      return buildPanelView(markers, cached, ctx.state || {});
    },
    action: handleSlotAction,
  },

  studio: {
    async render(ctx = {}) {
      const rootPath = projectRootFrom(ctx);
      const markers = quickDetectProjectMarkers(rootPath);
      const cached = workspaceArchCache.get(rootPath) || null;
      return buildStudioView(markers, cached, ctx.state || {});
    },
    action: handleSlotAction,
  },
};
