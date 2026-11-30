import dns from 'node:dns/promises';
import { lstat, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';

const DEFAULT_MAX_BYTES = 65_536;
const SENSITIVE_HEADER_RE = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)$/i;
const SENSITIVE_JSON_KEY_RE =
  /(?:^|[_-])(?:password|passwd|secret|token|api[_-]?key|private[_-]?key|access[_-]?key|credential|authorization|cookie|set-cookie|x-api-key|x-auth-token)(?:$|[_-])|(?:apiKey|accessKey|privateKey|secretKey|authToken|accessToken|refreshToken)$/i;
const SECRET_VALUE_RE = /\b(Bearer\s+|Basic\s+)([A-Za-z0-9._~+/=-]{6,})/gi;
const ENV_PLACEHOLDER_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const ENV_PLACEHOLDER_TEST_RE = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/;
const PURE_PLACEHOLDER_HEADER_RE = /^(?:(?:Bearer|Basic)\s+)?\$\{[A-Za-z_][A-Za-z0-9_]*\}$/i;
const MAX_REDIRECTS = 5;

let pluginContext = null;
const sessionProfiles = new Map();

function projectRootFrom(ctx) {
  return ctx?.project?.rootPath || pluginContext?.project?.rootPath || '';
}

function redactHeaderMap(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const val = String(v ?? '').trim();
    if (SENSITIVE_HEADER_RE.test(k)) {
      out[k] = PURE_PLACEHOLDER_HEADER_RE.test(val) ? val : '***';
    } else {
      out[k] = String(v ?? '').replace(SECRET_VALUE_RE, '$1***');
    }
  }
  return out;
}

function redactJsonValue(val, depth = 0) {
  if (depth > 16 || val === null || val === undefined) return val;
  if (typeof val === 'string') return val.replace(SECRET_VALUE_RE, '$1***');
  if (typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map((item) => redactJsonValue(item, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    if (SENSITIVE_JSON_KEY_RE.test(k) && v !== null && v !== undefined && v !== '') {
      out[k] = typeof v === 'string' && PURE_PLACEHOLDER_HEADER_RE.test(v.trim()) ? v : '***';
    } else {
      out[k] = redactJsonValue(v, depth + 1);
    }
  }
  return out;
}

function expandEnvPlaceholders(value, env = process.env) {
  return String(value ?? '').replace(ENV_PLACEHOLDER_RE, (_, varName) => {
    if (env[varName] === undefined) {
      throw new Error(`环境变量 ${varName} 未设置`);
    }
    return env[varName];
  });
}

function assertSafeHeaderPersist(headers) {
  for (const [k, v] of Object.entries(headers || {})) {
    const val = String(v ?? '').trim();
    if (SENSITIVE_HEADER_RE.test(k) && val && !PURE_PLACEHOLDER_HEADER_RE.test(val)) {
      throw new Error(`请求头 ${k} 包含疑似明文凭据，持久化请改用纯 \${ENV_VAR} 占位符`);
    }
  }
}

function isSubPath(baseReal, targetReal) {
  const rel = path.relative(baseReal, targetReal);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

async function resolveSafeHttpConfigPath(projectRoot, { createDir = false } = {}) {
  const rootReal = await realpath(path.resolve(projectRoot));
  const reeveDir = path.join(rootReal, '.reeve');
  try {
    const dirStat = await lstat(reeveDir);
    if (dirStat.isSymbolicLink()) {
      throw new Error('不允许经由符号链接目录 .reeve 读写配置文件');
    }
    if (!dirStat.isDirectory()) {
      throw new Error('.reeve 不是有效目录');
    }
  } catch (err) {
    if (err?.code === 'ENOENT') {
      if (!createDir) return '';
      await mkdir(reeveDir);
    } else {
      throw err;
    }
  }
  const reeveDirReal = await realpath(reeveDir);
  if (!isSubPath(rootReal, reeveDirReal)) {
    throw new Error('配置目录超出项目工作区范围');
  }
  const filePath = path.join(reeveDirReal, 'http.json');
  try {
    const fileStat = await lstat(filePath);
    // lstat 可精准识别悬空符号链接，防止通过悬空软链向工作区外写文件
    if (fileStat.isSymbolicLink()) {
      throw new Error('不允许读写符号链接配置文件 .reeve/http.json');
    }
    if (!fileStat.isFile()) {
      throw new Error('.reeve/http.json 不是普通文件');
    }
    const fileReal = await realpath(filePath);
    if (!isSubPath(rootReal, fileReal)) {
      throw new Error('配置文件路径超出项目工作区范围');
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw err;
    }
  }
  return filePath;
}

async function loadHttpConfig(projectRoot) {
  if (!projectRoot) return { profiles: {} };
  try {
    const filePath = await resolveSafeHttpConfigPath(projectRoot, { createDir: false });
    if (!filePath) return { profiles: {} };
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      profiles: parsed?.profiles && typeof parsed.profiles === 'object' ? parsed.profiles : {},
    };
  } catch {
    return { profiles: {} };
  }
}

async function persistHttpProfile(projectRoot, name, entry) {
  if (!projectRoot) throw new Error('缺少项目根目录，无法持久化 HTTP 预设');
  assertSafeHeaderPersist(entry.headers);
  const filePath = await resolveSafeHttpConfigPath(projectRoot, { createDir: true });
  const cfg = await loadHttpConfig(projectRoot);
  cfg.profiles[name] = {
    baseUrl: entry.baseUrl,
    headers: entry.headers || {},
    updatedAt: new Date().toISOString(),
  };
  const tmpPath = path.join(
    path.dirname(filePath),
    `.http.json.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
  );
  try {
    await writeFile(tmpPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
    await rename(tmpPath, filePath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
  return filePath;
}

async function resolveProfile(projectRoot, profileName) {
  if (!profileName) return null;
  if (sessionProfiles.has(profileName)) {
    return sessionProfiles.get(profileName);
  }
  const cfg = await loadHttpConfig(projectRoot);
  if (cfg.profiles[profileName]) {
    return cfg.profiles[profileName];
  }
  throw new Error(`未找到名为「${profileName}」的 HTTP 环境预设`);
}

function isBlockedMetadataOrLinkLocalIP(rawIp) {
  const cleaned = String(rawIp || '').trim().toLowerCase().split('%')[0];
  if (!cleaned) return true;
  if (cleaned.startsWith('::ffff:')) {
    const tail = cleaned.slice('::ffff:'.length);
    if (net.isIPv4(tail)) {
      return isBlockedMetadataOrLinkLocalIP(tail);
    }
    const hexParts = tail.split(':');
    if (hexParts.length === 2 && /^[0-9a-f]{1,4}$/.test(hexParts[0]) && /^[0-9a-f]{1,4}$/.test(hexParts[1])) {
      const hi = parseInt(hexParts[0], 16);
      const lo = parseInt(hexParts[1], 16);
      const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isBlockedMetadataOrLinkLocalIP(ipv4);
    }
  }
  if (net.isIPv4(cleaned)) {
    if (cleaned.startsWith('169.254.') || cleaned.startsWith('0.') || cleaned === '100.100.100.200') {
      return true;
    }
    return false;
  }
  if (net.isIPv6(cleaned)) {
    if (cleaned === '::' || cleaned === 'fd00:ec2::254' || /^fe[89ab][0-9a-f]:/.test(cleaned)) {
      return true;
    }
    return false;
  }
  return false;
}

async function assertSafeHttpTarget(urlObj) {
  if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') {
    throw new Error(`仅支持 http/https 协议，收到：${urlObj.protocol}`);
  }
  const host = urlObj.hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === '169.254.169.254' ||
    host === '100.100.100.200' ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog' ||
    host === 'metadata.azure.internal' ||
    host === 'instance-data' ||
    host === 'instance-data.ec2.internal' ||
    isBlockedMetadataOrLinkLocalIP(host)
  ) {
    throw new Error(`出于安全限制，禁止访问云元数据或链路本地保留地址：${host}`);
  }
  if (!net.isIP(host) && host !== 'localhost' && !host.endsWith('.localhost')) {
    const records = await dns.lookup(host, { all: true }).catch(() => null);
    if (!Array.isArray(records) || records.length === 0) {
      throw new Error(`无法解析目标主机地址（${host}），已按安全策略拒绝请求`);
    }
    for (const rec of records) {
      if (isBlockedMetadataOrLinkLocalIP(rec.address)) {
        throw new Error(`出于安全限制，域名 ${host} 解析到受禁的云元数据或链路本地地址`);
      }
    }
  }
}

function buildTargetUrl(rawUrl, profile, query) {
  const input = String(rawUrl || '').trim();
  if (!input) throw new Error('请提供请求 URL');
  let full;
  if (/^https?:\/\//i.test(input)) {
    full = new URL(input);
    if (profile?.baseUrl) {
      const baseObj = new URL(profile.baseUrl);
      if (full.origin !== baseObj.origin) {
        throw new Error('指定 profile 时，绝对 URL 不允许跨越已保存 profile 的基础源（origin）');
      }
    }
  } else if (profile?.baseUrl) {
    if (input.startsWith('//')) {
      throw new Error('相对路径禁止以 // 开头劫持目标主机');
    }
    const baseObj = new URL(profile.baseUrl);
    const base = profile.baseUrl.endsWith('/') ? profile.baseUrl : `${profile.baseUrl}/`;
    const rel = input.startsWith('/') ? input.slice(1) : input;
    full = new URL(rel, base);
    if (full.origin !== baseObj.origin) {
      throw new Error('相对路径不允许跨越已保存 profile 的基础源（origin）');
    }
  } else {
    throw new Error('相对路径必须配合已保存的 profile 使用，或请传入完整的 http:// / https:// 地址');
  }

  if (full.protocol !== 'http:' && full.protocol !== 'https:') {
    throw new Error(`仅支持 http/https 协议，收到：${full.protocol}`);
  }
  if (query && typeof query === 'object') {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null) continue;
      full.searchParams.set(k, String(v));
    }
  }
  return full;
}

async function readBoundedResponse(response, maxBytes) {
  const limit = Math.max(512, Math.min(Number(maxBytes) || DEFAULT_MAX_BYTES, 262_144));
  if (!response.body) {
    return { buffer: Buffer.alloc(0), truncated: false };
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  let truncated = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = Buffer.from(value);
    if (total + chunk.length > limit) {
      const remain = limit - total;
      if (remain > 0) chunks.push(chunk.subarray(0, remain));
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(chunk);
    total += chunk.length;
  }
  return { buffer: Buffer.concat(chunks), truncated };
}

async function performHttpRequest(args, ctx, forcedMethod = null) {
  const root = projectRootFrom(ctx);
  const profile = await resolveProfile(root, args.profile);
  const url = buildTargetUrl(args.url, profile, args.query);
  await assertSafeHttpTarget(url);
  let method = (forcedMethod || args.method || 'GET').toUpperCase();

  const mergedHeaders = {};
  for (const [k, v] of Object.entries(profile?.headers || {})) {
    mergedHeaders[k] = expandEnvPlaceholders(v);
  }
  for (const [k, v] of Object.entries(args.headers || {})) {
    if (ENV_PLACEHOLDER_TEST_RE.test(String(v ?? ''))) {
      throw new Error(`出于安全限制，单次请求头 ${k} 禁止直接展开 \${ENV_VAR} 环境变量，请先通过 save_profile 配置`);
    }
    mergedHeaders[k] = String(v ?? '');
  }

  let bodyPayload;
  if (args.json !== undefined && method !== 'GET' && method !== 'HEAD') {
    bodyPayload = JSON.stringify(args.json);
    if (!Object.keys(mergedHeaders).some((k) => k.toLowerCase() === 'content-type')) {
      mergedHeaders['Content-Type'] = 'application/json';
    }
  } else if (args.form && typeof args.form === 'object' && method !== 'GET' && method !== 'HEAD') {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(args.form)) {
      if (v !== undefined && v !== null) params.set(k, String(v));
    }
    bodyPayload = params.toString();
    if (!Object.keys(mergedHeaders).some((k) => k.toLowerCase() === 'content-type')) {
      mergedHeaders['Content-Type'] = 'application/x-www-form-urlencoded';
    }
  } else if (args.body !== undefined && method !== 'GET' && method !== 'HEAD') {
    bodyPayload = String(args.body);
  }

  const timeoutMs = Math.max(500, Math.min(Number(args.timeoutMs) || 12_000, 25_000));
  const started = Date.now();
  let currentUrl = url;
  let currentHeaders = { ...mergedHeaders };
  let currentMethod = method;
  let currentBody = bodyPayload;
  let res;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    res = await fetch(currentUrl.toString(), {
      method: currentMethod,
      headers: currentHeaders,
      body: currentBody,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const isRedirect = res.status === 301 || res.status === 302 || res.status === 303 || res.status === 307 || res.status === 308;
    const loc = res.headers.get('location');
    if (!isRedirect || !loc || args.followRedirects === false) {
      break;
    }
    await res.body?.cancel?.().catch(() => {});
    if (hop === MAX_REDIRECTS) {
      throw new Error('HTTP 重定向次数超出上限');
    }
    const nextUrl = new URL(loc, currentUrl);
    await assertSafeHttpTarget(nextUrl);
    if (nextUrl.origin !== currentUrl.origin) {
      for (const hk of Object.keys(currentHeaders)) {
        if (SENSITIVE_HEADER_RE.test(hk)) {
          delete currentHeaders[hk];
        }
      }
    }
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === 'POST')) {
      currentMethod = 'GET';
      currentBody = undefined;
    }
    currentUrl = nextUrl;
  }

  const { buffer, truncated } = await readBoundedResponse(res, args.maxBytes);
  const durationMs = Date.now() - started;

  const responseHeaders = {};
  res.headers.forEach((v, k) => {
    responseHeaders[k] = SENSITIVE_HEADER_RE.test(k) ? '***' : v.replace(SECRET_VALUE_RE, '$1***');
  });

  const rawText = buffer.toString('utf8');
  const contentType = String(res.headers.get('content-type') || '').toLowerCase();
  let parsedBody = rawText;
  let isJson = false;
  if (!truncated && (contentType.includes('json') || rawText.startsWith('{') || rawText.startsWith('['))) {
    try {
      parsedBody = redactJsonValue(JSON.parse(rawText));
      isJson = true;
    } catch {
      parsedBody = rawText;
    }
  }

  return {
    ok: res.ok,
    status: res.status,
    statusText: res.statusText,
    method: currentMethod,
    url: currentUrl.toString(),
    durationMs,
    headers: responseHeaders,
    isJson,
    truncated,
    bodyBytes: buffer.length,
    body: isJson ? parsedBody : rawText.replace(SECRET_VALUE_RE, '$1***'),
  };
}

function summarizeOpenApiSpec(spec, filter, limit) {
  const query = String(filter || '').trim().toLowerCase();
  const maxItems = Math.max(1, Math.min(Number(limit) || 60, 200));
  const pathsObj = spec?.paths && typeof spec.paths === 'object' ? spec.paths : {};
  const methods = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];
  const endpoints = [];
  let totalEndpoints = 0;

  for (const [routePath, pathItem] of Object.entries(pathsObj)) {
    if (!pathItem || typeof pathItem !== 'object') continue;
    for (const m of methods) {
      const op = pathItem[m];
      if (!op || typeof op !== 'object') continue;
      const summary = String(op.summary || op.description || '').trim();
      const tags = Array.isArray(op.tags) ? op.tags.map(String) : [];
      if (query) {
        const hay = `${m} ${routePath} ${summary} ${tags.join(' ')}`.toLowerCase();
        if (!hay.includes(query)) continue;
      }
      totalEndpoints += 1;
      if (endpoints.length < maxItems) {
        const params = [...(pathItem.parameters || []), ...(op.parameters || [])]
          .map((p) => `${p.name}(${p.in || 'query'}${p.required ? '*' : ''})`)
          .slice(0, 12);
        endpoints.push({
          method: m.toUpperCase(),
          path: routePath,
          summary,
          tags,
          parameters: params,
          hasRequestBody: Boolean(op.requestBody),
        });
      }
    }
  }

  return {
    title: spec?.info?.title || '',
    version: spec?.info?.version || '',
    specVersion: spec?.openapi || spec?.swagger || '',
    servers: Array.isArray(spec?.servers) ? spec.servers.map((s) => s.url).filter(Boolean) : [],
    totalMatched: totalEndpoints,
    returned: endpoints.length,
    endpoints,
  };
}

export async function activate(ctx) {
  pluginContext = ctx || null;
}

export async function deactivate() {
  sessionProfiles.clear();
  pluginContext = null;
}

export const tools = {
  async list_profiles(_, ctx) {
    const root = projectRootFrom(ctx);
    const saved = await loadHttpConfig(root);
    const merged = {};
    for (const [name, cfg] of Object.entries(saved.profiles || {})) {
      merged[name] = {
        baseUrl: cfg.baseUrl,
        headers: redactHeaderMap(cfg.headers),
        source: 'project-config',
      };
    }
    for (const [name, cfg] of sessionProfiles.entries()) {
      merged[name] = {
        baseUrl: cfg.baseUrl,
        headers: redactHeaderMap(cfg.headers),
        source: 'session',
      };
    }
    return { profiles: merged };
  },

  async save_profile(args = {}, ctx) {
    const name = String(args.profile || '').trim();
    if (!name) throw new Error('请指定 profile 名称');
    const parsed = new URL(String(args.baseUrl || '').trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('baseUrl 必须是有效的 http:// 或 https:// 地址');
    }
    await assertSafeHttpTarget(parsed);
    const headers = args.headers && typeof args.headers === 'object' ? { ...args.headers } : {};
    const entry = { baseUrl: parsed.toString().replace(/\/+$/, ''), headers };

    let savedPath = '';
    if (args.persist) {
      savedPath = await persistHttpProfile(projectRootFrom(ctx), name, entry);
    }
    sessionProfiles.set(name, entry);
    return {
      profile: name,
      baseUrl: entry.baseUrl,
      headers: redactHeaderMap(headers),
      persisted: Boolean(savedPath),
    };
  },

  async get(args = {}, ctx) {
    const method = args.method === 'HEAD' ? 'HEAD' : 'GET';
    return performHttpRequest(args, ctx, method);
  },

  async request(args = {}, ctx) {
    return performHttpRequest(args, ctx, null);
  },

  async graphql(args = {}, ctx) {
    const payload = {
      query: String(args.query || ''),
      variables: args.variables || undefined,
      operationName: args.operationName || undefined,
    };
    return performHttpRequest(
      {
        url: args.url,
        profile: args.profile,
        headers: args.headers,
        json: payload,
        timeoutMs: args.timeoutMs,
      },
      ctx,
      'POST'
    );
  },

  async inspect_openapi(args = {}, ctx) {
    const source = String(args.source || '').trim();
    if (!source) throw new Error('请提供 OpenAPI 文档 URL 或工作区相对路径');
    let spec;
    if (/^https?:\/\//i.test(source) || args.profile) {
      const res = await performHttpRequest(
        { url: source, profile: args.profile, maxBytes: 262_144 },
        ctx,
        'GET'
      );
      if (!res.ok) {
        throw new Error(`获取 OpenAPI 规范失败（HTTP ${res.status}）`);
      }
      spec = typeof res.body === 'object' ? res.body : JSON.parse(String(res.body));
    } else {
      const root = projectRootFrom(ctx);
      if (!root) throw new Error('缺少项目根目录，无法读取本地 OpenAPI 文件');
      if (path.isAbsolute(source)) {
        throw new Error('本地 OpenAPI 路径必须为项目工作区内的相对路径');
      }
      if (/\.ya?ml$/i.test(source)) {
        throw new Error(`当前 inspect_openapi 仅支持 OpenAPI JSON 格式，不支持 YAML 文件（${source}），请先转换为 JSON 或提供 JSON 规范地址`);
      }
      const rootAbs = path.resolve(root);
      const target = path.resolve(rootAbs, source);
      if (target !== rootAbs && !target.startsWith(rootAbs + path.sep)) {
        throw new Error('文件路径超出项目工作区范围');
      }
      const realRoot = await realpath(rootAbs);
      const lst = await lstat(target);
      if (lst.isSymbolicLink()) {
        throw new Error('不允许通过符号链接读取项目工作区之外的 OpenAPI 文档');
      }
      if (!lst.isFile()) {
        throw new Error('目标 OpenAPI 路径不是普通文件');
      }
      const realTarget = await realpath(target);
      if (!isSubPath(realRoot, realTarget)) {
        throw new Error('不允许通过符号链接读取项目工作区之外的 OpenAPI 文档');
      }
      if (lst.size > 2 * 1024 * 1024) {
        throw new Error('本地 OpenAPI 文档超过 2 MiB 大小限制');
      }
      const rawContent = await readFile(realTarget, 'utf8');
      try {
        spec = JSON.parse(rawContent);
      } catch {
        throw new Error(`OpenAPI 文档 ${source} 不是合法的 JSON 格式（暂不支持 YAML）`);
      }
    }
    return summarizeOpenApiSpec(spec, args.filter, args.limit);
  },
};

const HTTP_CONFIG_CANDIDATES = ['.reeve/http.json', '.reeve/http-client.json'];
const OPENAPI_FILE_CANDIDATES = [
  'openapi.json',
  'swagger.json',
  'docs/openapi.json',
  'docs/swagger.json',
];

/** 极速检查本地工作区中的 HTTP 预设配置与 OpenAPI/Swagger 规范文件。 */
async function inspectHttpWorkspace(rootPath) {
  if (!rootPath) {
    return { configFiles: [], openApiFiles: [], firstJsonSpec: '' };
  }
  const [cfgFound, specFound] = await Promise.all([
    Promise.all(
      HTTP_CONFIG_CANDIDATES.map(async (rel) => {
        try {
          const info = await stat(path.join(rootPath, rel));
          return info.isFile() ? rel : null;
        } catch {
          return null;
        }
      })
    ),
    Promise.all(
      OPENAPI_FILE_CANDIDATES.map(async (rel) => {
        try {
          const info = await stat(path.join(rootPath, rel));
          return info.isFile() ? rel : null;
        } catch {
          return null;
        }
      })
    ),
  ]);
  const configFiles = cfgFound.filter(Boolean);
  const openApiFiles = specFound.filter(Boolean);
  const firstJsonSpec = openApiFiles.find((f) => f.endsWith('.json')) || '';
  return { configFiles, openApiFiles, firstJsonSpec };
}

export const slots = {
  panel: {
    async render(ctx = {}) {
      const root = projectRootFrom(ctx);
      const ws = await inspectHttpWorkspace(root);
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      const lastProbe = state.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;
      const urlInput = typeof state.url === 'string' ? state.url : '';

      const sessionCount = sessionProfiles.size;
      const hasLocalAssets = ws.configFiles.length > 0 || ws.openApiFiles.length > 0 || sessionCount > 0;

      let badgeText = '';
      let statusBadge = {
        type: 'badge',
        text: hasLocalAssets ? '已检出配置' : '就绪',
        tone: hasLocalAssets ? 'accent' : 'neutral',
      };

      if (lastProbe?.ok === true) {
        badgeText =
          lastProbe.lastStatus !== undefined && lastProbe.lastStatus !== null
            ? `HTTP ${lastProbe.lastStatus}`
            : `${lastProbe.profileCount ?? 0} 预设`;
        statusBadge = {
          type: 'badge',
          text:
            lastProbe.lastStatus !== undefined && lastProbe.lastStatus >= 400
              ? `HTTP ${lastProbe.lastStatus}`
              : '已同步',
          tone: lastProbe.lastStatus !== undefined && lastProbe.lastStatus >= 400 ? 'warning' : 'success',
        };
      } else if (lastProbe?.ok === false) {
        badgeText = '异常';
        statusBadge = { type: 'badge', text: '探测失败', tone: 'danger' };
      } else if (ws.openApiFiles.length > 0) {
        badgeText = 'OpenAPI';
      }

      const primaryStat =
        lastProbe?.ok === true
          ? {
              type: 'stat',
              label: '环境预设',
              value: `${lastProbe.profileCount ?? 0} 个`,
              meta: lastProbe.activeProfiles || '支持 ${ENV_VAR} 鉴权头',
              tone: 'success',
              grow: 1,
            }
          : {
              type: 'stat',
              label: '接口预设文件',
              value: ws.configFiles.length > 0 ? '已配置' : sessionCount > 0 ? `${sessionCount} 会话预设` : '未配置',
              meta: ws.configFiles[0] || '.reeve/http.json',
              tone: ws.configFiles.length > 0 || sessionCount > 0 ? 'accent' : 'neutral',
              grow: 1,
            };

      const secondaryStat =
        lastProbe?.ok === true && lastProbe.lastStatus !== undefined && lastProbe.lastStatus !== null
          ? {
              type: 'stat',
              label: '接口探测响应',
              value: `${lastProbe.lastStatus} (${lastProbe.durationMs ?? 0}ms)`,
              meta: lastProbe.probedUrl || '只读 GET 探测',
              tone: lastProbe.lastStatus >= 400 ? 'warning' : 'success',
              grow: 1,
            }
          : {
              type: 'stat',
              label: 'OpenAPI 规范',
              value:
                lastProbe?.endpointCount !== undefined && lastProbe?.endpointCount !== null
                  ? `${lastProbe.endpointCount} 个端点`
                  : ws.openApiFiles.length > 0
                    ? `${ws.openApiFiles.length} 份文档`
                    : '未检出',
              meta: ws.openApiFiles[0] || '支持 openapi.json / swagger.json',
              tone: ws.openApiFiles.length > 0 ? 'accent' : 'muted',
              grow: 1,
            };

      const probeItems = Array.isArray(lastProbe?.items) ? lastProbe.items.slice(0, 8) : [];
      const detectedItems = [
        ...ws.configFiles.map((file) => ({
          type: 'list_item',
          title: file,
          subtitle: '项目 HTTP 环境预设配置（脱敏存储）',
          meta: '预设配置',
          tone: 'accent',
          action: {
            type: 'insert_text',
            text: '请调用 plugin_http_client__list_profiles 查看当前项目已保存的 HTTP 环境预设。',
          },
        })),
        ...ws.openApiFiles.map((file) => ({
          type: 'list_item',
          title: file,
          subtitle: '本地 OpenAPI / Swagger 接口契约文档',
          meta: 'API 契约',
          tone: 'success',
          action: {
            type: 'insert_text',
            text: `请调用 plugin_http_client__inspect_openapi 读取 ${file} 并汇总核心接口端点。`,
          },
        })),
      ].slice(0, 8);

      let summaryChildren;
      if (lastProbe?.ok === false) {
        summaryChildren = [
          {
            type: 'text',
            text: `诊断失败：${lastProbe.error || 'HTTP 预设或接口探测异常'}`,
            size: 'sm',
            tone: 'danger',
          },
          ...detectedItems.slice(0, 5),
        ];
      } else if (lastProbe?.ok === true) {
        summaryChildren =
          probeItems.length > 0
            ? probeItems.map((item) => ({
                type: 'list_item',
                title: item.title,
                subtitle: item.subtitle,
                meta: item.meta,
                tone: item.tone || 'default',
                action: item.prompt ? { type: 'insert_text', text: item.prompt } : undefined,
              }))
            : [
                {
                  type: 'empty',
                  title: '暂无已保存的 HTTP 预设',
                  subtitle: '可在下方输入健康检查 URL 探测，或让智能体调用 save_profile 创建预设',
                },
              ];
      } else {
        summaryChildren =
          detectedItems.length > 0
            ? detectedItems
            : [
                {
                  type: 'empty',
                  title: '尚未扫描接口预设',
                  subtitle: '点击「立即扫描接口与预设」加载环境预设与本地 OpenAPI 端点摘要',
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
              justify: 'between',
              children: [
                {
                  type: 'row',
                  gap: 8,
                  align: 'center',
                  children: [
                    { type: 'text', text: 'REST / GraphQL · OpenAPI 调试', size: 'xs', tone: 'muted' },
                  ],
                },
                statusBadge,
              ],
            },
            {
              type: 'row',
              gap: 8,
              wrap: true,
              children: [primaryStat, secondaryStat],
            },
            {
              type: 'row',
              gap: 8,
              align: 'center',
              children: [
                {
                  type: 'input',
                  field: 'url',
                  placeholder: '可选：GET 探测地址（如 http://127.0.0.1:8080/health）',
                  value: urlInput,
                  grow: 1,
          action: { type: 'dispatch', handler: 'probe' },
                },
                {
                  type: 'button',
                  label: '立即扫描接口与预设',
                  variant: 'primary',
                  action: { type: 'dispatch', handler: 'probe' },
                },
              ],
            },
            {
              type: 'card',
              title: lastProbe ? '最近一次接口与预设摘要' : '工作区接口特征',
              subtitle: '自动遮蔽 Authorization / Cookie / Token 等敏感凭据',
              gap: 6,
              children: summaryChildren,
            },
            {
              type: 'card',
              title: '快捷调试指令',
              tone: 'subtle',
              gap: 8,
              children: [
                {
                  type: 'row',
                  gap: 6,
                  wrap: true,
                  children: [
                    {
                      type: 'button',
                      label: '探测健康检查端点',
                      variant: 'quiet',
                      action: {
                        type: 'insert_text',
                        text: '请使用 plugin_http_client__get 探测当前服务的健康检查端点并核对状态码与响应耗时。',
                      },
                    },
                    {
                      type: 'button',
                      label: '配置环境预设',
                      variant: 'quiet',
                      action: {
                        type: 'insert_text',
                        text: '请帮我通过 plugin_http_client__save_profile 配置本地开发环境预设（鉴权头请使用 ${ENV_VAR} 占位符）。',
                      },
                    },
                    {
                      type: 'button',
                      label: '浏览 OpenAPI 目录',
                      variant: 'quiet',
                      action: {
                        type: 'insert_text',
                        text: '请调用 plugin_http_client__inspect_openapi 解析项目的 OpenAPI 文档并按模块梳理接口清单。',
                      },
                    },
                  ],
                },
              ],
            },
          ],
        },
      };
    },

    async action(handler, payload = {}, ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        const rendered = await slots.panel.render({ ...ctx, state });
        return { ...rendered, state };
      }

      const submittedUrl = payload?.field === 'url' ? payload.value : payload?.url;
      const rawUrl = submittedUrl !== undefined ? String(submittedUrl).trim() : String(state.url || '').trim();
      state.url = rawUrl;
      const updatedAt = new Date().toISOString();

      try {
        const root = projectRootFrom(ctx);
        const [profileRes, ws] = await Promise.all([
          tools.list_profiles({}, ctx),
          inspectHttpWorkspace(root),
        ]);
        const profilesObj = profileRes?.profiles && typeof profileRes.profiles === 'object' ? profileRes.profiles : {};
        const profileEntries = Object.entries(profilesObj);
        const defaultProfileName = payload?.profile || profileEntries[0]?.[0] || undefined;

        const items = [];
        let lastStatus = null;
        let durationMs = null;

        if (rawUrl) {
          const getRes = await tools.get(
            {
              url: rawUrl,
              profile: /^https?:\/\//i.test(rawUrl) ? undefined : defaultProfileName,
              timeoutMs: 8000,
            },
            ctx
          );
          lastStatus = getRes.status;
          durationMs = getRes.durationMs;
          items.push({
            title: `GET ${getRes.url}`,
            subtitle: `状态 ${getRes.status} ${getRes.statusText || ''} · 响应 ${getRes.bodyBytes ?? 0} B`,
            meta: `${getRes.durationMs}ms`,
            tone: getRes.ok ? 'success' : 'warning',
            prompt: `请调用 plugin_http_client__get 详细检查接口 ${getRes.url} 的响应结构与头部信息。`,
          });
        }

        for (const [name, cfg] of profileEntries.slice(0, 5)) {
          items.push({
            title: `预设：${name}`,
            subtitle: cfg.baseUrl || '',
            meta: cfg.source === 'session' ? '会话级' : '项目级',
            tone: 'accent',
            prompt: `请使用 HTTP 环境预设「${name}」发送只读 GET 请求检查其健康状态。`,
          });
        }

        let endpointCount = null;
        if (ws.firstJsonSpec) {
          try {
            const oa = await tools.inspect_openapi({ source: ws.firstJsonSpec, limit: 4 }, ctx);
            endpointCount = oa.totalMatched ?? 0;
            for (const ep of (oa.endpoints || []).slice(0, Math.max(0, 8 - items.length))) {
              items.push({
                title: `${ep.method} ${ep.path}`,
                subtitle: ep.summary || oa.title || ws.firstJsonSpec,
                meta: 'OpenAPI',
                tone: 'default',
                prompt: `请参考 ${ws.firstJsonSpec} 调试接口 ${ep.method} ${ep.path}。`,
              });
            }
          } catch {
            // 本地 OpenAPI JSON 解析失败不阻断预设列表展示
          }
        }

        state.lastProbe = {
          ok: true,
          profileCount: profileEntries.length,
          activeProfiles: profileEntries.map(([k]) => k).slice(0, 3).join('、'),
          endpointCount,
          lastStatus,
          durationMs,
          probedUrl: rawUrl || '',
          items: items.slice(0, 8),
          updatedAt,
        };
        const rendered = await slots.panel.render({ ...ctx, state });
        return {
          ...rendered,
          state,
          toast:
            lastStatus !== null
              ? `探测完成：HTTP ${lastStatus}（${durationMs}ms）`
              : `已同步 ${profileEntries.length} 个环境预设`,
        };
      } catch (err) {
        const errMsg = err?.message || String(err);
        state.lastProbe = {
          ok: false,
          error: errMsg,
          updatedAt,
        };
        const rendered = await slots.panel.render({ ...ctx, state });
        return {
          ...rendered,
          state,
          toast: `HTTP 探测失败：${errMsg.slice(0, 60)}`,
        };
      }
    },
  },
};
