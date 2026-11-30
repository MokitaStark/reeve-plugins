import { execFile } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

const CLI_TIMEOUT_MS = 25_000;
const CLI_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_FILE_BYTES = 512 * 1024;

const IGNORED_DIRS = new Set([
  '.git',
  '.terraform',
  'node_modules',
  '.reeve',
  'dist',
  'build',
  'vendor',
  '.venv',
]);

const SENSITIVE_NAME_RE =
  /(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|signing[_-]?key|credential|auth|cert|dsn|connection[_-]?string|database[_-]?url|encryption[_-]?key|master[_-]?key)/i;

const SECRET_LITERAL_RE =
  /(?:AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer\s+[A-Za-z0-9._~+/=-]{8,}|(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?):\/\/[^/\s:@]+:[^/\s@]+@)/i;

const PLACEHOLDER_RE =
  /^(?:your[_-].+|change[_-]?me.*|replace[_-]?me.*|placeholder.*|example.*|dummy.*|mock.*|todo.*|<[^>]+>|\$\{[^}]+\}|xxx+|)$/i;

let pluginContext = null;
let customExecRunner = null;

/** 仅用于单测注入 mock terraform / tofu 执行器。 */
export function setExecRunner(fn) {
  customExecRunner = typeof fn === 'function' ? fn : null;
}

function projectRootFrom(ctx) {
  return ctx?.project?.rootPath || pluginContext?.project?.rootPath || '';
}

function toPosixPath(p) {
  return String(p || '').split(path.sep).join('/');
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

/** 严格解析工作区内路径，通过 lstatSync + realpathSync 阻断越界或悬空符号链接。 */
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

/** 脱敏 Terraform CLI 输出与错误文本中的常见凭据。 */
export function sanitizeTerraformText(raw) {
  return String(raw ?? '')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi, '$1 ***')
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^:\s/]+:)([^@\s/]+)(@)/g, '$1***$3')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/AKIA[0-9A-Z]{16}/g, 'AKIA****************')
    .replace(
      /(\b(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|secret[_-]?key|client[_-]?secret|private[_-]?key)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s'",;}\]]+)/gi,
      '$1"[REDACTED]"',
    );
}

function collectSafeTerraformFiles(scanDir, realRoot, maxFiles = 200) {
  const tfFiles = [];
  const tfvarsFiles = [];
  let lockFile = null;
  const skippedSymlinks = [];
  let scannedCount = 0;

  function walk(dir, depth) {
    if (depth > 8 || scannedCount >= maxFiles) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (scannedCount >= maxFiles) break;
      if (IGNORED_DIRS.has(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      let lst;
      try {
        lst = lstatSync(fullPath);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) {
        try {
          const realTarget = realpathSync(fullPath);
          const relTarget = path.relative(realRoot, realTarget);
          if (relTarget.startsWith('..') || path.isAbsolute(relTarget)) {
            skippedSymlinks.push(toPosixPath(path.relative(realRoot, fullPath)));
            continue;
          }
        } catch {
          skippedSymlinks.push(toPosixPath(path.relative(realRoot, fullPath)));
          continue;
        }
      }
      if (lst.isDirectory()) {
        walk(fullPath, depth + 1);
        continue;
      }
      if (!lst.isFile() || lst.size > MAX_FILE_BYTES) continue;

      const lower = entry.name.toLowerCase();
      if (lower === '.terraform.lock.hcl' && !lockFile) {
        lockFile = fullPath;
        continue;
      }
      if (lower.endsWith('.tf')) {
        tfFiles.push(fullPath);
        scannedCount += 1;
      } else if (lower.endsWith('.tfvars') || lower.endsWith('.tfvars.json')) {
        tfvarsFiles.push(fullPath);
        scannedCount += 1;
      }
    }
  }

  walk(scanDir, 0);
  return { tfFiles, tfvarsFiles, lockFile, skippedSymlinks };
}

function stripHclCommentsPreserveLines(source) {
  const lines = String(source || '').replace(/\r\n/g, '\n').split('\n');
  let inBlockComment = false;
  return lines
    .map((line) => {
      let out = '';
      let inStr = false;
      let escaped = false;
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        const next = line[i + 1];
        if (inBlockComment) {
          if (ch === '*' && next === '/') {
            inBlockComment = false;
            out += '  ';
            i += 1;
          } else {
            out += ' ';
          }
          continue;
        }
        if (inStr) {
          out += ch;
          if (escaped) {
            escaped = false;
          } else if (ch === '\\') {
            escaped = true;
          } else if (ch === '"') {
            inStr = false;
          }
          continue;
        }
        if (ch === '"') {
          inStr = true;
          out += ch;
          continue;
        }
        if (ch === '#') break;
        if (ch === '/' && next === '/') break;
        if (ch === '/' && next === '*') {
          inBlockComment = true;
          out += '  ';
          i += 1;
          continue;
        }
        out += ch;
      }
      return out;
    })
    .join('\n');
}

function extractBraceBlock(text, openBraceIndex) {
  let depth = 0;
  let inStr = false;
  let escaped = false;
  for (let i = openBraceIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return {
          body: text.slice(openBraceIndex + 1, i),
          endIndex: i,
        };
      }
    }
  }
  return { body: text.slice(openBraceIndex + 1), endIndex: text.length };
}

function lineNumberAt(text, idx) {
  let line = 1;
  for (let i = 0; i < idx && i < text.length; i += 1) {
    if (text[i] === '\n') line += 1;
  }
  return line;
}

function parseTfFileContent(content, relFile) {
  const cleaned = stripHclCommentsPreserveLines(content);
  const resources = [];
  const dataSources = [];
  const variables = [];
  const outputs = [];
  const modules = [];
  const providers = [];
  const requiredProviders = [];
  const backends = [];
  let requiredVersion = null;
  const findings = [];

  // 扫描 resource / data
  const resRe = /^\s*(resource|data)\s+"([^"]+)"\s+"([^"]+)"\s*\{/gm;
  let m;
  while ((m = resRe.exec(cleaned)) !== null) {
    const entry = {
      type: m[2],
      name: m[3],
      address: m[1] === 'data' ? `data.${m[2]}.${m[3]}` : `${m[2]}.${m[3]}`,
      file: relFile,
      line: lineNumberAt(cleaned, m.index),
    };
    if (m[1] === 'data') dataSources.push(entry);
    else resources.push(entry);
  }

  // 扫描 variable
  const varRe = /^\s*variable\s+"([^"]+)"\s*\{/gm;
  while ((m = varRe.exec(cleaned)) !== null) {
    const name = m[1];
    const line = lineNumberAt(cleaned, m.index);
    const openIdx = cleaned.indexOf('{', m.index);
    const { body } = extractBraceBlock(cleaned, openIdx);
    const sensitiveDeclared = /\bsensitive\s*=\s*true\b/.test(body);
    const isSensitiveName = SENSITIVE_NAME_RE.test(name);
    const defaultMatch = body.match(/\bdefault\s*=\s*"([^"\n]*)"/);
    const hasDefault = /\bdefault\s*=/.test(body);
    const rawDefault = defaultMatch ? defaultMatch[1] : '';
    const looksLikeHardcodedSecret =
      Boolean(rawDefault) &&
      !PLACEHOLDER_RE.test(rawDefault.trim()) &&
      (SECRET_LITERAL_RE.test(rawDefault) || (isSensitiveName && rawDefault.length >= 6));

    const safeDefault = hasDefault
      ? sensitiveDeclared || isSensitiveName || looksLikeHardcodedSecret
        ? '[REDACTED]'
        : rawDefault
          ? rawDefault.slice(0, 60)
          : '(expression)'
      : null;

    variables.push({
      name,
      file: relFile,
      line,
      sensitive: sensitiveDeclared,
      isSensitiveName,
      hasDefault,
      defaultPreview: safeDefault,
    });

    if (isSensitiveName && !sensitiveDeclared) {
      findings.push({
        severity: 'medium',
        code: 'MISSING_SENSITIVE_FLAG',
        file: relFile,
        line,
        symbol: name,
        message: `敏感变量 "${name}" 未声明 sensitive = true，可能在 plan/apply 日志中暴露值`,
      });
    }
    if (looksLikeHardcodedSecret) {
      findings.push({
        severity: 'high',
        code: 'HARDCODED_VARIABLE_SECRET',
        file: relFile,
        line,
        symbol: name,
        message: `变量 "${name}" 疑似包含硬编码敏感默认值（已脱敏）`,
      });
    }
  }

  // 扫描 output
  const outRe = /^\s*output\s+"([^"]+)"\s*\{/gm;
  while ((m = outRe.exec(cleaned)) !== null) {
    const name = m[1];
    const line = lineNumberAt(cleaned, m.index);
    const openIdx = cleaned.indexOf('{', m.index);
    const { body } = extractBraceBlock(cleaned, openIdx);
    const sensitiveDeclared = /\bsensitive\s*=\s*true\b/.test(body);
    outputs.push({ name, file: relFile, line, sensitive: sensitiveDeclared });
    if (SENSITIVE_NAME_RE.test(name) && !sensitiveDeclared) {
      findings.push({
        severity: 'medium',
        code: 'UNMASKED_SENSITIVE_OUTPUT',
        file: relFile,
        line,
        symbol: name,
        message: `输出 "${name}" 疑似包含敏感信息但未声明 sensitive = true`,
      });
    }
  }

  // 扫描 module
  const modRe = /^\s*module\s+"([^"]+)"\s*\{/gm;
  while ((m = modRe.exec(cleaned)) !== null) {
    const name = m[1];
    const line = lineNumberAt(cleaned, m.index);
    const openIdx = cleaned.indexOf('{', m.index);
    const { body } = extractBraceBlock(cleaned, openIdx);
    const srcMatch = body.match(/\bsource\s*=\s*"([^"]+)"/);
    const verMatch = body.match(/\bversion\s*=\s*"([^"]+)"/);
    const source = srcMatch ? srcMatch[1] : '';
    const version = verMatch ? verMatch[1] : null;
    const isLocal = source.startsWith('./') || source.startsWith('../');
    const isGit = source.startsWith('git::') || source.includes('github.com') || source.includes('gitlab.com');
    const pinned = isLocal || Boolean(version) || (isGit && /[?&]ref=[^&\s"]+/.test(source));
    modules.push({
      name,
      source: sanitizeTerraformText(source),
      version,
      kind: isLocal ? 'local' : isGit ? 'git' : 'registry',
      pinned,
      file: relFile,
      line,
    });
  }

  // 扫描 provider
  const provRe = /^\s*provider\s+"([^"]+)"\s*\{/gm;
  while ((m = provRe.exec(cleaned)) !== null) {
    providers.push({
      name: m[1],
      file: relFile,
      line: lineNumberAt(cleaned, m.index),
    });
  }

  // 扫描 terraform {} 块
  const tfBlockRe = /^\s*terraform\s*\{/gm;
  while ((m = tfBlockRe.exec(cleaned)) !== null) {
    const openIdx = cleaned.indexOf('{', m.index);
    const { body } = extractBraceBlock(cleaned, openIdx);
    const reqVerMatch = body.match(/\brequired_version\s*=\s*"([^"]+)"/);
    if (reqVerMatch && !requiredVersion) {
      requiredVersion = reqVerMatch[1];
    }
    const backendMatch = body.match(/\bbackend\s+"([^"]+)"\s*\{/);
    if (backendMatch) {
      backends.push({ type: backendMatch[1], file: relFile, line: lineNumberAt(cleaned, m.index) });
    }
    const rpMatch = /\brequired_providers\s*\{/.exec(body);
    if (rpMatch) {
      const rpOpen = body.indexOf('{', rpMatch.index);
      const { body: rpBody } = extractBraceBlock(body, rpOpen);
      const itemRe = /^\s*([A-Za-z0-9_-]+)\s*=\s*\{/gm;
      let pm;
      while ((pm = itemRe.exec(rpBody)) !== null) {
        const pOpen = rpBody.indexOf('{', pm.index);
        const { body: pBody } = extractBraceBlock(rpBody, pOpen);
        const pSrc = pBody.match(/\bsource\s*=\s*"([^"]+)"/)?.[1] || null;
        const pVer = pBody.match(/\bversion\s*=\s*"([^"]+)"/)?.[1] || null;
        requiredProviders.push({
          name: pm[1],
          source: pSrc,
          versionConstraint: pVer,
          file: relFile,
        });
      }
    }
  }

  return {
    resources,
    dataSources,
    variables,
    outputs,
    modules,
    providers,
    requiredProviders,
    backends,
    requiredVersion,
    findings,
  };
}

function parseTfvarsSafe(content, relFile, sensitiveVarNames) {
  const entries = [];
  const findings = [];
  if (relFile.toLowerCase().endsWith('.json')) {
    try {
      const parsed = JSON.parse(content);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [key, val] of Object.entries(parsed)) {
          const strVal = typeof val === 'string' ? val : JSON.stringify(val);
          const isSens =
            sensitiveVarNames.has(key) ||
            SENSITIVE_NAME_RE.test(key) ||
            SECRET_LITERAL_RE.test(strVal);
          entries.push({
            file: relFile,
            key,
            redacted: isSens,
            valuePreview: isSens ? '[REDACTED]' : String(strVal).slice(0, 60),
          });
          if (isSens && strVal && !PLACEHOLDER_RE.test(strVal.trim())) {
            findings.push({
              severity: 'high',
              code: 'TFVARS_SECRET_VALUE',
              file: relFile,
              line: 1,
              symbol: key,
              message: `变量文件 ${relFile} 中的 "${key}" 疑似包含敏感值（已强制脱敏，请改用密钥管理系统或环境变量注入）`,
            });
          }
        }
      }
    } catch {
      findings.push({
        severity: 'low',
        code: 'INVALID_TFVARS_JSON',
        file: relFile,
        line: 1,
        message: `${relFile} JSON 解析失败`,
      });
    }
    return { entries, findings };
  }

  const cleaned = stripHclCommentsPreserveLines(content);
  const lines = cleaned.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(/^\s*([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(.+)$/);
    if (!m) continue;
    const key = m[1];
    const rawExpr = m[2].trim();
    const unquoted = rawExpr.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').trim();
    const isSens =
      sensitiveVarNames.has(key) ||
      SENSITIVE_NAME_RE.test(key) ||
      SECRET_LITERAL_RE.test(unquoted);
    entries.push({
      file: relFile,
      line: i + 1,
      key,
      redacted: isSens,
      valuePreview: isSens ? '[REDACTED]' : rawExpr.slice(0, 60),
    });
    if (isSens && unquoted && !PLACEHOLDER_RE.test(unquoted)) {
      findings.push({
        severity: 'high',
        code: 'TFVARS_SECRET_VALUE',
        file: relFile,
        line: i + 1,
        symbol: key,
        message: `变量文件 ${relFile}:${i + 1} 中的 "${key}" 疑似包含敏感值（已强制脱敏，请勿提交到版本库）`,
      });
    }
  }
  return { entries, findings };
}

function parseLockFile(content) {
  const locked = [];
  const provRe = /^\s*provider\s+"([^"]+)"\s*\{/gm;
  let m;
  while ((m = provRe.exec(content)) !== null) {
    const openIdx = content.indexOf('{', m.index);
    const { body } = extractBraceBlock(content, openIdx);
    const version = body.match(/\bversion\s*=\s*"([^"]+)"/)?.[1] || null;
    const constraints = body.match(/\bconstraints\s*=\s*"([^"]+)"/)?.[1] || null;
    locked.push({ source: m[1], version, constraints });
  }
  return locked;
}

function resolveBinaryCandidates(requested) {
  const envBin = String(process.env.TERRAFORM_BIN || '').trim().toLowerCase();
  const choice = String(requested || 'auto').trim().toLowerCase();
  if (choice === 'terraform' || choice === 'tofu') return [choice];
  if (envBin === 'terraform' || envBin === 'tofu') return [envBin];
  return ['terraform', 'tofu'];
}

function execTerraformRaw(bin, args, cwd) {
  if (customExecRunner) {
    return customExecRunner(bin, args, { cwd });
  }
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      { cwd, timeout: CLI_TIMEOUT_MS, maxBuffer: CLI_MAX_BUFFER_BYTES },
      (err, stdout, stderr) => {
        if (err) {
          if (err.code === 'ENOENT') {
            const nf = new Error(`未找到本机命令 ${bin}`);
            nf.code = 'ENOENT';
            reject(nf);
            return;
          }
          const e = new Error(sanitizeTerraformText((stderr || stdout || err.message || `${bin} 执行失败`).trim()));
          e.exitCode = typeof err.code === 'number' ? err.code : 1;
          e.stdout = String(stdout || '');
          e.stderr = String(stderr || '');
          reject(e);
          return;
        }
        resolve({ exitCode: 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
      },
    );
  });
}

async function runTerraformCli(args, cwd, requestedBin = 'auto', { allowExitCodes = [0] } = {}) {
  const candidates = resolveBinaryCandidates(requestedBin);
  let lastNotFound = null;
  for (const bin of candidates) {
    try {
      const raw = await execTerraformRaw(bin, args, cwd);
      if (typeof raw === 'string') {
        return { bin, exitCode: 0, stdout: raw, stderr: '' };
      }
      return {
        bin,
        exitCode: raw?.exitCode ?? 0,
        stdout: String(raw?.stdout ?? ''),
        stderr: String(raw?.stderr ?? ''),
      };
    } catch (err) {
      if (err?.code === 'ENOENT' || /ENOENT|未找到本机命令/i.test(String(err?.message || ''))) {
        lastNotFound = err;
        continue;
      }
      if (typeof err?.exitCode === 'number' && allowExitCodes.includes(err.exitCode)) {
        return {
          bin,
          exitCode: err.exitCode,
          stdout: String(err.stdout || ''),
          stderr: String(err.stderr || ''),
        };
      }
      throw err;
    }
  }
  const notFound = new Error(
    `未检测到本机 terraform 或 tofu CLI（已尝试：${candidates.join('、')}）。仍可使用 scan_hcl_config 与 audit_providers_modules 执行离线静态审计。`,
  );
  notFound.code = 'CLI_NOT_FOUND';
  throw lastNotFound ? notFound : notFound;
}

function assertSafeTargetAddress(addr) {
  const s = String(addr || '').trim();
  if (!s || s.startsWith('-') || /[\s\x00-\x1f\x7f;$`&|<>]/.test(s)) {
    throw new Error(`资源目标地址格式非法：${s}`);
  }
  if (!/^[A-Za-z0-9._\[\]"':/-]{1,256}$/.test(s)) {
    throw new Error(`资源目标地址包含不允许的字符：${s}`);
  }
  return s;
}

function parsePlanSummary(output) {
  const text = String(output || '');
  const noChanges = /No changes\.\s*Your infrastructure matches the configuration/i.test(text);
  const summaryMatch = text.match(/Plan:\s*(\d+)\s+to add,\s*(\d+)\s+to change,\s*(\d+)\s+to destroy/i);
  if (summaryMatch) {
    return {
      noChanges: false,
      toAdd: Number(summaryMatch[1]),
      toChange: Number(summaryMatch[2]),
      toDestroy: Number(summaryMatch[3]),
    };
  }
  return {
    noChanges,
    toAdd: 0,
    toChange: 0,
    toDestroy: 0,
  };
}

export async function activate(ctx) {
  pluginContext = ctx || null;
}

export async function deactivate() {
  customExecRunner = null;
  pluginContext = null;
}

export const tools = {
  async version_and_workspace(args = {}, ctx) {
    const root = projectRootFrom(ctx);
    const loc = resolveInsideWorkspace(root, args.subDir || '.');
    const localFiles = collectSafeTerraformFiles(loc.resolved, loc.realRoot, 200);

    let cliRes;
    try {
      cliRes = await runTerraformCli(['version', '-json'], loc.resolved, args.binary);
    } catch (err) {
      if (err?.code === 'CLI_NOT_FOUND') {
        return {
          cliAvailable: false,
          directory: loc.relative,
          tfFileCount: localFiles.tfFiles.length,
          tfvarsFileCount: localFiles.tfvarsFiles.length,
          hasLockFile: Boolean(localFiles.lockFile),
          message: err.message,
        };
      }
      throw err;
    }

    let versionInfo = {};
    try {
      versionInfo = JSON.parse(cliRes.stdout || '{}');
    } catch {
      versionInfo = { raw: sanitizeTerraformText(cliRes.stdout).slice(0, 300) };
    }

    let currentWorkspace = 'default';
    let workspaces = [];
    try {
      const wsRes = await runTerraformCli(['workspace', 'list'], loc.resolved, cliRes.bin);
      for (const rawLine of wsRes.stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        if (line.startsWith('*')) {
          const name = line.slice(1).trim();
          if (name) {
            currentWorkspace = name;
            workspaces.push(name);
          }
        } else {
          workspaces.push(line);
        }
      }
    } catch {
      // 未初始化 .terraform 时允许优雅降级
    }

    return {
      cliAvailable: true,
      binary: cliRes.bin,
      directory: loc.relative,
      version: versionInfo.terraform_version || versionInfo.tofu_version || null,
      platform: versionInfo.platform || null,
      providerSelections: versionInfo.provider_selections || {},
      currentWorkspace,
      workspaces,
      tfFileCount: localFiles.tfFiles.length,
      tfvarsFileCount: localFiles.tfvarsFiles.length,
      hasLockFile: Boolean(localFiles.lockFile),
    };
  },

  async scan_hcl_config(args = {}, ctx) {
    const root = projectRootFrom(ctx);
    const loc = resolveInsideWorkspace(root, args.subDir || '.');
    const maxFiles = Math.max(1, Math.min(Number(args.maxFiles) || 200, 500));
    const { tfFiles, tfvarsFiles, lockFile, skippedSymlinks } = collectSafeTerraformFiles(
      loc.resolved,
      loc.realRoot,
      maxFiles,
    );

    const resources = [];
    const dataSources = [];
    const variables = [];
    const outputs = [];
    const backends = [];
    const findings = [];
    let requiredVersion = null;

    for (const filePath of tfFiles) {
      const relFile = toPosixPath(path.relative(loc.realRoot, filePath));
      const content = readFileSync(filePath, 'utf8');
      const parsed = parseTfFileContent(content, relFile);
      resources.push(...parsed.resources);
      dataSources.push(...parsed.dataSources);
      variables.push(...parsed.variables);
      outputs.push(...parsed.outputs);
      backends.push(...parsed.backends);
      findings.push(...parsed.findings);
      if (!requiredVersion && parsed.requiredVersion) {
        requiredVersion = parsed.requiredVersion;
      }
    }

    const sensitiveVarNames = new Set(
      variables.filter((v) => v.sensitive || v.isSensitiveName).map((v) => v.name),
    );
    const tfvarsEntries = [];
    for (const vf of tfvarsFiles) {
      const relFile = toPosixPath(path.relative(loc.realRoot, vf));
      const content = readFileSync(vf, 'utf8');
      const parsed = parseTfvarsSafe(content, relFile, sensitiveVarNames);
      tfvarsEntries.push(...parsed.entries);
      findings.push(...parsed.findings);
    }

    if (tfFiles.length > 0 && backends.length === 0) {
      findings.push({
        severity: 'low',
        code: 'LOCAL_STATE_BACKEND',
        file: loc.relative,
        line: 1,
        message: '未检测到远程 backend 声明，默认将使用本地 terraform.tfstate（多人协作环境建议配置远程加密后端）',
      });
    }

    return {
      directory: loc.relative,
      tfFileCount: tfFiles.length,
      tfvarsFileCount: tfvarsFiles.length,
      hasLockFile: Boolean(lockFile),
      requiredVersion,
      backends,
      summary: {
        resources: resources.length,
        dataSources: dataSources.length,
        variables: variables.length,
        outputs: outputs.length,
        redactedTfvarsCount: tfvarsEntries.filter((e) => e.redacted).length,
        findingCount: findings.length,
        highFindings: findings.filter((f) => f.severity === 'high').length,
      },
      resources: resources.slice(0, 200),
      dataSources: dataSources.slice(0, 100),
      variables: variables.slice(0, 200),
      outputs: outputs.slice(0, 100),
      tfvars: tfvarsEntries.slice(0, 200),
      findings: findings.slice(0, 100),
      skippedOutsideSymlinks: skippedSymlinks,
    };
  },

  async audit_providers_modules(args = {}, ctx) {
    const root = projectRootFrom(ctx);
    const loc = resolveInsideWorkspace(root, args.subDir || '.');
    const { tfFiles, lockFile, skippedSymlinks } = collectSafeTerraformFiles(loc.resolved, loc.realRoot, 300);

    const requiredProviders = [];
    const providerBlocks = [];
    const modules = [];
    const risks = [];

    for (const filePath of tfFiles) {
      const relFile = toPosixPath(path.relative(loc.realRoot, filePath));
      const parsed = parseTfFileContent(readFileSync(filePath, 'utf8'), relFile);
      requiredProviders.push(...parsed.requiredProviders);
      providerBlocks.push(...parsed.providers);
      modules.push(...parsed.modules);
    }

    const lockedProviders = lockFile ? parseLockFile(readFileSync(lockFile, 'utf8')) : [];
    const lockedSources = new Set(lockedProviders.map((p) => p.source.replace(/^registry\.terraform\.io\//, '')));

    for (const rp of requiredProviders) {
      if (!rp.versionConstraint) {
        risks.push({
          severity: 'medium',
          code: 'UNPINNED_PROVIDER_VERSION',
          target: rp.name,
          file: rp.file,
          message: `Provider "${rp.name}" 未声明 version 约束，可能因上游升级引入破坏性变更`,
        });
      }
      if (lockFile && rp.source) {
        const normalized = rp.source.replace(/^registry\.terraform\.io\//, '');
        if (!lockedSources.has(normalized)) {
          risks.push({
            severity: 'low',
            code: 'PROVIDER_NOT_IN_LOCKFILE',
            target: rp.source,
            file: rp.file,
            message: `Provider "${rp.source}" 未出现在 .terraform.lock.hcl 中，请运行 terraform init 刷新锁文件`,
          });
        }
      }
    }

    if (requiredProviders.length > 0 && !lockFile) {
      risks.push({
        severity: 'medium',
        code: 'MISSING_LOCK_FILE',
        target: '.terraform.lock.hcl',
        file: loc.relative,
        message: '未找到 .terraform.lock.hcl 依赖锁文件，建议提交锁文件确保跨环境一致性',
      });
    }

    for (const mod of modules) {
      if (!mod.pinned) {
        risks.push({
          severity: 'medium',
          code: 'UNPINNED_MODULE_VERSION',
          target: mod.name,
          file: mod.file,
          message: `模块 "${mod.name}"（${mod.kind}）未固定版本或 ref，存在构建漂移风险`,
        });
      }
    }

    return {
      directory: loc.relative,
      hasLockFile: Boolean(lockFile),
      requiredProviders,
      providerBlocks,
      lockedProviders,
      modules,
      riskCount: risks.length,
      risks,
      skippedOutsideSymlinks: skippedSymlinks,
    };
  },

  async list_state_resources(args = {}, ctx) {
    const root = projectRootFrom(ctx);
    const loc = resolveInsideWorkspace(root, args.subDir || '.');
    const filter = String(args.filter || '').trim().toLowerCase();
    const res = await runTerraformCli(['state', 'list'], loc.resolved, args.binary);
    let addresses = res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (filter) {
      addresses = addresses.filter((a) => a.toLowerCase().includes(filter));
    }
    return {
      binary: res.bin,
      directory: loc.relative,
      count: addresses.length,
      resources: addresses.slice(0, 500),
    };
  },

  async validate_config(args = {}, ctx) {
    const root = projectRootFrom(ctx);
    const loc = resolveInsideWorkspace(root, args.subDir || '.');
    const res = await runTerraformCli(['validate', '-json', '-no-color'], loc.resolved, args.binary, {
      allowExitCodes: [0, 1],
    });
    let parsed;
    try {
      parsed = JSON.parse(res.stdout || '{}');
    } catch {
      throw new Error(`terraform validate 输出解析失败：${sanitizeTerraformText(res.stderr || res.stdout).slice(0, 300)}`);
    }
    const diagnostics = Array.isArray(parsed.diagnostics)
      ? parsed.diagnostics.map((d) => ({
          severity: d.severity || 'error',
          summary: sanitizeTerraformText(d.summary || ''),
          detail: sanitizeTerraformText(d.detail || '').slice(0, 500),
          filename: d.range?.filename || null,
          line: d.range?.start?.line ?? null,
        }))
      : [];
    return {
      binary: res.bin,
      directory: loc.relative,
      valid: Boolean(parsed.valid),
      errorCount: parsed.error_count ?? diagnostics.filter((d) => d.severity === 'error').length,
      warningCount: parsed.warning_count ?? diagnostics.filter((d) => d.severity === 'warning').length,
      diagnostics,
    };
  },

  async plan_drift(args = {}, ctx) {
    const root = projectRootFrom(ctx);
    const loc = resolveInsideWorkspace(root, args.subDir || '.');
    const cliArgs = ['plan', '-input=false', '-no-color', '-lock=false', '-detailed-exitcode'];
    if (args.refreshOnly) {
      cliArgs.push('-refresh-only');
    }
    if (Array.isArray(args.varFiles)) {
      for (const vf of args.varFiles) {
        const checked = resolveInsideWorkspace(root, vf);
        cliArgs.push(`-var-file=${checked.resolved}`);
      }
    }
    if (Array.isArray(args.targets)) {
      for (const t of args.targets) {
        cliArgs.push(`-target=${assertSafeTargetAddress(t)}`);
      }
    }

    const res = await runTerraformCli(cliArgs, loc.resolved, args.binary, {
      allowExitCodes: [0, 2],
    });
    const sanitizedOut = sanitizeTerraformText(res.stdout);
    const summary = parsePlanSummary(sanitizedOut);
    const hasDrift = res.exitCode === 2 || summary.toAdd > 0 || summary.toChange > 0 || summary.toDestroy > 0;

    return {
      binary: res.bin,
      directory: loc.relative,
      exitCode: res.exitCode,
      refreshOnly: Boolean(args.refreshOnly),
      hasDrift,
      summary,
      output: sanitizedOut.slice(0, 12_000),
    };
  },
};

function quickInspectTfWorkspace(rootPath) {
  if (!rootPath) return { tfDirs: [], tfCount: 0, hasLock: false };
  try {
    const { realRoot } = resolveInsideWorkspace(rootPath, '.');
    const candidates = ['.', 'terraform', 'infra', 'iac'];
    const tfDirs = [];
    let tfCount = 0;
    let hasLock = false;
    for (const rel of candidates) {
      const full = path.join(realRoot, rel);
      try {
        const st = lstatSync(full);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        const names = readdirSync(full);
        const count = names.filter((n) => n.endsWith('.tf')).length;
        if (count > 0) {
          tfDirs.push(rel === '.' ? './' : `${rel}/`);
          tfCount += count;
        }
        if (names.includes('.terraform.lock.hcl')) hasLock = true;
      } catch {
        // 忽略不存在目录
      }
    }
    return { tfDirs, tfCount, hasLock };
  } catch {
    return { tfDirs: [], tfCount: 0, hasLock: false };
  }
}

function buildTerraformPanel(ctx = {}, state = {}) {
  const root = projectRootFrom(ctx);
  const ws = quickInspectTfWorkspace(root);
  const lastProbe = state?.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;
  const subDirInput = typeof state.subDir === 'string' ? state.subDir : '';

  let badgeText = ws.tfCount > 0 ? `${ws.tfCount} .tf` : '未发现 .tf';
  let badgeTone = ws.tfCount > 0 ? 'accent' : 'neutral';
  if (lastProbe?.ok === true) {
    badgeText = lastProbe.highFindings > 0
      ? `${lastProbe.highFindings} 高危风险`
      : lastProbe.findingCount > 0
        ? `${lastProbe.findingCount} 项提醒`
        : '配置健康';
    badgeTone = lastProbe.highFindings > 0 ? 'danger' : lastProbe.findingCount > 0 ? 'warning' : 'success';
  } else if (lastProbe?.ok === false) {
    badgeText = '扫描异常';
    badgeTone = 'danger';
  }

  const children = [];
  if (!lastProbe) {
    if (ws.tfDirs.length > 0) {
      for (const dir of ws.tfDirs) {
        children.push({
          type: 'list_item',
          title: dir,
          subtitle: ws.hasLock ? '已检测到 .terraform.lock.hcl' : '尚未检测到依赖锁文件',
          meta: 'IaC 目录',
          tone: 'accent',
          action: {
            type: 'insert_text',
            text: `请调用 plugin_terraform__scan_hcl_config（subDir: "${dir === './' ? '.' : dir.replace(/\/$/, '')}"）静态审计 Terraform 配置。`,
          },
        });
      }
    } else {
      children.push({
        type: 'empty',
        title: '尚未执行 IaC 静态审计',
        subtitle: '输入 Terraform 子目录（或留空扫根目录）并点击「立即静态审计」。',
      });
    }
  } else if (!lastProbe.ok) {
    children.push({
      type: 'text',
      text: `审计失败：${lastProbe.error || '无法读取工作区'}`,
      size: 'sm',
      tone: 'danger',
    });
  } else if (Array.isArray(lastProbe.findings) && lastProbe.findings.length > 0) {
    for (const f of lastProbe.findings.slice(0, 8)) {
      children.push({
        type: 'list_item',
        title: `${f.code} · ${f.symbol || f.file}`,
        subtitle: f.message,
        meta: f.severity,
        tone: f.severity === 'high' ? 'danger' : 'warning',
      });
    }
  } else {
    children.push({
      type: 'empty',
      title: '静态安全与依赖审计通过',
      subtitle: `共扫描 ${lastProbe.tfFileCount} 个 .tf 文件 · ${lastProbe.resources} 个资源 · 0 项高危告警`,
    });
  }

  return {
    badgeText,
    state,
    view: {
      type: 'column',
      gap: 10,
      children: [
        {
          type: 'row',
          gap: 8,
          align: 'center',
          justify: 'between',
          children: [
            { type: 'text', text: 'Terraform / OpenTofu · 静态审计与漂移检测', size: 'xs', tone: 'muted' },
            { type: 'badge', text: badgeText, tone: badgeTone },
          ],
        },
        {
          type: 'row',
          gap: 8,
          wrap: true,
          children: [
            {
              type: 'stat',
              label: 'HCL 文件 / 资源',
              value: lastProbe?.ok ? `${lastProbe.tfFileCount} / ${lastProbe.resources}` : `${ws.tfCount} .tf`,
              meta: lastProbe?.ok ? `变量 ${lastProbe.variables} · 模块 ${lastProbe.modules}` : ws.tfDirs.join('、') || '首屏零阻塞',
              tone: 'accent',
              grow: 1,
            },
            {
              type: 'stat',
              label: '依赖锁与 CLI',
              value: lastProbe?.ok ? (lastProbe.hasLockFile ? '已锁定' : '未锁定') : ws.hasLock ? '已锁定' : '待审计',
              meta: lastProbe?.cliSummary || '支持离线静态扫描',
              tone: lastProbe?.ok ? (lastProbe.hasLockFile ? 'success' : 'warning') : 'muted',
              grow: 1,
            },
          ],
        },
        {
          type: 'row',
          gap: 8,
          align: 'center',
          children: [
            {
              type: 'input',
              field: 'subDir',
              placeholder: 'Terraform 子目录（默认 .）',
              value: subDirInput,
              grow: 1,
              action: { type: 'dispatch', handler: 'probe' },
            },
            {
              type: 'button',
              label: '立即静态审计',
              variant: 'primary',
              action: { type: 'dispatch', handler: 'probe' },
            },
          ],
        },
        {
          type: 'card',
          title: lastProbe ? '最近一次 IaC 审计结果' : '本地工作区特征',
          subtitle: lastProbe?.directory ? `目录：${lastProbe.directory}` : '敏感变量全程自动脱敏',
          gap: 6,
          children,
        },
      ],
    },
  };
}

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      return buildTerraformPanel(ctx, state);
    },

    async action(handler, payload = {}, ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        return buildTerraformPanel(ctx, state);
      }
      const submittedDir = payload?.field === 'subDir' ? payload.value : payload?.subDir;
      if (submittedDir !== undefined) {
        state.subDir = String(submittedDir).trim();
      }
      try {
        const subDir = state.subDir || '.';
        const [scan, audit] = await Promise.all([
          tools.scan_hcl_config({ subDir }, ctx),
          tools.audit_providers_modules({ subDir }, ctx),
        ]);
        const mergedFindings = [
          ...scan.findings,
          ...audit.risks.map((r) => ({
            severity: r.severity,
            code: r.code,
            symbol: r.target,
            file: r.file,
            message: r.message,
          })),
        ];
        state.lastProbe = {
          ok: true,
          directory: scan.directory,
          tfFileCount: scan.tfFileCount,
          resources: scan.summary.resources,
          variables: scan.summary.variables,
          modules: audit.modules.length,
          hasLockFile: scan.hasLockFile,
          findingCount: mergedFindings.length,
          highFindings: mergedFindings.filter((f) => f.severity === 'high').length,
          findings: mergedFindings.slice(0, 8),
          cliSummary: '静态审计完成',
          updatedAt: new Date().toISOString(),
        };
        const rendered = buildTerraformPanel(ctx, state);
        return {
          ...rendered,
          toast: `Terraform 静态审计完成（${scan.tfFileCount} 个文件，${mergedFindings.length} 条提醒）`,
        };
      } catch (err) {
        const errMsg = sanitizeTerraformText(err?.message || String(err));
        state.lastProbe = {
          ok: false,
          error: errMsg,
          updatedAt: new Date().toISOString(),
        };
        const rendered = buildTerraformPanel(ctx, state);
        return {
          ...rendered,
          toast: `Terraform 审计失败：${errMsg.slice(0, 60)}`,
        };
      }
    },
  },
};
