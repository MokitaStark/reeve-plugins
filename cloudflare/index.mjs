import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

let pluginContext = null;

function projectRootFrom(ctx) {
  return ctx?.project?.rootPath || pluginContext?.project?.rootPath || '';
}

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

/** 合并 ctx.config / activate(ctx.config) 与默认值，统一做边界裁剪与类型兜底。 */
export function resolvePluginConfig(ctx) {
  const baseCfg = isPlainConfigObject(pluginContext?.config) ? pluginContext.config : {};
  const callCfg = isPlainConfigObject(ctx?.config) ? ctx.config : {};
  const raw = { ...baseCfg, ...callCfg };
  return {
    defaultTimeoutMs: clampIntConfig(raw.defaultTimeoutMs, 15_000, 3_000, 60_000),
    d1MaxRows: clampIntConfig(raw.d1MaxRows, 100, 10, 500),
    autoDetectWrangler: typeof raw.autoDetectWrangler === 'boolean' ? raw.autoDetectWrangler : true,
  };
}

async function readWranglerForContext(ctx) {
  const cfg = resolvePluginConfig(ctx);
  if (!cfg.autoDetectWrangler) return null;
  return readLocalWranglerConfig(projectRootFrom(ctx));
}

const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_KV_PREVIEW_CHARS = 8192;
const SENSITIVE_FIELD_RE = /(pass(word|wd|hash)?|secret|token|api[_-]?key|apikey|private[_-]?key|access[_-]?key|credential|salt|cookie)/i;
const D1_READONLY_PRAGMA_RE =
  /^PRAGMA\s+(table_info|table_xinfo|index_list|index_info|foreign_key_list|database_list)\s*(?:\([^)]*\))?\s*$/i;
const D1_FORBIDDEN_READONLY_RE =
  /\b(INSERT|UPDATE|DELETE|MERGE|REPLACE|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|COPY|VACUUM|CALL|DO|PREPARE|EXECUTE|LOCK|SET|ATTACH|DETACH|LOAD_EXTENSION|INTO)\b/i;
const ALLOWED_DNS_TYPES = new Set(['A', 'AAAA', 'CNAME', 'TXT', 'MX', 'NS', 'SRV', 'CAA']);

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost');
}

function isBlockedMetadataOrLinkLocalHost(hostname) {
  const h = String(hostname || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .split('%')[0];
  if (!h) return true;
  if (
    h === '169.254.169.254' ||
    h === '100.100.100.200' ||
    h === 'metadata.google.internal' ||
    h === 'metadata.goog' ||
    h === '0.0.0.0' ||
    h === '::'
  ) {
    return true;
  }
  if (h.startsWith('169.254.') || h.startsWith('0.')) {
    return true;
  }
  if (/^fe[89ab][0-9a-f]:/i.test(h) || h.startsWith('::ffff:')) {
    return true;
  }
  return false;
}

function assertSafeHttpBaseUrl(rawUrl, label = 'CLOUDFLARE_API_BASE_URL') {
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
  if (isBlockedMetadataOrLinkLocalHost(host)) {
    throw new Error(`${label} 禁止指向云厂商元数据地址或保留地址`);
  }
  if (u.protocol === 'https:') {
    return u.toString().replace(/\/+$/, '');
  }
  if (u.protocol === 'http:' && isLoopbackHost(host)) {
    return u.toString().replace(/\/+$/, '');
  }
  throw new Error(`${label} 仅支持 HTTPS（仅本机回环地址允许 HTTP）`);
}

function buildSafeHttpUrl(baseUrl, apiPath, label = 'CLOUDFLARE_API_BASE_URL') {
  const safeBase = assertSafeHttpBaseUrl(baseUrl, label);
  const raw = String(apiPath || '');
  if (!raw.startsWith('/') || /[\x00-\x1f\x7f\\]/.test(raw) || raw.startsWith('//')) {
    throw new Error('API 路径非法');
  }
  const pathOnly = raw.split('?')[0].split('#')[0];
  let decoded;
  try {
    decoded = decodeURIComponent(pathOnly);
  } catch {
    throw new Error('API 路径包含无效编码');
  }
  const hasTraversal = (p) => p.split('/').some((seg) => seg === '..' || seg === '.');
  if (hasTraversal(pathOnly) || hasTraversal(decoded)) {
    throw new Error('API 路径禁止包含目录穿越段');
  }
  const baseObj = new URL(safeBase);
  const url = new URL(`${safeBase}${raw}`);
  if (url.origin !== baseObj.origin) {
    throw new Error('API 路径企图跨越目标域源');
  }
  return url;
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

function sanitizeCloudflareMessage(raw) {
  let msg = String(raw || '');
  const secrets = [process.env.CLOUDFLARE_API_TOKEN, process.env.CF_API_TOKEN]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg.replace(/\bBearer\s+\S+/gi, 'Bearer ***');
}

function resolveApiToken() {
  return String(process.env.CLOUDFLARE_API_TOKEN || process.env.CF_API_TOKEN || '').trim();
}

function resolveApiBaseUrl() {
  return assertSafeHttpBaseUrl(
    process.env.CLOUDFLARE_API_BASE_URL || 'https://api.cloudflare.com/client/v4',
    'CLOUDFLARE_API_BASE_URL',
  );
}

function resolveSafeWorkspaceReadFile(rootPath, ...relSegments) {
  const base = path.resolve(rootPath);
  const realRoot = existsSync(base) ? realpathSync(base) : base;
  const candidate = path.resolve(base, ...relSegments);
  const rel = path.relative(base, candidate);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  let st;
  try {
    st = lstatSync(candidate);
  } catch {
    return null;
  }
  if (st.isSymbolicLink()) {
    try {
      const realTarget = realpathSync(candidate);
      const relReal = path.relative(realRoot, realTarget);
      if (relReal.startsWith('..') || path.isAbsolute(relReal)) return null;
      return realTarget;
    } catch {
      return null;
    }
  }
  if (!st.isFile()) return null;
  try {
    const realTarget = realpathSync(candidate);
    const relReal = path.relative(realRoot, realTarget);
    if (relReal.startsWith('..') || path.isAbsolute(relReal)) return null;
    return realTarget;
  } catch {
    return null;
  }
}

function stripD1SqlCommentsAndStrings(rawSql) {
  let out = '';
  let i = 0;
  while (i < rawSql.length) {
    const ch = rawSql[i];
    const next = rawSql[i + 1];
    if (ch === '-' && next === '-') {
      while (i < rawSql.length && rawSql[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      throw new Error('D1 只读查询禁止包含 /* ... */ 块注释');
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      let closed = false;
      i += 1;
      while (i < rawSql.length) {
        if (rawSql[i] === quote) {
          if (rawSql[i + 1] === quote) {
            i += 2;
            continue;
          }
          closed = true;
          i += 1;
          break;
        }
        if ((quote === "'" || quote === '"') && rawSql[i] === '\\') {
          throw new Error('D1 只读查询禁止在字符串中使用非标准反斜杠转义 \\');
        }
        i += 1;
      }
      if (!closed) {
        throw new Error('D1 SQL 字符串或标识符引号未闭合');
      }
      out += ' _STR_ ';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** 严格校验 Cloudflare D1 只读 SQL（单条 SELECT / WITH / EXPLAIN / 白名单 PRAGMA）。 */
export function assertD1ReadonlySql(rawSql) {
  const sql = String(rawSql || '').trim();
  if (!sql) {
    throw new Error('D1 SQL 语句不能为空');
  }
  const normalized = stripD1SqlCommentsAndStrings(sql).trim();
  const body = normalized.replace(/;+\s*$/, '').trim();
  if (!body) {
    throw new Error('D1 SQL 语句不能为空');
  }
  if (body.includes(';')) {
    throw new Error('D1 只读查询一次仅允许执行单条 SQL 语句');
  }
  const head = body.match(/^([a-zA-Z]+)/);
  const verb = head ? head[1].toUpperCase() : '';
  if (!['SELECT', 'WITH', 'EXPLAIN', 'PRAGMA'].includes(verb)) {
    throw new Error(`D1 只读查询拒绝 ${verb || '未知'} 语句，仅允许 SELECT / WITH / EXPLAIN / 只读 PRAGMA`);
  }
  if (verb === 'PRAGMA') {
    if (body.includes('=') || !D1_READONLY_PRAGMA_RE.test(body)) {
      throw new Error('D1 只读查询禁止修改 PRAGMA 或执行非白名单 PRAGMA');
    }
  }
  if (verb === 'EXPLAIN' && /\bANALYZE\b/i.test(body)) {
    throw new Error('D1 只读查询禁止执行 EXPLAIN ANALYZE');
  }
  if (D1_FORBIDDEN_READONLY_RE.test(body)) {
    throw new Error('D1 只读查询禁止包含写入、DDL 或附加数据库操作');
  }
  return sql.replace(/;+\s*$/, '').trim();
}

function sanitizeD1Rows(rows, limit) {
  const list = Array.isArray(rows) ? rows : [];
  const truncated = list.length > limit;
  const redactedColumns = new Set();
  const sanitized = list.slice(0, limit).map((row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
    const out = {};
    for (const [col, val] of Object.entries(row)) {
      if (SENSITIVE_FIELD_RE.test(col) && val !== null && val !== undefined && val !== '') {
        redactedColumns.add(col);
        out[col] = '***';
      } else {
        out[col] = val;
      }
    }
    return out;
  });
  return {
    rows: sanitized,
    truncated,
    totalReturned: list.length,
    redactedColumns: [...redactedColumns].sort(),
  };
}

/** 读取项目根目录下的 wrangler.toml 或 wrangler.jsonc/wrangler.json 配置线索（拦截越界符号链接）。 */
export async function readLocalWranglerConfig(rootPath) {
  if (!rootPath) return null;

  for (const filename of ['wrangler.json', 'wrangler.jsonc']) {
    try {
      const safePath = resolveSafeWorkspaceReadFile(rootPath, filename);
      if (!safePath) continue;
      const raw = await readFile(safePath, 'utf8');
      const stripped = raw.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
      const parsed = JSON.parse(stripped);
      return {
        source: filename,
        name: String(parsed?.name || '').trim(),
        accountId: String(parsed?.account_id || '').trim(),
        compatibilityDate: String(parsed?.compatibility_date || '').trim(),
        bindings: {
          d1: Array.isArray(parsed?.d1_databases) ? parsed.d1_databases.length : 0,
          r2: Array.isArray(parsed?.r2_buckets) ? parsed.r2_buckets.length : 0,
          kv: Array.isArray(parsed?.kv_namespaces) ? parsed.kv_namespaces.length : 0,
          queues:
            (Array.isArray(parsed?.queues?.producers) ? parsed.queues.producers.length : 0) +
            (Array.isArray(parsed?.queues?.consumers) ? parsed.queues.consumers.length : 0),
        },
      };
    } catch {
      // 忽略不存在或无法解析的文件
    }
  }

  try {
    const safeToml = resolveSafeWorkspaceReadFile(rootPath, 'wrangler.toml');
    if (!safeToml) return null;
    const toml = await readFile(safeToml, 'utf8');
    const nameMatch = toml.match(/^\s*name\s*=\s*["']([^"']+)["']/m);
    const accMatch = toml.match(/^\s*account_id\s*=\s*["']([^"']+)["']/m);
    const dateMatch = toml.match(/^\s*compatibility_date\s*=\s*["']([^"']+)["']/m);
    const countBlocks = (re) => (toml.match(re) || []).length;
    return {
      source: 'wrangler.toml',
      name: nameMatch?.[1]?.trim() || '',
      accountId: accMatch?.[1]?.trim() || '',
      compatibilityDate: dateMatch?.[1]?.trim() || '',
      bindings: {
        d1: countBlocks(/^\s*\[\[d1_databases\]\]/gm),
        r2: countBlocks(/^\s*\[\[r2_buckets\]\]/gm),
        kv: countBlocks(/^\s*\[\[kv_namespaces\]\]/gm),
        queues: countBlocks(/^\s*\[\[queues\.(?:producers|consumers)\]\]/gm),
      },
    };
  } catch {
    return null;
  }
}

async function cfRequest(args, method, apiPath, options = {}) {
  const token = resolveApiToken();
  if (!token) {
    throw new Error('缺少 Cloudflare 访问令牌，请配置环境变量 CLOUDFLARE_API_TOKEN');
  }
  const url = buildSafeHttpUrl(resolveApiBaseUrl(), apiPath, 'CLOUDFLARE_API_BASE_URL');
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }
  }
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: options.rawResponse ? '*/*' : 'application/json',
    'User-Agent': 'Reeve-Cloudflare-Plugin/1.2',
  };
  let body;
  if (options.rawBody !== undefined) {
    headers['Content-Type'] = options.contentType || 'text/plain; charset=utf-8';
    body = options.rawBody;
  } else if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const timeoutMs = clampIntConfig(
    options.timeoutMs ?? resolvePluginConfig(options.ctx).defaultTimeoutMs,
    15_000,
    3_000,
    60_000,
  );
  let res;
  try {
    res = await fetch(url.toString(), {
      method,
      headers,
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new Error(`Cloudflare 网络请求失败：${sanitizeCloudflareMessage(err?.message || err)}`);
  }
  const text = await readBoundedText(res);
  if (options.rawResponse) {
    if (!res.ok) {
      let msg = res.statusText || '请求失败';
      try {
        const errJson = JSON.parse(text);
        msg = errJson?.errors?.[0]?.message || errJson?.message || msg;
      } catch {
        // 保留状态文本
      }
      throw new Error(`Cloudflare API 错误 (${res.status})：${sanitizeCloudflareMessage(msg)}`);
    }
    return {
      status: res.status,
      contentType: res.headers.get('content-type') || 'text/plain',
      text,
    };
  }
  let parsed = null;
  if (text && text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      if (res.ok) {
        throw new Error(`Cloudflare API 返回了非 JSON 响应 (HTTP ${res.status})`);
      }
      parsed = null;
    }
  }
  if (!res.ok || (parsed && typeof parsed === 'object' && parsed.success === false)) {
    const firstErr = Array.isArray(parsed?.errors) ? parsed.errors[0]?.message : '';
    const msg = firstErr || parsed?.message || res.statusText || '请求失败';
    throw new Error(`Cloudflare API 错误 (${res.status})：${sanitizeCloudflareMessage(msg)}`);
  }
  return parsed?.result ?? parsed;
}

async function resolveAccountId(args = {}, ctx = {}) {
  const local = await readWranglerForContext(ctx);
  const explicit = String(
    args.accountId ||
      process.env.CLOUDFLARE_ACCOUNT_ID ||
      process.env.CF_ACCOUNT_ID ||
      local?.accountId ||
      '',
  ).trim();
  if (explicit) return explicit;

  const accounts = await cfRequest(args, 'GET', '/accounts', { query: { per_page: 5 }, ctx });
  const list = Array.isArray(accounts) ? accounts : [];
  if (list.length === 0) {
    throw new Error('未找到可用的 Cloudflare 账户，请显式传入 accountId');
  }
  return list[0].id;
}

export async function activate(context) {
  pluginContext = context || null;
}

export async function deactivate() {
  pluginContext = null;
}

export const tools = {
  async account_overview(args = {}, ctx = {}) {
    const local = await readWranglerForContext(ctx);
    const [tokenInfo, accounts] = await Promise.all([
      cfRequest(args, 'GET', '/user/tokens/verify', { ctx }).catch(() => null),
      cfRequest(args, 'GET', '/accounts', { query: { per_page: 20 }, ctx }),
    ]);
    const list = Array.isArray(accounts) ? accounts : [];
    return {
      localConfig: local,
      tokenStatus: tokenInfo?.status || 'active',
      tokenVerified: Boolean(tokenInfo?.status),
      accounts: list.map((a) => ({
        id: a.id,
        name: a.name,
        type: a.type || null,
      })),
    };
  },

  async list_workers(args = {}, ctx = {}) {
    const accountId = await resolveAccountId(args, ctx);
    const workers = await cfRequest(
      args,
      'GET',
      `/accounts/${encodeURIComponent(accountId)}/workers/scripts`,
      { ctx },
    );
    const list = Array.isArray(workers) ? workers : [];
    return {
      accountId,
      count: list.length,
      workers: list.map((w) => ({
        id: w.id,
        usageModel: w.usage_model || null,
        modifiedOn: w.modified_on || null,
        compatibilityDate: w.compatibility_date || null,
      })),
    };
  },

  async list_pages_projects(args = {}, ctx = {}) {
    const accountId = await resolveAccountId(args, ctx);
    const projects = await cfRequest(
      args,
      'GET',
      `/accounts/${encodeURIComponent(accountId)}/pages/projects`,
      { ctx },
    );
    const list = Array.isArray(projects) ? projects : [];
    return {
      accountId,
      count: list.length,
      projects: list.map((p) => ({
        name: p.name,
        subdomain: p.subdomain || null,
        domains: Array.isArray(p.domains) ? p.domains : [],
        productionBranch: p.production_branch || null,
        latestDeploymentStatus: p.latest_deployment?.latest_stage?.status || null,
      })),
    };
  },

  async list_pages_deployments(args = {}, ctx = {}) {
    const local = await readWranglerForContext(ctx);
    const projectName = String(args.projectName || local?.name || '').trim();
    if (!projectName) {
      throw new Error('缺少 projectName，且本地 wrangler 配置中未定义 name');
    }
    const accountId = await resolveAccountId(args, ctx);
    const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 50);
    const deployments = await cfRequest(
      args,
      'GET',
      `/accounts/${encodeURIComponent(accountId)}/pages/projects/${encodeURIComponent(projectName)}/deployments`,
      { query: { per_page: limit }, ctx },
    );
    const list = Array.isArray(deployments) ? deployments : [];
    return {
      accountId,
      projectName,
      count: list.length,
      deployments: list.map((d) => ({
        id: d.id,
        url: d.url || null,
        environment: d.environment || null,
        stage: d.latest_stage?.name || null,
        status: d.latest_stage?.status || null,
        commitHash: d.deployment_trigger?.metadata?.commit_hash || null,
        branch: d.deployment_trigger?.metadata?.branch || null,
        createdOn: d.created_on || null,
      })),
    };
  },

  async list_dns_records(args = {}, ctx = {}) {
    const zoneId = String(args.zoneId || '').trim();
    if (!zoneId) throw new Error('zoneId 不能为空');
    const records = await cfRequest(
      args,
      'GET',
      `/zones/${encodeURIComponent(zoneId)}/dns_records`,
      {
        ctx,
        query: {
          type: args.type,
          name: args.name,
          per_page: 100,
        },
      },
    );
    const list = Array.isArray(records) ? records : [];
    return {
      zoneId,
      count: list.length,
      records: list.map((r) => ({
        id: r.id,
        type: r.type,
        name: r.name,
        content: r.content,
        proxied: Boolean(r.proxied),
        ttl: r.ttl,
      })),
    };
  },

  async list_kv_namespaces(args = {}, ctx = {}) {
    const accountId = await resolveAccountId(args, ctx);
    const namespaces = await cfRequest(
      args,
      'GET',
      `/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces`,
      { ctx },
    );
    const list = Array.isArray(namespaces) ? namespaces : [];
    return {
      accountId,
      count: list.length,
      namespaces: list.map((ns) => ({
        id: ns.id,
        title: ns.title,
      })),
    };
  },

  async purge_cache(args = {}, ctx = {}) {
    const zoneId = String(args.zoneId || '').trim();
    if (!zoneId) throw new Error('zoneId 不能为空');
    const files = Array.isArray(args.files) ? args.files.filter(Boolean) : [];
    const purgeEverything = Boolean(args.purgeEverything);
    if (files.length === 0 && !purgeEverything) {
      throw new Error('请指定要清理的 files URL 列表，或显式设置 purgeEverything: true');
    }
    const body = files.length > 0 ? { files } : { purge_everything: true };
    const result = await cfRequest(
      args,
      'POST',
      `/zones/${encodeURIComponent(zoneId)}/purge_cache`,
      { body, ctx },
    );
    return {
      ok: true,
      zoneId,
      id: result?.id || null,
      mode: files.length > 0 ? 'files' : 'purge_everything',
      purgedCount: files.length > 0 ? files.length : null,
    };
  },

  async list_worker_deployments(args = {}, ctx = {}) {
    const local = await readWranglerForContext(ctx);
    const scriptName = String(args.scriptName || local?.name || '').trim();
    if (!scriptName) {
      throw new Error('缺少 scriptName，且本地 wrangler 配置中未定义 name');
    }
    const accountId = await resolveAccountId(args, ctx);
    const result = await cfRequest(
      args,
      'GET',
      `/accounts/${encodeURIComponent(accountId)}/workers/scripts/${encodeURIComponent(scriptName)}/deployments`,
      { ctx },
    );
    const list = Array.isArray(result?.deployments)
      ? result.deployments
      : Array.isArray(result)
        ? result
        : [];
    const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 50);
    const sliced = list.slice(0, limit);
    return {
      accountId,
      scriptName,
      count: sliced.length,
      deployments: sliced.map((d) => ({
        id: d.id,
        source: d.source || null,
        strategy: d.strategy || null,
        authorEmail: d.author_email ? `${String(d.author_email)[0]}***@${String(d.author_email).split('@')[1] || ''}` : null,
        createdOn: d.created_on || null,
        versions: Array.isArray(d.versions)
          ? d.versions.map((v) => ({
              versionId: v.version_id || v.id || null,
              percentage: v.percentage ?? null,
            }))
          : [],
      })),
    };
  },

  async list_d1_databases(args = {}, ctx = {}) {
    const accountId = await resolveAccountId(args, ctx);
    const dbs = await cfRequest(
      args,
      'GET',
      `/accounts/${encodeURIComponent(accountId)}/d1/database`,
      {
        ctx,
        query: {
          name: args.name,
          per_page: Math.min(Math.max(Number(args.limit) || 50, 1), 100),
        },
      },
    );
    const list = Array.isArray(dbs) ? dbs : [];
    return {
      accountId,
      count: list.length,
      databases: list.map((db) => ({
        uuid: db.uuid || db.id,
        name: db.name,
        version: db.version || null,
        numTables: db.num_tables ?? null,
        fileSize: db.file_size ?? null,
        createdAt: db.created_at || null,
      })),
    };
  },

  async query_d1_readonly(args = {}, ctx = {}) {
    const databaseId = String(args.databaseId || '').trim();
    if (!databaseId) throw new Error('databaseId 不能为空');
    const safeSql = assertD1ReadonlySql(args.sql);
    const accountId = await resolveAccountId(args, ctx);
    const cfg = resolvePluginConfig(ctx);
    const limit =
      args.limit !== undefined && args.limit !== null
        ? clampIntConfig(args.limit, cfg.d1MaxRows, 1, 500)
        : cfg.d1MaxRows;
    const body = { sql: safeSql };
    if (Array.isArray(args.params) && args.params.length > 0) {
      body.params = args.params;
    }
    const result = await cfRequest(
      args,
      'POST',
      `/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(databaseId)}/query`,
      { body, ctx },
    );
    const firstBatch = Array.isArray(result) ? result[0] : result;
    const cleaned = sanitizeD1Rows(firstBatch?.results || [], limit);
    return {
      readOnly: true,
      accountId,
      databaseId,
      rowCount: cleaned.rows.length,
      truncated: cleaned.truncated,
      redactedColumns: cleaned.redactedColumns,
      meta: firstBatch?.meta
        ? {
            duration: firstBatch.meta.duration ?? null,
            rowsRead: firstBatch.meta.rows_read ?? null,
            rowsWritten: firstBatch.meta.rows_written ?? null,
          }
        : null,
      rows: cleaned.rows,
    };
  },

  async list_r2_buckets(args = {}, ctx = {}) {
    const accountId = await resolveAccountId(args, ctx);
    const result = await cfRequest(
      args,
      'GET',
      `/accounts/${encodeURIComponent(accountId)}/r2/buckets`,
      {
        ctx,
        query: {
          name_contains: args.nameContains,
          per_page: Math.min(Math.max(Number(args.limit) || 50, 1), 100),
        },
      },
    );
    const list = Array.isArray(result?.buckets)
      ? result.buckets
      : Array.isArray(result)
        ? result
        : [];
    return {
      accountId,
      count: list.length,
      buckets: list.map((b) => ({
        name: b.name,
        location: b.location || null,
        storageClass: b.storage_class || null,
        creationDate: b.creation_date || null,
      })),
    };
  },

  async list_queues(args = {}, ctx = {}) {
    const accountId = await resolveAccountId(args, ctx);
    const result = await cfRequest(
      args,
      'GET',
      `/accounts/${encodeURIComponent(accountId)}/queues`,
      {
        ctx,
        query: {
          per_page: Math.min(Math.max(Number(args.limit) || 50, 1), 100),
        },
      },
    );
    const list = Array.isArray(result) ? result : [];
    return {
      accountId,
      count: list.length,
      queues: list.map((q) => ({
        queueId: q.queue_id || q.id,
        queueName: q.queue_name || q.name,
        producersTotalCount: q.producers_total_count ?? (Array.isArray(q.producers) ? q.producers.length : 0),
        consumersTotalCount: q.consumers_total_count ?? (Array.isArray(q.consumers) ? q.consumers.length : 0),
        createdOn: q.created_on || null,
        modifiedOn: q.modified_on || null,
      })),
    };
  },

  async get_kv_value(args = {}, ctx = {}) {
    const namespaceId = String(args.namespaceId || '').trim();
    const key = String(args.key || '').trim();
    if (!namespaceId) throw new Error('namespaceId 不能为空');
    if (!key) throw new Error('key 不能为空');
    const accountId = await resolveAccountId(args, ctx);
    const res = await cfRequest(
      args,
      'GET',
      `/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces/${encodeURIComponent(namespaceId)}/values/${encodeURIComponent(key)}`,
      { rawResponse: true, ctx },
    );
    const byteLength = Buffer.byteLength(res.text, 'utf8');
    if (SENSITIVE_FIELD_RE.test(key)) {
      return {
        accountId,
        namespaceId,
        key,
        contentType: res.contentType,
        byteLength,
        redacted: true,
        value: '***（敏感键名已自动脱敏）',
        truncated: false,
      };
    }
    const safeText = redactCloudflareText(res.text);
    const truncated = safeText.length > MAX_KV_PREVIEW_CHARS;
    return {
      accountId,
      namespaceId,
      key,
      contentType: res.contentType,
      byteLength,
      redacted: false,
      truncated,
      value: truncated ? `${safeText.slice(0, MAX_KV_PREVIEW_CHARS)}...[已截断]` : safeText,
    };
  },

  async put_kv_value(args = {}, ctx = {}) {
    const namespaceId = String(args.namespaceId || '').trim();
    const key = String(args.key || '').trim();
    if (!namespaceId) throw new Error('namespaceId 不能为空');
    if (!key) throw new Error('key 不能为空');
    if (args.value === undefined || args.value === null) {
      throw new Error('value 不能为空');
    }
    const accountId = await resolveAccountId(args, ctx);
    const query = {};
    if (args.expirationTtl !== undefined) {
      const ttl = Number(args.expirationTtl);
      if (!Number.isInteger(ttl) || ttl < 60) {
        throw new Error('expirationTtl 必须是大于等于 60 的整数（秒）');
      }
      query.expiration_ttl = ttl;
    }
    const rawValue = typeof args.value === 'string' ? args.value : JSON.stringify(args.value);
    await cfRequest(
      args,
      'PUT',
      `/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces/${encodeURIComponent(namespaceId)}/values/${encodeURIComponent(key)}`,
      {
        ctx,
        query,
        rawBody: rawValue,
        contentType: 'text/plain; charset=utf-8',
      },
    );
    return {
      ok: true,
      accountId,
      namespaceId,
      key,
      byteLength: Buffer.byteLength(rawValue, 'utf8'),
      expirationTtl: query.expiration_ttl ?? null,
      redacted: true,
    };
  },

  async upsert_dns_record(args = {}, ctx = {}) {
    const zoneId = String(args.zoneId || '').trim();
    if (!zoneId) throw new Error('zoneId 不能为空');
    const type = String(args.type || '').trim().toUpperCase();
    if (!ALLOWED_DNS_TYPES.has(type)) {
      throw new Error(`不支持的 DNS 记录类型：${args.type}（允许：${[...ALLOWED_DNS_TYPES].join(' / ')}）`);
    }
    const name = String(args.name || '').trim();
    const content = String(args.content || '').trim();
    if (!name) throw new Error('DNS 记录 name 不能为空');
    if (!content) throw new Error('DNS 记录 content 不能为空');

    const body = {
      type,
      name,
      content,
      ttl: args.ttl !== undefined ? Number(args.ttl) : 1,
    };
    if (args.proxied !== undefined) body.proxied = Boolean(args.proxied);
    if (args.priority !== undefined) body.priority = Number(args.priority);
    if (args.comment !== undefined) body.comment = String(args.comment);

    const recordId = String(args.recordId || '').trim();
    const method = recordId ? 'PUT' : 'POST';
    const apiPath = recordId
      ? `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`
      : `/zones/${encodeURIComponent(zoneId)}/dns_records`;

    const result = await cfRequest(args, method, apiPath, { body, ctx });
    return {
      ok: true,
      action: recordId ? 'updated' : 'created',
      zoneId,
      record: {
        id: result?.id || recordId || null,
        type: result?.type || type,
        name: result?.name || name,
        content: result?.content || content,
        proxied: Boolean(result?.proxied ?? body.proxied),
        ttl: result?.ttl ?? body.ttl,
      },
    };
  },
};

function redactCloudflareText(text) {
  return String(text || '')
    .replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]+/gi, '$1***')
    .replace(/((?:token|api[_-]?key|secret|password)\s*[=:]\s*)[^\s'",;]+/gi, '$1***');
}

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? ctx.state : {};
      const local = await readWranglerForContext(ctx);
      const hasToken = Boolean(resolveApiToken());
      const lastProbe = state.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

      let badgeText = '待授权';
      let badgeTone = 'warning';
      if (lastProbe?.ok) {
        badgeText = lastProbe.workerCount > 0 ? `${lastProbe.workerCount} Workers` : '已同步';
        badgeTone = 'success';
      } else if (lastProbe?.error) {
        badgeText = '同步异常';
        badgeTone = 'danger';
      } else if (hasToken && local) {
        badgeText = '已就绪';
        badgeTone = 'accent';
      } else if (hasToken) {
        badgeText = '已配令牌';
        badgeTone = 'neutral';
      }

      const configValue = local?.name || (local ? '已识别配置' : '无本地配置');
      const bindingHints = local?.bindings
        ? [
            local.bindings.d1 > 0 ? `D1×${local.bindings.d1}` : '',
            local.bindings.r2 > 0 ? `R2×${local.bindings.r2}` : '',
            local.bindings.kv > 0 ? `KV×${local.bindings.kv}` : '',
            local.bindings.queues > 0 ? `Queues×${local.bindings.queues}` : '',
          ]
            .filter(Boolean)
            .join(' · ')
        : '';
      const configMeta = local
        ? `${local.source}${bindingHints ? ` · ${bindingHints}` : local.compatibilityDate ? ` · ${local.compatibilityDate}` : ''}`
        : '未检测到 wrangler.toml / jsonc';

      const workers = Array.isArray(lastProbe?.workers) ? lastProbe.workers.slice(0, 6) : [];
      const accounts = Array.isArray(lastProbe?.accounts) ? lastProbe.accounts.slice(0, 6) : [];

      let listChildren;
      if (lastProbe?.error) {
        listChildren = [
          {
            type: 'text',
            text: `边缘概览拉取失败：${redactCloudflareText(lastProbe.error)}`,
            size: 'sm',
            tone: 'danger',
          },
          {
            type: 'text',
            text: '请前往「插件详情页 → 账号授权与连接」通过 Wrangler 浏览器一键授权，或检查已托管 API Token 是否具备账户与 Workers 只读权限。',
            size: 'xs',
            tone: 'muted',
          },
        ];
      } else if (lastProbe?.ok) {
        if (workers.length > 0) {
          listChildren = workers.map((w) => ({
            type: 'list_item',
            title: w.id,
            subtitle: `${w.compatibilityDate ? `兼容日期 ${w.compatibilityDate}` : 'Workers 脚本'}${w.usageModel ? ` · ${w.usageModel}` : ''}`,
            meta: '边缘就绪',
            tone: 'accent',
            action: {
              type: 'insert_text',
              text: `请调用 cloudflare 插件检查 Worker 脚本 ${w.id} 所在账户的关联 KV 命名空间与部署状态。`,
            },
          }));
        } else if (accounts.length > 0) {
          listChildren = accounts.map((acc) => ({
            type: 'list_item',
            title: acc.name || acc.id,
            subtitle: `账户 ID：${acc.id}`,
            meta: acc.type || '账户',
            tone: 'success',
            action: {
              type: 'insert_text',
              text: `请调用 cloudflare 插件查看账户 ${acc.id} 下的 Pages 项目、Workers 脚本与 KV 命名空间。`,
            },
          }));
        } else {
          listChildren = [
            {
              type: 'empty',
              title: '未发现 Workers 脚本',
              subtitle: `令牌状态：${lastProbe.tokenStatus || 'active'}`,
            },
          ];
        }
      } else if (!hasToken) {
        listChildren = [
          {
            type: 'empty',
            title: '尚未连接 Cloudflare 账号',
            subtitle:
              '前往「插件详情页 → 账号授权与连接」一键通过 Wrangler 浏览器授权，或加密托管 API Token 后即可同步边缘概览（同时兼容 CLOUDFLARE_API_TOKEN 环境变量）。',
          },
        ];
      } else {
        listChildren = [
          {
            type: 'empty',
            title: '尚未同步边缘状态',
            subtitle: local
              ? `已检测到 ${local.source} 与边缘令牌，点击上方按钮同步账户与 Workers 列表。`
              : '已检测到 CLOUDFLARE_API_TOKEN，点击上方按钮拉取账户与 Workers 列表。',
          },
        ];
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
              children: [
                { type: 'text', text: 'Workers · D1 · R2 · Queues · KV · DNS', size: 'xs', tone: 'muted' },
                { type: 'spacer', grow: 1 },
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
                  label: 'Wrangler 项目',
                  value: configValue,
                  meta: configMeta,
                  tone: local ? 'accent' : 'neutral',
                },
                {
                  type: 'stat',
                  label: 'Workers / D1 / R2',
                  value: lastProbe?.ok
                    ? `${lastProbe.workerCount ?? 0} / ${lastProbe.d1Count ?? 0} / ${lastProbe.r2Count ?? 0}`
                    : hasToken
                      ? '待同步'
                      : '待授权',
                  meta: lastProbe?.ok
                    ? `Queues ${lastProbe.queueCount ?? 0} · 令牌 ${lastProbe.tokenStatus || 'active'}`
                    : hasToken
                      ? '授权凭据已就绪'
                      : '支持 Wrangler 浏览器一键授权',
                  tone: lastProbe?.ok ? 'success' : hasToken ? 'neutral' : 'warning',
                },
              ],
            },
            {
              type: 'button',
              label: '拉取边缘概览',
              variant: 'primary',
              action: { type: 'dispatch', handler: 'probe' },
            },
            {
              type: 'card',
              title: 'Workers 与账户摘要',
              subtitle: '点击条目可快速生成边缘巡检提示词',
              gap: 6,
              children: listChildren,
            },
            {
              type: 'card',
              title: '高频边缘指令',
              gap: 6,
              children: [
                {
                  type: 'button',
                  label: '巡检 Workers 版本与 Pages 部署',
                  variant: 'default',
                  action: {
                    type: 'insert_text',
                    text: '请调用 cloudflare 插件查看 Workers 脚本部署版本、Pages 最近部署状态以及 D1 / R2 / Queues 资源列表。',
                  },
                },
                {
                  type: 'button',
                  label: 'D1 只读查询与 KV 核查',
                  variant: 'quiet',
                  action: {
                    type: 'insert_text',
                    text: '请调用 cloudflare 插件列出 D1 数据库与 KV 命名空间，并对目标 D1 库执行只读表结构查询。',
                  },
                },
                {
                  type: 'button',
                  label: '排查 DNS 解析与缓存策略',
                  variant: 'quiet',
                  action: {
                    type: 'insert_text',
                    text: '请结合当前域名需求，协助使用 cloudflare 插件核查目标 Zone 的 DNS 记录，并评估是否需要按 URL 精准清理 CDN 缓存。',
                  },
                },
              ],
            },
          ],
        },
      };
    },

    async action(handler, payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? ctx.state : {};
      if (handler !== 'probe') {
        const rendered = await slots.panel.render({ ...ctx, state: prevState });
        return { state: prevState, view: rendered.view, badgeText: rendered.badgeText };
      }

      let nextState;
      let toast;
      try {
        const overview = await tools.account_overview({}, ctx);
        const accounts = Array.isArray(overview?.accounts) ? overview.accounts : [];
        const preferredAccountId =
          payload?.accountId ||
          String(process.env.CLOUDFLARE_ACCOUNT_ID || process.env.CF_ACCOUNT_ID || '').trim() ||
          overview?.localConfig?.accountId ||
          accounts[0]?.id ||
          undefined;
        const scopeArgs = preferredAccountId ? { accountId: preferredAccountId } : {};
        const [workersRes, d1Res, r2Res, queuesRes] = await Promise.all([
          tools.list_workers(scopeArgs, ctx).catch(() => ({ count: 0, workers: [] })),
          tools.list_d1_databases(scopeArgs, ctx).catch(() => ({ count: 0, databases: [] })),
          tools.list_r2_buckets(scopeArgs, ctx).catch(() => ({ count: 0, buckets: [] })),
          tools.list_queues(scopeArgs, ctx).catch(() => ({ count: 0, queues: [] })),
        ]);
        const workerList = Array.isArray(workersRes?.workers) ? workersRes.workers.slice(0, 6) : [];

        nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            tokenStatus: overview?.tokenStatus || 'active',
            accountCount: accounts.length,
            accounts: accounts.slice(0, 6),
            workerCount: workersRes?.count ?? workerList.length,
            d1Count: d1Res?.count ?? 0,
            r2Count: r2Res?.count ?? 0,
            queueCount: queuesRes?.count ?? 0,
            workers: workerList,
            checkedAt: new Date().toISOString(),
          },
        };
        toast = `已同步 Cloudflare 概览（Workers ${workerList.length}、D1 ${d1Res?.count ?? 0}、R2 ${r2Res?.count ?? 0}、Queues ${queuesRes?.count ?? 0}）`;
      } catch (err) {
        const safeError = redactCloudflareText(err?.message || String(err));
        nextState = {
          ...prevState,
          lastProbe: {
            ok: false,
            error: safeError,
            checkedAt: new Date().toISOString(),
          },
        };
        toast = `Cloudflare 同步失败：${safeError}`;
      }

      const rendered = await slots.panel.render({ ...ctx, state: nextState });
      return {
        state: nextState,
        view: rendered.view,
        badgeText: rendered.badgeText,
        toast,
      };
    },
  },
};
