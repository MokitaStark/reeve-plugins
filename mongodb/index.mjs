import { execFile } from 'node:child_process';
import crypto from 'node:crypto';

const DEFAULT_ATLAS_API_URL = 'https://cloud.mongodb.com/api/atlas/v2';
const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_CLI_BUFFER_BYTES = 2 * 1024 * 1024;
const CLI_TIMEOUT_MS = 15_000;
const HTTP_TIMEOUT_MS = 15_000;
const MAX_OBJECT_DEPTH = 16;

const SENSITIVE_FIELD_RE =
  /(password|passwd|secret|token|api[_-]?key|private[_-]?key|access[_-]?key|credential|hash|salt|session[_-]?id|connection[_-]?string)/i;

/** 只读聚合/查询中严格禁止的写入或服务端脚本操作符集合。 */
const FORBIDDEN_MONGO_OPERATORS = new Set([
  '$out',
  '$merge',
  '$where',
  '$function',
  '$accumulator',
  '$currentop',
  '$listlocalsessions',
  '$plancachestats',
  'mapreduce',
  'eval',
]);

const DB_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const COLLECTION_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,119}$/;
const ATLAS_ID_RE = /^[a-fA-F0-9]{12,64}$/;
const PROCESS_ID_RE = /^[A-Za-z0-9.-]{1,253}:\d{1,5}$/;
const OUTPUT_BEGIN = '__REEVE_MONGO_BEGIN__';
const OUTPUT_END = '__REEVE_MONGO_END__';

let customExecRunner = null;

/** 仅用于单测注入 mock mongosh 执行器。 */
export function setExecRunner(fn) {
  customExecRunner = typeof fn === 'function' ? fn : null;
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost');
}

/** 纵深拦截云元数据、链路本地、保留 IPv4/IPv6 与映射地址。 */
export function isBlockedMetadataOrLinkLocalHost(hostname) {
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

export function assertSafeHttpBaseUrl(rawUrl, label = 'MONGODB_DATA_API_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'MONGODB_DATA_API_URL') {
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

/** 校验并规范化 mongodb:// 或 mongodb+srv:// 连接串，拦截 SSRF 主机。 */
export function assertSafeMongoUri(rawUri) {
  const uri = String(rawUri || '').trim();
  if (!uri) throw new Error('MONGODB_URI 不能为空');
  if (/[\x00-\x1f\x7f]/.test(uri)) {
    throw new Error('MONGODB_URI 包含非法控制字符');
  }
  const schemeMatch = uri.match(/^(mongodb(?:\+srv)?):\/\/(.+)$/i);
  if (!schemeMatch) {
    throw new Error('MONGODB_URI 仅支持 mongodb:// 或 mongodb+srv:// 协议');
  }
  const afterScheme = schemeMatch[2];
  const slashIdx = afterScheme.indexOf('/');
  const queryIdx = afterScheme.indexOf('?');
  let authorityEnd = afterScheme.length;
  if (slashIdx >= 0) authorityEnd = Math.min(authorityEnd, slashIdx);
  if (queryIdx >= 0) authorityEnd = Math.min(authorityEnd, queryIdx);
  const authority = afterScheme.slice(0, authorityEnd);
  const atIdx = authority.lastIndexOf('@');
  const hostsPart = atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
  const hostEntries = hostsPart
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean);
  if (hostEntries.length === 0) {
    throw new Error('MONGODB_URI 缺少有效主机名');
  }
  for (const entry of hostEntries) {
    let hostname = entry;
    if (entry.startsWith('[')) {
      const endBracket = entry.indexOf(']');
      if (endBracket < 0) throw new Error('MONGODB_URI IPv6 主机格式无效');
      hostname = entry.slice(1, endBracket);
    } else {
      const colonIdx = entry.lastIndexOf(':');
      if (colonIdx > 0) {
        hostname = entry.slice(0, colonIdx);
      }
    }
    if (isBlockedMetadataOrLinkLocalHost(hostname)) {
      throw new Error('MONGODB_URI 禁止指向云厂商元数据地址或保留地址');
    }
  }
  return uri;
}

/** 对 MongoDB 连接串中的凭据进行脱敏展示。 */
export function maskMongoUri(rawUri) {
  const raw = String(rawUri || '').trim();
  if (!raw) return '';
  return raw.replace(/(mongodb(?:\+srv)?:\/\/)([^/@\s]+)@/gi, (_m, prefix, creds) => {
    const colon = creds.indexOf(':');
    if (colon >= 0) {
      return `${prefix}${creds.slice(0, colon)}:***@`;
    }
    return `${prefix}***@`;
  });
}

function sanitizeMessage(raw) {
  let msg = String(raw || '');
  const secrets = [
    process.env.MONGODB_URI,
    process.env.MONGODB_DATA_API_KEY,
    process.env.MONGODB_ATLAS_PRIVATE_KEY,
    process.env.MONGODB_ATLAS_API_TOKEN,
  ]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return maskMongoUri(msg)
    .replace(/\b(Bearer|Basic|Digest|ApiKey)\s+[^\s,;]+/gi, '$1 ***')
    .replace(/((?:api[-_]?key|token|password|secret|private[_-]?key)\s*[=:]\s*)[^\s'",;]+/gi, '$1***');
}

function assertSafeDatabaseName(dbName) {
  const name = String(dbName || '').trim();
  if (!name || !DB_NAME_RE.test(name) || name.includes('..')) {
    throw new Error('数据库名称格式非法');
  }
  return name;
}

function assertSafeCollectionName(collName) {
  const name = String(collName || '').trim();
  if (!name || !COLLECTION_NAME_RE.test(name) || name.includes('..')) {
    throw new Error('集合名称格式非法');
  }
  return name;
}

function extractDbFromUri(uri) {
  const m = String(uri || '').match(/^mongodb(?:\+srv)?:\/\/[^/]+\/([^?/#]+)/i);
  if (!m?.[1]) return '';
  try {
    const decoded = decodeURIComponent(m[1]).trim();
    return DB_NAME_RE.test(decoded) ? decoded : '';
  } catch {
    return '';
  }
}

/** 深度扫描 MongoDB 查询对象，拦截一切写操作符或服务端脚本注入。 */
function scanMongoObject(value, depth = 0) {
  if (depth > MAX_OBJECT_DEPTH) {
    throw new Error(`查询或管道嵌套层级超过上限（最大 ${MAX_OBJECT_DEPTH} 层）`);
  }
  if (value === null || value === undefined || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) {
      scanMongoObject(item, depth + 1);
    }
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    const normalized = String(key || '').trim().toLowerCase();
    if (FORBIDDEN_MONGO_OPERATORS.has(normalized)) {
      throw new Error(`只读模式禁止使用受限操作符：${key}`);
    }
    scanMongoObject(child, depth + 1);
  }
}

/** 校验只读查询 filter / projection / sort，严禁 $where / $function 等危险操作符。 */
export function assertSafeReadonlyFilter(filter) {
  if (filter === undefined || filter === null) return {};
  if (typeof filter !== 'object' || Array.isArray(filter)) {
    throw new Error('filter 必须为 JSON 对象');
  }
  scanMongoObject(filter, 0);
  return filter;
}

/** 校验只读聚合管道：深度拦截 $out / $merge / $where / $function / $accumulator，并追加安全 $limit。 */
export function assertSafeReadonlyPipeline(pipeline, maxLimit = 50) {
  if (!Array.isArray(pipeline) || pipeline.length === 0) {
    throw new Error('pipeline 必须为非空阶段数组');
  }
  if (pipeline.length > 30) {
    throw new Error('pipeline 阶段数量超出上限（最多 30 步）');
  }
  for (const stage of pipeline) {
    if (!stage || typeof stage !== 'object' || Array.isArray(stage)) {
      throw new Error('pipeline 中的每个阶段必须为 JSON 对象');
    }
    const keys = Object.keys(stage);
    if (keys.length === 0) {
      throw new Error('pipeline 阶段对象不能为空');
    }
    scanMongoObject(stage, 0);
  }
  const safeLimit = Math.min(Math.max(Number(maxLimit) || 50, 1), 200);
  return [...pipeline, { $limit: safeLimit }];
}

/** 递归脱敏返回文档中的敏感字段值。 */
export function redactDocument(value, depth = 0) {
  if (depth > MAX_OBJECT_DEPTH || value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactDocument(item, depth + 1));
  }
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (SENSITIVE_FIELD_RE.test(key) && val !== null && val !== undefined) {
      out[key] = '***';
    } else {
      out[key] = redactDocument(val, depth + 1);
    }
  }
  return out;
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

async function parseJsonResponse(res, serviceLabel) {
  if (res.status === 204) return null;
  const text = await readBoundedText(res);
  if (!text || !text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    if (res.ok) {
      throw new Error(`${serviceLabel} 返回了非 JSON 响应 (HTTP ${res.status})`);
    }
    return null;
  }
}

/** 解析 HTTP Digest 质询头并生成 Authorization 头（RFC 7616/2617 零依赖实现）。 */
function buildDigestAuthHeader(wwwAuthHeader, { username, password, method, uri }) {
  const raw = String(wwwAuthHeader || '').trim();
  if (!/^digest\s+/i.test(raw)) return '';
  const params = {};
  const re = /([a-zA-Z0-9_-]+)=(?:"([^"]*)"|([^,\s]+))/g;
  let m;
  while ((m = re.exec(raw.slice(7))) !== null) {
    params[m[1].toLowerCase()] = m[2] !== undefined ? m[2] : m[3];
  }
  if (!params.realm || !params.nonce) return '';
  const algoRaw = (params.algorithm || 'MD5').toUpperCase();
  const hashName = algoRaw.startsWith('SHA-256') ? 'sha256' : 'md5';
  const hash = (s) => crypto.createHash(hashName).update(s).digest('hex');

  const ha1Base = hash(`${username}:${params.realm}:${password}`);
  const cnonce = crypto.randomBytes(8).toString('hex');
  const nc = '00000001';
  const ha1 = algoRaw.endsWith('-SESS') ? hash(`${ha1Base}:${params.nonce}:${cnonce}`) : ha1Base;
  const ha2 = hash(`${method.toUpperCase()}:${uri}`);
  const qopList = (params.qop || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const qop = qopList.includes('auth') ? 'auth' : '';
  const response = qop
    ? hash(`${ha1}:${params.nonce}:${nc}:${cnonce}:${qop}:${ha2}`)
    : hash(`${ha1}:${params.nonce}:${ha2}`);

  const parts = [
    `username="${username}"`,
    `realm="${params.realm}"`,
    `nonce="${params.nonce}"`,
    `uri="${uri}"`,
    `algorithm=${algoRaw}`,
    `response="${response}"`,
  ];
  if (params.opaque) parts.push(`opaque="${params.opaque}"`);
  if (qop) {
    parts.push(`qop=${qop}`, `nc=${nc}`, `cnonce="${cnonce}"`);
  }
  return `Digest ${parts.join(', ')}`;
}

function getConfig() {
  const mongoUriRaw = String(process.env.MONGODB_URI || '').trim();
  const dataApiUrlRaw = String(process.env.MONGODB_DATA_API_URL || '').trim();
  const dataApiKey = String(process.env.MONGODB_DATA_API_KEY || '').trim();
  const dataSource = String(process.env.MONGODB_DATA_SOURCE || '').trim();
  const atlasApiUrlRaw = String(process.env.MONGODB_ATLAS_API_URL || DEFAULT_ATLAS_API_URL).trim();
  const atlasGroupId = String(process.env.MONGODB_ATLAS_GROUP_ID || '').trim();
  const atlasToken = String(process.env.MONGODB_ATLAS_API_TOKEN || '').trim();
  const atlasPublicKey = String(process.env.MONGODB_ATLAS_PUBLIC_KEY || '').trim();
  const atlasPrivateKey = String(process.env.MONGODB_ATLAS_PRIVATE_KEY || '').trim();
  const defaultDatabase = String(process.env.MONGODB_DATABASE || '').trim() || extractDbFromUri(mongoUriRaw);

  const hasDataApi = Boolean(dataApiUrlRaw && dataApiKey && dataSource);
  const hasAtlasAuth = Boolean(atlasToken || (atlasPublicKey && atlasPrivateKey));
  const hasAtlasAdmin = Boolean(atlasGroupId && hasAtlasAuth);

  return {
    mongoUriRaw,
    dataApiUrlRaw,
    dataApiKey,
    dataSource,
    atlasApiUrlRaw,
    atlasGroupId,
    atlasToken,
    atlasPublicKey,
    atlasPrivateKey,
    defaultDatabase,
    hasDataApi,
    hasAtlasAdmin,
    hasLocalUri: Boolean(mongoUriRaw),
  };
}

async function atlasAdminRequest(cfg, method, apiPath) {
  if (!cfg.hasAtlasAdmin) {
    throw new Error('未配置 Atlas Admin API（需 MONGODB_ATLAS_GROUP_ID 及 API Token 或 Public/Private Key）');
  }
  if (!ATLAS_ID_RE.test(cfg.atlasGroupId)) {
    throw new Error('MONGODB_ATLAS_GROUP_ID 格式无效');
  }
  const url = buildSafeHttpUrl(cfg.atlasApiUrlRaw, apiPath, 'MONGODB_ATLAS_API_URL');
  const baseHeaders = {
    Accept: 'application/vnd.atlas.2023-01-01+json',
    'User-Agent': 'Reeve-MongoDB-Plugin/1.0',
  };
  if (cfg.atlasToken) {
    baseHeaders.Authorization = `Bearer ${cfg.atlasToken}`;
  }

  let res;
  try {
    res = await fetch(url.toString(), {
      method,
      headers: baseHeaders,
      redirect: 'error',
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`MongoDB Atlas Admin 网络请求失败：${sanitizeMessage(err?.message || err)}`);
  }

  if (res.status === 401 && !cfg.atlasToken && cfg.atlasPublicKey && cfg.atlasPrivateKey) {
    const wwwAuth = res.headers.get('www-authenticate') || '';
    const digestHeader = buildDigestAuthHeader(wwwAuth, {
      username: cfg.atlasPublicKey,
      password: cfg.atlasPrivateKey,
      method,
      uri: `${url.pathname}${url.search}`,
    });
    if (digestHeader) {
      await readBoundedText(res).catch(() => {});
      try {
        res = await fetch(url.toString(), {
          method,
          headers: { ...baseHeaders, Authorization: digestHeader },
          redirect: 'error',
          signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        });
      } catch (err) {
        throw new Error(`MongoDB Atlas Admin Digest 鉴权请求失败：${sanitizeMessage(err?.message || err)}`);
      }
    }
  }

  const parsed = await parseJsonResponse(res, 'MongoDB Atlas Admin API');
  if (!res.ok) {
    const detail =
      (parsed && typeof parsed === 'object' && (parsed.detail || parsed.reason || parsed.error || parsed.message)) ||
      res.statusText ||
      '请求失败';
    throw new Error(`MongoDB Atlas Admin API 错误 (${res.status})：${sanitizeMessage(detail)}`);
  }
  return parsed;
}

async function dataApiRequest(cfg, action, body) {
  if (!cfg.hasDataApi) {
    throw new Error('未配置 MongoDB Data API（需 MONGODB_DATA_API_URL、MONGODB_DATA_API_KEY 与 MONGODB_DATA_SOURCE）');
  }
  const url = buildSafeHttpUrl(cfg.dataApiUrlRaw, `/action/${action}`, 'MONGODB_DATA_API_URL');
  let res;
  try {
    res = await fetch(url.toString(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'api-key': cfg.dataApiKey,
        'User-Agent': 'Reeve-MongoDB-Plugin/1.0',
      },
      body: JSON.stringify({ dataSource: cfg.dataSource, ...body }),
      redirect: 'error',
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`MongoDB Data API 网络请求失败：${sanitizeMessage(err?.message || err)}`);
  }
  const parsed = await parseJsonResponse(res, 'MongoDB Data API');
  if (!res.ok) {
    const detail =
      (parsed && typeof parsed === 'object' && (parsed.error || parsed.message)) || res.statusText || '请求失败';
    throw new Error(`MongoDB Data API 错误 (${res.status})：${sanitizeMessage(detail)}`);
  }
  return parsed;
}

/** 固定静态只读评估脚本：从环境变量读取 JSON 参数，禁止任何用户输入拼入脚本源码。 */
const STATIC_MONGOSH_READONLY_SCRIPT = `
(function() {
  const payload = JSON.parse(process.env.REEVE_MONGO_PAYLOAD || '{}');
  const op = payload.op;
  let result = null;
  if (op === 'status') {
    const hello = db.adminCommand({ hello: 1 });
    let buildInfo = {};
    try { buildInfo = db.adminCommand({ buildInfo: 1 }); } catch (_) {}
    let connections = null;
    try {
      const ss = db.adminCommand({ serverStatus: 1 });
      connections = ss && ss.connections ? ss.connections : null;
    } catch (_) {}
    result = {
      ok: Boolean(hello && hello.ok),
      version: buildInfo.version || null,
      isWritablePrimary: Boolean(hello.isWritablePrimary),
      setName: hello.setName || null,
      me: hello.me || null,
      connections,
    };
  } else if (op === 'listDatabases') {
    const res = db.adminCommand({ listDatabases: 1 });
    const list = Array.isArray(res.databases) ? res.databases.slice(0, payload.limit || 50) : [];
    result = { totalSize: res.totalSize || 0, databases: list };
  } else if (op === 'listCollections') {
    const targetDb = db.getSiblingDB(payload.database);
    const infos = targetDb.getCollectionInfos({}, true).slice(0, payload.limit || 100);
    result = {
      collections: infos.map((c) => ({ name: c.name, type: c.type || 'collection', readOnly: Boolean(c.info && c.info.readOnly) })),
    };
  } else if (op === 'find') {
    const targetDb = db.getSiblingDB(payload.database);
    let cursor = targetDb.getCollection(payload.collection).find(payload.filter || {}, payload.projection || {});
    if (payload.sort && Object.keys(payload.sort).length > 0) cursor = cursor.sort(payload.sort);
    const docs = cursor.limit(payload.limit || 20).toArray();
    result = { documents: docs };
  } else if (op === 'aggregate') {
    const targetDb = db.getSiblingDB(payload.database);
    const docs = targetDb.getCollection(payload.collection).aggregate(payload.pipeline, { allowDiskUse: false }).toArray();
    result = { documents: docs };
  } else if (op === 'diagnose') {
    const targetDb = db.getSiblingDB(payload.database);
    let indexes = [];
    let indexStats = [];
    if (payload.collection) {
      indexes = targetDb.getCollection(payload.collection).getIndexes();
      try {
        indexStats = targetDb.getCollection(payload.collection).aggregate([{ $indexStats: {} }]).toArray();
      } catch (_) {}
    }
    let slowQueries = [];
    try {
      slowQueries = targetDb.getCollection('system.profile')
        .find({ millis: { $gte: payload.slowMs || 100 } })
        .sort({ ts: -1 })
        .limit(payload.limit || 20)
        .toArray();
    } catch (_) {}
    result = { indexes, indexStats, slowQueries };
  } else {
    throw new Error('unsupported op');
  }
  print('${OUTPUT_BEGIN}' + JSON.stringify(result) + '${OUTPUT_END}');
})();
`.trim();

async function runMongoshOp(uriRaw, payload) {
  const uri = assertSafeMongoUri(uriRaw || 'mongodb://127.0.0.1:27017');
  const cliArgs = [uri, '--quiet', '--norc', '--eval', STATIC_MONGOSH_READONLY_SCRIPT];
  const env = { ...process.env, REEVE_MONGO_PAYLOAD: JSON.stringify(payload) };

  let stdout;
  if (customExecRunner) {
    stdout = await customExecRunner('mongosh', cliArgs, { env, payload });
  } else {
    stdout = await new Promise((resolve, reject) => {
      execFile(
        'mongosh',
        cliArgs,
        { timeout: CLI_TIMEOUT_MS, maxBuffer: MAX_CLI_BUFFER_BYTES, env },
        (err, out, stderr) => {
          if (err) {
            if (err.code === 'ENOENT') {
              const missingErr = new Error(
                '本机未安装 mongosh CLI：请安装 mongosh，或配置 MONGODB_DATA_API_URL / MONGODB_ATLAS_GROUP_ID 使用云端 API',
              );
              missingErr.code = 'MONGOSH_NOT_FOUND';
              reject(missingErr);
              return;
            }
            reject(new Error(`mongosh 执行失败：${sanitizeMessage((stderr || err.message || '').trim())}`));
            return;
          }
          resolve(String(out || ''));
        },
      );
    });
  }

  const rawText = String(stdout || '');
  const beginIdx = rawText.lastIndexOf(OUTPUT_BEGIN);
  const endIdx = beginIdx >= 0 ? rawText.indexOf(OUTPUT_END, beginIdx + OUTPUT_BEGIN.length) : -1;
  const jsonSlice =
    beginIdx >= 0 && endIdx > beginIdx
      ? rawText.slice(beginIdx + OUTPUT_BEGIN.length, endIdx)
      : rawText.trim();
  if (!jsonSlice) {
    throw new Error('mongosh 返回了空响应');
  }
  try {
    return JSON.parse(jsonSlice);
  } catch {
    throw new Error('mongosh 返回了无法解析的非 JSON 输出');
  }
}

function resolveDatabase(args, cfg) {
  const candidate = String(args.database || cfg.defaultDatabase || '').trim();
  if (!candidate) {
    throw new Error('请指定 database 参数，或在环境变量 MONGODB_DATABASE / MONGODB_URI 中配置默认数据库');
  }
  return assertSafeDatabaseName(candidate);
}

export async function activate() {}
export async function deactivate() {
  customExecRunner = null;
}

export const tools = {
  async cluster_status(args = {}) {
    const cfg = getConfig();
    const modes = {
      atlasAdminApi: cfg.hasAtlasAdmin,
      atlasDataApi: cfg.hasDataApi,
      localMongosh: cfg.hasLocalUri,
    };

    let atlasClusters = null;
    if (cfg.hasAtlasAdmin) {
      const data = await atlasAdminRequest(
        cfg,
        'GET',
        `/groups/${encodeURIComponent(cfg.atlasGroupId)}/clusters`,
      );
      const rawList = Array.isArray(data?.results) ? data.results : Array.isArray(data) ? data : [];
      const filtered = args.clusterName
        ? rawList.filter((c) => c.name === String(args.clusterName).trim())
        : rawList;
      atlasClusters = filtered.map((c) => ({
        name: c.name,
        clusterType: c.clusterType || null,
        mongoDBVersion: c.mongoDBVersion || null,
        stateName: c.stateName || null,
        paused: Boolean(c.paused),
      }));
    }

    let localStatus = null;
    if (cfg.hasLocalUri || (!cfg.hasAtlasAdmin && !cfg.hasDataApi)) {
      try {
        const res = await runMongoshOp(cfg.mongoUriRaw || 'mongodb://127.0.0.1:27017', { op: 'status' });
        localStatus = {
          connected: Boolean(res?.ok),
          uriMasked: maskMongoUri(cfg.mongoUriRaw || 'mongodb://127.0.0.1:27017'),
          version: res?.version || null,
          isWritablePrimary: Boolean(res?.isWritablePrimary),
          setName: res?.setName || null,
          connections: res?.connections || null,
        };
      } catch (err) {
        localStatus = {
          connected: false,
          degraded: err?.code === 'MONGOSH_NOT_FOUND',
          uriMasked: maskMongoUri(cfg.mongoUriRaw || 'mongodb://127.0.0.1:27017'),
          error: sanitizeMessage(err?.message || err),
        };
      }
    }

    return {
      modes,
      defaultDatabase: cfg.defaultDatabase || null,
      atlasClusters,
      localStatus,
    };
  },

  async list_databases(args = {}) {
    const cfg = getConfig();
    const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 200);
    if (!cfg.hasLocalUri && cfg.hasDataApi) {
      return {
        source: 'data-api',
        degraded: true,
        message: 'MongoDB Atlas Data API 不支持全局 listDatabases，请通过 MONGODB_DATABASE 或工具参数指定数据库名，或配置本地 MONGODB_URI + mongosh。',
        defaultDatabase: cfg.defaultDatabase || null,
        databases: cfg.defaultDatabase ? [{ name: cfg.defaultDatabase }] : [],
      };
    }
    const res = await runMongoshOp(cfg.mongoUriRaw || 'mongodb://127.0.0.1:27017', {
      op: 'listDatabases',
      limit,
    });
    const list = Array.isArray(res?.databases) ? res.databases.slice(0, limit) : [];
    return {
      source: 'mongosh',
      totalSizeBytes: Number(res?.totalSize) || 0,
      count: list.length,
      databases: list.map((d) => ({
        name: d.name,
        sizeOnDisk: Number(d.sizeOnDisk) || 0,
        empty: Boolean(d.empty),
      })),
    };
  },

  async list_collections(args = {}) {
    const cfg = getConfig();
    const database = resolveDatabase(args, cfg);
    const limit = Math.min(Math.max(Number(args.limit) || 100, 1), 200);
    if (!cfg.hasLocalUri && cfg.hasDataApi) {
      return {
        source: 'data-api',
        degraded: true,
        database,
        message: 'MongoDB Atlas Data API 不支持 listCollections，请直接提供 collection 名称进行只读查询，或配置本地 MONGODB_URI + mongosh。',
        collections: [],
      };
    }
    const res = await runMongoshOp(cfg.mongoUriRaw || 'mongodb://127.0.0.1:27017', {
      op: 'listCollections',
      database,
      limit,
    });
    const cols = Array.isArray(res?.collections) ? res.collections.slice(0, limit) : [];
    return {
      source: 'mongosh',
      database,
      count: cols.length,
      collections: cols,
    };
  },

  async find_documents(args = {}) {
    const cfg = getConfig();
    const database = resolveDatabase(args, cfg);
    const collection = assertSafeCollectionName(args.collection);
    const filter = assertSafeReadonlyFilter(args.filter);
    const projection = args.projection ? assertSafeReadonlyFilter(args.projection) : undefined;
    const sort = args.sort ? assertSafeReadonlyFilter(args.sort) : undefined;
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);

    if (cfg.hasDataApi) {
      const payload = { database, collection, filter, limit };
      if (projection) payload.projection = projection;
      if (sort) payload.sort = sort;
      const res = await dataApiRequest(cfg, 'find', payload);
      const docs = Array.isArray(res?.documents) ? res.documents.slice(0, limit) : [];
      return {
        source: 'data-api',
        readOnly: true,
        database,
        collection,
        count: docs.length,
        documents: docs.map((d) => redactDocument(d)),
      };
    }

    const res = await runMongoshOp(cfg.mongoUriRaw || 'mongodb://127.0.0.1:27017', {
      op: 'find',
      database,
      collection,
      filter,
      projection: projection || {},
      sort: sort || {},
      limit,
    });
    const docs = Array.isArray(res?.documents) ? res.documents.slice(0, limit) : [];
    return {
      source: 'mongosh',
      readOnly: true,
      database,
      collection,
      count: docs.length,
      documents: docs.map((d) => redactDocument(d)),
    };
  },

  async aggregate_readonly(args = {}) {
    const cfg = getConfig();
    const database = resolveDatabase(args, cfg);
    const collection = assertSafeCollectionName(args.collection);
    const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 200);
    const safePipeline = assertSafeReadonlyPipeline(args.pipeline, limit);

    if (cfg.hasDataApi) {
      const res = await dataApiRequest(cfg, 'aggregate', {
        database,
        collection,
        pipeline: safePipeline,
      });
      const docs = Array.isArray(res?.documents) ? res.documents.slice(0, limit) : [];
      return {
        source: 'data-api',
        readOnly: true,
        database,
        collection,
        stageCount: safePipeline.length,
        count: docs.length,
        documents: docs.map((d) => redactDocument(d)),
      };
    }

    const res = await runMongoshOp(cfg.mongoUriRaw || 'mongodb://127.0.0.1:27017', {
      op: 'aggregate',
      database,
      collection,
      pipeline: safePipeline,
    });
    const docs = Array.isArray(res?.documents) ? res.documents.slice(0, limit) : [];
    return {
      source: 'mongosh',
      readOnly: true,
      database,
      collection,
      stageCount: safePipeline.length,
      count: docs.length,
      documents: docs.map((d) => redactDocument(d)),
    };
  },

  async inspect_indexes_and_slow_queries(args = {}) {
    const cfg = getConfig();
    const slowMs = Math.max(Number(args.slowMs ?? 100) || 0, 0);
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 50);
    const collection = args.collection ? assertSafeCollectionName(args.collection) : '';

    let atlasSlowQueries = null;
    if (cfg.hasAtlasAdmin && args.processId) {
      const procId = String(args.processId).trim();
      if (!PROCESS_ID_RE.test(procId)) {
        throw new Error('processId 格式非法（示例：cluster0-shard-00-00.example.mongodb.net:27017）');
      }
      const data = await atlasAdminRequest(
        cfg,
        'GET',
        `/groups/${encodeURIComponent(cfg.atlasGroupId)}/processes/${encodeURIComponent(procId)}/performanceAdvisor/slowQueryLogs?nLogs=${limit}`,
      );
      const rawLogs = Array.isArray(data?.slowQueries) ? data.slowQueries : [];
      atlasSlowQueries = rawLogs.slice(0, limit).map((item) => ({
        namespace: item.namespace || null,
        line: sanitizeMessage(item.line || ''),
      }));
    }

    if (!cfg.hasLocalUri && atlasSlowQueries !== null) {
      return {
        source: 'atlas-admin-api',
        database: args.database || cfg.defaultDatabase || null,
        collection: collection || null,
        indexes: [],
        indexStats: [],
        slowQueries: atlasSlowQueries,
      };
    }

    const database = resolveDatabase(args, cfg);
    const res = await runMongoshOp(cfg.mongoUriRaw || 'mongodb://127.0.0.1:27017', {
      op: 'diagnose',
      database,
      collection,
      slowMs,
      limit,
    });

    const slowQueries = Array.isArray(res?.slowQueries)
      ? res.slowQueries.slice(0, limit).map((q) => ({
          ts: q.ts || null,
          op: q.op || null,
          ns: q.ns || null,
          millis: Number(q.millis) || 0,
          planSummary: q.planSummary || null,
          command: redactDocument(q.command || null),
        }))
      : [];

    return {
      source: atlasSlowQueries ? 'mongosh+atlas-admin-api' : 'mongosh',
      database,
      collection: collection || null,
      indexes: Array.isArray(res?.indexes) ? res.indexes : [],
      indexStats: Array.isArray(res?.indexStats) ? res.indexStats : [],
      slowQueries: atlasSlowQueries ? [...slowQueries, ...atlasSlowQueries] : slowQueries,
    };
  },
};

function renderMongoPanel(ctx = {}) {
  const state = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
  const cfg = getConfig();
  const ready = cfg.hasAtlasAdmin || cfg.hasDataApi || cfg.hasLocalUri;
  const modeLabel = cfg.hasAtlasAdmin
    ? 'Atlas Admin API'
    : cfg.hasDataApi
      ? 'Atlas Data API'
      : cfg.hasLocalUri
        ? '本地 mongosh'
        : '未配置环境变量';
  const probe = state.lastProbe || null;

  const detailNodes = [];
  if (probe) {
    if (probe.ok) {
      const items = probe.items || [];
      for (const item of items.slice(0, 6)) {
        detailNodes.push({
          type: 'list_item',
          title: item.title,
          subtitle: item.subtitle,
          meta: item.meta || '只读',
          action: {
            type: 'insert_text',
            text: `请使用 plugin_mongodb__list_collections 检查 MongoDB 目标「${item.title}」的集合、索引与慢查询。`,
          },
        });
      }
      if (items.length === 0) {
        detailNodes.push({
          type: 'empty',
          title: '连接已响应，暂无可列出的集群或库',
          subtitle: probe.summary || '可在对话中指定 database 与 collection 发起只读查询',
        });
      }
    } else {
      detailNodes.push({ type: 'text', text: `探测失败：${probe.error}`, size: 'sm', tone: 'danger' });
    }
  } else {
    detailNodes.push({
      type: 'empty',
      title: ready ? '点击探测 MongoDB 集群与数据库' : '待配置 MongoDB 连接参数',
      subtitle: '支持 MONGODB_URI（mongosh）、Atlas Data API 或 Atlas Admin API',
    });
  }

  return {
    badgeText: probe?.ok ? probe.badge : ready ? '已就绪' : '待配置',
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
            { type: 'text', text: 'Atlas API · mongosh 只读诊断', size: 'xs', tone: 'muted' },
            { type: 'badge', text: modeLabel, tone: ready ? 'success' : 'warning' },
          ],
        },
        {
          type: 'row',
          gap: 8,
          children: [
            {
              type: 'stat',
              grow: 1,
              label: '默认数据库',
              value: cfg.defaultDatabase || '未指定',
              meta: cfg.hasLocalUri ? 'URI 已配置' : cfg.hasDataApi ? 'Data API' : '按需指定',
            },
            {
              type: 'stat',
              grow: 1,
              label: '探测状态',
              value: probe?.ok ? probe.metric : '—',
              meta: probe?.updatedAt || '零阻塞待触发',
            },
          ],
        },
        {
          type: 'button',
          label: '探测集群与数据库列表',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        ...detailNodes,
        { type: 'divider' },
        {
          type: 'card',
          title: '快捷诊断指令',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '排查集合索引与慢查询',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请使用 plugin_mongodb__inspect_indexes_and_slow_queries 检查当前 MongoDB 核心集合的索引命中率与慢查询记录。',
              },
            },
            {
              type: 'button',
              label: '执行只读聚合分析',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请使用 plugin_mongodb__aggregate_readonly 对指定集合进行只读分组统计（严禁写操作符）。',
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
      return renderMongoPanel(ctx);
    },
    async action(handler, _payload = {}, ctx = {}) {
      const nextState = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler === 'probe') {
        try {
          const status = await tools.cluster_status({});
          const items = [];
          if (Array.isArray(status.atlasClusters) && status.atlasClusters.length > 0) {
            for (const c of status.atlasClusters) {
              items.push({
                title: c.name,
                subtitle: `${c.clusterType || 'CLUSTER'} · MongoDB ${c.mongoDBVersion || 'unknown'}`,
                meta: c.stateName || 'ACTIVE',
              });
            }
          } else if (status.localStatus?.connected) {
            const dbs = await tools.list_databases({ limit: 10 });
            for (const d of dbs.databases || []) {
              items.push({
                title: d.name,
                subtitle: `体积 ${(d.sizeOnDisk / (1024 * 1024)).toFixed(2)} MB`,
                meta: d.empty ? '空库' : '活跃',
              });
            }
          }
          nextState.lastProbe = {
            ok: true,
            badge: `${items.length} 项`,
            metric: status.localStatus?.version || `${items.length} 项`,
            summary: status.localStatus?.error || '连接正常',
            items,
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderMongoPanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `MongoDB 探测完成（共 ${items.length} 项）` };
        } catch (err) {
          nextState.lastProbe = {
            ok: false,
            error: sanitizeMessage(err?.message || err),
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderMongoPanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `探测失败：${nextState.lastProbe.error}` };
        }
      }
      return renderMongoPanel({ ...ctx, state: nextState });
    },
  },
};
