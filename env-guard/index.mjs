import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  SECRET_RULES,
  countCharClasses,
  extractEnvReferencesFromSource,
  isLikelyPlaceholder,
  isProbablyBinaryBuffer,
  maskSecretValue,
  readTextFileSafe,
  scanTextForSecrets,
  shannonEntropy,
} from './scanner.mjs';
import {
  buildCapsuleView,
  buildPanelView,
  quickInspectRootEnvPresence,
} from './views.mjs';

export { extractEnvReferencesFromSource, isLikelyPlaceholder, maskSecretValue, shannonEntropy };

const MAX_SCAN_FILE_BYTES = 512 * 1024;
const DEFAULT_MAX_FILES = 800;
const MAX_ALLOWED_FILES = 3000;
const DEFAULT_MAX_FINDINGS = 100;
const MAX_ALLOWED_FINDINGS = 500;
const MAX_OCCURRENCES_PER_KEY = 8;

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

const IGNORED_LOCKFILES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'cargo.lock',
  'go.sum',
  'poetry.lock',
  'composer.lock',
  'gemfile.lock',
]);

const CODE_EXTENSIONS = new Set([
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.vue',
  '.svelte',
  '.go',
  '.py',
  '.rs',
  '.sh',
  '.bash',
  '.zsh',
  '.yml',
  '.yaml',
  '.toml',
  '.json',
  '.jsonc',
  '.ini',
  '.conf',
  '.cfg',
  '.properties',
  '.tf',
  '.tfvars',
]);

const SECRET_SCAN_EXTENSIONS = new Set([
  ...CODE_EXTENSIONS,
  '.txt',
  '.md',
  '.xml',
  '.html',
  '.css',
  '.sql',
  '.rb',
  '.php',
  '.java',
  '.kt',
  '.swift',
  '.cs',
  '.cpp',
  '.c',
  '.h',
  '.pem',
  '.key',
]);


const SENSITIVE_KEY_RE =
  /(secret|token|password|passwd|pwd|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|signing[_-]?key|auth|credential|webhook|cookie|session|cert|dsn|connection[_-]?string|database[_-]?url|redis[_-]?url|encryption[_-]?key|master[_-]?key)/i;

const ENV_KEY_VALID_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const ENV_TEMPLATE_NAME_RE =
  /^(?:\.env|env)(?:\.[A-Za-z0-9_-]+)?\.(?:example|sample|template|dist)$/i;

const ENV_FILE_NAME_RE = /^\.env(?:\.[A-Za-z0-9_.-]+)?$/i;

let pluginContext = null;
const workspaceSnapshotCache = new Map();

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

/** 合并 ctx.config / activate(ctx.config) 与默认环境守卫配置（带边界裁剪与安全纯模板文件名兜底）。 */
export function resolvePluginConfig(ctx) {
  const baseCfg = isPlainConfigObject(pluginContext?.config) ? pluginContext.config : {};
  const callCfg = isPlainConfigObject(ctx?.config) ? ctx.config : {};
  const raw = { ...baseCfg, ...callCfg };
  const maxFileSizeKB = clampInt(raw.maxFileSizeKB, 512, 64, 2048);
  const strictEntropyCheck =
    typeof raw.strictEntropyCheck === 'boolean' ? raw.strictEntropyCheck : true;
  const candidateTpl = typeof raw.exampleTemplateName === 'string' ? raw.exampleTemplateName.trim() : '';
  const safeTemplateName =
    candidateTpl &&
    !/[\\/\0]/.test(candidateTpl) &&
    ENV_TEMPLATE_NAME_RE.test(candidateTpl)
      ? candidateTpl
      : '.env.example';
  return {
    maxFileSizeKB,
    maxFileSizeBytes: maxFileSizeKB * 1024,
    strictEntropyCheck,
    exampleTemplateName: safeTemplateName,
  };
}

async function readConfiguredTextFileSafe(filePath, maxBytes = MAX_SCAN_FILE_BYTES) {
  try {
    const st = await stat(filePath);
    if (!st.isFile() || st.size > maxBytes) return null;
    const buf = await readFile(filePath);
    if (isProbablyBinaryBuffer(buf)) return null;
    return buf.toString('utf8');
  } catch {
    return null;
  }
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

async function ensureDirInsideWorkspace(rootPath, dirPath) {
  const base = path.resolve(String(rootPath));
  const realRoot = existsSync(base) ? await realpath(base) : base;
  await mkdir(dirPath, { recursive: true });
  const realDir = await realpath(dirPath);
  const relDir = path.relative(realRoot, realDir);
  if (relDir.startsWith('..') || path.isAbsolute(relDir)) {
    throw new Error('目标目录符号链接越界，拒绝写入');
  }
  return { realRoot, realDir };
}

async function assertSafeWriteTarget(targetPath, realRoot) {
  let st = null;
  try {
    st = lstatSync(targetPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error('安全拦截：禁止向符号链接目标写入模板文件');
  }
  if (st.isDirectory()) {
    throw new Error('目标路径是目录，无法写入模板文件');
  }
  const realExisting = await realpath(targetPath);
  const relExisting = path.relative(realRoot, realExisting);
  if (relExisting.startsWith('..') || path.isAbsolute(relExisting)) {
    throw new Error('不允许通过符号链接访问项目工作区之外的路径');
  }
}

export function isEnvFileName(name) {
  const base = path.basename(String(name || ''));
  return ENV_FILE_NAME_RE.test(base) || ENV_TEMPLATE_NAME_RE.test(base);
}

export function isEnvTemplateFileName(name) {
  const base = path.basename(String(name || ''));
  return ENV_TEMPLATE_NAME_RE.test(base);
}

function lengthBucket(len) {
  if (len <= 0) return 'empty';
  if (len <= 8) return 'short(<=8)';
  if (len <= 32) return 'medium(9-32)';
  return 'long(>32)';
}

function classifyEnvValueSafe(key, rawValue, options = {}) {
  const strictEntropyCheck = options.strictEntropyCheck !== false;
  const val = String(rawValue ?? '').trim();
  const isSensitiveKey = SENSITIVE_KEY_RE.test(key);
  if (!val) {
    return {
      state: 'empty',
      valueType: 'empty',
      lengthBucket: 'empty',
      isSensitiveKey,
      looksLikeRealSecret: false,
    };
  }
  if (isLikelyPlaceholder(val)) {
    return {
      state: 'placeholder',
      valueType: 'placeholder',
      lengthBucket: lengthBucket(val.length),
      isSensitiveKey,
      looksLikeRealSecret: false,
    };
  }
  const matchesKnownRule = SECRET_RULES.some((rule) => {
    rule.regex.lastIndex = 0;
    return rule.regex.test(val);
  });
  const highEntropySecret =
    strictEntropyCheck &&
    isSensitiveKey &&
    val.length >= 16 &&
    shannonEntropy(val) >= 3.5 &&
    countCharClasses(val) >= 2;
  const looksLikeRealSecret = matchesKnownRule || highEntropySecret;

  let valueType = 'string';
  if (looksLikeRealSecret || isSensitiveKey) {
    valueType = 'secret_redacted';
  } else if (/^(?:true|false)$/i.test(val)) {
    valueType = 'boolean';
  } else if (/^-?\d+(?:\.\d+)?$/.test(val)) {
    valueType = 'number';
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(val)) {
    valueType = 'url';
  } else if (val.includes(',') && val.split(',').length >= 2) {
    valueType = 'list';
  }

  return {
    state: 'set',
    valueType,
    lengthBucket: lengthBucket(val.length),
    isSensitiveKey,
    looksLikeRealSecret,
  };
}

/**
 * 解析 .env 内容，仅保留安全元数据，绝不对外暴露原始值。
 */
export function parseEnvContentSafe(content, isTemplate = false, options = {}) {
  const lines = String(content || '').replace(/\r\n/g, '\n').split('\n');
  const entries = [];
  const keyMap = new Map();
  const duplicateKeys = [];
  const syntaxIssues = [];
  const templateSecretRisks = [];
  const sections = [];

  let i = 0;
  while (i < lines.length) {
    const lineNo = i + 1;
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }
    if (trimmed.startsWith('#')) {
      const heading = trimmed.replace(/^#+\s*/, '').replace(/[-=*]{2,}/g, '').trim();
      if (heading && heading.length <= 60) {
        sections.push({ line: lineNo, title: heading });
      }
      i += 1;
      continue;
    }

    const strippedExport = trimmed.replace(/^export\s+/, '');
    const eqIndex = strippedExport.indexOf('=');
    if (eqIndex <= 0) {
      syntaxIssues.push({ line: lineNo, reason: '缺少等号（=）键值分隔符' });
      i += 1;
      continue;
    }

    const key = strippedExport.slice(0, eqIndex).trim();
    if (!ENV_KEY_VALID_RE.test(key)) {
      syntaxIssues.push({ line: lineNo, key: key.slice(0, 40), reason: '环境变量键名不符合 [A-Za-z_][A-Za-z0-9_]* 规范' });
      i += 1;
      continue;
    }

    let rawVal = strippedExport.slice(eqIndex + 1).trimStart();
    let hasInlineComment = false;

    if (rawVal.startsWith('"') || rawVal.startsWith("'") || rawVal.startsWith('`')) {
      const quote = rawVal[0];
      let inner = rawVal.slice(1);
      let closed = false;
      let buf = '';
      let escaped = false;
      let cursor = 0;

      const scanSegment = (seg) => {
        for (let k = 0; k < seg.length; k += 1) {
          const ch = seg[k];
          if (quote === '"' && escaped) {
            buf += ch;
            escaped = false;
            continue;
          }
          if (quote === '"' && ch === '\\') {
            escaped = true;
            continue;
          }
          if (ch === quote) {
            closed = true;
            const trailing = seg.slice(k + 1).trim();
            if (trailing.startsWith('#')) hasInlineComment = true;
            return true;
          }
          buf += ch;
        }
        return false;
      };

      if (!scanSegment(inner)) {
        cursor = i + 1;
        while (cursor < lines.length && !closed) {
          buf += '\n';
          if (scanSegment(lines[cursor])) {
            break;
          }
          cursor += 1;
        }
        if (closed) {
          i = cursor;
        } else {
          syntaxIssues.push({ line: lineNo, key, reason: `存在未闭合的 ${quote} 引号` });
        }
      }
      rawVal = buf;
    } else {
      const commentIdx = rawVal.search(/\s+#/);
      if (commentIdx >= 0) {
        hasInlineComment = true;
        rawVal = rawVal.slice(0, commentIdx).trim();
      } else {
        rawVal = rawVal.trim();
      }
    }

    const classified = classifyEnvValueSafe(key, rawVal, options);
    if (keyMap.has(key)) {
      duplicateKeys.push({ key, firstLine: keyMap.get(key).line, duplicateLine: lineNo });
    }
    const safeEntry = {
      key,
      line: lineNo,
      state: classified.state,
      valueType: classified.valueType,
      lengthBucket: classified.lengthBucket,
      isSensitiveKey: classified.isSensitiveKey,
      hasInlineComment,
    };
    entries.push(safeEntry);
    keyMap.set(key, safeEntry);

    if (isTemplate && classified.looksLikeRealSecret) {
      templateSecretRisks.push({
        key,
        line: lineNo,
        severity: 'high',
        reason: '模板文件中疑似填写了真实密钥或高熵敏感值，请替换为占位符',
      });
    }

    i += 1;
  }

  return {
    entries,
    keys: [...keyMap.keys()],
    keyMap,
    duplicateKeys,
    syntaxIssues,
    templateSecretRisks,
    sections: sections.slice(0, 30),
  };
}

function globToRegExp(pattern) {
  let out = '^';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 3;
        } else {
          out += '.*';
          i += 2;
        }
      } else {
        out += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      out += '[^/]';
      i += 1;
    } else if ('\\^$+?.()|[]{}'.includes(ch)) {
      out += `\\${ch}`;
      i += 1;
    } else {
      out += ch;
      i += 1;
    }
  }
  out += '$';
  return new RegExp(out);
}

export function parseGitignoreRules(content) {
  const rules = [];
  const lines = String(content || '').replace(/\r\n/g, '\n').split('\n');
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    let negated = false;
    let pat = trimmed;
    if (pat.startsWith('!')) {
      negated = true;
      pat = pat.slice(1);
    } else if (pat.startsWith('\\#') || pat.startsWith('\\!')) {
      pat = pat.slice(1);
    }
    if (!pat) continue;
    const dirOnly = pat.endsWith('/');
    if (dirOnly) pat = pat.slice(0, -1);
    const anchored = pat.startsWith('/');
    if (anchored) pat = pat.slice(1);
    const hasSlash = pat.includes('/');
    rules.push({
      raw: trimmed,
      negated,
      dirOnly,
      anchored,
      hasSlash,
      regex: globToRegExp(pat),
    });
  }
  return rules;
}

export function isIgnoredByGitignore(relPosixPath, rules) {
  if (!Array.isArray(rules) || rules.length === 0) return false;
  const clean = toPosixPath(relPosixPath).replace(/^\.\//, '');
  const baseName = path.posix.basename(clean);
  let ignored = false;
  for (const rule of rules) {
    if (rule.dirOnly) continue;
    let matched = false;
    if (rule.anchored || rule.hasSlash) {
      matched = rule.regex.test(clean);
    } else {
      matched = rule.regex.test(baseName) || rule.regex.test(clean);
    }
    if (matched) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

async function collectWorkspaceFiles(startDir, options = {}) {
  const maxFiles = options.maxFiles || DEFAULT_MAX_FILES;
  const envFiles = [];
  const codeFiles = [];
  const secretFiles = [];

  async function walk(dir, depth) {
    if (codeFiles.length >= maxFiles && secretFiles.length >= maxFiles) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;

      const lowerName = entry.name.toLowerCase();
      if (IGNORED_LOCKFILES.has(lowerName)) continue;
      if (lowerName.includes('.min.') || lowerName.endsWith('.d.ts')) continue;

      if (isEnvFileName(entry.name)) {
        envFiles.push(full);
        if (isEnvTemplateFileName(entry.name) || options.includeEnvFiles) {
          if (secretFiles.length < maxFiles) secretFiles.push(full);
        }
        continue;
      }

      const ext = path.extname(lowerName);
      if (CODE_EXTENSIONS.has(ext) && codeFiles.length < maxFiles) {
        codeFiles.push(full);
      }
      if (
        (SECRET_SCAN_EXTENSIONS.has(ext) || lowerName === 'dockerfile' || lowerName === 'makefile') &&
        secretFiles.length < maxFiles
      ) {
        secretFiles.push(full);
      }
    }
  }

  await walk(startDir, 0);
  return { envFiles, codeFiles, secretFiles };
}

async function loadGitignoreRules(rootPath, scanDir) {
  const base = path.resolve(rootPath);
  const dirs = [];
  let cur = path.resolve(scanDir);
  while (true) {
    const rel = path.relative(base, cur);
    if (rel.startsWith('..') || path.isAbsolute(rel)) break;
    dirs.push(cur);
    if (cur === base) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  // 从项目根到子目录自顶向下叠加 .gitignore 规则，符合 Git 覆盖优先级
  dirs.reverse();
  const combined = [];
  let hasGitignore = false;
  for (const dir of dirs) {
    const file = path.join(dir, '.gitignore');
    if (!existsSync(file)) continue;
    try {
      const content = await readTextFileSafe(file);
      if (content !== null) {
        hasGitignore = true;
        combined.push(...parseGitignoreRules(content));
      }
    } catch {
      // 忽略无法读取的 .gitignore
    }
  }
  return { hasGitignore, rules: combined };
}

function choosePrimaryEnvFile(envRecords, explicitPath, rootPath) {
  if (explicitPath) {
    const target = resolveInsideWorkspace(rootPath, explicitPath).relative;
    return envRecords.find((r) => r.file === target) || null;
  }
  const priorities = ['.env.local', '.env', '.env.development.local', '.env.development'];
  for (const name of priorities) {
    const found = envRecords.find((r) => r.file === name || path.posix.basename(r.file) === name);
    if (found) return found;
  }
  return envRecords.find((r) => !r.isTemplate) || null;
}

function choosePrimaryTemplateFile(envRecords, explicitPath, rootPath, preferredName = '.env.example') {
  if (explicitPath) {
    const target = resolveInsideWorkspace(rootPath, explicitPath).relative;
    return envRecords.find((r) => r.file === target) || null;
  }
  const priorities = [...new Set([preferredName, '.env.example', '.env.sample', '.env.template', '.env.dist'])];
  for (const name of priorities) {
    const found = envRecords.find((r) => r.file === name || path.posix.basename(r.file) === name);
    if (found) return found;
  }
  return envRecords.find((r) => r.isTemplate) || null;
}

function suggestPlaceholderForKey(key, includePlaceholders) {
  if (!includePlaceholders) return '';
  const upper = String(key || '').toUpperCase();
  if (/PORT$/.test(upper)) return '3000';
  if (/(URL|ENDPOINT|HOST|URI)$/.test(upper)) return 'https://example.com';
  if (/^(ENABLE_|IS_|USE_|ALLOW_|DEBUG)/.test(upper)) return 'false';
  if (SENSITIVE_KEY_RE.test(upper)) {
    const slug = upper.toLowerCase().replace(/[^a-z0-9_]+/g, '_');
    return `your_${slug}_here`;
  }
  return '';
}

function updateCachedSnapshot(rootPath, patch) {
  if (!rootPath) return;
  const prev = workspaceSnapshotCache.get(rootPath) || {};
  workspaceSnapshotCache.set(rootPath, { ...prev, ...patch });
}

export async function activate(context) {
  pluginContext = context || null;
}

export async function deactivate() {
  pluginContext = null;
  workspaceSnapshotCache.clear();
}

export const tools = {
  async inspect_env_files(args = {}, context = {}) {
    const rootPath = projectRootFrom(context);
    const cfg = resolvePluginConfig(context);
    const target = resolveInsideWorkspace(rootPath, args.subDir || '.');
    const { envFiles } = await collectWorkspaceFiles(target.resolved, { maxFiles: 500 });
    const { hasGitignore, rules } = await loadGitignoreRules(target.base, target.resolved);

    const files = [];
    const allKeysSet = new Set();

    for (const fullPath of envFiles) {
      const rel = toPosixPath(path.relative(target.base, fullPath));
      const content = await readConfiguredTextFileSafe(fullPath, cfg.maxFileSizeBytes);
      if (content === null) continue;
      const isTemplate = isEnvTemplateFileName(fullPath);
      const parsed = parseEnvContentSafe(content, isTemplate, {
        strictEntropyCheck: cfg.strictEntropyCheck,
      });
      const ignoredByGit = isIgnoredByGitignore(rel, rules);

      for (const k of parsed.keys) allKeysSet.add(k);

      files.push({
        file: rel,
        isTemplate,
        ignoredByGit,
        gitignoreRisk: !isTemplate && !ignoredByGit,
        keyCount: parsed.keys.length,
        entries: parsed.entries,
        duplicateKeys: parsed.duplicateKeys,
        syntaxIssues: parsed.syntaxIssues,
        templateSecretRisks: parsed.templateSecretRisks,
        sections: parsed.sections,
      });
    }

    const allKeys = [...allKeysSet].sort();
    const matrix = allKeys.map((key) => {
      const states = {};
      for (const f of files) {
        const entry = f.entries.find((e) => e.key === key);
        states[f.file] = entry ? entry.state : 'missing';
      }
      return { key, states };
    });

    return {
      ok: true,
      subDir: target.relative,
      plaintextExposed: false,
      hasGitignore,
      fileCount: files.length,
      totalUniqueKeys: allKeys.length,
      files,
      keyMatrix: matrix.slice(0, 200),
      truncatedMatrix: matrix.length > 200,
    };
  },

  async scan_env_drift(args = {}, context = {}) {
    const rootPath = projectRootFrom(context);
    const cfg = resolvePluginConfig(context);
    const target = resolveInsideWorkspace(rootPath, args.subDir || '.');
    const maxFiles = clampInt(args.maxFiles, DEFAULT_MAX_FILES, 1, MAX_ALLOWED_FILES);
    const ignoreBuiltins = args.ignoreBuiltins !== false;

    const { envFiles, codeFiles } = await collectWorkspaceFiles(target.resolved, { maxFiles });
    const { hasGitignore, rules } = await loadGitignoreRules(target.base, target.resolved);

    // 若调用方显式指定了 envFile / exampleFile，也将其纳入解析范围
    const extraEnvPaths = [];
    if (args.envFile) {
      const r = resolveInsideWorkspace(rootPath, args.envFile);
      if (existsSync(r.resolved)) extraEnvPaths.push(r.resolved);
    }
    if (args.exampleFile) {
      const r = resolveInsideWorkspace(rootPath, args.exampleFile);
      if (existsSync(r.resolved)) extraEnvPaths.push(r.resolved);
    }
    const mergedEnvPaths = [...new Set([...envFiles, ...extraEnvPaths])].sort();

    const envRecords = [];
    const gitignoreRisks = [];
    const templateSecretRisks = [];

    for (const fullPath of mergedEnvPaths) {
      const rel = toPosixPath(path.relative(target.base, fullPath));
      const content = await readConfiguredTextFileSafe(fullPath, cfg.maxFileSizeBytes);
      if (content === null) continue;
      const isTemplate = isEnvTemplateFileName(fullPath);
      const parsed = parseEnvContentSafe(content, isTemplate, {
        strictEntropyCheck: cfg.strictEntropyCheck,
      });
      const ignoredByGit = isIgnoredByGitignore(rel, rules);

      if (!isTemplate && !ignoredByGit) {
        gitignoreRisks.push({
          file: rel,
          severity: 'high',
          reason: hasGitignore
            ? `${rel} 未被 .gitignore 匹配忽略，存在误提交真实密钥的风险`
            : `项目缺少 .gitignore，${rel} 存在误提交真实密钥的风险`,
        });
      }
      for (const risk of parsed.templateSecretRisks) {
        templateSecretRisks.push({ file: rel, ...risk });
      }

      envRecords.push({
        file: rel,
        isTemplate,
        ignoredByGit,
        parsed,
      });
    }

    const codeRefMap = new Map();
    let scannedCodeFiles = 0;
    for (const fullPath of codeFiles) {
      const content = await readConfiguredTextFileSafe(fullPath, cfg.maxFileSizeBytes);
      if (content === null) continue;
      scannedCodeFiles += 1;
      const rel = toPosixPath(path.relative(target.base, fullPath));
      const refs = extractEnvReferencesFromSource(content, fullPath, { ignoreBuiltins });
      for (const ref of refs) {
        if (!codeRefMap.has(ref.key)) {
          codeRefMap.set(ref.key, {
            key: ref.key,
            ecosystems: new Set(),
            occurrences: [],
            totalCount: 0,
          });
        }
        const bucket = codeRefMap.get(ref.key);
        bucket.ecosystems.add(ref.ecosystem);
        bucket.totalCount += 1;
        if (bucket.occurrences.length < MAX_OCCURRENCES_PER_KEY) {
          bucket.occurrences.push({ file: rel, line: ref.line });
        }
      }
    }

    const primaryEnv = choosePrimaryEnvFile(envRecords, args.envFile, rootPath);
    const primaryTemplate = choosePrimaryTemplateFile(
      envRecords,
      args.exampleFile,
      rootPath,
      cfg.exampleTemplateName,
    );

    // 合并所有非模板本地环境文件中的已配置键（反映 .env + .env.local 叠加场景）
    const activeEnvKeyStates = new Map();
    const activeEnvSources = primaryEnv
      ? [primaryEnv, ...envRecords.filter((r) => !r.isTemplate && r.file !== primaryEnv.file)]
      : envRecords.filter((r) => !r.isTemplate);
    for (const rec of activeEnvSources) {
      for (const entry of rec.parsed.entries) {
        const prev = activeEnvKeyStates.get(entry.key);
        if (!prev || (prev.state !== 'set' && entry.state === 'set')) {
          activeEnvKeyStates.set(entry.key, {
            state: entry.state,
            valueType: entry.valueType,
            sourceFile: rec.file,
          });
        }
      }
    }

    const templateKeys = new Set(primaryTemplate ? primaryTemplate.parsed.keys : []);
    const codeKeys = [...codeRefMap.keys()].sort();
    const expectedKeys = new Set([...codeKeys, ...templateKeys]);

    const missingInEnv = [];
    for (const key of [...expectedKeys].sort()) {
      const envInfo = activeEnvKeyStates.get(key);
      if (!envInfo || envInfo.state === 'empty') {
        const codeInfo = codeRefMap.get(key);
        missingInEnv.push({
          key,
          status: envInfo ? 'empty_in_env' : 'missing_in_env',
          referencedInCode: Boolean(codeInfo),
          definedInTemplate: templateKeys.has(key),
          occurrences: codeInfo ? codeInfo.occurrences : [],
        });
      }
    }

    const undocumentedInExample = [];
    for (const key of codeKeys) {
      if (!templateKeys.has(key)) {
        const codeInfo = codeRefMap.get(key);
        undocumentedInExample.push({
          key,
          ecosystems: [...codeInfo.ecosystems].sort(),
          occurrences: codeInfo.occurrences,
          totalCount: codeInfo.totalCount,
        });
      }
    }

    const unusedInCode = [];
    const declaredKeys = new Set([...templateKeys, ...activeEnvKeyStates.keys()]);
    for (const key of [...declaredKeys].sort()) {
      if (!codeRefMap.has(key)) {
        unusedInCode.push({
          key,
          inTemplate: templateKeys.has(key),
          inEnv: activeEnvKeyStates.has(key),
        });
      }
    }

    const topIssues = [];
    for (const g of gitignoreRisks.slice(0, 2)) {
      topIssues.push({
        kind: 'gitignore',
        title: `${g.file} 未受 .gitignore 保护`,
        subtitle: g.reason,
        tone: 'danger',
      });
    }
    for (const m of missingInEnv.slice(0, 3)) {
      topIssues.push({
        kind: 'missing',
        title: `缺失环境变量：${m.key}`,
        subtitle: m.occurrences[0] ? `引用位置 ${m.occurrences[0].file}:${m.occurrences[0].line}` : '模板已声明但本地未配置',
        tone: 'warning',
      });
    }
    for (const u of undocumentedInExample.slice(0, 2)) {
      topIssues.push({
        kind: 'undocumented',
        title: `模板未登记：${u.key}`,
        subtitle: u.occurrences[0] ? `首次引用 ${u.occurrences[0].file}:${u.occurrences[0].line}` : '源码已引用',
        tone: 'warning',
      });
    }

    const scannedAt = new Date().toISOString().slice(11, 19);
    updateCachedSnapshot(rootPath, {
      drift: {
        scannedAt,
        scannedCodeFiles,
        missingInEnvCount: missingInEnv.length,
        undocumentedCount: undocumentedInExample.length,
        gitignoreRiskCount: gitignoreRisks.length,
        topIssues,
      },
    });

    return {
      ok: true,
      subDir: target.relative,
      plaintextExposed: false,
      scannedCodeFiles,
      discoveredEnvFiles: envRecords.map((r) => ({
        file: r.file,
        isTemplate: r.isTemplate,
        ignoredByGit: r.ignoredByGit,
        keyCount: r.parsed.keys.length,
      })),
      primaryEnvFile: primaryEnv?.file || null,
      primaryTemplateFile: primaryTemplate?.file || null,
      summary: {
        codeReferencedKeys: codeKeys.length,
        missingInEnv: missingInEnv.length,
        undocumentedInExample: undocumentedInExample.length,
        unusedInCode: unusedInCode.length,
        gitignoreRisks: gitignoreRisks.length,
        templateSecretRisks: templateSecretRisks.length,
      },
      missingInEnv,
      undocumentedInExample,
      unusedInCode,
      gitignoreRisks,
      templateSecretRisks,
    };
  },

  async scan_secrets(args = {}, context = {}) {
    const rootPath = projectRootFrom(context);
    const cfg = resolvePluginConfig(context);
    const target = resolveInsideWorkspace(rootPath, args.subDir || '.');
    const maxFiles = clampInt(args.maxFiles, DEFAULT_MAX_FILES, 1, MAX_ALLOWED_FILES);
    const maxFindings = clampInt(args.maxFindings, DEFAULT_MAX_FINDINGS, 1, MAX_ALLOWED_FINDINGS);
    const includeEnvFiles = Boolean(args.includeEnvFiles);

    const { secretFiles } = await collectWorkspaceFiles(target.resolved, {
      maxFiles,
      includeEnvFiles,
    });

    const findings = [];
    let scannedFiles = 0;

    for (const fullPath of secretFiles) {
      if (findings.length >= maxFindings) break;
      const content = await readConfiguredTextFileSafe(fullPath, cfg.maxFileSizeBytes);
      if (content === null) continue;
      scannedFiles += 1;
      const rel = toPosixPath(path.relative(target.base, fullPath));
      const fileFindings = scanTextForSecrets(content, rel, maxFindings - findings.length, {
        strictEntropyCheck: cfg.strictEntropyCheck,
      });
      findings.push(...fileFindings);
    }

    const bySeverity = { critical: 0, high: 0, medium: 0 };
    for (const f of findings) {
      bySeverity[f.severity] = (bySeverity[f.severity] || 0) + 1;
    }

    const scannedAt = new Date().toISOString().slice(11, 19);
    updateCachedSnapshot(rootPath, {
      secrets: {
        scannedAt,
        scannedFiles,
        totalFindings: findings.length,
        bySeverity,
        topFindings: findings.slice(0, 6),
      },
    });

    return {
      ok: true,
      subDir: target.relative,
      plaintextExposed: false,
      scannedFiles,
      totalFindings: findings.length,
      truncated: findings.length >= maxFindings,
      bySeverity,
      findings,
    };
  },

  async sync_env_example(args = {}, context = {}) {
    const rootPath = projectRootFrom(context);
    const cfg = resolvePluginConfig(context);
    const scanTarget = resolveInsideWorkspace(rootPath, args.subDir || '.');
    const rawOutput = String(args.outputPath || cfg.exampleTemplateName || '.env.example').trim();
    const outTarget = resolveInsideWorkspace(rootPath, rawOutput);

    if (!isEnvTemplateFileName(outTarget.resolved)) {
      throw new Error(
        `安全拦截：sync_env_example 仅允许写入模板文件（*.example / *.sample / *.template / *.dist），禁止写入真实环境文件 "${outTarget.relative}"`,
      );
    }
    await assertSafeWriteTarget(outTarget.resolved, outTarget.realRoot);

    const includePlaceholders = args.includePlaceholders !== false;
    const dryRun = Boolean(args.dryRun);

    const { codeFiles } = await collectWorkspaceFiles(scanTarget.resolved, {
      maxFiles: DEFAULT_MAX_FILES,
    });
    const keySources = new Map();
    for (const fullPath of codeFiles) {
      const content = await readConfiguredTextFileSafe(fullPath, cfg.maxFileSizeBytes);
      if (content === null) continue;
      const rel = toPosixPath(path.relative(scanTarget.base, fullPath));
      const refs = extractEnvReferencesFromSource(content, fullPath, { ignoreBuiltins: true });
      for (const ref of refs) {
        if (!keySources.has(ref.key)) {
          keySources.set(ref.key, rel);
        }
      }
    }

    if (Array.isArray(args.extraKeys)) {
      for (const rawKey of args.extraKeys) {
        const k = String(rawKey || '').trim();
        if (!ENV_KEY_VALID_RE.test(k)) {
          throw new Error(`extraKeys 包含非法环境变量键名：${k}`);
        }
        if (!keySources.has(k)) {
          keySources.set(k, 'manual');
        }
      }
    }

    let existingContent = '';
    const existingKeys = new Set();
    if (existsSync(outTarget.resolved)) {
      const rawExisting = await readConfiguredTextFileSafe(outTarget.resolved, cfg.maxFileSizeBytes);
      if (rawExisting === null) {
        throw new Error(`目标模板文件无法作为文本读取：${outTarget.relative}`);
      }
      existingContent = rawExisting;
      const parsed = parseEnvContentSafe(existingContent, true);
      for (const k of parsed.keys) existingKeys.add(k);
    }

    const addedKeys = [...keySources.keys()].filter((k) => !existingKeys.has(k)).sort();
    let nextContent = existingContent;

    if (addedKeys.length > 0) {
      const blockLines = [
        '# Added by Reeve env-guard (safe placeholders only)',
        ...addedKeys.map((key) => {
          const placeholder = suggestPlaceholderForKey(key, includePlaceholders);
          const sourceHint = keySources.get(key);
          const comment = sourceHint && sourceHint !== 'manual' ? ` # ref: ${sourceHint}` : '';
          return `${key}=${placeholder}${comment}`;
        }),
      ];
      const prefix = existingContent.trim().length > 0 ? `${existingContent.replace(/\s+$/, '')}\n\n` : '';
      nextContent = `${prefix}${blockLines.join('\n')}\n`;
    }

    if (!dryRun && (addedKeys.length > 0 || !existsSync(outTarget.resolved))) {
      const { realRoot } = await ensureDirInsideWorkspace(rootPath, path.dirname(outTarget.resolved));
      await assertSafeWriteTarget(outTarget.resolved, realRoot);
      const finalText = nextContent || '# Environment template managed by Reeve env-guard\n';
      await writeFile(outTarget.resolved, finalText, 'utf8');
    }

    return {
      ok: true,
      dryRun,
      plaintextExposed: false,
      outputPath: outTarget.relative,
      existingKeyCount: existingKeys.size,
      addedCount: addedKeys.length,
      addedKeys,
      preview: nextContent,
    };
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const rootPath = projectRootFrom(ctx);
      const presence = quickInspectRootEnvPresence(rootPath);
      const snapshot = workspaceSnapshotCache.get(rootPath) || {};
      return buildPanelView(presence, snapshot, ctx.state || {});
    },

    async action(handler, _payload = {}, ctx = {}) {
      const rootPath = projectRootFrom(ctx);
      if (handler === 'scan_drift') {
        const res = await tools.scan_env_drift({}, ctx);
        const total =
          res.summary.missingInEnv + res.summary.undocumentedInExample + res.summary.gitignoreRisks;
        return {
          state: {
            ...(ctx.state || {}),
            lastDrift: workspaceSnapshotCache.get(rootPath)?.drift,
          },
          toast:
            total === 0
              ? `环境漂移巡检通过（已扫描 ${res.scannedCodeFiles} 个源码文件）`
              : `发现 ${total} 项环境配置风险（缺失 ${res.summary.missingInEnv} / 未登记 ${res.summary.undocumentedInExample} / 忽略风险 ${res.summary.gitignoreRisks}）`,
        };
      }
      if (handler === 'scan_secrets') {
        const res = await tools.scan_secrets({}, ctx);
        return {
          state: {
            ...(ctx.state || {}),
            lastSecrets: workspaceSnapshotCache.get(rootPath)?.secrets,
          },
          toast:
            res.totalFindings === 0
              ? `密钥防泄密扫描通过（已扫描 ${res.scannedFiles} 个文件）`
              : `检测到 ${res.totalFindings} 处疑似明文密钥风险（已脱敏展示）`,
        };
      }
      return { state: ctx.state || {} };
    },
  },

  'guard-capsule': {
    async render(ctx = {}) {
      const rootPath = projectRootFrom(ctx);
      const presence = quickInspectRootEnvPresence(rootPath);
      const snapshot = workspaceSnapshotCache.get(rootPath) || {};
      return buildCapsuleView(presence, snapshot, ctx.state || {});
    },

    async action(handler, _payload = {}, ctx = {}) {
      const rootPath = projectRootFrom(ctx);
      if (handler === 'quick_scan') {
        const [driftRes, secretRes] = await Promise.all([
          tools.scan_env_drift({}, ctx),
          tools.scan_secrets({}, ctx),
        ]);
        const driftTotal =
          driftRes.summary.missingInEnv +
          driftRes.summary.undocumentedInExample +
          driftRes.summary.gitignoreRisks;
        return {
          state: {
            ...(ctx.state || {}),
            lastDrift: workspaceSnapshotCache.get(rootPath)?.drift,
            lastSecrets: workspaceSnapshotCache.get(rootPath)?.secrets,
          },
          toast: `快速全检完成：${driftTotal} 项环境漂移，${secretRes.totalFindings} 处密钥告警`,
        };
      }
      return { state: ctx.state || {} };
    },
  },
};
