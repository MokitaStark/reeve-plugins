import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

let pluginContext = null;

const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_NETLIFY_API_BASE_URL = 'https://api.netlify.com/api/v1';

function projectRootFrom(ctx) {
  return ctx?.project?.rootPath || pluginContext?.project?.rootPath || '';
}

function resolveNetlifyToken() {
  return String(process.env.NETLIFY_AUTH_TOKEN || process.env.NETLIFY_TOKEN || '').trim();
}

/** 对日志、错误与响应文本中的凭据、Bearer 令牌与常见密钥进行脱敏。 */
export function redactSecretText(text) {
  let out = String(text || '');
  const runtimeSecrets = [process.env.NETLIFY_AUTH_TOKEN, process.env.NETLIFY_TOKEN]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of runtimeSecrets) {
    out = out.split(sec).join('***');
  }
  return out
    .replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]+/gi, '$1***')
    .replace(/\bnfp_[A-Za-z0-9._-]{4,}\b/g, 'nfp_***')
    .replace(/((?:auth[_-]?token|access[_-]?token|token|api[_-]?key|secret|password)\s*[=:]\s*)[^\s'",;]+/gi, '$1***');
}

function resolveSafeWorkspaceReadFile(rootPath, ...relSegments) {
  if (!rootPath) return null;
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
      const targetSt = lstatSync(realTarget);
      if (!targetSt.isFile()) return null;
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

function stripTomlInlineComment(rawValue) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < rawValue.length; i += 1) {
    const ch = rawValue[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '#') {
      return rawValue.slice(0, i).trim();
    }
  }
  return rawValue.trim();
}

function parseTomlStringValue(rawValue) {
  const cleaned = stripTomlInlineComment(rawValue);
  if (!cleaned) return '';
  if (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) {
    try {
      return JSON.parse(cleaned);
    } catch {
      return cleaned.slice(1, -1);
    }
  }
  if (cleaned.startsWith("'") && cleaned.endsWith("'") && cleaned.length >= 2) {
    return cleaned.slice(1, -1);
  }
  return cleaned;
}

/** 轻量解析 netlify.toml 中 [build] 段的 command / publish / functions 配置。 */
export function parseNetlifyToml(rawText) {
  const build = {
    command: '',
    publish: '',
    functions: '',
  };
  const lines = String(rawText || '').split(/\r?\n/);
  let currentSection = '';

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const sectionMatch = line.match(/^\[{1,2}\s*([^\]#]+?)\s*\]{1,2}\s*(?:#.*)?$/);
    if (sectionMatch) {
      currentSection = sectionMatch[1].trim().toLowerCase();
      continue;
    }

    if (currentSection !== 'build') continue;

    const kvMatch = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
    if (!kvMatch) continue;
    const key = kvMatch[1].trim().toLowerCase();
    const val = parseTomlStringValue(kvMatch[2]);
    if (key === 'command') {
      build.command = val;
    } else if (key === 'publish') {
      build.publish = val;
    } else if (key === 'functions') {
      build.functions = val;
    }
  }

  return build;
}

/** 读取项目工作区下的 netlify.toml 与 .netlify/state.json（拦截越界与悬空符号链接）。 */
export async function readLocalNetlifyConfig(rootPath) {
  if (!rootPath) return null;

  let siteId = '';
  let stateFileFound = false;
  const statePath = resolveSafeWorkspaceReadFile(rootPath, '.netlify', 'state.json');
  if (statePath) {
    try {
      const rawState = await readFile(statePath, 'utf8');
      const parsed = JSON.parse(rawState);
      if (parsed && typeof parsed === 'object') {
        siteId = String(parsed.siteId || '').trim();
        stateFileFound = true;
      }
    } catch {
      // 忽略损坏的 state.json
    }
  }

  let tomlFound = false;
  let build = {
    command: '',
    publish: '',
    functions: '',
  };
  const tomlPath = resolveSafeWorkspaceReadFile(rootPath, 'netlify.toml');
  if (tomlPath) {
    try {
      const rawToml = await readFile(tomlPath, 'utf8');
      build = parseNetlifyToml(rawToml);
      tomlFound = true;
    } catch {
      // 忽略无法读取的 netlify.toml
    }
  }

  if (!stateFileFound && !tomlFound) {
    return null;
  }

  return {
    siteId,
    stateFileFound,
    tomlFound,
    build,
  };
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost');
}

function isBlockedMetadataOrLinkLocalHost(hostname) {
  const h = String(hostname || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .split('%')[0]
    .replace(/\.+$/, '');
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

function assertSafeHttpBaseUrl(rawUrl, label = 'NETLIFY_API_BASE_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'NETLIFY_API_BASE_URL') {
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

function resolveApiBaseUrl() {
  return assertSafeHttpBaseUrl(
    process.env.NETLIFY_API_BASE_URL || DEFAULT_NETLIFY_API_BASE_URL,
    'NETLIFY_API_BASE_URL',
  );
}

async function resolveSiteScope(args = {}, ctx = {}) {
  const local = await readLocalNetlifyConfig(projectRootFrom(ctx));
  const siteId = String(
    args.siteId || local?.siteId || process.env.NETLIFY_SITE_ID || '',
  ).trim();
  return {
    siteId,
    local,
    localConfigFound: Boolean(local?.siteId),
  };
}

async function netlifyRequest(method, apiPath, options = {}) {
  const token = resolveNetlifyToken();
  if (!token) {
    throw new Error('缺少 Netlify 访问令牌，请配置环境变量 NETLIFY_AUTH_TOKEN（或 NETLIFY_TOKEN）');
  }

  const baseUrl = resolveApiBaseUrl();
  const url = buildSafeHttpUrl(baseUrl, apiPath, 'NETLIFY_API_BASE_URL');
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }
  }

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: options.allowPlainText ? 'application/json, text/plain;q=0.9' : 'application/json',
    'User-Agent': 'Reeve-Netlify-Plugin/1.0',
  };
  let body;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }

  let res;
  try {
    res = await fetch(url.toString(), {
      method,
      headers,
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new Error(`Netlify 网络请求失败：${redactSecretText(err?.message || err)}`);
  }

  const text = await readBoundedText(res);
  if (res.status === 204 || !text || !text.trim()) {
    if (!res.ok) {
      throw new Error(`Netlify API 错误 (${res.status})：${redactSecretText(res.statusText || '请求失败')}`);
    }
    return null;
  }

  const contentType = String(res.headers.get('content-type') || '').toLowerCase();
  let parsed = null;
  if (options.allowPlainText && contentType.includes('text/plain')) {
    if (!res.ok) {
      throw new Error(`Netlify API 错误 (${res.status})：${redactSecretText(text.slice(0, 240))}`);
    }
    return text;
  }

  try {
    parsed = JSON.parse(text);
  } catch {
    if (res.ok) {
      throw new Error(`Netlify API 返回了非 JSON 响应 (HTTP ${res.status})`);
    }
    parsed = null;
  }

  if (!res.ok) {
    const errMsg =
      (parsed && typeof parsed === 'object' && (parsed.message || parsed.error_description || parsed.error)) ||
      res.statusText ||
      '请求失败';
    throw new Error(`Netlify API 错误 (${res.status})：${redactSecretText(errMsg)}`);
  }

  return parsed;
}

function normalizeLogPayload(rawLog) {
  if (rawLog === null || rawLog === undefined) return '';
  if (typeof rawLog === 'string') return rawLog;
  if (Array.isArray(rawLog)) {
    return rawLog
      .map((entry) => {
        if (typeof entry === 'string') return entry;
        if (entry && typeof entry === 'object') {
          const ts = entry.ts || entry.timestamp ? `[${entry.ts || entry.timestamp}] ` : '';
          const msg = entry.message ?? entry.text ?? entry.line ?? '';
          return `${ts}${String(msg)}`;
        }
        return String(entry);
      })
      .join('\n');
  }
  if (typeof rawLog === 'object') {
    if (typeof rawLog.log === 'string') return rawLog.log;
    if (Array.isArray(rawLog.lines)) return normalizeLogPayload(rawLog.lines);
    if (Array.isArray(rawLog.messages)) return normalizeLogPayload(rawLog.messages);
    return JSON.stringify(rawLog);
  }
  return String(rawLog);
}

function truncateTextBounded(text, maxChars) {
  const safe = String(text || '');
  if (safe.length <= maxChars) {
    return { excerpt: safe, truncated: false, totalChars: safe.length };
  }
  const notice = `\n... [已截断 ${safe.length - maxChars} 字符] ...\n`;
  if (maxChars <= notice.length + 20) {
    return {
      excerpt: safe.slice(safe.length - maxChars),
      truncated: true,
      totalChars: safe.length,
    };
  }
  const budget = maxChars - notice.length;
  const headLen = Math.floor(budget * 0.25);
  const tailLen = budget - headLen;
  return {
    excerpt: `${safe.slice(0, headLen)}${notice}${safe.slice(safe.length - tailLen)}`,
    truncated: true,
    totalChars: safe.length,
  };
}

function extractEnvContexts(item) {
  const ctxSet = new Set();
  if (Array.isArray(item?.values)) {
    for (const v of item.values) {
      if (v && typeof v === 'object' && v.context) {
        ctxSet.add(String(v.context));
      }
    }
  }
  if (Array.isArray(item?.contexts)) {
    for (const c of item.contexts) {
      if (c) ctxSet.add(String(c));
    }
  } else if (typeof item?.context === 'string' && item.context.trim()) {
    ctxSet.add(item.context.trim());
  }
  return Array.from(ctxSet);
}

async function resolveAccountIdForEnv(args = {}, siteId = '') {
  const explicit = String(
    args.accountId || process.env.NETLIFY_ACCOUNT_ID || process.env.NETLIFY_ACCOUNT_SLUG || '',
  ).trim();
  if (explicit) return explicit;

  if (siteId) {
    const site = await netlifyRequest('GET', `/sites/${encodeURIComponent(siteId)}`);
    const fromSite = String(site?.account_id || site?.account_slug || '').trim();
    if (fromSite) return fromSite;
  }

  const accounts = await netlifyRequest('GET', '/accounts');
  const list = Array.isArray(accounts) ? accounts : [];
  const first = String(list[0]?.id || list[0]?.slug || '').trim();
  if (!first) {
    throw new Error('未能自动解析 Netlify 账号 ID，请显式传入 accountId 或配置 NETLIFY_ACCOUNT_ID');
  }
  return first;
}

export async function activate(context) {
  pluginContext = context || null;
}

export async function deactivate() {
  pluginContext = null;
}

export const tools = {
  async list_sites(args = {}) {
    const perPage = Math.min(Math.max(Number(args.perPage) || 20, 1), 100);
    const page = args.page ? Math.max(Number(args.page), 1) : undefined;
    const data = await netlifyRequest('GET', '/sites', {
      query: {
        name: args.name,
        filter: args.filter,
        page,
        per_page: perPage,
      },
    });
    const sites = Array.isArray(data) ? data : [];
    return {
      count: sites.length,
      sites: sites.map((s) => ({
        id: s.id || s.site_id || null,
        name: s.name || null,
        url: s.ssl_url || s.url || null,
        customDomain: s.custom_domain || null,
        adminUrl: s.admin_url || null,
        productionBranch: s.build_settings?.repo_branch || s.published_deploy?.branch || null,
        repoUrl: s.build_settings?.repo_url || null,
        accountSlug: s.account_slug || null,
        publishedDeployState: s.published_deploy?.state || null,
        updatedAt: s.updated_at || null,
      })),
    };
  },

  async list_deploys(args = {}, ctx = {}) {
    const scope = await resolveSiteScope(args, ctx);
    if (!scope.siteId) {
      throw new Error('未指定 siteId，且未在本地 .netlify/state.json 或环境变量 NETLIFY_SITE_ID 中找到站点 ID');
    }
    const perPage = Math.min(Math.max(Number(args.perPage) || 15, 1), 100);
    const page = args.page ? Math.max(Number(args.page), 1) : undefined;
    const data = await netlifyRequest(
      'GET',
      `/sites/${encodeURIComponent(scope.siteId)}/deploys`,
      {
        query: {
          branch: args.branch,
          state: args.state,
          production: args.production !== undefined ? String(Boolean(args.production)) : undefined,
          page,
          per_page: perPage,
        },
      },
    );
    const deploys = Array.isArray(data) ? data : [];
    return {
      siteId: scope.siteId,
      localConfigFound: scope.localConfigFound,
      count: deploys.length,
      deploys: deploys.map((d) => ({
        id: d.id,
        siteId: d.site_id || scope.siteId,
        name: d.name || null,
        state: d.state || null,
        context: d.context || null,
        branch: d.branch || null,
        commitRef: d.commit_ref || null,
        commitMessage: d.title ? redactSecretText(d.title) : null,
        url: d.deploy_ssl_url || d.ssl_url || d.url || null,
        errorMessage: d.error_message ? redactSecretText(d.error_message) : null,
        createdAt: d.created_at || null,
        publishedAt: d.published_at || null,
        deployTime: typeof d.deploy_time === 'number' ? d.deploy_time : null,
      })),
    };
  },

  async get_deploy_log(args = {}) {
    const deployId = String(args.deployId || '').trim();
    if (!deployId) {
      throw new Error('deployId 不能为空');
    }
    const maxChars = Math.min(Math.max(Number(args.maxChars) || 8000, 200), 30000);
    const deploy = await netlifyRequest('GET', `/deploys/${encodeURIComponent(deployId)}`);

    let logAvailable = false;
    let rawLogText = '';
    try {
      const logRes = await netlifyRequest('GET', `/deploys/${encodeURIComponent(deployId)}/log`, {
        allowPlainText: true,
      });
      if (logRes !== null) {
        rawLogText = normalizeLogPayload(logRes);
        logAvailable = rawLogText.length > 0;
      }
    } catch (err) {
      const msg = String(err?.message || '');
      if (msg.includes('(404)')) {
        logAvailable = false;
      } else {
        throw err;
      }
    }

    const sanitizedLog = redactSecretText(rawLogText);
    const bounded = truncateTextBounded(sanitizedLog, maxChars);

    const summaryMessages = Array.isArray(deploy?.summary?.messages)
      ? deploy.summary.messages.map((m) => ({
          type: m.type || 'info',
          title: m.title ? redactSecretText(m.title) : null,
          description: m.description ? redactSecretText(m.description) : null,
        }))
      : [];

    return {
      id: deploy?.id || deployId,
      siteId: deploy?.site_id || null,
      name: deploy?.name || null,
      state: deploy?.state || null,
      context: deploy?.context || null,
      branch: deploy?.branch || null,
      commitRef: deploy?.commit_ref || null,
      url: deploy?.deploy_ssl_url || deploy?.ssl_url || deploy?.url || null,
      errorMessage: deploy?.error_message ? redactSecretText(deploy.error_message) : null,
      summaryMessages,
      logAvailable,
      truncated: bounded.truncated,
      totalLogChars: bounded.totalChars,
      logExcerpt: bounded.excerpt,
      createdAt: deploy?.created_at || null,
      updatedAt: deploy?.updated_at || null,
    };
  },

  async list_env_vars(args = {}, ctx = {}) {
    const scope = await resolveSiteScope(args, ctx);
    const accountId = await resolveAccountIdForEnv(args, scope.siteId);
    const data = await netlifyRequest(
      'GET',
      `/accounts/${encodeURIComponent(accountId)}/env`,
      {
        query: {
          site_id: scope.siteId || undefined,
          context_name: args.contextName,
          scope: args.scope,
        },
      },
    );
    const items = Array.isArray(data) ? data : [];
    return {
      accountId,
      siteId: scope.siteId || null,
      count: items.length,
      envVars: items.map((item) => ({
        key: item.key,
        scopes: Array.isArray(item.scopes)
          ? item.scopes.map(String)
          : item.scope
            ? [String(item.scope)]
            : [],
        contexts: extractEnvContexts(item),
        isSecret: Boolean(item.is_secret),
        updatedAt: item.updated_at || null,
        redacted: true,
      })),
    };
  },

  async trigger_build(args = {}, ctx = {}) {
    const scope = await resolveSiteScope(args, ctx);
    if (!scope.siteId) {
      throw new Error('未指定 siteId，且未在本地 .netlify/state.json 或环境变量 NETLIFY_SITE_ID 中找到站点 ID');
    }
    const clearCache = Boolean(args.clearCache);
    const payload = args.clearCache !== undefined ? { clear_cache: clearCache } : {};
    const res = await netlifyRequest(
      'POST',
      `/sites/${encodeURIComponent(scope.siteId)}/builds`,
      { body: payload },
    );
    return {
      ok: true,
      siteId: scope.siteId,
      buildId: res?.id || null,
      deployId: res?.deploy_id || null,
      sha: res?.sha || null,
      done: Boolean(res?.done),
      error: res?.error ? redactSecretText(res.error) : null,
      clearCache,
      createdAt: res?.created_at || null,
    };
  },

  async restore_deploy(args = {}, ctx = {}) {
    const deployId = String(args.deployId || '').trim();
    if (!deployId) {
      throw new Error('deployId 不能为空');
    }
    const scope = await resolveSiteScope(args, ctx);
    if (!scope.siteId) {
      throw new Error('未指定 siteId，且未在本地 .netlify/state.json 或环境变量 NETLIFY_SITE_ID 中找到站点 ID');
    }
    const res = await netlifyRequest(
      'POST',
      `/sites/${encodeURIComponent(scope.siteId)}/deploys/${encodeURIComponent(deployId)}/restore`,
    );
    return {
      ok: true,
      siteId: scope.siteId,
      deployId,
      restoredDeployId: res?.id || deployId,
      state: res?.state || 'ready',
      url: res?.ssl_url || res?.url || null,
      publishedAt: res?.published_at || null,
    };
  },
};

function deployStateTone(state) {
  const lower = String(state || '').toLowerCase();
  if (lower === 'ready') return 'success';
  if (lower === 'error' || lower === 'rejected') return 'danger';
  if (
    lower === 'building' ||
    lower === 'enqueued' ||
    lower === 'new' ||
    lower === 'processing' ||
    lower === 'preparing' ||
    lower === 'uploading' ||
    lower === 'retrying'
  ) {
    return 'warning';
  }
  return 'neutral';
}

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? ctx.state : {};
      const local = await readLocalNetlifyConfig(projectRootFrom(ctx));
      const envSiteId = String(process.env.NETLIFY_SITE_ID || '').trim();
      const effectiveSiteId = local?.siteId || envSiteId;
      const hasToken = Boolean(resolveNetlifyToken());
      const lastProbe = state.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

      let badgeText = '待配令牌';
      let badgeTone = 'warning';
      if (lastProbe?.ok) {
        if (lastProbe.errorCount > 0) {
          badgeText = `${lastProbe.errorCount} 异常`;
          badgeTone = 'danger';
        } else if (lastProbe.mode === 'deploys') {
          badgeText = '运行正常';
          badgeTone = 'success';
        } else {
          badgeText = `${lastProbe.count ?? 0} 站点`;
          badgeTone = 'success';
        }
      } else if (lastProbe?.error) {
        badgeText = '同步异常';
        badgeTone = 'danger';
      } else if (hasToken && (effectiveSiteId || local?.tomlFound)) {
        badgeText = effectiveSiteId ? '已绑定' : '已识别配置';
        badgeTone = 'accent';
      } else if (hasToken) {
        badgeText = '已配令牌';
        badgeTone = 'neutral';
      }

      const localValue = effectiveSiteId || (local?.tomlFound ? 'netlify.toml' : '未绑定站点');
      const buildParts = [];
      if (local?.build?.command) buildParts.push(`构建: ${local.build.command}`);
      if (local?.build?.publish) buildParts.push(`产物: ${local.build.publish}`);
      if (local?.build?.functions) buildParts.push(`函数: ${local.build.functions}`);
      const localMeta =
        buildParts.length > 0
          ? buildParts.join(' · ')
          : local?.stateFileFound
            ? '已读取 .netlify/state.json'
            : envSiteId
              ? '来自环境变量 NETLIFY_SITE_ID'
              : '未检测到 netlify.toml / .netlify/state.json';

      const deploys = Array.isArray(lastProbe?.deploys) ? lastProbe.deploys.slice(0, 6) : [];
      const sites = Array.isArray(lastProbe?.sites) ? lastProbe.sites.slice(0, 6) : [];

      let listChildren;
      if (lastProbe?.error) {
        listChildren = [
          {
            type: 'text',
            text: `Netlify 同步失败：${redactSecretText(lastProbe.error)}`,
            size: 'sm',
            tone: 'danger',
          },
          {
            type: 'text',
            text: '请确认 NETLIFY_AUTH_TOKEN（或 NETLIFY_TOKEN）有效，并核对本地站点绑定配置。',
            size: 'xs',
            tone: 'muted',
          },
        ];
      } else if (lastProbe?.ok) {
        if (deploys.length > 0) {
          listChildren = deploys.map((d) => ({
            type: 'list_item',
            title: `${d.name || d.id} · ${d.context || 'deploy'}`,
            subtitle: `${d.branch || '手动触发'}${d.commitRef ? ` (${String(d.commitRef).slice(0, 7)})` : ''}`,
            meta: String(d.state || 'unknown'),
            tone: deployStateTone(d.state),
            action: {
              type: 'insert_text',
              text: `请调用 netlify 插件读取部署 ${d.id} 的脱敏日志与错误摘要，分析是否存在构建异常。`,
            },
          }));
        } else if (sites.length > 0) {
          listChildren = sites.map((s) => ({
            type: 'list_item',
            title: s.name || s.id,
            subtitle: s.customDomain || s.url || `站点 ID：${s.id}`,
            meta: s.productionBranch || 'site',
            tone: s.publishedDeployState === 'error' ? 'danger' : 'accent',
            action: {
              type: 'insert_text',
              text: `请调用 netlify 插件查看站点 ${s.id} 的最近部署记录与环境变量键名（保持脱敏）。`,
            },
          }));
        } else {
          listChildren = [
            {
              type: 'empty',
              title: '暂无云端记录',
              subtitle: '当前站点或账号尚未产生可展示的部署或站点条目。',
            },
          ];
        }
      } else if (!hasToken) {
        listChildren = [
          {
            type: 'empty',
            title: '尚未配置 NETLIFY_AUTH_TOKEN',
            subtitle: '请在环境变量中设置 NETLIFY_AUTH_TOKEN（或 NETLIFY_TOKEN）后点击上方按钮拉取概览。',
          },
        ];
      } else {
        listChildren = [
          {
            type: 'empty',
            title: '尚未同步 Netlify 概览',
            subtitle: effectiveSiteId
              ? '已识别本地站点与访问令牌，点击上方按钮同步最近部署状态。'
              : '已识别访问令牌，点击上方按钮拉取当前账号下的站点列表。',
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
                { type: 'text', text: '站点构建 · 日志排查与安全回滚', size: 'xs', tone: 'muted' },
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
                  label: '本地站点',
                  value: localValue,
                  meta: localMeta,
                  tone: effectiveSiteId || local?.tomlFound ? 'accent' : 'neutral',
                },
                {
                  type: 'stat',
                  label: '云端同步',
                  value: lastProbe?.ok
                    ? lastProbe.mode === 'deploys'
                      ? `${lastProbe.count ?? 0} 部署`
                      : `${lastProbe.count ?? 0} 站点`
                    : hasToken
                      ? '待拉取'
                      : '缺令牌',
                  meta: lastProbe?.ok
                    ? lastProbe.mode === 'deploys'
                      ? `异常 ${lastProbe.errorCount ?? 0} 条`
                      : '账号站点列表已就绪'
                    : hasToken
                      ? '访问令牌已配置'
                      : '需配置 NETLIFY_AUTH_TOKEN',
                  tone: lastProbe?.errorCount > 0 ? 'danger' : hasToken ? 'success' : 'warning',
                },
              ],
            },
            {
              type: 'button',
              label: '拉取站点与部署概览',
              variant: 'primary',
              action: { type: 'dispatch', handler: 'probe' },
            },
            {
              type: 'card',
              title: lastProbe?.mode === 'sites' ? '账号站点列表' : '最近部署记录',
              subtitle: '点击条目可一键填入日志排障或巡检指令',
              gap: 6,
              children: listChildren,
            },
            {
              type: 'card',
              title: '快捷排障指令',
              gap: 6,
              children: [
                {
                  type: 'button',
                  label: '诊断最新失败构建',
                  variant: 'default',
                  action: {
                    type: 'insert_text',
                    text: '请调用 netlify 插件查看最近状态为 error 的部署，并拉取脱敏构建日志定位报错原因。',
                  },
                },
                {
                  type: 'button',
                  label: '核对环境变量键名（脱敏）',
                  variant: 'quiet',
                  action: {
                    type: 'insert_text',
                    text: '请调用 netlify 插件只读列出当前站点/账号的环境变量键名、Scope 与 Context（保持脱敏），核对构建依赖配置。',
                  },
                },
                {
                  type: 'button',
                  label: '列出全部 Netlify 站点',
                  variant: 'quiet',
                  action: {
                    type: 'insert_text',
                    text: '请调用 netlify 插件列出当前账号下的所有站点、生产域名与绑定分支。',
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
        const scope = await resolveSiteScope({ siteId: payload?.siteId }, ctx);
        if (scope.siteId) {
          const depsRes = await tools.list_deploys({ siteId: scope.siteId, perPage: 6 }, ctx);
          const list = Array.isArray(depsRes?.deploys) ? depsRes.deploys.slice(0, 6) : [];
          const errorCount = list.filter((d) => String(d.state || '').toLowerCase() === 'error').length;
          nextState = {
            ...prevState,
            lastProbe: {
              ok: true,
              mode: 'deploys',
              siteId: scope.siteId,
              count: depsRes.count ?? list.length,
              errorCount,
              deploys: list,
              checkedAt: new Date().toISOString(),
            },
          };
          toast =
            errorCount > 0
              ? `已同步 ${list.length} 条 Netlify 部署，发现 ${errorCount} 条失败构建`
              : `已同步 ${list.length} 条最新 Netlify 部署`;
        } else {
          const sitesRes = await tools.list_sites({ perPage: 6 }, ctx);
          const siteList = Array.isArray(sitesRes?.sites) ? sitesRes.sites.slice(0, 6) : [];
          nextState = {
            ...prevState,
            lastProbe: {
              ok: true,
              mode: 'sites',
              count: sitesRes.count ?? siteList.length,
              errorCount: 0,
              sites: siteList,
              checkedAt: new Date().toISOString(),
            },
          };
          toast = `已同步 ${siteList.length} 个 Netlify 站点`;
        }
      } catch (err) {
        const safeError = redactSecretText(err?.message || String(err));
        nextState = {
          ...prevState,
          lastProbe: {
            ok: false,
            error: safeError,
            checkedAt: new Date().toISOString(),
          },
        };
        toast = `Netlify 同步失败：${safeError}`;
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
