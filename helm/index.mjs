import { execFile } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

const CLI_TIMEOUT_MS = 20_000;
const CLI_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_FILE_BYTES = 512 * 1024;

const SENSITIVE_KEY_RE =
  /(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|signing[_-]?key|auth|credential|cookie|dsn|connection[_-]?string|database[_-]?url|redis[_-]?url|tls\.key|cert[_-]?key|master[_-]?key|encryption[_-]?key)/i;

const PLACEHOLDER_RE =
  /^(?:""|''|null|~|your[_-].+|change[_-]?me.*|replace[_-]?me.*|placeholder.*|example.*|dummy.*|mock.*|todo.*|<[^>]+>|\{\{[^}]+\}\}|xxx+|)$/i;

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

let pluginContext = null;
let customExecRunner = null;

/** 仅用于单测注入 mock helm 执行器。 */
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

/** 严格解析项目工作区内路径，经 lstatSync + realpathSync 阻断越界或悬空符号链接。 */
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

function assertSafeHelmToken(value, fieldName, { allowSlash = false } = {}) {
  const s = String(value || '').trim();
  if (!s) throw new Error(`${fieldName} 不能为空`);
  if (s.startsWith('-') || /[\s\x00-\x1f\x7f]/.test(s)) {
    throw new Error(`${fieldName} 格式非法：禁止以 '-' 开头或包含空白字符`);
  }
  const re = allowSlash
    ? /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,252}$/
    : /^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$/;
  if (!re.test(s) || s === '.' || s === '..' || s.includes('..')) {
    throw new Error(`${fieldName} 格式非法：包含不允许的字符`);
  }
  return s;
}

/** 脱敏文本中的常见凭据、私钥与敏感键值。 */
export function sanitizeHelmText(raw) {
  return String(raw ?? '')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi, '$1 ***')
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^:\s/]+:)([^@\s/]+)(@)/g, '$1***$3')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(
      /(\b(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|private[_-]?key)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s'",;}\]]+)/gi,
      '$1[REDACTED]',
    );
}

/** 递归脱敏 Helm Values 对象中的敏感键与凭据字符串。 */
export function redactValuesObject(input, stats = { redactedKeys: 0 }, depth = 0) {
  if (depth > 20 || input === null || input === undefined) return input;
  if (typeof input === 'string') {
    return sanitizeHelmText(input);
  }
  if (Array.isArray(input)) {
    return input.map((item) => redactValuesObject(item, stats, depth + 1));
  }
  if (typeof input === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(input)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        stats.redactedKeys += 1;
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactValuesObject(v, stats, depth + 1);
      }
    }
    return out;
  }
  return input;
}

function runHelmCli(args, cwd) {
  if (customExecRunner) {
    return customExecRunner('helm', args, { cwd });
  }
  return new Promise((resolve, reject) => {
    execFile(
      'helm',
      args,
      { cwd, timeout: CLI_TIMEOUT_MS, maxBuffer: CLI_MAX_BUFFER_BYTES },
      (err, stdout, stderr) => {
        if (err) {
          if (err.code === 'ENOENT') {
            const nf = new Error('未检测到本机 helm CLI，请安装 Helm 3+（离线可使用 inspect_local_chart 执行静态检查）');
            nf.code = 'ENOENT';
            reject(nf);
            return;
          }
          const e = new Error(sanitizeHelmText((stderr || stdout || err.message || 'helm 执行失败').trim()));
          e.exitCode = typeof err.code === 'number' ? err.code : 1;
          e.stdout = String(stdout || '');
          e.stderr = String(stderr || '');
          reject(e);
          return;
        }
        resolve(String(stdout || ''));
      },
    );
  });
}

function readSafeFileIfPresent(filePath, realRoot) {
  let st;
  try {
    st = lstatSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  if (st.isSymbolicLink()) {
    let realTarget;
    try {
      realTarget = realpathSync(filePath);
    } catch {
      throw new Error('安全拦截：检测到指向工作区外的悬空符号链接');
    }
    const rel = path.relative(realRoot, realTarget);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error('安全拦截：不允许通过符号链接读取工作区之外的 Chart 文件');
    }
    st = lstatSync(realTarget);
  }
  if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
  return readFileSync(filePath, 'utf8');
}

function stripYamlScalarQuotes(val) {
  const s = String(val ?? '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

/** 零依赖轻量解析 Chart.yaml 核心字段与 dependencies 列表。 */
export function parseChartYaml(content) {
  const lines = String(content || '').replace(/\r\n/g, '\n').split('\n');
  const meta = {
    apiVersion: null,
    name: null,
    version: null,
    appVersion: null,
    type: 'application',
    description: null,
    kubeVersion: null,
    deprecated: false,
    dependencies: [],
  };
  let inDeps = false;
  let currentDep = null;

  for (const rawLine of lines) {
    const noComment = rawLine.replace(/(^|\s)#.*$/, '');
    if (!noComment.trim()) continue;
    const indent = noComment.length - noComment.trimStart().length;
    const trimmed = noComment.trim();

    if (indent === 0) {
      inDeps = false;
      currentDep = null;
      if (trimmed === 'dependencies:') {
        inDeps = true;
        continue;
      }
      const kv = trimmed.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
      if (!kv) continue;
      const key = kv[1];
      const val = stripYamlScalarQuotes(kv[2]);
      if (key === 'apiVersion') meta.apiVersion = val || null;
      else if (key === 'name') meta.name = val || null;
      else if (key === 'version') meta.version = val || null;
      else if (key === 'appVersion') meta.appVersion = val || null;
      else if (key === 'type') meta.type = val || 'application';
      else if (key === 'description') meta.description = val || null;
      else if (key === 'kubeVersion') meta.kubeVersion = val || null;
      else if (key === 'deprecated') meta.deprecated = val.toLowerCase() === 'true';
      continue;
    }

    if (inDeps) {
      if (trimmed.startsWith('-')) {
        currentDep = { name: null, version: null, repository: null, condition: null };
        meta.dependencies.push(currentDep);
        const rest = trimmed.slice(1).trim();
        const kv = rest.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
        if (kv) {
          currentDep[kv[1]] = stripYamlScalarQuotes(kv[2]) || null;
        }
      } else if (currentDep) {
        const kv = trimmed.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
        if (kv) {
          currentDep[kv[1]] = stripYamlScalarQuotes(kv[2]) || null;
        }
      }
    }
  }
  return meta;
}

function auditValuesYamlStatic(content, relFile) {
  const lines = String(content || '').replace(/\r\n/g, '\n').split('\n');
  const findings = [];
  const stack = [];

  for (let i = 0; i < lines.length; i += 1) {
    const noComment = lines[i].replace(/(^|\s)#.*$/, '');
    if (!noComment.trim()) continue;
    const indent = noComment.length - noComment.trimStart().length;
    const trimmed = noComment.trim();
    if (trimmed.startsWith('-')) continue;
    const kv = trimmed.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (!kv) continue;

    const key = kv[1];
    const rawVal = kv[2].trim();
    const val = stripYamlScalarQuotes(rawVal);

    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    stack.push({ indent, key });
    const keyPath = stack.map((s) => s.key).join('.');

    if (!rawVal) continue;

    if (
      (key === 'tag' && val.toLowerCase() === 'latest') ||
      ((key === 'image' || key === 'repository') && /:latest$/i.test(val))
    ) {
      findings.push({
        severity: 'medium',
        code: 'LATEST_IMAGE_TAG',
        file: relFile,
        line: i + 1,
        keyPath,
        message: `${relFile}:${i + 1} (${keyPath}) 使用了不可复现的 :latest 镜像标签，建议固定明确版本或摘要`,
      });
    }

    if (SENSITIVE_KEY_RE.test(key) && val && !PLACEHOLDER_RE.test(val) && !/^(true|false|\d+)$/i.test(val)) {
      findings.push({
        severity: 'high',
        code: 'HARDCODED_VALUES_SECRET',
        file: relFile,
        line: i + 1,
        keyPath,
        message: `${relFile}:${i + 1} (${keyPath}) 疑似包含硬编码敏感默认值（已自动脱敏，请改用 Kubernetes Secret 或外部密钥注入）`,
      });
    }
  }
  return findings;
}

function discoverChartDirs(rootPath) {
  if (!rootPath) return [];
  try {
    const { realRoot } = resolveInsideWorkspace(rootPath, '.');
    const found = [];
    const directCandidates = ['.', 'helm', 'chart', 'charts', 'deploy/helm', 'k8s/helm'];
    for (const rel of directCandidates) {
      const full = path.join(realRoot, rel);
      try {
        const st = lstatSync(full);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        const chartFile = path.join(full, 'Chart.yaml');
        if (existsSync(chartFile) && !lstatSync(chartFile).isSymbolicLink()) {
          found.push(rel);
          continue;
        }
        if (rel === 'charts' || rel === 'helm') {
          for (const sub of readdirSync(full, { withFileTypes: true })) {
            if (!sub.isDirectory() || sub.isSymbolicLink()) continue;
            const subChart = path.join(full, sub.name, 'Chart.yaml');
            if (existsSync(subChart) && !lstatSync(subChart).isSymbolicLink()) {
              found.push(toPosixPath(path.join(rel, sub.name)));
            }
          }
        }
      } catch {
        // 忽略不存在目录
      }
    }
    return [...new Set(found)];
  } catch {
    return [];
  }
}

/** 遮蔽渲染后 Kubernetes YAML 清单中 Secret 资源的 data / stringData 字段并提取资源摘要。 */
export function sanitizeRenderedManifests(yamlText) {
  const docs = String(yamlText || '').split(/^---\s*$/m);
  const resources = [];
  const sanitizedDocs = [];
  let redactedSecretDocs = 0;

  for (const rawDoc of docs) {
    if (!rawDoc.trim()) continue;
    const kindMatch = rawDoc.match(/^\s*kind\s*:\s*([^\s#]+)/m);
    const kind = kindMatch ? stripYamlScalarQuotes(kindMatch[1]) : 'Unknown';
    const metaSection = rawDoc.match(/^metadata\s*:\s*\n((?:[ \t]+.*\n?)*)/m)?.[1] || '';
    const nameMatch = metaSection.match(/^\s+name\s*:\s*([^\s#]+)/m);
    const nsMatch = metaSection.match(/^\s+namespace\s*:\s*([^\s#]+)/m);
    const name = nameMatch ? stripYamlScalarQuotes(nameMatch[1]) : '(unnamed)';
    const namespace = nsMatch ? stripYamlScalarQuotes(nsMatch[1]) : null;
    resources.push({ kind, name, namespace });

    if (kind.toLowerCase() === 'secret') {
      redactedSecretDocs += 1;
      const lines = rawDoc.split(/\r?\n/);
      const outLines = [];
      let inSecretData = false;
      let sectionIndent = 0;
      for (const line of lines) {
        const trimmed = line.trim();
        const indent = line.length - line.trimStart().length;
        if (/^(data|stringData)\s*:/i.test(trimmed) && indent === 0) {
          inSecretData = true;
          sectionIndent = indent;
          outLines.push(`${trimmed.split(':')[0]}:`);
          continue;
        }
        if (inSecretData) {
          if (trimmed && indent <= sectionIndent && !trimmed.startsWith('#')) {
            inSecretData = false;
          } else {
            const kv = line.match(/^(\s+)([^:\s]+)\s*:\s*.*$/);
            if (kv) {
              outLines.push(`${kv[1]}${kv[2]}: "[REDACTED]"`);
            } else if (!trimmed || trimmed.startsWith('#')) {
              outLines.push(line);
            }
            continue;
          }
        }
        outLines.push(sanitizeHelmText(line));
      }
      sanitizedDocs.push(outLines.join('\n'));
    } else {
      sanitizedDocs.push(sanitizeHelmText(rawDoc));
    }
  }

  return {
    resources,
    redactedSecretDocs,
    manifest: sanitizedDocs.join('\n---\n'),
  };
}

function appendKubeScopeArgs(cliArgs, opts = {}) {
  if (opts.context) {
    cliArgs.push('--kube-context', assertSafeHelmToken(opts.context, 'context', { allowSlash: true }));
  }
  if (opts.allNamespaces) {
    cliArgs.push('--all-namespaces');
  } else if (opts.namespace) {
    cliArgs.push('--namespace', assertSafeHelmToken(opts.namespace, 'namespace'));
  }
}

export async function activate(ctx) {
  pluginContext = ctx || null;
}

export async function deactivate() {
  customExecRunner = null;
  pluginContext = null;
}

export const tools = {
  async inspect_local_chart(args = {}, ctx) {
    const root = projectRootFrom(ctx);
    let targetRel = args.chartPath ? String(args.chartPath).trim() : '';
    if (!targetRel) {
      const discovered = discoverChartDirs(root);
      targetRel = discovered[0] || '.';
    }
    const loc = resolveInsideWorkspace(root, targetRel);
    const chartYamlPath = path.join(loc.resolved, 'Chart.yaml');
    const chartRaw = readSafeFileIfPresent(chartYamlPath, loc.realRoot);
    if (chartRaw === null) {
      return {
        found: false,
        chartPath: loc.relative,
        discoveredCharts: discoverChartDirs(root),
        message: `目录 ${loc.relative} 下未找到 Chart.yaml`,
      };
    }

    const chart = parseChartYaml(chartRaw);
    const findings = [];

    if (!chart.apiVersion) {
      findings.push({ severity: 'high', code: 'MISSING_API_VERSION', message: 'Chart.yaml 缺少 apiVersion（建议 v2）' });
    } else if (chart.apiVersion !== 'v2') {
      findings.push({ severity: 'low', code: 'LEGACY_API_VERSION', message: `Chart apiVersion 为 ${chart.apiVersion}，建议升级至 Helm 3 的 v2` });
    }
    if (!chart.name) {
      findings.push({ severity: 'high', code: 'MISSING_NAME', message: 'Chart.yaml 缺少 name 字段' });
    }
    if (!chart.version || !SEMVER_RE.test(chart.version)) {
      findings.push({ severity: 'medium', code: 'INVALID_CHART_VERSION', message: `Chart version "${chart.version || ''}" 不符合 SemVer 规范` });
    }
    if (!chart.appVersion) {
      findings.push({ severity: 'low', code: 'MISSING_APP_VERSION', message: '建议声明 appVersion 以便追踪业务镜像版本' });
    }
    if (chart.deprecated) {
      findings.push({ severity: 'medium', code: 'DEPRECATED_CHART', message: '该 Chart 已标记为 deprecated: true' });
    }

    const lockRaw = readSafeFileIfPresent(path.join(loc.resolved, 'Chart.lock'), loc.realRoot);
    if (chart.dependencies.length > 0 && lockRaw === null) {
      findings.push({
        severity: 'medium',
        code: 'MISSING_CHART_LOCK',
        message: `Chart.yaml 声明了 ${chart.dependencies.length} 个依赖，但缺少 Chart.lock 锁文件`,
      });
    }
    for (const dep of chart.dependencies) {
      if (!dep.version || dep.version === '*') {
        findings.push({
          severity: 'medium',
          code: 'UNPINNED_DEPENDENCY',
          message: `依赖 "${dep.name || '(unknown)'}" 未固定明确版本约束`,
        });
      }
    }

    const valuesRaw = readSafeFileIfPresent(path.join(loc.resolved, 'values.yaml'), loc.realRoot);
    const hasValuesYaml = valuesRaw !== null;
    if (hasValuesYaml) {
      findings.push(...auditValuesYamlStatic(valuesRaw, toPosixPath(path.join(loc.relative, 'values.yaml'))));
    }

    const templatesDir = path.join(loc.resolved, 'templates');
    let templateFiles = [];
    try {
      const st = lstatSync(templatesDir);
      if (!st.isSymbolicLink() && st.isDirectory()) {
        templateFiles = readdirSync(templatesDir).filter((n) => !n.startsWith('.'));
      }
    } catch {
      // 无 templates 目录
    }
    if (chart.type !== 'library' && templateFiles.length === 0) {
      findings.push({
        severity: 'medium',
        code: 'EMPTY_TEMPLATES',
        message: '应用型 Chart 未发现 templates/ 模板文件',
      });
    }

    return {
      found: true,
      chartPath: loc.relative,
      chart,
      hasValuesYaml,
      hasChartLock: lockRaw !== null,
      templateCount: templateFiles.length,
      hasHelpersTpl: templateFiles.includes('_helpers.tpl'),
      findingCount: findings.length,
      highFindings: findings.filter((f) => f.severity === 'high').length,
      findings,
    };
  },

  async list_releases(args = {}, ctx) {
    const root = projectRootFrom(ctx);
    const cwd = root ? resolveInsideWorkspace(root, '.').resolved : process.cwd();
    const cliArgs = ['list', '-o', 'json'];
    if (args.includeAllStates !== false) {
      cliArgs.push('--all');
    }
    appendKubeScopeArgs(cliArgs, {
      namespace: args.namespace || 'default',
      allNamespaces: Boolean(args.allNamespaces),
      context: args.context,
    });
    const out = await runHelmCli(cliArgs, cwd);
    let list;
    try {
      list = JSON.parse(out || '[]');
    } catch {
      throw new Error('helm list 返回了无法解析的 JSON 输出');
    }
    const filter = String(args.filter || '').trim().toLowerCase();
    let releases = (Array.isArray(list) ? list : []).map((r) => ({
      name: r.name || '',
      namespace: r.namespace || '',
      revision: Number(r.revision ?? 0),
      updated: r.updated || '',
      status: r.status || 'unknown',
      chart: r.chart || '',
      appVersion: r.app_version || '',
      abnormal: !['deployed', 'superseded'].includes(String(r.status || '').toLowerCase()),
    }));
    if (filter) {
      releases = releases.filter((r) => r.name.toLowerCase().includes(filter));
    }
    return {
      count: releases.length,
      abnormalCount: releases.filter((r) => r.abnormal).length,
      releases,
    };
  },

  async release_history(args = {}, ctx) {
    const release = assertSafeHelmToken(args.release, 'release');
    const max = Math.max(1, Math.min(Number(args.max) || 10, 50));
    const root = projectRootFrom(ctx);
    const cwd = root ? resolveInsideWorkspace(root, '.').resolved : process.cwd();
    const cliArgs = ['history', release, '--max', String(max), '-o', 'json'];
    appendKubeScopeArgs(cliArgs, {
      namespace: args.namespace || 'default',
      context: args.context,
    });
    const out = await runHelmCli(cliArgs, cwd);
    let list;
    try {
      list = JSON.parse(out || '[]');
    } catch {
      throw new Error('helm history 返回了无法解析的 JSON 输出');
    }
    const revisions = (Array.isArray(list) ? list : []).map((r) => ({
      revision: Number(r.revision ?? 0),
      updated: r.updated || '',
      status: r.status || '',
      chart: r.chart || '',
      appVersion: r.app_version || '',
      description: sanitizeHelmText(r.description || ''),
    }));
    return {
      release,
      namespace: args.namespace || 'default',
      count: revisions.length,
      revisions,
    };
  },

  async get_release_values(args = {}, ctx) {
    const release = assertSafeHelmToken(args.release, 'release');
    const root = projectRootFrom(ctx);
    const cwd = root ? resolveInsideWorkspace(root, '.').resolved : process.cwd();
    const cliArgs = ['get', 'values', release, '-o', 'json'];
    if (args.all) cliArgs.push('--all');
    if (args.revision !== undefined && args.revision !== null) {
      const rev = Math.trunc(Number(args.revision));
      if (!Number.isInteger(rev) || rev < 1) {
        throw new Error('revision 必须是正整数');
      }
      cliArgs.push('--revision', String(rev));
    }
    appendKubeScopeArgs(cliArgs, {
      namespace: args.namespace || 'default',
      context: args.context,
    });
    const out = await runHelmCli(cliArgs, cwd);
    let parsed;
    try {
      parsed = JSON.parse(out || '{}');
    } catch {
      throw new Error('helm get values 返回了无法解析的 JSON 输出');
    }
    const stats = { redactedKeys: 0 };
    const values = redactValuesObject(parsed, stats);
    return {
      release,
      namespace: args.namespace || 'default',
      revision: args.revision ?? null,
      redacted: true,
      redactedKeysCount: stats.redactedKeys,
      values,
    };
  },

  async lint_chart(args = {}, ctx) {
    const root = projectRootFrom(ctx);
    const loc = resolveInsideWorkspace(root, args.chartPath || '.');
    const cliArgs = ['lint', loc.resolved];
    if (args.strict) cliArgs.push('--strict');
    if (Array.isArray(args.valuesFiles)) {
      for (const vf of args.valuesFiles) {
        const checked = resolveInsideWorkspace(root, vf);
        cliArgs.push('-f', checked.resolved);
      }
    }

    let rawOut = '';
    let passed = true;
    try {
      rawOut = await runHelmCli(cliArgs, loc.resolved);
    } catch (err) {
      if (err?.code === 'ENOENT') throw err;
      passed = false;
      rawOut = `${err.stdout || ''}\n${err.stderr || err.message || ''}`;
    }

    const sanitized = sanitizeHelmText(rawOut);
    const messages = [];
    for (const line of sanitized.split(/\r?\n/)) {
      const m = line.match(/^\[(ERROR|WARNING|INFO)\]\s*(.+)$/);
      if (m) {
        messages.push({ level: m[1].toLowerCase(), message: m[2].trim() });
      }
    }
    const errorCount = messages.filter((m) => m.level === 'error').length;
    const warningCount = messages.filter((m) => m.level === 'warning').length;
    return {
      chartPath: loc.relative,
      passed: passed && errorCount === 0,
      errorCount,
      warningCount,
      messages,
      output: sanitized.slice(0, 8_000),
    };
  },

  async render_template(args = {}, ctx) {
    const releaseName = assertSafeHelmToken(args.releaseName, 'releaseName');
    const root = projectRootFrom(ctx);
    const loc = resolveInsideWorkspace(root, args.chartPath || '.');
    const cliArgs = ['template', releaseName, loc.resolved];
    if (args.namespace) {
      cliArgs.push('--namespace', assertSafeHelmToken(args.namespace, 'namespace'));
    }
    if (Array.isArray(args.valuesFiles)) {
      for (const vf of args.valuesFiles) {
        const checked = resolveInsideWorkspace(root, vf);
        cliArgs.push('-f', checked.resolved);
      }
    }
    if (Array.isArray(args.showOnly)) {
      for (const tpl of args.showOnly) {
        const safeTpl = assertSafeHelmToken(tpl, 'showOnly', { allowSlash: true });
        cliArgs.push('--show-only', safeTpl);
      }
    }
    const out = await runHelmCli(cliArgs, loc.resolved);
    const cleaned = sanitizeRenderedManifests(out);
    return {
      releaseName,
      chartPath: loc.relative,
      resourceCount: cleaned.resources.length,
      redactedSecretDocs: cleaned.redactedSecretDocs,
      resources: cleaned.resources,
      manifestPreview: cleaned.manifest.slice(0, 14_000),
      truncated: cleaned.manifest.length > 14_000,
    };
  },
};

function buildHelmPanel(ctx = {}, state = {}) {
  const root = projectRootFrom(ctx);
  const charts = discoverChartDirs(root);
  const lastProbe = state?.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;
  const chartInput = typeof state.chartPath === 'string' ? state.chartPath : charts[0] || '';

  let badgeText = charts.length > 0 ? `${charts.length} Chart` : '未发现 Chart';
  let badgeTone = charts.length > 0 ? 'accent' : 'neutral';
  if (lastProbe?.ok === true) {
    badgeText = lastProbe.highFindings > 0
      ? `${lastProbe.highFindings} 高危`
      : lastProbe.findingCount > 0
        ? `${lastProbe.findingCount} 提醒`
        : 'Chart 健康';
    badgeTone = lastProbe.highFindings > 0 ? 'danger' : lastProbe.findingCount > 0 ? 'warning' : 'success';
  } else if (lastProbe?.ok === false) {
    badgeText = '检查异常';
    badgeTone = 'danger';
  }

  const children = [];
  if (!lastProbe) {
    if (charts.length > 0) {
      for (const c of charts.slice(0, 6)) {
        children.push({
          type: 'list_item',
          title: c === '.' ? './Chart.yaml' : `${c}/Chart.yaml`,
          subtitle: '工作区 Helm Chart 目录',
          meta: '本地 Chart',
          tone: 'accent',
          action: {
            type: 'insert_text',
            text: `请调用 plugin_helm__inspect_local_chart（chartPath: "${c}"）检查该 Helm Chart 的配置风险与模板结构。`,
          },
        });
      }
    } else {
      children.push({
        type: 'empty',
        title: '尚未检测到本地 Chart.yaml',
        subtitle: '可指定 Chart 目录检查，或直接调用 plugin_helm__list_releases 查询集群发布。',
      });
    }
  } else if (!lastProbe.ok) {
    children.push({ type: 'text', text: `检查失败：${lastProbe.error}`, size: 'sm', tone: 'danger' });
  } else if (Array.isArray(lastProbe.findings) && lastProbe.findings.length > 0) {
    for (const f of lastProbe.findings.slice(0, 8)) {
      children.push({
        type: 'list_item',
        title: f.code,
        subtitle: f.message,
        meta: f.severity,
        tone: f.severity === 'high' ? 'danger' : 'warning',
      });
    }
  } else {
    children.push({
      type: 'empty',
      title: `Chart ${lastProbe.chartName || ''} 静态检查通过`,
      subtitle: `版本 ${lastProbe.chartVersion || '-'} · 模板 ${lastProbe.templateCount ?? 0} 个 · 0 项风险`,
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
            { type: 'text', text: 'Helm Chart 静态审计 · Releases 与模板预览', size: 'xs', tone: 'muted' },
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
              label: '本地 Chart',
              value: lastProbe?.ok ? (lastProbe.chartName || '未找到') : `${charts.length} 个`,
              meta: lastProbe?.ok ? `v${lastProbe.chartVersion || '-'} · ${lastProbe.templateCount} 模板` : '首屏零阻塞',
              tone: 'accent',
              grow: 1,
            },
            {
              type: 'stat',
              label: '风险与锁定',
              value: lastProbe?.ok ? `${lastProbe.findingCount} 项提醒` : '待巡检',
              meta: lastProbe?.ok ? (lastProbe.hasChartLock ? '已检出 Chart.lock' : '无 Chart.lock') : '敏感值全程脱敏',
              tone: lastProbe?.ok ? (lastProbe.highFindings > 0 ? 'danger' : 'success') : 'muted',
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
              field: 'chartPath',
              placeholder: 'Chart 目录（如 charts/app）',
              value: chartInput,
              grow: 1,
              action: { type: 'dispatch', handler: 'probe' },
            },
            {
              type: 'button',
              label: '立即巡检 Chart',
              variant: 'primary',
              action: { type: 'dispatch', handler: 'probe' },
            },
          ],
        },
        {
          type: 'card',
          title: lastProbe ? '最近一次 Chart 巡检' : '工作区 Helm Chart 列表',
          subtitle: lastProbe?.chartPath ? `路径：${lastProbe.chartPath}` : '零依赖离线静态检查',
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
      return buildHelmPanel(ctx, state);
    },

    async action(handler, payload = {}, ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        return buildHelmPanel(ctx, state);
      }
      const submittedPath = payload?.field === 'chartPath' ? payload.value : payload?.chartPath;
      if (submittedPath !== undefined) {
        state.chartPath = String(submittedPath).trim();
      }
      try {
        const res = await tools.inspect_local_chart({ chartPath: state.chartPath || undefined }, ctx);
        if (!res.found) {
          state.lastProbe = {
            ok: false,
            error: res.message,
            updatedAt: new Date().toISOString(),
          };
          const rendered = buildHelmPanel(ctx, state);
          return { ...rendered, toast: res.message };
        }
        state.lastProbe = {
          ok: true,
          chartPath: res.chartPath,
          chartName: res.chart?.name || '',
          chartVersion: res.chart?.version || '',
          templateCount: res.templateCount,
          hasChartLock: res.hasChartLock,
          findingCount: res.findingCount,
          highFindings: res.highFindings,
          findings: res.findings,
          updatedAt: new Date().toISOString(),
        };
        const rendered = buildHelmPanel(ctx, state);
        return {
          ...rendered,
          toast: `Chart ${res.chart?.name || res.chartPath} 巡检完成（${res.findingCount} 项提醒）`,
        };
      } catch (err) {
        const errMsg = sanitizeHelmText(err?.message || String(err));
        state.lastProbe = {
          ok: false,
          error: errMsg,
          updatedAt: new Date().toISOString(),
        };
        const rendered = buildHelmPanel(ctx, state);
        return {
          ...rendered,
          toast: `Helm 巡检失败：${errMsg.slice(0, 60)}`,
        };
      }
    },
  },
};
