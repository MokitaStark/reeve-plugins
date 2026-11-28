import { readFile } from 'node:fs/promises';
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

/** 从项目根目录读取 supabase/config.toml 与 .env 中的 projectRef 线索（不采信外部 SUPABASE_URL）。 */
export async function readLocalSupabaseHints(rootPath) {
  const hints = { projectRef: '', supabaseUrl: '', sources: [] };
  if (!rootPath) return hints;
  const base = path.resolve(rootPath);

  try {
    const toml = await readFile(path.join(base, 'supabase', 'config.toml'), 'utf8');
    const m = toml.match(/^\s*project_id\s*=\s*["']([^"']+)["']/m);
    if (m?.[1] && PROJECT_REF_RE.test(m[1].trim())) {
      hints.projectRef = m[1].trim();
      hints.sources.push('supabase/config.toml');
    }
  } catch {
    // 无本地 supabase/config.toml 时忽略
  }

  for (const envFile of ['.env.local', '.env']) {
    try {
      const content = await readFile(path.join(base, envFile), 'utf8');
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
};

async function renderSupabasePanel(ctx = {}) {
  const state = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
  let info = { projectRef: null, hasAccessToken: false, hasServiceRoleKey: false };
  try {
    info = await tools.project_info({}, ctx);
  } catch {
    // 忽略本地提示文件缺失
  }
  const probe = state.lastProbe || null;
  const ready = Boolean(info.hasAccessToken || info.hasServiceRoleKey);

  const listNodes = [];
  if (probe) {
    if (probe.ok) {
      for (const tbl of (probe.tables || []).slice(0, 6)) {
        const tblName = typeof tbl === 'string' ? tbl : tbl.name || tbl.table || '';
        listNodes.push({
          type: 'list_item',
          title: tblName,
          subtitle: 'Public Schema 数据表',
          meta: '只读自省',
          action: {
            type: 'insert_text',
            text: `请使用 supabase 插件对数据表 "${tblName}" 执行只读查询与字段结构检查。`,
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
      title: ready ? '点击同步表结构与存储概览' : '待配置 Supabase 凭据',
      subtitle: info.projectRef ? `项目引用：${info.projectRef}` : '支持识别 supabase/config.toml 与环境变量',
    });
  }

  return {
    badgeText: probe?.ok ? `${probe.tableCount} 表` : ready ? '已就绪' : '待配置',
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
                { type: 'text', text: 'PostgREST · Storage · Edge Functions', size: 'xs', tone: 'muted' },
              ],
            },
            {
              type: 'badge',
              text: ready ? '凭据就绪' : '缺少环境变量',
              tone: ready ? 'success' : 'warning',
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
              value: info.projectRef || '未绑定',
              meta: info.hasServiceRoleKey ? 'Service Role 就绪' : 'Management API',
            },
            {
              type: 'stat',
              label: '公开数据表',
              value: probe?.ok ? `${probe.tableCount}` : '—',
              meta: probe?.updatedAt || '点击同步',
            },
          ],
        },
        {
          type: 'button',
          label: '同步数据表与存储桶概览',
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
              label: '自省表结构与 RLS 策略建议',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请使用 supabase 插件列出当前项目数据表并通过只读 SQL 检查关键表字段与索引设计。',
              },
            },
            {
              type: 'button',
              label: '排查 Edge Functions 与存储桶',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请使用 supabase 插件检查当前已部署的 Edge Functions 与 Storage 存储桶配置。',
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
          const tablesRes = await tools.list_tables({}, ctx);
          let bucketCount = 0;
          try {
            const bRes = await tools.list_storage_buckets({}, ctx);
            bucketCount = bRes.count || (bRes.buckets || []).length;
          } catch {
            // 可选探测，忽略无 Storage 权限场景
          }
          const tables = tablesRes.tables || [];
          nextState.lastProbe = {
            ok: true,
            tableCount: tables.length,
            tables,
            bucketCount,
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = await renderSupabasePanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `已同步 ${tables.length} 张数据表` };
        } catch (err) {
          nextState.lastProbe = {
            ok: false,
            error: err?.message || String(err),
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
