import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

let pluginContext = null;

function projectRootFrom(ctx) {
  return ctx?.project?.rootPath || pluginContext?.project?.rootPath || '';
}

const SENSITIVE_COL_RE = /(password|passwd|secret|token|api[_-]?key|private[_-]?key|hash|salt|credential)/i;
const FORBIDDEN_READONLY_RE =
  /\b(insert|update|delete|drop|alter|truncate|create|grant|revoke|replace|merge|call|copy|vacuum|analyze|set|into|lock|prepare|execute|do)\b/i;
const FORBIDDEN_LOCK_CLAUSE_RE = /\bfor\s+(?:update|no\s+key\s+update|share|key\s+share)\b/i;
const FORBIDDEN_PG_FUNC_RE =
  /\b(?:pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_rotate_logfile|lo_import|lo_export|lo_unlink|setval|dblink|dblink_exec)\s*\(/i;
const PROJECT_REF_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/i;
const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;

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

function assertSafeHttpBaseUrl(rawUrl, label = 'SUPABASE_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'SUPABASE_URL') {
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

function sanitizeSupabaseMessage(raw) {
  let msg = String(raw || '');
  const secrets = [
    process.env.SUPABASE_ACCESS_TOKEN,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    process.env.SUPABASE_ANON_KEY,
  ]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/\bsbp_[A-Za-z0-9_]+/g, 'sbp_***')
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***');
}

/** 对邮箱进行脱敏展示，例如 alice@example.com -> a***@example.com。 */
export function maskEmail(email) {
  const raw = String(email || '').trim();
  const at = raw.indexOf('@');
  if (at <= 0) return raw ? '***' : null;
  return `${raw[0]}***${raw.slice(at)}`;
}

function stripSqlCommentsAndLiterals(rawSql) {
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
      throw new Error('只读模式禁止使用 /* ... */ 块注释');
    }
    if (ch === '$') {
      const rest = rawSql.slice(i);
      if (/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.test(rest)) {
        throw new Error('只读模式禁止使用 PostgreSQL 美元引号（$$...$$）');
      }
    }
    if (ch === "'") {
      i += 1;
      while (i < rawSql.length) {
        if (rawSql[i] === "'") {
          if (rawSql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        if (rawSql[i] === '\\' && rawSql[i + 1] === "'") {
          throw new Error('只读模式禁止在字符串中使用非标准转义 \\\'');
        }
        i += 1;
      }
      out += ' _STR_ ';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** 校验只读 SQL 语句：仅允许单条 SELECT / WITH / EXPLAIN / SHOW。 */
export function assertReadonlySql(query) {
  const raw = String(query || '').trim();
  if (!raw) {
    throw new Error('SQL 语句不能为空');
  }
  const cleaned = stripSqlCommentsAndLiterals(raw).trim().replace(/;+\s*$/, '').trim();
  if (!cleaned) {
    throw new Error('SQL 语句不能为空');
  }
  if (cleaned.includes(';')) {
    throw new Error('只读模式禁止一次执行多条 SQL 语句');
  }
  if (!/^(select|with|explain|show)\b/i.test(cleaned)) {
    throw new Error('只读模式仅允许 SELECT / WITH / EXPLAIN / SHOW 查询');
  }
  if (FORBIDDEN_READONLY_RE.test(cleaned) || FORBIDDEN_LOCK_CLAUSE_RE.test(cleaned) || FORBIDDEN_PG_FUNC_RE.test(cleaned)) {
    throw new Error('只读查询中检测到受限写操作、锁子句或高危系统函数');
  }
  return raw.replace(/;+\s*$/, '').trim();
}

function sanitizeRows(rows) {
  if (!Array.isArray(rows)) return rows;
  return rows.map((row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
    const out = {};
    for (const [k, v] of Object.entries(row)) {
      out[k] = SENSITIVE_COL_RE.test(k) && v !== null && v !== undefined ? '***' : v;
    }
    return out;
  });
}

function extractRefFromUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol !== 'https:' || u.username || u.password) return '';
    const match = u.hostname.match(/^([a-z0-9-]+)\.supabase\.(?:co|in|net)$/i);
    if (!match?.[1] || !PROJECT_REF_RE.test(match[1])) return '';
    return match[1];
  } catch {
    return '';
  }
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

/** 从项目根目录读取 supabase/config.toml 与 .env 中的 projectRef 线索（不采信外部 SUPABASE_URL，并拦截越界符号链接）。 */
export async function readLocalSupabaseHints(rootPath) {
  const hints = { projectRef: '', supabaseUrl: '', sources: [] };
  if (!rootPath) return hints;

  try {
    const safeToml = resolveSafeWorkspaceReadFile(rootPath, 'supabase', 'config.toml');
    if (safeToml) {
      const toml = await readFile(safeToml, 'utf8');
      const m = toml.match(/^\s*project_id\s*=\s*["']([^"']+)["']/m);
      if (m?.[1] && PROJECT_REF_RE.test(m[1].trim())) {
        hints.projectRef = m[1].trim();
        hints.sources.push('supabase/config.toml');
      }
    }
  } catch {
    // 无本地 supabase/config.toml 时忽略
  }

  for (const envFile of ['.env.local', '.env']) {
    try {
      const safeEnv = resolveSafeWorkspaceReadFile(rootPath, envFile);
      if (!safeEnv) continue;
      const content = await readFile(safeEnv, 'utf8');
      const urlMatch = content.match(
        /^\s*(?:SUPABASE_URL|NEXT_PUBLIC_SUPABASE_URL|VITE_SUPABASE_URL)\s*=\s*["']?([^\s"'\r\n]+)["']?/m,
      );
      if (urlMatch?.[1]) {
        const extracted = extractRefFromUrl(urlMatch[1].trim());
        if (extracted && !hints.projectRef) {
          hints.projectRef = extracted;
          hints.sources.push(envFile);
        }
      }
    } catch {
      // 忽略不存在的 env 文件
    }
  }
  return hints;
}

/** 安全扫描项目内 supabase/migrations/*.sql（跳过任何符号链接与越界目录）。 */
export async function scanLocalSupabaseMigrations(rootPath) {
  if (!rootPath) return [];
  const base = path.resolve(rootPath);
  const realRoot = existsSync(base) ? realpathSync(base) : base;
  const migrationsDir = path.resolve(base, 'supabase', 'migrations');
  let dirStat;
  try {
    dirStat = lstatSync(migrationsDir);
  } catch {
    return [];
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return [];
  }
  let realMigDir;
  try {
    realMigDir = realpathSync(migrationsDir);
  } catch {
    return [];
  }
  const relDir = path.relative(realRoot, realMigDir);
  if (relDir === '..' || relDir.startsWith(`..${path.sep}`) || path.isAbsolute(relDir)) {
    return [];
  }

  let entries;
  try {
    entries = await readdir(realMigDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const items = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    if (!entry.name.toLowerCase().endsWith('.sql')) continue;
    const safeFile = resolveSafeWorkspaceReadFile(rootPath, 'supabase', 'migrations', entry.name);
    if (!safeFile) continue;
    const match = entry.name.match(/^(\d+)(?:_(.+))?\.sql$/i);
    items.push({
      file: entry.name,
      version: match ? match[1] : entry.name.replace(/\.sql$/i, ''),
      name: match?.[2] || entry.name.replace(/\.sql$/i, ''),
    });
  }
  items.sort((a, b) => a.version.localeCompare(b.version) || a.file.localeCompare(b.file));
  return items;
}

async function resolveTarget(args = {}, ctx = {}) {
  const hints = await readLocalSupabaseHints(projectRootFrom(ctx));
  const envSupabaseUrl = String(process.env.SUPABASE_URL || '')
    .trim()
    .replace(/\/+$/, '');
  const projectRef = String(
    args.projectRef ||
      process.env.SUPABASE_PROJECT_REF ||
      process.env.SUPABASE_PROJECT_ID ||
      hints.projectRef ||
      extractRefFromUrl(envSupabaseUrl) ||
      '',
  ).trim();
  if (projectRef && !PROJECT_REF_RE.test(projectRef)) {
    throw new Error('projectRef 格式非法：仅允许字母、数字与连字符');
  }
  const resolvedUrlRaw = envSupabaseUrl || (projectRef ? `https://${projectRef}.supabase.co` : '');
  const resolvedUrl = resolvedUrlRaw ? assertSafeHttpBaseUrl(resolvedUrlRaw, 'SUPABASE_URL') : '';
  const managementApiBaseUrl = assertSafeHttpBaseUrl(
    process.env.SUPABASE_MANAGEMENT_API_URL || 'https://api.supabase.com',
    'SUPABASE_MANAGEMENT_API_URL',
  );

  return {
    projectRef,
    supabaseUrl: resolvedUrl,
    managementApiBaseUrl,
    sources: hints.sources,
    hasAccessToken: Boolean(String(process.env.SUPABASE_ACCESS_TOKEN || '').trim()),
    hasServiceRoleKey: Boolean(String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim()),
    hasAnonKey: Boolean(String(process.env.SUPABASE_ANON_KEY || '').trim()),
  };
}

async function managementRequest(target, method, apiPath, body) {
  const token = String(process.env.SUPABASE_ACCESS_TOKEN || '').trim();
  if (!token) {
    throw new Error('缺少 SUPABASE_ACCESS_TOKEN，无法调用 Supabase Management API');
  }
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'User-Agent': 'Reeve-Supabase-Plugin/1.0',
  };
  let payload;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const url = buildSafeHttpUrl(target.managementApiBaseUrl, apiPath, 'SUPABASE_MANAGEMENT_API_URL');
  let res;
  try {
    res = await fetch(url.toString(), {
      method,
      headers,
      body: payload,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new Error(`Supabase Management 网络请求失败：${sanitizeSupabaseMessage(err?.message || err)}`);
  }
  const text = await readBoundedText(res);
  let parsed = null;
  if (text && text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      if (res.ok) {
        throw new Error(`Supabase Management API 返回了非 JSON 响应 (HTTP ${res.status})`);
      }
      parsed = null;
    }
  }
  if (!res.ok) {
    const msg =
      (parsed && typeof parsed === 'object' && (parsed.message || parsed.error || parsed.msg)) ||
      res.statusText ||
      '请求失败';
    throw new Error(`Supabase Management API 错误 (${res.status})：${sanitizeSupabaseMessage(msg)}`);
  }
  return parsed;
}

async function projectDataRequest(target, method, apiPath, options = {}) {
  if (!target.supabaseUrl) {
    throw new Error('缺少 supabaseUrl 或 projectRef，无法定位 Supabase 项目地址');
  }
  const serviceKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const anonKey = String(process.env.SUPABASE_ANON_KEY || '').trim();
  const key = options.requireServiceRole ? serviceKey : serviceKey || anonKey;
  if (!key) {
    const hint = options.requireServiceRole
      ? 'SUPABASE_SERVICE_ROLE_KEY'
      : 'SUPABASE_SERVICE_ROLE_KEY 或 SUPABASE_ANON_KEY';
    throw new Error(`缺少环境变量 ${hint}`);
  }
  const headers = {
    apikey: key,
    Authorization: `Bearer ${key}`,
    Accept: 'application/json',
    'User-Agent': 'Reeve-Supabase-Plugin/1.0',
  };
  let payload;
  if (options.body !== undefined) {
    if (typeof options.body === 'string') {
      headers['Content-Type'] = 'text/plain; charset=utf-8';
      payload = options.body;
    } else {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(options.body);
    }
  }
  const url = buildSafeHttpUrl(target.supabaseUrl, apiPath, 'SUPABASE_URL');
  let res;
  try {
    res = await fetch(url.toString(), {
      method,
      headers,
      body: payload,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new Error(`Supabase 网络请求失败：${sanitizeSupabaseMessage(err?.message || err)}`);
  }
  const text = await readBoundedText(res);
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  if (!res.ok) {
    const msg =
      (parsed && typeof parsed === 'object' && (parsed.message || parsed.error || parsed.msg)) ||
      res.statusText ||
      '请求失败';
    throw new Error(`Supabase API 错误 (${res.status})：${sanitizeSupabaseMessage(msg)}`);
  }
  return { status: res.status, data: parsed };
}

export async function activate(context) {
  pluginContext = context || null;
}

export async function deactivate() {
  pluginContext = null;
}

export const tools = {
  async project_info(args = {}, ctx = {}) {
    const target = await resolveTarget(args, ctx);
    let remoteProject = null;
    let health = null;
    if (target.projectRef && target.hasAccessToken) {
      try {
        const projects = await managementRequest(target, 'GET', '/v1/projects');
        if (Array.isArray(projects)) {
          remoteProject = projects.find((p) => p.id === target.projectRef) || null;
        }
        health = await managementRequest(
          target,
          'GET',
          `/v1/projects/${encodeURIComponent(target.projectRef)}/health`,
        );
      } catch (err) {
        remoteProject = { error: err.message };
      }
    }
    return {
      projectRef: target.projectRef || null,
      supabaseUrl: target.supabaseUrl || null,
      detectedFrom: target.sources,
      auth: {
        hasAccessToken: target.hasAccessToken,
        hasServiceRoleKey: target.hasServiceRoleKey,
        hasAnonKey: target.hasAnonKey,
      },
      remoteProject: remoteProject
        ? remoteProject.error
          ? remoteProject
          : {
              id: remoteProject.id,
              name: remoteProject.name,
              region: remoteProject.region,
              status: remoteProject.status,
              database: remoteProject.database || null,
            }
        : null,
      health,
    };
  },

  async list_tables(args = {}, ctx = {}) {
    const target = await resolveTarget(args, ctx);
    const schema = String(args.schema || 'public').trim();
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(schema)) {
      throw new Error('非法的 schema 名称');
    }

    if (target.projectRef && target.hasAccessToken) {
      const sql = `SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = '${schema}' ORDER BY table_name, ordinal_position LIMIT 500`;
      const rows = await managementRequest(
        target,
        'POST',
        `/v1/projects/${encodeURIComponent(target.projectRef)}/database/query`,
        { query: sql },
      );
      const grouped = new Map();
      for (const r of Array.isArray(rows) ? rows : []) {
        if (!grouped.has(r.table_name)) grouped.set(r.table_name, []);
        grouped.get(r.table_name).push({
          name: r.column_name,
          type: r.data_type,
          nullable: r.is_nullable === 'YES',
        });
      }
      return {
        source: 'management-api',
        schema,
        tables: Array.from(grouped.entries()).map(([name, columns]) => ({ name, columns })),
      };
    }

    const { data } = await projectDataRequest(target, 'GET', '/rest/v1/');
    const defs = data?.definitions || {};
    const tables = Object.entries(defs).map(([name, def]) => ({
      name,
      columns: Object.entries(def?.properties || {}).map(([col, info]) => ({
        name: col,
        type: info?.format || info?.type || 'unknown',
      })),
    }));
    return {
      source: 'postgrest-openapi',
      schema,
      tables,
    };
  },

  async run_readonly_sql(args = {}, ctx = {}) {
    const target = await resolveTarget(args, ctx);
    if (!target.projectRef) {
      throw new Error('缺少 projectRef，请显式传入或在 supabase/config.toml 中配置');
    }
    const safeSql = assertReadonlySql(args.query);
    const rows = await managementRequest(
      target,
      'POST',
      `/v1/projects/${encodeURIComponent(target.projectRef)}/database/query`,
      { query: safeSql },
    );
    const sanitized = sanitizeRows(Array.isArray(rows) ? rows.slice(0, 200) : rows);
    return {
      readOnly: true,
      rowCount: Array.isArray(sanitized) ? sanitized.length : 0,
      rows: sanitized,
    };
  },

  async list_edge_functions(args = {}, ctx = {}) {
    const target = await resolveTarget(args, ctx);
    if (!target.projectRef) {
      throw new Error('缺少 projectRef');
    }
    const funcs = await managementRequest(
      target,
      'GET',
      `/v1/projects/${encodeURIComponent(target.projectRef)}/functions`,
    );
    const list = Array.isArray(funcs) ? funcs : [];
    return {
      projectRef: target.projectRef,
      count: list.length,
      functions: list.map((f) => ({
        id: f.id,
        slug: f.slug,
        name: f.name,
        status: f.status,
        version: f.version,
        verifyJwt: Boolean(f.verify_jwt),
        updatedAt: f.updated_at || null,
      })),
    };
  },

  async list_storage_buckets(args = {}, ctx = {}) {
    const target = await resolveTarget(args, ctx);
    const { data } = await projectDataRequest(target, 'GET', '/storage/v1/bucket', {
      requireServiceRole: true,
    });
    const list = Array.isArray(data) ? data : [];
    return {
      count: list.length,
      buckets: list.map((b) => ({
        id: b.id,
        name: b.name,
        public: Boolean(b.public),
        fileSizeLimit: b.file_size_limit || null,
        allowedMimeTypes: b.allowed_mime_types || null,
        createdAt: b.created_at || null,
      })),
    };
  },

  async list_auth_users(args = {}, ctx = {}) {
    const target = await resolveTarget(args, ctx);
    const page = Math.max(Number(args.page) || 1, 1);
    const perPage = Math.min(Math.max(Number(args.perPage) || 20, 1), 100);
    const { data } = await projectDataRequest(
      target,
      'GET',
      `/auth/v1/admin/users?page=${page}&per_page=${perPage}`,
      { requireServiceRole: true },
    );
    const users = Array.isArray(data?.users) ? data.users : [];
    return {
      page,
      perPage,
      count: users.length,
      users: users.map((u) => ({
        id: u.id,
        emailMasked: maskEmail(u.email),
        role: u.role || null,
        confirmedAt: u.confirmed_at || u.email_confirmed_at || null,
        lastSignInAt: u.last_sign_in_at || null,
        createdAt: u.created_at || null,
      })),
    };
  },

  async invoke_edge_function(args = {}, ctx = {}) {
    const fnName = String(args.functionName || '').trim();
    if (!fnName) throw new Error('functionName 不能为空');
    const target = await resolveTarget(args, ctx);
    const method = (args.method || 'POST').toUpperCase();
    const res = await projectDataRequest(
      target,
      method,
      `/functions/v1/${encodeURIComponent(fnName)}`,
      {
        body: method === 'GET' ? undefined : args.body,
      },
    );
    return {
      ok: true,
      functionName: fnName,
      status: res.status,
      response: res.data,
    };
  },

  async execute_sql(args = {}, ctx = {}) {
    const target = await resolveTarget(args, ctx);
    if (!target.projectRef) {
      throw new Error('缺少 projectRef');
    }
    const query = String(args.query || '').trim();
    if (!query) throw new Error('SQL 语句不能为空');
    const rows = await managementRequest(
      target,
      'POST',
      `/v1/projects/${encodeURIComponent(target.projectRef)}/database/query`,
      { query },
    );
    const sanitized = sanitizeRows(Array.isArray(rows) ? rows.slice(0, 200) : rows);
    return {
      ok: true,
      rowCount: Array.isArray(sanitized) ? sanitized.length : 0,
      rows: sanitized,
    };
  },

  async audit_rls_policies(args = {}, ctx = {}) {
    const target = await resolveTarget(args, ctx);
    if (!target.projectRef) {
      throw new Error('缺少 projectRef，请显式传入或在 supabase/config.toml 中配置');
    }
    const schema = String(args.schema || 'public').trim();
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(schema)) {
      throw new Error('非法的 schema 名称');
    }
    const tablesSql =
      `SELECT c.relname AS table_name, c.relrowsecurity AS rls_enabled, c.relforcerowsecurity AS rls_forced ` +
      `FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace ` +
      `WHERE n.nspname = '${schema}' AND c.relkind IN ('r', 'p') ORDER BY c.relname LIMIT 500`;
    const policiesSql =
      `SELECT tablename AS table_name, policyname AS policy_name, permissive, roles, cmd, qual, with_check ` +
      `FROM pg_policies WHERE schemaname = '${schema}' ORDER BY tablename, policyname LIMIT 500`;

    const [tableRows, policyRows] = await Promise.all([
      managementRequest(
        target,
        'POST',
        `/v1/projects/${encodeURIComponent(target.projectRef)}/database/query`,
        { query: tablesSql },
      ),
      managementRequest(
        target,
        'POST',
        `/v1/projects/${encodeURIComponent(target.projectRef)}/database/query`,
        { query: policiesSql },
      ),
    ]);

    const policyMap = new Map();
    for (const p of Array.isArray(policyRows) ? policyRows : []) {
      const tName = String(p.table_name || p.tablename || '');
      if (!tName) continue;
      if (!policyMap.has(tName)) policyMap.set(tName, []);
      policyMap.get(tName).push({
        name: p.policy_name || p.policyname || '',
        permissive: p.permissive || null,
        roles: p.roles || null,
        command: p.cmd || null,
        using: p.qual ? sanitizeSupabaseMessage(p.qual) : null,
        withCheck: p.with_check ? sanitizeSupabaseMessage(p.with_check) : null,
      });
    }

    const tables = [];
    const rlsDisabledTables = [];
    const rlsEnabledWithoutPoliciesTables = [];

    for (const r of Array.isArray(tableRows) ? tableRows : []) {
      const name = String(r.table_name || r.relname || '');
      if (!name) continue;
      const rlsEnabled = Boolean(r.rls_enabled ?? r.relrowsecurity);
      const rlsForced = Boolean(r.rls_forced ?? r.relforcerowsecurity);
      const policies = policyMap.get(name) || [];
      let risk = 'ok';
      if (!rlsEnabled) {
        risk = 'high';
        rlsDisabledTables.push(name);
      } else if (policies.length === 0) {
        risk = 'medium';
        rlsEnabledWithoutPoliciesTables.push(name);
      }
      tables.push({
        table: name,
        rlsEnabled,
        rlsForced,
        policyCount: policies.length,
        risk,
        policies,
      });
    }

    return {
      projectRef: target.projectRef,
      schema,
      summary: {
        totalTables: tables.length,
        rlsEnabledCount: tables.filter((t) => t.rlsEnabled).length,
        rlsDisabledCount: rlsDisabledTables.length,
        rlsEnabledWithoutPoliciesCount: rlsEnabledWithoutPoliciesTables.length,
      },
      rlsDisabledTables,
      rlsEnabledWithoutPoliciesTables,
      tables,
    };
  },

  async inspect_migrations(args = {}, ctx = {}) {
    const target = await resolveTarget(args, ctx);
    const localMigrations = await scanLocalSupabaseMigrations(projectRootFrom(ctx));

    let remoteMigrations = [];
    let remoteAvailable = false;
    let remoteError = null;

    if (target.projectRef && target.hasAccessToken) {
      try {
        const rows = await managementRequest(
          target,
          'POST',
          `/v1/projects/${encodeURIComponent(target.projectRef)}/database/query`,
          {
            query:
              'SELECT version, name FROM supabase_migrations.schema_migrations ORDER BY version ASC LIMIT 500',
          },
        );
        remoteAvailable = true;
        remoteMigrations = (Array.isArray(rows) ? rows : []).map((r) => ({
          version: String(r.version || ''),
          name: r.name ? String(r.name) : '',
        }));
      } catch (err) {
        remoteError = sanitizeSupabaseMessage(err?.message || String(err));
      }
    } else {
      remoteError = '未配置 SUPABASE_ACCESS_TOKEN 或 projectRef，仅返回本地 supabase/migrations 扫描结果';
    }

    const remoteSet = new Set(remoteMigrations.map((m) => m.version));
    const localSet = new Set(localMigrations.map((m) => m.version));
    const pendingLocal = remoteAvailable
      ? localMigrations.filter((m) => !remoteSet.has(m.version))
      : [];
    const remoteOnly = remoteAvailable
      ? remoteMigrations.filter((m) => !localSet.has(m.version))
      : [];

    return {
      projectRef: target.projectRef || null,
      remoteAvailable,
      remoteError,
      summary: {
        localCount: localMigrations.length,
        appliedCount: remoteMigrations.length,
        pendingLocalCount: pendingLocal.length,
        remoteOnlyCount: remoteOnly.length,
        inSync: remoteAvailable && pendingLocal.length === 0 && remoteOnly.length === 0,
      },
      pendingLocal,
      remoteOnly,
      localMigrations,
      remoteMigrations,
    };
  },

  async diagnose_postgres_logs(args = {}, ctx = {}) {
    const target = await resolveTarget(args, ctx);
    if (!target.projectRef) {
      throw new Error('缺少 projectRef，请显式传入或在 supabase/config.toml 中配置');
    }
    const mode = String(args.mode || 'all').trim();
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
    const minMeanMs = Math.max(Number(args.minMeanMs ?? 50) || 0, 0);

    let slowQueries = [];
    let slowQueriesError = null;
    let logs = [];
    let logsError = null;

    const tasks = [];

    if (mode === 'all' || mode === 'slow_queries') {
      const slowSql =
        `SELECT query, calls, ROUND(mean_exec_time::numeric, 2) AS mean_exec_time_ms, ` +
        `ROUND(total_exec_time::numeric, 2) AS total_exec_time_ms, rows ` +
        `FROM pg_stat_statements WHERE mean_exec_time >= ${minMeanMs} ` +
        `ORDER BY total_exec_time DESC LIMIT ${limit}`;
      tasks.push(
        managementRequest(
          target,
          'POST',
          `/v1/projects/${encodeURIComponent(target.projectRef)}/database/query`,
          { query: slowSql },
        )
          .then((rows) => {
            slowQueries = (Array.isArray(rows) ? rows : []).slice(0, limit).map((r) => ({
              query: sanitizeSupabaseMessage(String(r.query || '')).slice(0, 600),
              calls: Number(r.calls || 0),
              meanExecTimeMs: Number(r.mean_exec_time_ms ?? r.mean_exec_time ?? 0),
              totalExecTimeMs: Number(r.total_exec_time_ms ?? r.total_exec_time ?? 0),
              rows: Number(r.rows || 0),
            }));
          })
          .catch((err) => {
            slowQueriesError = sanitizeSupabaseMessage(err?.message || String(err));
          }),
      );
    }

    if (mode === 'all' || mode === 'logs') {
      const lookbackMinutes = Math.min(Math.max(Number(args.lookbackMinutes) || 60, 5), 1440);
      const startIso = new Date(Date.now() - lookbackMinutes * 60 * 1000).toISOString();
      const logSql = `SELECT id, timestamp, event_message FROM postgres_logs ORDER BY timestamp DESC LIMIT ${limit}`;
      const queryStr = new URLSearchParams({
        iso_timestamp_start: startIso,
        sql: logSql,
      }).toString();
      tasks.push(
        managementRequest(
          target,
          'GET',
          `/v1/projects/${encodeURIComponent(target.projectRef)}/analytics/endpoints/logs.all?${queryStr}`,
        )
          .then((data) => {
            const list = Array.isArray(data?.result)
              ? data.result
              : Array.isArray(data)
                ? data
                : [];
            logs = list.slice(0, limit).map((item) => ({
              id: item.id || null,
              timestamp: item.timestamp || null,
              severity: item.metadata?.parsed?.[0]?.error_severity || item.severity || null,
              message: sanitizeSupabaseMessage(item.event_message || item.message || '').slice(0, 600),
            }));
          })
          .catch((err) => {
            logsError = sanitizeSupabaseMessage(err?.message || String(err));
          }),
      );
    }

    await Promise.all(tasks);

    return {
      projectRef: target.projectRef,
      mode,
      slowQueryCount: slowQueries.length,
      slowQueries,
      slowQueriesError,
      logCount: logs.length,
      logs,
      logsError,
    };
  },

  async list_branches(args = {}, ctx = {}) {
    const target = await resolveTarget(args, ctx);
    if (!target.projectRef) {
      throw new Error('缺少 projectRef，请显式传入或在 supabase/config.toml 中配置');
    }
    const data = await managementRequest(
      target,
      'GET',
      `/v1/projects/${encodeURIComponent(target.projectRef)}/branches`,
    );
    const list = Array.isArray(data) ? data : [];
    return {
      projectRef: target.projectRef,
      count: list.length,
      branches: list.map((b) => ({
        id: b.id,
        name: b.name,
        gitBranch: b.git_branch || null,
        branchProjectRef: b.project_ref || null,
        isDefault: Boolean(b.is_default),
        persistent: Boolean(b.persistent),
        status: b.status || null,
        createdAt: b.created_at || null,
        updatedAt: b.updated_at || null,
      })),
    };
  },
};

async function renderSupabasePanel(ctx = {}) {
  const state = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
  let target = { projectRef: '', hasAccessToken: false, hasServiceRoleKey: false, hasAnonKey: false };
  try {
    target = await resolveTarget({}, ctx);
  } catch {
    // 忽略无效本地提示配置
  }
  const localMigrations = await scanLocalSupabaseMigrations(projectRootFrom(ctx));
  const probe = state.lastProbe || null;
  const ready = Boolean(target.hasAccessToken || target.hasServiceRoleKey);

  const listNodes = [];
  if (probe) {
    if (probe.ok) {
      if (probe.rlsDisabledCount > 0) {
        listNodes.push({
          type: 'text',
          text: `安全提醒：发现 ${probe.rlsDisabledCount} 张公开表尚未开启 RLS（${(probe.rlsDisabledTables || []).slice(0, 4).join('、')}）`,
          size: 'xs',
          tone: 'warning',
        });
      }
      if (probe.pendingMigrationCount > 0) {
        listNodes.push({
          type: 'text',
          text: `迁移差异：本地有 ${probe.pendingMigrationCount} 个迁移尚未应用到远端库`,
          size: 'xs',
          tone: 'accent',
        });
      }
      for (const tbl of (probe.tables || []).slice(0, 6)) {
        const tblName = typeof tbl === 'string' ? tbl : tbl.name || tbl.table || '';
        listNodes.push({
          type: 'list_item',
          title: tblName,
          subtitle: 'Public Schema 数据表',
          meta: '只读自省',
          action: {
            type: 'insert_text',
            text: `请使用 supabase 插件对数据表 "${tblName}" 执行只读查询与 RLS 策略审计。`,
          },
        });
      }
      if ((probe.tables || []).length === 0) {
        listNodes.push({ type: 'empty', title: '未查询到公开表', subtitle: `存储桶数量：${probe.bucketCount || 0}` });
      }
    } else {
      listNodes.push({ type: 'text', text: `探测失败：${probe.error}`, size: 'sm', tone: 'danger' });
    }
  } else {
    listNodes.push({
      type: 'empty',
      title: ready ? '点击同步表结构、RLS 与迁移状态' : '尚未连接 Supabase 账号',
      subtitle: ready
        ? target.projectRef
          ? `项目引用：${target.projectRef}${localMigrations.length > 0 ? ` · 本地迁移 ${localMigrations.length} 个` : ''}`
          : '支持识别 supabase/config.toml、migrations 与环境变量'
        : '前往「插件详情页 → 账号授权与连接」一键通过 Supabase CLI 浏览器授权，或加密托管 Access Token（同时兼容 SUPABASE_ACCESS_TOKEN 环境变量）。',
    });
  }

  return {
    badgeText: probe?.ok
      ? probe.rlsDisabledCount > 0
        ? `${probe.rlsDisabledCount} 未启RLS`
        : `${probe.tableCount} 表`
      : ready
        ? '已就绪'
        : '待授权',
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
                { type: 'text', text: 'RLS 审计 · 迁移 · 慢查询 · Branching', size: 'xs', tone: 'muted' },
              ],
            },
            {
              type: 'badge',
              text: probe?.ok && probe.rlsDisabledCount > 0
                ? `${probe.rlsDisabledCount} 表缺 RLS`
                : ready
                  ? '凭据就绪'
                  : '待授权连接',
              tone: probe?.ok && probe.rlsDisabledCount > 0 ? 'warning' : ready ? 'success' : 'warning',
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
              label: '项目标识',
              value: target.projectRef || '未绑定',
              meta: localMigrations.length > 0
                ? `本地迁移 ${localMigrations.length} 个`
                : target.hasServiceRoleKey
                  ? 'Service Role 就绪'
                  : 'Management API',
            },
            {
              type: 'stat',
              label: '数据表 / 待迁移',
              value: probe?.ok ? `${probe.tableCount} / ${probe.pendingMigrationCount ?? 0}` : '—',
              meta: probe?.updatedAt || '点击同步',
            },
          ],
        },
        {
          type: 'button',
          label: '同步表结构、RLS 与迁移概览',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        ...listNodes,
        { type: 'divider' },
        {
          type: 'card',
          title: '全栈调试快捷指令',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '审计公开表 RLS 安全策略',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请使用 supabase 插件调用 audit_rls_policies 全面审计 public schema 下未开启 RLS 或缺少策略的表，并给出修复 SQL 建议。',
              },
            },
            {
              type: 'button',
              label: '检查迁移差异与 Postgres 慢查询',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请使用 supabase 插件调用 inspect_migrations 与 diagnose_postgres_logs 排查未应用迁移与高耗时慢查询。',
              },
            },
            {
              type: 'button',
              label: '查看数据库分支与 Edge Functions',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请使用 supabase 插件列出当前项目的数据库分支（list_branches）、Edge Functions 与 Storage 存储桶配置。',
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
      return renderSupabasePanel(ctx);
    },
    async action(handler, _payload = {}, ctx = {}) {
      const nextState = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler === 'probe') {
        try {
          const [tablesRes, bRes, rlsRes, migRes] = await Promise.all([
            tools.list_tables({}, ctx),
            tools.list_storage_buckets({}, ctx).catch(() => ({ count: 0, buckets: [] })),
            tools.audit_rls_policies({}, ctx).catch(() => null),
            tools.inspect_migrations({}, ctx).catch(() => null),
          ]);
          const tables = tablesRes.tables || [];
          const bucketCount = bRes.count || (bRes.buckets || []).length;
          const rlsDisabledTables = rlsRes?.rlsDisabledTables || [];
          const pendingMigrationCount = migRes?.summary?.pendingLocalCount ?? 0;
          nextState.lastProbe = {
            ok: true,
            tableCount: tables.length,
            tables,
            bucketCount,
            rlsDisabledCount: rlsDisabledTables.length,
            rlsDisabledTables,
            pendingMigrationCount,
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = await renderSupabasePanel({ ...ctx, state: nextState });
          return {
            ...rendered,
            toast: `已同步 ${tables.length} 张数据表（未启 RLS ${rlsDisabledTables.length} 张，待迁移 ${pendingMigrationCount} 个）`,
          };
        } catch (err) {
          nextState.lastProbe = {
            ok: false,
            error: sanitizeSupabaseMessage(err?.message || String(err)),
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = await renderSupabasePanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `同步失败：${nextState.lastProbe.error}` };
        }
      }
      return renderSupabasePanel({ ...ctx, state: nextState });
    },
  },
};
