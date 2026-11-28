import { existsSync, realpathSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

let pluginContext = null;
const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost');
}

function assertSafeHttpBaseUrl(rawUrl, label = 'OSV_API_URL') {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error(`${label} 格式无效`);
  }
  if (u.username || u.password) {
    throw new Error(`${label} 禁止包含 URL 凭据`);
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === '169.254.169.254' || host === 'metadata.google.internal') {
    throw new Error(`${label} 禁止指向云厂商元数据地址`);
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

async function readBoundedJson(res, maxBytes = MAX_HTTP_RESPONSE_BYTES) {
  const text = await readBoundedText(res, maxBytes);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function projectRootFrom(ctx) {
  return ctx?.project?.rootPath || pluginContext?.project?.rootPath || '';
}

function resolveInsideWorkspace(rootPath, subPath = '.') {
  const base = path.resolve(rootPath || '.');
  const resolved = path.resolve(base, subPath || '.');
  const rel = path.relative(base, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('不允许访问项目工作区之外的路径');
  }
  const realRoot = existsSync(base) ? realpathSync(base) : base;
  let probe = resolved;
  while (probe && probe !== path.dirname(probe) && !existsSync(probe)) {
    probe = path.dirname(probe);
  }
  const realProbe = existsSync(probe) ? realpathSync(probe) : probe;
  const relReal = path.relative(realRoot, realProbe);
  if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
    throw new Error('不允许通过符号链接访问项目工作区之外的路径');
  }
  return resolved;
}

function cleanSemver(raw) {
  return String(raw || '')
    .trim()
    .replace(/^[\^~>=<v\s]+/, '')
    .split(/\s+/)[0];
}

export function parsePackageJson(raw) {
  const pkg = JSON.parse(raw);
  const deps = [];
  for (const [section, isDev] of [
    ['dependencies', false],
    ['devDependencies', true],
  ]) {
    for (const [name, version] of Object.entries(pkg[section] || {})) {
      deps.push({ ecosystem: 'npm', name, version: cleanSemver(version), rawVersion: String(version), dev: isDev });
    }
  }
  return { name: pkg.name || null, dependencies: deps };
}

export function parseGoMod(raw) {
  const deps = [];
  let inBlock = false;
  for (const lineRaw of String(raw || '').split(/\r?\n/)) {
    const line = lineRaw.replace(/\/\/.*$/, '').trim();
    if (!line) continue;
    if (line.startsWith('require (')) {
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
      deps.push({ ecosystem: 'Go', name: parts[0], version: cleanSemver(parts[1]), rawVersion: parts[1], dev: false });
    }
  }
  return deps;
}

export function parseRequirementsTxt(raw) {
  const deps = [];
  for (const lineRaw of String(raw || '').split(/\r?\n/)) {
    const line = lineRaw.replace(/#.*$/, '').trim();
    if (!line || line.startsWith('-')) continue;
    const m = line.match(/^([A-Za-z0-9_.\-]+)\s*(?:==|>=|<=|~=|!=)\s*([^\s;]+)/);
    if (m) {
      deps.push({ ecosystem: 'PyPI', name: m[1], version: m[2], rawVersion: line, dev: false });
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
    const verM = kv[2].match(/["']([^"']+)["']/);
    const ver = verM ? cleanSemver(verM[1]) : '';
    if (ver) {
      deps.push({
        ecosystem: 'crates.io',
        name: kv[1],
        version: ver,
        rawVersion: verM[1],
        dev: section === 'dev-dependencies',
      });
    }
  }
  return deps;
}

async function collectManifests(targetDir) {
  const entries = await readdir(targetDir, { withFileTypes: true });
  const manifests = [];
  const allDeps = [];

  for (const e of entries) {
    if (!e.isFile()) continue;
    const full = path.join(targetDir, e.name);
    if (e.name === 'package.json') {
      const parsed = parsePackageJson(await readFile(full, 'utf8'));
      manifests.push({ file: 'package.json', ecosystem: 'npm', count: parsed.dependencies.length });
      allDeps.push(...parsed.dependencies);
    } else if (e.name === 'go.mod') {
      const deps = parseGoMod(await readFile(full, 'utf8'));
      manifests.push({ file: 'go.mod', ecosystem: 'Go', count: deps.length });
      allDeps.push(...deps);
    } else if (e.name === 'requirements.txt') {
      const deps = parseRequirementsTxt(await readFile(full, 'utf8'));
      manifests.push({ file: 'requirements.txt', ecosystem: 'PyPI', count: deps.length });
      allDeps.push(...deps);
    } else if (e.name === 'Cargo.toml') {
      const deps = parseCargoToml(await readFile(full, 'utf8'));
      manifests.push({ file: 'Cargo.toml', ecosystem: 'crates.io', count: deps.length });
      allDeps.push(...deps);
    }
  }
  return { manifests, dependencies: allDeps };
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
    const { manifests, dependencies } = await collectManifests(dir);
    return {
      directory: args.subDir || '.',
      manifests,
      totalDependencies: dependencies.length,
      dependencies: dependencies.slice(0, 200),
    };
  },

  async audit_vulnerabilities(args = {}, ctx = {}) {
    const rootPath = projectRootFrom(ctx);
    if (!rootPath) throw new Error('缺少项目工作区路径 context.project.rootPath');
    const dir = resolveInsideWorkspace(rootPath, args.subDir || '.');
    const { manifests, dependencies } = await collectManifests(dir);
    const queryable = dependencies.filter((d) => d.version && !d.rawVersion.includes('*')).slice(0, 100);
    if (queryable.length === 0) {
      return { manifests, auditedCount: 0, vulnerableCount: 0, findings: [] };
    }

    const osvUrl = assertSafeHttpBaseUrl(
      process.env.OSV_API_URL || 'https://api.osv.dev/v1/querybatch',
      'OSV_API_URL',
    );
    let res;
    try {
      res = await fetch(osvUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          queries: queryable.map((d) => ({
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
    const parsed = await readBoundedJson(res);
    if (!res.ok) {
      throw new Error(`OSV.dev 查询失败 (${res.status})：${res.statusText}`);
    }
    const results = Array.isArray(parsed?.results) ? parsed.results : [];
    const findings = [];
    for (let i = 0; i < queryable.length; i += 1) {
      const vulns = Array.isArray(results[i]?.vulns) ? results[i].vulns : [];
      if (vulns.length > 0) {
        findings.push({
          ecosystem: queryable[i].ecosystem,
          package: queryable[i].name,
          version: queryable[i].version,
          vulnerabilities: vulns.map((v) => ({ id: v.id, modified: v.modified || null })),
        });
      }
    }
    return {
      manifests,
      auditedCount: queryable.length,
      vulnerableCount: findings.length,
      findings,
    };
  },
};

async function renderPkgAuditPanel(ctx = {}) {
  const state = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
  const rootPath = projectRootFrom(ctx);
  let localManifests = [];
  let totalDeps = 0;
  if (rootPath) {
    try {
      const collected = await collectManifests(path.resolve(rootPath));
      localManifests = collected.manifests;
      totalDeps = collected.dependencies.length;
    } catch {
      // 忽略不存在或不可读的工作区根目录
    }
  }
  const probe = state.lastProbe || null;
  const vulnCount = probe?.vulnerableCount ?? null;

  const listNodes = [];
  if (probe && !probe.ok) {
    listNodes.push({ type: 'text', text: `审计异常：${probe.error}`, size: 'sm', tone: 'danger' });
  } else if (probe?.findings?.length > 0) {
    for (const item of probe.findings.slice(0, 6)) {
      listNodes.push({
        type: 'list_item',
        title: `${item.package}@${item.version}`,
        subtitle: item.vulnerabilities.map((v) => v.id).join(', '),
        meta: item.ecosystem,
        tone: 'danger',
      });
    }
  } else if (localManifests.length > 0) {
    for (const m of localManifests) {
      listNodes.push({
        type: 'list_item',
        title: m.file,
        subtitle: `${m.ecosystem} 生态`,
        meta: `${m.count} 项依赖`,
      });
    }
  } else {
    listNodes.push({
      type: 'empty',
      title: '未发现根目录依赖清单',
      subtitle: '支持解析 package.json、go.mod、Cargo.toml 与 requirements.txt',
    });
  }

  return {
    badgeText: vulnCount !== null ? (vulnCount > 0 ? `${vulnCount} 风险` : '安全') : `${totalDeps}`,
    state,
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
                { type: 'text', text: '多语言依赖盘点 · OSV 漏洞库核验', size: 'xs', tone: 'muted' },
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
              label: '直接依赖总数',
              value: `${totalDeps}`,
              meta: localManifests.map((m) => m.ecosystem).join(' / ') || '无清单',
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
                text: '请调用 pkg-audit 扫描并审计本项目所有依赖漏洞，按严重度列出受影响包及最小破坏升级方案。',
              },
            },
            {
              type: 'button',
              label: '盘点子模块与多语言依赖',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请结合 pkg-audit 盘点仓库根目录与各子目录的依赖结构，检查是否存在过时或冗余依赖。',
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
    async action(handler, _payload = {}, ctx = {}) {
      const nextState = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler === 'probe') {
        try {
          const res = await tools.audit_vulnerabilities({}, ctx);
          nextState.lastProbe = {
            ok: true,
            auditedCount: res.auditedCount,
            vulnerableCount: res.vulnerableCount,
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
