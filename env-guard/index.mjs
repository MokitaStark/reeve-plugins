import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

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

const BUILTIN_ENV_VARS = new Set([
  'NODE_ENV',
  'PATH',
  'HOME',
  'USER',
  'USERNAME',
  'LOGNAME',
  'SHELL',
  'PWD',
  'OLDPWD',
  'TMPDIR',
  'TEMP',
  'TMP',
  'CI',
  'TZ',
  'LANG',
  'LC_ALL',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'FORCE_COLOR',
  'DEBUG',
  'MODE',
  'DEV',
  'PROD',
  'SSR',
  'BASE_URL',
  'GOPATH',
  'GOROOT',
  'GOOS',
  'GOARCH',
  'CARGO_MANIFEST_DIR',
  'CARGO_PKG_VERSION',
  'CARGO_PKG_NAME',
  'PYTHONPATH',
  'VIRTUAL_ENV',
  'npm_package_version',
  'npm_lifecycle_event',
]);

const SENSITIVE_KEY_RE =
  /(secret|token|password|passwd|pwd|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|signing[_-]?key|auth|credential|webhook|cookie|session|cert|dsn|connection[_-]?string|database[_-]?url|redis[_-]?url|encryption[_-]?key|master[_-]?key)/i;

const PLACEHOLDER_VALUE_RE =
  /^(?:your[_-].+|change[_-]?me.*|replace[_-]?me.*|todo.*|fixme.*|xxx+|placeholder.*|example.*|sample.*|dummy.*|mock.*|test[_-]?only.*|<[^>]+>|\$\{[^}]+\}|put[_-].+[_-]here|insert[_-].+|sk-xxx+|ghp_xxx+|akiaxxx+|0{8,}|12345678\d*)$/i;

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

function clampInt(raw, fallback, min, max) {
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

export function shannonEntropy(raw) {
  const s = String(raw || '');
  if (!s) return 0;
  const freq = new Map();
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    freq.set(ch, (freq.get(ch) || 0) + 1);
  }
  let entropy = 0;
  for (const count of freq.values()) {
    const p = count / s.length;
    entropy -= p * Math.log2(p);
  }
  return Math.round(entropy * 1000) / 1000;
}

function countCharClasses(str) {
  let classes = 0;
  if (/[a-z]/.test(str)) classes += 1;
  if (/[A-Z]/.test(str)) classes += 1;
  if (/[0-9]/.test(str)) classes += 1;
  if (/[^A-Za-z0-9]/.test(str)) classes += 1;
  return classes;
}

export function isLikelyPlaceholder(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return true;
  if (PLACEHOLDER_VALUE_RE.test(s)) return true;
  if (/^(?:replace|your|changeme|example|dummy|sample|placeholder|fake|mock|test)[_-]/i.test(s)) {
    return true;
  }
  if (/^[xX*#._-]{4,}$/.test(s)) return true;
  if (/^(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?$/i.test(s)) return true;
  return false;
}

export function maskSecretValue(raw) {
  const s = String(raw || '').trim();
  if (!s) return '[REDACTED]';
  if (s.includes('BEGIN') && s.includes('PRIVATE KEY')) {
    return '[REDACTED_PRIVATE_KEY]';
  }
  if (s.length <= 12) {
    return '[REDACTED]';
  }
  const head = s.slice(0, 4);
  const tail = s.slice(-2);
  if (head.length + tail.length >= s.length * 0.45) {
    return '[REDACTED]';
  }
  return `${head}****...****${tail}`;
}

function maskLineWithSecret(line, rawMatch, masked) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return '';
  let safe = rawMatch ? trimmed.split(rawMatch).join(masked) : trimmed;
  // 全行多规则二次遮蔽：防止同一行包含多个不同密钥时通过 linePreview 泄露其余密钥
  for (const rule of SECRET_RULES) {
    const flags = rule.regex.flags.includes('g') ? rule.regex.flags : `${rule.regex.flags}g`;
    const re = new RegExp(rule.regex.source, flags);
    safe = safe.replace(re, (...args) => {
      const full = args[0];
      if (rule.extractSecretGroup && typeof args[rule.extractSecretGroup] === 'string') {
        const core = args[rule.extractSecretGroup];
        if (isLikelyPlaceholder(core) || core.includes('${')) return full;
        return full.replace(core, '[REDACTED]');
      }
      if (isLikelyPlaceholder(full)) return full;
      return maskSecretValue(full);
    });
  }
  const assignRe = new RegExp(HIGH_ENTROPY_ASSIGN_RE.source, 'gi');
  safe = safe.replace(assignRe, (full, _keyName, _quote, literal) => {
    const trimmedLit = String(literal || '').trim();
    if (isLikelyPlaceholder(trimmedLit) || trimmedLit.includes('${')) return full;
    if (shannonEntropy(trimmedLit) < 3.6 || countCharClasses(trimmedLit) < 2) return full;
    return full.replace(literal, maskSecretValue(trimmedLit));
  });
  safe = safe.replace(
    /((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?):\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi,
    '$1[REDACTED]$3',
  );
  safe = safe.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]');
  return safe.length > 140 ? `${safe.slice(0, 137)}...` : safe;
}

function lengthBucket(len) {
  if (len <= 0) return 'empty';
  if (len <= 8) return 'short(<=8)';
  if (len <= 32) return 'medium(9-32)';
  return 'long(>32)';
}

function classifyEnvValueSafe(key, rawValue) {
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
    isSensitiveKey && val.length >= 16 && shannonEntropy(val) >= 3.5 && countCharClasses(val) >= 2;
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
export function parseEnvContentSafe(content, isTemplate = false) {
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

    const classified = classifyEnvValueSafe(key, rawVal);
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
  return buf.toString('utf8');
}

function stripCommentsPreserveLines(source, ext) {
  const text = String(source || '');
  const hashCommentExts = new Set(['.py', '.sh', '.bash', '.zsh', '.yml', '.yaml', '.toml', '.ini', '.conf', '.cfg', '.properties', '.tf', '.tfvars']);
  const useHash = hashCommentExts.has(ext);
  let out = '';
  let i = 0;
  let quote = '';

  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];

    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < text.length) {
        out += text[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote || (ch === '\n' && quote !== '`')) {
        quote = '';
      }
      i += 1;
      continue;
    }

    if (ch === '\'' || ch === '"' || (!useHash && ch === '`')) {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (useHash && ch === '#') {
      while (i < text.length && text[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }

    if (!useHash && ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < text.length) {
        if (text[i] === '*' && text[i + 1] === '/') {
          out += '  ';
          i += 2;
          break;
        }
        out += text[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }

    if (!useHash && ch === '/' && next === '/') {
      const prev = i > 0 ? text[i - 1] : '';
      if (prev !== ':') {
        while (i < text.length && text[i] !== '\n') {
          out += ' ';
          i += 1;
        }
        continue;
      }
    }

    out += ch;
    i += 1;
  }
  return out;
}

function detectEcosystem(ext, fileName) {
  if (['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts', '.vue', '.svelte'].includes(ext)) {
    return 'js-ts';
  }
  if (ext === '.go') return 'go';
  if (ext === '.py') return 'python';
  if (ext === '.rs') return 'rust';
  if (['.yml', '.yaml'].includes(ext) || fileName.toLowerCase().includes('compose')) return 'yaml-compose';
  if (['.sh', '.bash', '.zsh'].includes(ext)) return 'shell';
  return 'config';
}

export function extractEnvReferencesFromSource(source, filePath, options = {}) {
  const ignoreBuiltins = options.ignoreBuiltins !== false;
  const ext = path.extname(filePath).toLowerCase();
  const baseName = path.basename(filePath);
  const ecosystem = detectEcosystem(ext, baseName);
  const cleaned = stripCommentsPreserveLines(source, ext);
  const lines = cleaned.replace(/\r\n/g, '\n').split('\n');
  const refs = [];

  const record = (key, lineNo) => {
    const k = String(key || '').trim();
    if (!k || !ENV_KEY_VALID_RE.test(k)) return;
    if (ignoreBuiltins && BUILTIN_ENV_VARS.has(k)) return;
    refs.push({ key: k, line: lineNo, ecosystem });
  };

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNo = idx + 1;
    const line = lines[idx];
    if (!line.trim()) continue;

    if (ecosystem === 'js-ts') {
      const dotRe = /\b(?:process\.env|import\.meta\.env|Bun\.env)\.([A-Za-z_][A-Za-z0-9_]*)\b/g;
      let m;
      while ((m = dotRe.exec(line)) !== null) record(m[1], lineNo);

      const bracketRe = /\b(?:process\.env|import\.meta\.env|Bun\.env)\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\]/g;
      while ((m = bracketRe.exec(line)) !== null) record(m[1], lineNo);

      const denoRe = /\bDeno\.env\.get\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\)/g;
      while ((m = denoRe.exec(line)) !== null) record(m[1], lineNo);

      const destructRe = /\{\s*([^}]{1,300})\s*\}\s*=\s*(?:process\.env|import\.meta\.env|Bun\.env)\b/g;
      while ((m = destructRe.exec(line)) !== null) {
        const parts = m[1].split(',');
        for (const rawPart of parts) {
          const item = rawPart.trim();
          if (!item || item.startsWith('...')) continue;
          const nameMatch = item.match(/^([A-Za-z_][A-Za-z0-9_]*)(?:\s*[:=]|$)/);
          if (nameMatch) record(nameMatch[1], lineNo);
        }
      }
    } else if (ecosystem === 'go') {
      const goRe = /\b(?:os\.Getenv|os\.LookupEnv|syscall\.Getenv)\(\s*"([A-Za-z_][A-Za-z0-9_]*)"\s*\)/g;
      let m;
      while ((m = goRe.exec(line)) !== null) record(m[1], lineNo);
    } else if (ecosystem === 'python') {
      const pyRe = /\bos\.(?:getenv|environ\.get)\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g;
      let m;
      while ((m = pyRe.exec(line)) !== null) record(m[1], lineNo);

      const pyIdxRe = /\bos\.environ\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\]/g;
      while ((m = pyIdxRe.exec(line)) !== null) record(m[1], lineNo);
    } else if (ecosystem === 'rust') {
      const rsRe = /\b(?:std::)?env::(?:var|var_os)\(\s*"([A-Za-z_][A-Za-z0-9_]*)"\s*\)/g;
      let m;
      while ((m = rsRe.exec(line)) !== null) record(m[1], lineNo);

      const rsMacroRe = /\b(?:option_env|env)!\(\s*"([A-Za-z_][A-Za-z0-9_]*)"\s*\)/g;
      while ((m = rsMacroRe.exec(line)) !== null) record(m[1], lineNo);
    } else if (ecosystem === 'yaml-compose' || ecosystem === 'shell' || ecosystem === 'config') {
      const interpRe = /\$\{([A-Z][A-Z0-9_]{2,})(?:[:?+-][^}]*)?\}/g;
      let m;
      while ((m = interpRe.exec(line)) !== null) record(m[1], lineNo);
    }
  }

  return refs;
}

const SECRET_RULES = [
  {
    id: 'private-key-pem',
    label: 'PEM 私钥头',
    severity: 'critical',
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/g,
    advice: '严禁将私钥提交至代码库，请改用密钥管理服务或本机安全凭据路径加载。',
  },
  {
    id: 'aws-access-key-id',
    label: 'AWS Access Key ID',
    severity: 'critical',
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    advice: '立即轮换该 AWS 访问密钥，并改为环境变量或 IAM Role 注入。',
  },
  {
    id: 'github-pat',
    label: 'GitHub Personal Access Token',
    severity: 'critical',
    regex: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g,
    advice: '撤销该 GitHub Token，通过 GITHUB_TOKEN 环境变量或 gh CLI 提供。',
  },
  {
    id: 'github-fine-grained-pat',
    label: 'GitHub Fine-Grained Token',
    severity: 'critical',
    regex: /\bgithub_pat_[A-Za-z0-9_]{22,255}\b/g,
    advice: '立即撤销该 Fine-Grained PAT，避免明文硬编码在仓库中。',
  },
  {
    id: 'anthropic-api-key',
    label: 'Anthropic API Key',
    severity: 'critical',
    regex: /\bsk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{20,}\b/g,
    advice: '轮换 Anthropic API Key，并通过 ANTHROPIC_API_KEY 环境变量注入。',
  },
  {
    id: 'openai-api-key',
    label: 'OpenAI API Key',
    severity: 'critical',
    regex: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}\b/g,
    advice: '轮换 OpenAI API Key，并改为从 OPENAI_API_KEY 环境变量读取。',
  },
  {
    id: 'stripe-live-key',
    label: 'Stripe 生产密钥',
    severity: 'critical',
    regex: /\b(?:sk|rk)_live_[0-9A-Za-z]{16,}\b/g,
    advice: '立即在 Stripe 控制台撤销该生产密钥并改用 STRIPE_API_KEY 环境变量。',
  },
  {
    id: 'stripe-webhook-secret',
    label: 'Stripe Webhook Secret',
    severity: 'high',
    regex: /\bwhsec_[0-9A-Za-z]{20,}\b/g,
    advice: '改由 STRIPE_WEBHOOK_SECRET 环境变量注入 Webhook 签名密钥。',
  },
  {
    id: 'slack-token',
    label: 'Slack API Token',
    severity: 'critical',
    regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
    advice: '撤销该 Slack Token，并通过 SLACK_BOT_TOKEN 环境变量加载。',
  },
  {
    id: 'slack-webhook',
    label: 'Slack Incoming Webhook',
    severity: 'high',
    regex: /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]{6,}\/B[A-Z0-9]{6,}\/[A-Za-z0-9]{16,}/g,
    advice: '避免硬编码 Slack Webhook URL，请通过环境变量注入。',
  },
  {
    id: 'feishu-webhook',
    label: '飞书机器人 Webhook',
    severity: 'high',
    regex: /https:\/\/open\.(?:feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/[a-f0-9-]{20,}/gi,
    advice: '将飞书 Webhook 移入 FEISHU_WEBHOOK_URL 环境变量并开启签名校验。',
  },
  {
    id: 'dingtalk-webhook',
    label: '钉钉机器人 Webhook',
    severity: 'high',
    regex: /https:\/\/oapi\.dingtalk\.com\/robot\/send\?access_token=[A-Za-z0-9]{20,}/gi,
    advice: '将钉钉 Webhook 移入 DINGTALK_WEBHOOK_URL 环境变量并启用加签密钥。',
  },
  {
    id: 'google-api-key',
    label: 'Google API Key',
    severity: 'high',
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    advice: '为该 Google API Key 设置来源限制并改用环境变量管理。',
  },
  {
    id: 'database-url-with-password',
    label: '带明文密码的数据库连接串',
    severity: 'critical',
    regex: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?):\/\/[^/\s:@'"]+:([^/\s@'"]{4,})@[^\s'"`]+/gi,
    extractSecretGroup: 1,
    advice: '禁止将数据库明文密码写入源码，改由 DATABASE_URL / REDIS_URL 环境变量注入。',
  },
  {
    id: 'jwt-token',
    label: '明文 JWT Token',
    severity: 'medium',
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{16,}\b/g,
    advice: '确认是否为长期有效访问令牌，测试夹具请改用动态生成或显著占位值。',
  },
];

const HIGH_ENTROPY_ASSIGN_RE =
  /\b([A-Za-z0-9_]*(?:api[_-]?key|secret[_-]?key|client[_-]?secret|access[_-]?token|auth[_-]?token|private[_-]?key|signing[_-]?key|db[_-]?password|passwd|password|secret))\s*(?::=|[:=])\s*(['"`])([^'"`\r\n]{16,200})\2/gi;

function scanTextForSecrets(text, relFile, maxRemaining) {
  const findings = [];
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');

  for (let idx = 0; idx < lines.length && findings.length < maxRemaining; idx += 1) {
    const lineNo = idx + 1;
    const line = lines[idx];
    if (!line.trim()) continue;
    // 允许显式行内忽略标记（如 env-guard:ignore）
    if (/env-guard:\s*ignore/i.test(line)) continue;

    let matchedOnLine = false;

    for (const rule of SECRET_RULES) {
      if (findings.length >= maxRemaining) break;
      rule.regex.lastIndex = 0;
      let m;
      while ((m = rule.regex.exec(line)) !== null) {
        if (findings.length >= maxRemaining) break;
        const fullMatch = m[0];
        const secretCore = rule.extractSecretGroup ? m[rule.extractSecretGroup] : fullMatch;
        if (isLikelyPlaceholder(secretCore)) continue;
        // 避免把模板变量如 postgres://user:${DB_PASS}@localhost 误判
        if (secretCore.includes('${') || secretCore.includes('process.env')) continue;

        const masked = maskSecretValue(secretCore);
        findings.push({
          file: relFile,
          line: lineNo,
          ruleId: rule.id,
          label: rule.label,
          severity: rule.severity,
          maskedMatch: masked,
          linePreview: maskLineWithSecret(line, secretCore, masked),
          advice: rule.advice,
        });
        matchedOnLine = true;
      }
    }

    if (!matchedOnLine && findings.length < maxRemaining) {
      HIGH_ENTROPY_ASSIGN_RE.lastIndex = 0;
      let am;
      while ((am = HIGH_ENTROPY_ASSIGN_RE.exec(line)) !== null) {
        if (findings.length >= maxRemaining) break;
        const keyName = am[1];
        const literal = am[3].trim();
        if (isLikelyPlaceholder(literal)) continue;
        if (literal.includes('${') || literal.includes(' ') || /^[./~]/.test(literal)) continue;
        if (/^https?:\/\/(?:localhost|127\.0\.0\.1|example\.com)/i.test(literal)) continue;
        const entropy = shannonEntropy(literal);
        if (entropy < 3.6 || countCharClasses(literal) < 2) continue;

        const masked = maskSecretValue(literal);
        findings.push({
          file: relFile,
          line: lineNo,
          ruleId: 'high-entropy-secret-assignment',
          label: `高熵敏感字段赋值（${keyName}）`,
          severity: 'high',
          entropy,
          maskedMatch: masked,
          linePreview: maskLineWithSecret(line, literal, masked),
          advice: `避免在源码中硬编码 ${keyName}，请改为环境变量读取。`,
        });
      }
    }
  }

  return findings;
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

function choosePrimaryTemplateFile(envRecords, explicitPath, rootPath) {
  if (explicitPath) {
    const target = resolveInsideWorkspace(rootPath, explicitPath).relative;
    return envRecords.find((r) => r.file === target) || null;
  }
  const priorities = ['.env.example', '.env.sample', '.env.template', '.env.dist'];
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

function quickInspectRootEnvPresence(rootPath) {
  if (!rootPath || !existsSync(rootPath)) {
    return { envFiles: [], templateFiles: [], hasGitignore: false };
  }
  try {
    const entries = readdirSync(rootPath, { withFileTypes: true });
    const envFiles = [];
    const templateFiles = [];
    let hasGitignore = false;
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      if (entry.name === '.gitignore') {
        hasGitignore = true;
        continue;
      }
      if (isEnvFileName(entry.name)) {
        if (isEnvTemplateFileName(entry.name)) {
          templateFiles.push(entry.name);
        } else {
          envFiles.push(entry.name);
        }
      }
    }
    envFiles.sort();
    templateFiles.sort();
    return { envFiles, templateFiles, hasGitignore };
  } catch {
    return { envFiles: [], templateFiles: [], hasGitignore: false };
  }
}

function updateCachedSnapshot(rootPath, patch) {
  if (!rootPath) return;
  const prev = workspaceSnapshotCache.get(rootPath) || {};
  workspaceSnapshotCache.set(rootPath, { ...prev, ...patch });
}

function buildPanelView(presence, snapshot = {}, state = {}) {
  const drift = snapshot.drift || state.lastDrift || null;
  const secrets = snapshot.secrets || state.lastSecrets || null;
  const totalEnvFiles = presence.envFiles.length + presence.templateFiles.length;
  const driftCount = drift ? drift.missingInEnvCount + drift.undocumentedCount + drift.gitignoreRiskCount : 0;
  const secretCount = secrets ? secrets.totalFindings : 0;
  const totalIssues = driftCount + secretCount;

  const badgeText =
    drift || secrets
      ? totalIssues === 0
        ? '0 风险'
        : `${totalIssues} 项风险`
      : totalEnvFiles > 0
        ? `${totalEnvFiles} 个 Env`
        : '待扫描';
  const badgeTone =
    drift || secrets ? (secretCount > 0 ? 'danger' : driftCount > 0 ? 'warning' : 'success') : 'accent';

  const findingItems = [];
  if (secrets && Array.isArray(secrets.topFindings)) {
    for (const item of secrets.topFindings.slice(0, 4)) {
      findingItems.push({
        type: 'list_item',
        title: `[${item.severity.toUpperCase()}] ${item.label}`,
        subtitle: `${item.file}:${item.line} · ${item.maskedMatch}`,
        meta: item.ruleId,
        tone: item.severity === 'critical' ? 'danger' : 'warning',
      });
    }
  }
  if (drift && Array.isArray(drift.topIssues)) {
    for (const item of drift.topIssues.slice(0, 4)) {
      findingItems.push({
        type: 'list_item',
        title: item.title,
        subtitle: item.subtitle,
        meta: item.kind,
        tone: item.tone || 'warning',
      });
    }
  }

  return {
    badgeText,
    state: {
      ...state,
      ...(drift ? { lastDrift: drift } : {}),
      ...(secrets ? { lastSecrets: secrets } : {}),
    },
    view: {
      type: 'column',
      gap: 10,
      children: [
        {
          type: 'row',
          gap: 8,
          align: 'center',
          children: [
            { type: 'text', text: 'Env Guard 本地脱敏守卫', size: 'xs', tone: 'muted', grow: 1 },
            { type: 'badge', text: badgeText, tone: badgeTone },
          ],
        },
        {
          type: 'row',
          gap: 8,
          children: [
            {
              type: 'stat',
              grow: 1,
              label: 'Env / 模板文件',
              value: `${presence.envFiles.length} / ${presence.templateFiles.length}`,
              meta: presence.hasGitignore ? '.gitignore 已存在' : '缺少 .gitignore',
              tone: presence.hasGitignore ? 'accent' : 'warning',
            },
            {
              type: 'stat',
              grow: 1,
              label: '漂移 / 密钥告警',
              value: `${drift ? driftCount : '-'} / ${secrets ? secretCount : '-'}`,
              meta: drift || secrets ? '全程脱敏零泄密' : '点击下方一键巡检',
              tone: secretCount > 0 ? 'danger' : driftCount > 0 ? 'warning' : 'success',
            },
          ],
        },
        {
          type: 'row',
          gap: 8,
          wrap: true,
          children: [
            {
              type: 'button',
              label: '扫描环境漂移',
              variant: 'primary',
              action: { type: 'dispatch', handler: 'scan_drift' },
            },
            {
              type: 'button',
              label: '扫描密钥泄漏',
              variant: 'default',
              action: { type: 'dispatch', handler: 'scan_secrets' },
            },
          ],
        },
        {
          type: 'card',
          title: '最新脱敏巡检结果',
          subtitle:
            drift || secrets
              ? `漂移扫描：${drift?.scannedAt || '未运行'} · 密钥扫描：${secrets?.scannedAt || '未运行'}`
              : '纯本地离线分析，绝不读取并回传明文密钥',
          gap: 6,
          children:
            findingItems.length > 0
              ? findingItems
              : [
                  {
                    type: 'empty',
                    title: drift || secrets ? '未发现环境漂移或明文密钥风险' : '尚未执行安全巡检',
                    subtitle:
                      drift || secrets
                        ? '当前工作区环境变量契约与防泄密检查均已通过。'
                        : '点击上方按钮可秒级完成跨语言 .env 漂移与硬编码密钥排查。',
                  },
                ],
        },
        {
          type: 'card',
          title: 'AI 协同治理',
          subtitle: '一键填入脱敏修复指令',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '让 AI 同步 .env.example 模板',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请先调用 plugin_env_guard__scan_env_drift 检查环境变量漂移，再用 plugin_env_guard__sync_env_example（先 dryRun: true 预览）帮我更新 .env.example 模板。',
              },
            },
            {
              type: 'button',
              label: '让 AI 排查并治理源码密钥风险',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 plugin_env_guard__scan_secrets 扫描当前项目是否存在硬编码密钥或 .env 漏保护风险，并按严重级别给出修复方案。',
              },
            },
          ],
        },
      ],
    },
  };
}

function buildCapsuleView(presence, snapshot = {}, state = {}) {
  const drift = snapshot.drift || state.lastDrift || null;
  const secrets = snapshot.secrets || state.lastSecrets || null;
  const driftCount = drift ? drift.missingInEnvCount + drift.undocumentedCount + drift.gitignoreRiskCount : 0;
  const secretCount = secrets ? secrets.totalFindings : 0;
  const badgeText =
    secrets && secretCount > 0
      ? `${secretCount} 密钥告警`
      : drift && driftCount > 0
        ? `${driftCount} 环境漂移`
        : drift || secrets
          ? 'Env 安全'
          : 'Env 就绪';

  return {
    badgeText,
    state: {
      ...state,
      ...(drift ? { lastDrift: drift } : {}),
      ...(secrets ? { lastSecrets: secrets } : {}),
    },
    view: {
      type: 'column',
      gap: 8,
      children: [
        {
          type: 'row',
          gap: 8,
          align: 'center',
          children: [
            { type: 'text', text: 'Env Guard 状态', weight: 'semibold', grow: 1 },
            {
              type: 'badge',
              text: badgeText,
              tone: secretCount > 0 ? 'danger' : driftCount > 0 ? 'warning' : 'success',
            },
          ],
        },
        {
          type: 'text',
          text: `根目录检测到 ${presence.envFiles.length} 个本地 .env 文件、${presence.templateFiles.length} 个模板文件。`,
          size: 'sm',
          tone: 'muted',
        },
        {
          type: 'row',
          gap: 8,
          children: [
            {
              type: 'button',
              label: '快速全检',
              variant: 'primary',
              action: { type: 'dispatch', handler: 'quick_scan' },
            },
            {
              type: 'button',
              label: '打开详情面板',
              variant: 'quiet',
              action: { type: 'open_slot', target: 'panel' },
            },
          ],
        },
      ],
    },
  };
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
    const target = resolveInsideWorkspace(rootPath, args.subDir || '.');
    const { envFiles } = await collectWorkspaceFiles(target.resolved, { maxFiles: 500 });
    const { hasGitignore, rules } = await loadGitignoreRules(target.base, target.resolved);

    const files = [];
    const allKeysSet = new Set();

    for (const fullPath of envFiles) {
      const rel = toPosixPath(path.relative(target.base, fullPath));
      const content = await readTextFileSafe(fullPath);
      if (content === null) continue;
      const isTemplate = isEnvTemplateFileName(fullPath);
      const parsed = parseEnvContentSafe(content, isTemplate);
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
      const content = await readTextFileSafe(fullPath);
      if (content === null) continue;
      const isTemplate = isEnvTemplateFileName(fullPath);
      const parsed = parseEnvContentSafe(content, isTemplate);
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
      const content = await readTextFileSafe(fullPath);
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
    const primaryTemplate = choosePrimaryTemplateFile(envRecords, args.exampleFile, rootPath);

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
      const content = await readTextFileSafe(fullPath);
      if (content === null) continue;
      scannedFiles += 1;
      const rel = toPosixPath(path.relative(target.base, fullPath));
      const fileFindings = scanTextForSecrets(content, rel, maxFindings - findings.length);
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
    const scanTarget = resolveInsideWorkspace(rootPath, args.subDir || '.');
    const rawOutput = String(args.outputPath || '.env.example').trim();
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
      const content = await readTextFileSafe(fullPath);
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
      const rawExisting = await readTextFileSafe(outTarget.resolved);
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
