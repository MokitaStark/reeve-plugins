import crypto from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const DEFAULT_MANAGEMENT_BASE = 'https://firebase.googleapis.com/v1beta1';
const DEFAULT_FIRESTORE_BASE = 'https://firestore.googleapis.com/v1';
const DEFAULT_HOSTING_BASE = 'https://firebasehosting.googleapis.com/v1beta1';
const DEFAULT_REMOTE_CONFIG_BASE = 'https://firebaseremoteconfig.googleapis.com/v1';
const DEFAULT_AUTH_BASE = 'https://identitytoolkit.googleapis.com/v1';
const DEFAULT_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DEFAULT_FIREBASE_SCOPE =
  'https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/firebase.readonly';
const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_CREDENTIAL_FILE_BYTES = 256 * 1024;
const MAX_LOCAL_CONFIG_BYTES = 512 * 1024;
const SENSITIVE_KEY_RE =
  /(secret|password|passwd|pwd|token|api[_-]?key|private[_-]?key|access[_-]?key|credential|auth|cookie|session|client[_-]?secret|dsn|connection[_-]?string)/i;

let pluginContext = null;
let cachedOAuthToken = null;

function projectRootFrom(ctx) {
  return ctx?.project?.rootPath || pluginContext?.project?.rootPath || '';
}

/** 对日志、异常与返回文本中的凭据、私钥和 JWT 进行脱敏。 */
export function redactSecretText(text) {
  return String(text || '')
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
    .replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]+/gi, '$1***')
    .replace(/((?:access_token|refresh_token|id_token|token|api[_-]?key|secret|password|private_key)\s*[=:]\s*["']?)[^\s'",;}\]]+/gi, '$1***');
}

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

/** 校验远程或回环 HTTP(S) 基础地址，阻断云元数据与保留网段 SSRF。 */
export function assertSafeHttpBaseUrl(rawUrl, label = 'FIREBASE_API_BASE_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'FIREBASE_API_BASE_URL') {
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

/**
 * 经 lstat 与 realpath 严格校验工作区内配置文件路径，阻断符号链接与路径穿越。
 */
function resolveSafeWorkspaceFile(rootPath, ...relSegments) {
  if (!rootPath) return { path: null, rejectedSymlink: false };
  const base = path.resolve(rootPath);
  if (!existsSync(base)) return { path: null, rejectedSymlink: false };
  let realRoot;
  try {
    realRoot = realpathSync(base);
  } catch {
    return { path: null, rejectedSymlink: false };
  }
  const candidate = path.resolve(base, ...relSegments);
  const rel = path.relative(base, candidate);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return { path: null, rejectedSymlink: false };
  }
  let st;
  try {
    st = lstatSync(candidate);
  } catch {
    return { path: null, rejectedSymlink: false };
  }
  if (st.isSymbolicLink()) {
    return { path: null, rejectedSymlink: true };
  }
  if (!st.isFile() || st.size > MAX_LOCAL_CONFIG_BYTES) {
    return { path: null, rejectedSymlink: false };
  }
  let realTarget;
  try {
    realTarget = realpathSync(candidate);
  } catch {
    return { path: null, rejectedSymlink: false };
  }
  const relReal = path.relative(realRoot, realTarget);
  if (!relReal || relReal.startsWith('..') || path.isAbsolute(relReal)) {
    return { path: null, rejectedSymlink: true };
  }
  return { path: realTarget, rejectedSymlink: false };
}

/** 仅用于检查工作区内引用文件（如 firestore.rules）是否安全存在。 */
function checkSafeReferencedWorkspaceFile(rootPath, rawRelPath) {
  const cleaned = String(rawRelPath || '').trim();
  if (!cleaned || path.isAbsolute(cleaned) || cleaned.includes('\0')) {
    return { validPath: false, exists: false, rejectedSymlink: false };
  }
  const res = resolveSafeWorkspaceFile(rootPath, cleaned);
  return {
    validPath: true,
    exists: Boolean(res.path),
    rejectedSymlink: res.rejectedSymlink,
  };
}

/**
 * 安全读取项目根目录下的 firebase.json 与 .firebaserc 并生成配置诊断摘要。
 */
export async function readLocalFirebaseConfig(rootPath, projectAlias = '') {
  const warnings = [];
  if (!rootPath) {
    return {
      found: false,
      firebaseJsonFound: false,
      firebasercFound: false,
      defaultProjectId: '',
      selectedProjectId: '',
      aliases: {},
      products: {},
      hostingSites: [],
      emulators: {},
      warnings: ['当前上下文未提供项目根目录'],
    };
  }

  const rcRef = resolveSafeWorkspaceFile(rootPath, '.firebaserc');
  const cfgRef = resolveSafeWorkspaceFile(rootPath, 'firebase.json');

  if (rcRef.rejectedSymlink) {
    warnings.push('已拦截 .firebaserc 符号链接或越界路径，拒绝读取');
  }
  if (cfgRef.rejectedSymlink) {
    warnings.push('已拦截 firebase.json 符号链接或越界路径，拒绝读取');
  }

  let aliases = {};
  let firebasercFound = false;
  if (rcRef.path) {
    try {
      const parsedRc = JSON.parse(await readFile(rcRef.path, 'utf8'));
      firebasercFound = true;
      if (parsedRc?.projects && typeof parsedRc.projects === 'object') {
        for (const [k, v] of Object.entries(parsedRc.projects)) {
          if (typeof v === 'string' && v.trim()) {
            aliases[k] = v.trim();
          }
        }
      }
      if (Object.keys(aliases).length === 0) {
        warnings.push('.firebaserc 缺少有效的 projects 别名映射');
      }
    } catch {
      warnings.push('.firebaserc 不是合法的 JSON 格式');
    }
  }

  let firebaseJsonFound = false;
  const products = {};
  const hostingSites = [];
  const emulators = {};
  if (cfgRef.path) {
    try {
      const parsedCfg = JSON.parse(await readFile(cfgRef.path, 'utf8'));
      firebaseJsonFound = true;

      if (parsedCfg?.firestore && typeof parsedCfg.firestore === 'object') {
        const rulesPath = String(parsedCfg.firestore.rules || '').trim();
        const indexesPath = String(parsedCfg.firestore.indexes || '').trim();
        products.firestore = {
          database: String(parsedCfg.firestore.database || '(default)'),
          rules: rulesPath || null,
          indexes: indexesPath || null,
        };
        if (rulesPath) {
          const check = checkSafeReferencedWorkspaceFile(rootPath, rulesPath);
          if (check.rejectedSymlink) {
            warnings.push(`Firestore 规则文件 ${rulesPath} 为符号链接或越界路径`);
          } else if (!check.exists) {
            warnings.push(`firebase.json 引用的 Firestore 规则文件不存在：${rulesPath}`);
          }
        }
      }

      if (parsedCfg?.hosting) {
        const list = Array.isArray(parsedCfg.hosting) ? parsedCfg.hosting : [parsedCfg.hosting];
        const summaries = [];
        for (const item of list) {
          if (!item || typeof item !== 'object') continue;
          const site = String(item.site || item.target || '').trim();
          if (site) hostingSites.push(site);
          summaries.push({
            site: site || null,
            public: String(item.public || '').trim() || null,
            rewritesCount: Array.isArray(item.rewrites) ? item.rewrites.length : 0,
            redirectsCount: Array.isArray(item.redirects) ? item.redirects.length : 0,
          });
        }
        products.hosting = summaries;
      }

      if (parsedCfg?.functions) {
        const list = Array.isArray(parsedCfg.functions) ? parsedCfg.functions : [parsedCfg.functions];
        products.functions = list
          .filter((f) => f && typeof f === 'object')
          .map((f) => ({
            codebase: String(f.codebase || 'default'),
            source: String(f.source || 'functions'),
            runtime: String(f.runtime || '') || null,
          }));
      }

      if (parsedCfg?.storage && typeof parsedCfg.storage === 'object') {
        const storageRules = String(parsedCfg.storage.rules || '').trim();
        products.storage = { rules: storageRules || null };
        if (storageRules) {
          const check = checkSafeReferencedWorkspaceFile(rootPath, storageRules);
          if (!check.exists) {
            warnings.push(`firebase.json 引用的 Storage 规则文件不存在：${storageRules}`);
          }
        }
      }

      if (parsedCfg?.remoteconfig && typeof parsedCfg.remoteconfig === 'object') {
        products.remoteconfig = {
          template: String(parsedCfg.remoteconfig.template || '').trim() || null,
        };
      }

      if (parsedCfg?.emulators && typeof parsedCfg.emulators === 'object') {
        for (const [k, v] of Object.entries(parsedCfg.emulators)) {
          if (v && typeof v === 'object' && v.port !== undefined) {
            emulators[k] = { host: String(v.host || '127.0.0.1'), port: Number(v.port) };
          }
        }
      }
    } catch {
      warnings.push('firebase.json 不是合法的 JSON 格式');
    }
  }

  const defaultProjectId = aliases.default || Object.values(aliases)[0] || '';
  const requestedAlias = String(projectAlias || '').trim();
  let selectedProjectId = defaultProjectId;
  if (requestedAlias) {
    if (aliases[requestedAlias]) {
      selectedProjectId = aliases[requestedAlias];
    } else {
      warnings.push(`.firebaserc 中未找到别名 "${requestedAlias}"`);
    }
  }

  if (firebaseJsonFound && !firebasercFound) {
    warnings.push('已检测到 firebase.json，但缺少 .firebaserc（需通过参数或 FIREBASE_PROJECT_ID 指定项目）');
  }

  return {
    found: firebaseJsonFound || firebasercFound,
    firebaseJsonFound,
    firebasercFound,
    defaultProjectId,
    selectedProjectId,
    aliases,
    products,
    hostingSites,
    emulators,
    warnings,
  };
}

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function readSafeCredentialFile(filePath, label) {
  const resolved = path.resolve(String(filePath || '').trim());
  let st;
  try {
    st = lstatSync(resolved);
  } catch {
    throw new Error(`${label} 文件不存在或不可读`);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`${label} 必须是独立的常规文件（不允许符号链接）`);
  }
  if (st.size > MAX_CREDENTIAL_FILE_BYTES) {
    throw new Error(`${label} 文件体积超过 256 KiB 安全上限`);
  }
  return readFileSync(resolved, 'utf8');
}

function loadServiceAccountConfig() {
  const rawJson = String(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  const saPath = String(
    process.env.FIREBASE_SERVICE_ACCOUNT_PATH || process.env.GOOGLE_APPLICATION_CREDENTIALS || '',
  ).trim();
  if (!rawJson && !saPath) return null;

  let text = rawJson;
  let source = 'FIREBASE_SERVICE_ACCOUNT_JSON';
  if (!text && saPath) {
    source = process.env.FIREBASE_SERVICE_ACCOUNT_PATH
      ? 'FIREBASE_SERVICE_ACCOUNT_PATH'
      : 'GOOGLE_APPLICATION_CREDENTIALS';
    text = readSafeCredentialFile(saPath, source);
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${source} 不是有效的 Service Account JSON`);
  }
  const clientEmail = String(parsed?.client_email || '').trim();
  const privateKey = String(parsed?.private_key || '').replace(/\\n/g, '\n').trim();
  const projectId = String(parsed?.project_id || '').trim();
  const privateKeyId = String(parsed?.private_key_id || '').trim();
  const tokenUri = String(
    process.env.FIREBASE_OAUTH_TOKEN_URL || parsed?.token_uri || DEFAULT_OAUTH_TOKEN_URL,
  ).trim();

  if (!clientEmail || !privateKey) {
    throw new Error(`${source} 缺少必填字段 client_email 或 private_key`);
  }
  return { source, clientEmail, privateKey, privateKeyId, projectId, tokenUri };
}

/** 使用原生 node:crypto 生成 Google Service Account RS256 JWT。 */
export function signServiceAccountJwt(serviceAccount, options = {}) {
  const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000);
  const ttlSec = Math.min(Math.max(Number(options.ttlSec) || 3600, 60), 3600);
  const tokenUrl = assertSafeHttpBaseUrl(
    options.tokenUrl || serviceAccount.tokenUri || DEFAULT_OAUTH_TOKEN_URL,
    'FIREBASE_OAUTH_TOKEN_URL',
  );
  const header = {
    alg: 'RS256',
    typ: 'JWT',
    ...(serviceAccount.privateKeyId ? { kid: serviceAccount.privateKeyId } : {}),
  };
  const payload = {
    iss: serviceAccount.clientEmail,
    scope: options.scope || DEFAULT_FIREBASE_SCOPE,
    aud: tokenUrl,
    iat: nowSec,
    exp: nowSec + ttlSec,
  };
  const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(payload))}`;
  let keyObj;
  try {
    keyObj = crypto.createPrivateKey(serviceAccount.privateKey);
  } catch {
    throw new Error('Firebase Service Account 私钥 PEM 格式无效');
  }
  if (keyObj.asymmetricKeyType !== 'rsa') {
    throw new Error('Firebase Service Account 私钥必须为 RSA 密钥');
  }
  const signature = crypto.sign('RSA-SHA256', Buffer.from(signingInput, 'utf8'), keyObj);
  return {
    jwt: `${signingInput}.${base64UrlEncode(signature)}`,
    expiresAtMs: (nowSec + ttlSec) * 1000,
    tokenUrl,
  };
}

function getDirectAccessToken() {
  return String(
    process.env.FIREBASE_ACCESS_TOKEN ||
      process.env.GOOGLE_ACCESS_TOKEN ||
      process.env.FIREBASE_TOKEN ||
      '',
  ).trim();
}

function detectAuthPresence() {
  if (getDirectAccessToken()) {
    return { configured: true, mode: 'bearer_token' };
  }
  if (
    String(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim() ||
    String(process.env.FIREBASE_SERVICE_ACCOUNT_PATH || '').trim() ||
    String(process.env.GOOGLE_APPLICATION_CREDENTIALS || '').trim()
  ) {
    return { configured: true, mode: 'service_account' };
  }
  return { configured: false, mode: 'none' };
}

async function resolveAccessToken() {
  const direct = getDirectAccessToken();
  if (direct) return direct;

  const sa = loadServiceAccountConfig();
  if (!sa) {
    throw new Error(
      '缺少 Firebase 鉴权凭据，请配置 FIREBASE_ACCESS_TOKEN 或 FIREBASE_SERVICE_ACCOUNT_JSON / GOOGLE_APPLICATION_CREDENTIALS',
    );
  }

  const fingerprint = crypto
    .createHash('sha256')
    .update(`${sa.clientEmail}|${sa.tokenUri}|${sa.privateKey}`)
    .digest('hex')
    .slice(0, 16);

  if (
    cachedOAuthToken &&
    cachedOAuthToken.fingerprint === fingerprint &&
    Date.now() < cachedOAuthToken.expiresAtMs - 60_000
  ) {
    return cachedOAuthToken.accessToken;
  }

  const signed = signServiceAccountJwt(sa);
  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion: signed.jwt,
  }).toString();

  let res;
  try {
    res = await fetch(signed.tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'User-Agent': 'Reeve-Firebase-Plugin/1.0',
      },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new Error(`Firebase OAuth2 换票请求失败：${redactSecretText(err?.message || err)}`);
  }

  const text = await readBoundedText(res);
  let parsed = null;
  if (text && text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      if (res.ok) {
        throw new Error(`Firebase OAuth2 接口返回了非 JSON 响应 (HTTP ${res.status})`);
      }
      parsed = null;
    }
  }
  if (!res.ok) {
    const errMsg =
      (parsed && typeof parsed === 'object' && (parsed.error_description || parsed.error)) ||
      res.statusText ||
      '换票失败';
    throw new Error(`Firebase OAuth2 换票失败 (${res.status})：${redactSecretText(errMsg)}`);
  }

  const accessToken = String(parsed?.access_token || '').trim();
  if (!accessToken) {
    throw new Error('Firebase OAuth2 响应缺少 access_token');
  }
  const expiresInSec = Math.max(Number(parsed?.expires_in) || 3600, 120);
  cachedOAuthToken = {
    fingerprint,
    accessToken,
    expiresAtMs: Date.now() + expiresInSec * 1000,
  };
  return accessToken;
}

function validateResourceSegment(value, label) {
  const trimmed = String(value || '').trim();
  if (!trimmed || /[\x00-\x1f\x7f\\/?#]/.test(trimmed) || trimmed === '.' || trimmed === '..') {
    throw new Error(`${label} 包含非法字符`);
  }
  return trimmed;
}

function validateFirestorePath(rawPath, label) {
  const cleaned = String(rawPath || '').trim().replace(/^\/+|\/+$/g, '');
  if (!cleaned || /[\x00-\x1f\x7f\\?#]/.test(cleaned)) {
    throw new Error(`${label} 不能为空或包含非法字符`);
  }
  const segs = cleaned.split('/').filter(Boolean);
  if (segs.length === 0 || segs.some((s) => s === '.' || s === '..')) {
    throw new Error(`${label} 禁止包含目录穿越段`);
  }
  return segs.map((s) => encodeURIComponent(s)).join('/');
}

async function resolveProjectId(args = {}, ctx = {}) {
  const direct = String(args.projectId || '').trim();
  if (direct) return validateResourceSegment(direct, 'projectId');

  const envId = String(
    process.env.FIREBASE_PROJECT_ID ||
      process.env.GCLOUD_PROJECT ||
      process.env.GOOGLE_CLOUD_PROJECT ||
      '',
  ).trim();
  if (envId) return validateResourceSegment(envId, 'projectId');

  const local = await readLocalFirebaseConfig(projectRootFrom(ctx), args.projectAlias);
  if (local.selectedProjectId) {
    return validateResourceSegment(local.selectedProjectId, 'projectId');
  }

  try {
    const sa = loadServiceAccountConfig();
    if (sa?.projectId) return validateResourceSegment(sa.projectId, 'projectId');
  } catch {
    // 忽略此处凭据错误，交由后续请求统一报错
  }

  throw new Error('未指定 projectId，且未在环境变量或本地 .firebaserc 中检测到默认项目');
}

function getApiBase(envName, fallbackUrl) {
  return assertSafeHttpBaseUrl(process.env[envName] || fallbackUrl, envName);
}

async function firebaseRequest(baseEnvName, defaultBaseUrl, method, apiPath, options = {}) {
  const token = await resolveAccessToken();
  const baseUrl = getApiBase(baseEnvName, defaultBaseUrl);
  const url = buildSafeHttpUrl(baseUrl, apiPath, baseEnvName);

  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }
  }

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'User-Agent': 'Reeve-Firebase-Plugin/1.0',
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
    throw new Error(`Firebase 网络请求失败：${redactSecretText(err?.message || err)}`);
  }

  const text = await readBoundedText(res);
  let parsed = null;
  if (text && text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      if (res.ok) {
        throw new Error(`Firebase API 返回了非 JSON 响应 (HTTP ${res.status})`);
      }
      parsed = null;
    }
  }

  if (!res.ok) {
    const errMsg =
      (parsed && typeof parsed === 'object' && (parsed.error?.message || parsed.message)) ||
      res.statusText ||
      '请求失败';
    throw new Error(`Firebase API 错误 (${res.status})：${redactSecretText(errMsg)}`);
  }
  return parsed;
}

/** 将 Firestore Typed Value 递归解包为普通 JSON，并对敏感键名脱敏。 */
export function decodeFirestoreValue(val, keyName = '', depth = 0) {
  if (SENSITIVE_KEY_RE.test(String(keyName || ''))) {
    return '[REDACTED]';
  }
  if (!val || typeof val !== 'object') return null;
  if (depth > 8) return '[MAX_DEPTH]';

  if ('nullValue' in val) return null;
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('stringValue' in val) return redactSecretText(val.stringValue);
  if ('timestampValue' in val) return String(val.timestampValue);
  if ('referenceValue' in val) return String(val.referenceValue);
  if ('bytesValue' in val) return '[BYTES_REDACTED]';
  if ('geoPointValue' in val) {
    return {
      latitude: val.geoPointValue?.latitude ?? null,
      longitude: val.geoPointValue?.longitude ?? null,
    };
  }
  if ('arrayValue' in val) {
    const values = Array.isArray(val.arrayValue?.values) ? val.arrayValue.values : [];
    return values.map((item) => decodeFirestoreValue(item, '', depth + 1));
  }
  if ('mapValue' in val) {
    return decodeFirestoreFields(val.mapValue?.fields, depth + 1);
  }
  return null;
}

function decodeFirestoreFields(fields, depth = 0) {
  const out = {};
  if (!fields || typeof fields !== 'object') return out;
  for (const [k, v] of Object.entries(fields)) {
    out[k] = decodeFirestoreValue(v, k, depth);
  }
  return out;
}

function formatFirestoreDocument(doc) {
  const fullName = String(doc?.name || '');
  const parts = fullName.split('/');
  const id = parts[parts.length - 1] || null;
  return {
    id,
    name: fullName,
    createTime: doc?.createTime || null,
    updateTime: doc?.updateTime || null,
    fields: decodeFirestoreFields(doc?.fields),
  };
}

function sanitizeAuthUser(u) {
  const providers = Array.isArray(u?.providerUserInfo)
    ? u.providerUserInfo.map((p) => p?.providerId).filter(Boolean)
    : [];
  return {
    localId: u?.localId || null,
    email: u?.email || null,
    emailVerified: Boolean(u?.emailVerified),
    displayName: u?.displayName || null,
    disabled: Boolean(u?.disabled),
    providers,
    createdAt: u?.createdAt || null,
    lastLoginAt: u?.lastLoginAt || null,
    lastRefreshAt: u?.lastRefreshAt || null,
  };
}

export async function activate(context) {
  pluginContext = context || null;
}

export async function deactivate() {
  pluginContext = null;
  cachedOAuthToken = null;
}

export const tools = {
  async inspect_local_config(args = {}, ctx = {}) {
    const local = await readLocalFirebaseConfig(projectRootFrom(ctx), args.projectAlias);
    const auth = detectAuthPresence();
    return {
      ...local,
      authConfigured: auth.configured,
      authMode: auth.mode,
    };
  },

  async get_project_overview(args = {}, ctx = {}) {
    const local = await readLocalFirebaseConfig(projectRootFrom(ctx), args.projectAlias);
    const projectId = await resolveProjectId(args, ctx);
    const project = await firebaseRequest(
      'FIREBASE_MANAGEMENT_API_BASE_URL',
      DEFAULT_MANAGEMENT_BASE,
      'GET',
      `/projects/${encodeURIComponent(projectId)}`,
    );

    let apps = [];
    try {
      const appsRes = await firebaseRequest(
        'FIREBASE_MANAGEMENT_API_BASE_URL',
        DEFAULT_MANAGEMENT_BASE,
        'GET',
        `/projects/${encodeURIComponent(projectId)}:searchApps`,
        { query: { pageSize: 50 } },
      );
      const rawApps = Array.isArray(appsRes?.apps) ? appsRes.apps : [];
      apps = rawApps.map((a) => ({
        appId: a.appId || null,
        displayName: a.displayName || null,
        platform: a.platform || null,
        namespace: a.namespace || null,
        state: a.state || 'ACTIVE',
      }));
    } catch {
      apps = [];
    }

    return {
      projectId: project?.projectId || projectId,
      projectNumber: project?.projectNumber || null,
      displayName: project?.displayName || null,
      state: project?.state || null,
      resources: project?.resources
        ? {
            hostingSite: project.resources.hostingSite || null,
            realtimeDatabaseInstance: project.resources.realtimeDatabaseInstance || null,
            storageBucket: project.resources.storageBucket || null,
            locationId: project.resources.locationId || null,
          }
        : null,
      appsCount: apps.length,
      apps,
      localConfigFound: local.found,
      localWarnings: local.warnings,
    };
  },

  async query_firestore(args = {}, ctx = {}) {
    const projectId = await resolveProjectId(args, ctx);
    const databaseId = validateResourceSegment(args.databaseId || '(default)', 'databaseId');
    const colEncoded = validateFirestorePath(args.collectionPath, 'collectionPath');

    if (args.documentId && String(args.documentId).trim()) {
      const docEncoded = validateFirestorePath(args.documentId, 'documentId');
      const doc = await firebaseRequest(
        'FIRESTORE_API_BASE_URL',
        DEFAULT_FIRESTORE_BASE,
        'GET',
        `/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents/${colEncoded}/${docEncoded}`,
      );
      return {
        projectId,
        databaseId,
        mode: 'document',
        document: formatFirestoreDocument(doc),
      };
    }

    const pageSize = Math.min(Math.max(Number(args.pageSize) || 20, 1), 100);
    const data = await firebaseRequest(
      'FIRESTORE_API_BASE_URL',
      DEFAULT_FIRESTORE_BASE,
      'GET',
      `/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents/${colEncoded}`,
      {
        query: {
          pageSize,
          pageToken: args.pageToken,
          orderBy: args.orderBy,
        },
      },
    );
    const docs = Array.isArray(data?.documents) ? data.documents.map(formatFirestoreDocument) : [];
    return {
      projectId,
      databaseId,
      mode: 'collection',
      collectionPath: String(args.collectionPath).trim(),
      count: docs.length,
      documents: docs,
      nextPageToken: data?.nextPageToken || null,
    };
  },

  async list_hosting_releases(args = {}, ctx = {}) {
    const projectId = await resolveProjectId(args, ctx);
    const local = await readLocalFirebaseConfig(projectRootFrom(ctx));
    const pageSize = Math.min(Math.max(Number(args.pageSize) || 10, 1), 50);

    let sites = [];
    try {
      const sitesRes = await firebaseRequest(
        'FIREBASE_HOSTING_API_BASE_URL',
        DEFAULT_HOSTING_BASE,
        'GET',
        `/projects/${encodeURIComponent(projectId)}/sites`,
      );
      const rawSites = Array.isArray(sitesRes?.sites) ? sitesRes.sites : [];
      sites = rawSites.map((s) => ({
        siteId: String(s.name || '').split('/').pop() || null,
        defaultUrl: s.defaultUrl || null,
        type: s.type || null,
        appId: s.appId || null,
      }));
    } catch {
      sites = [];
    }

    const resolvedSiteId = validateResourceSegment(
      args.siteId || local.hostingSites[0] || sites[0]?.siteId || projectId,
      'siteId',
    );

    const releasesRes = await firebaseRequest(
      'FIREBASE_HOSTING_API_BASE_URL',
      DEFAULT_HOSTING_BASE,
      'GET',
      `/sites/${encodeURIComponent(resolvedSiteId)}/releases`,
      { query: { pageSize } },
    );
    const releases = Array.isArray(releasesRes?.releases) ? releasesRes.releases : [];
    return {
      projectId,
      siteId: resolvedSiteId,
      sites,
      count: releases.length,
      releases: releases.map((r) => ({
        name: r.name || null,
        type: r.type || null,
        releaseTime: r.releaseTime || null,
        releaseUser: r.releaseUser?.email || null,
        message: r.message ? redactSecretText(r.message) : null,
        versionStatus: r.version?.status || null,
        fileCount: r.version?.fileCount != null ? Number(r.version.fileCount) : null,
      })),
    };
  },

  async get_remote_config(args = {}, ctx = {}) {
    const projectId = await resolveProjectId(args, ctx);
    const includeValues = args.includeValues !== false;
    const data = await firebaseRequest(
      'FIREBASE_REMOTE_CONFIG_API_BASE_URL',
      DEFAULT_REMOTE_CONFIG_BASE,
      'GET',
      `/projects/${encodeURIComponent(projectId)}/remoteConfig`,
    );

    const conditions = Array.isArray(data?.conditions)
      ? data.conditions.map((c) => ({
          name: c.name || null,
          expression: c.expression || null,
          tagColor: c.tagColor || null,
        }))
      : [];

    const rawParams = data?.parameters && typeof data.parameters === 'object' ? data.parameters : {};
    const parameters = Object.entries(rawParams).map(([key, spec]) => {
      const sensitive = SENSITIVE_KEY_RE.test(key);
      const rawVal = spec?.defaultValue?.value;
      return {
        key,
        valueType: spec?.valueType || 'STRING',
        description: spec?.description ? redactSecretText(spec.description) : null,
        defaultValue: !includeValues
          ? undefined
          : sensitive
            ? '[REDACTED]'
            : rawVal !== undefined
              ? redactSecretText(rawVal)
              : null,
        conditionalRulesCount:
          spec?.conditionalValues && typeof spec.conditionalValues === 'object'
            ? Object.keys(spec.conditionalValues).length
            : 0,
        redacted: sensitive,
      };
    });

    const rawGroups =
      data?.parameterGroups && typeof data.parameterGroups === 'object' ? data.parameterGroups : {};
    const parameterGroups = Object.entries(rawGroups).map(([groupName, groupSpec]) => ({
      name: groupName,
      description: groupSpec?.description ? redactSecretText(groupSpec.description) : null,
      parameterKeys:
        groupSpec?.parameters && typeof groupSpec.parameters === 'object'
          ? Object.keys(groupSpec.parameters)
          : [],
    }));

    return {
      projectId,
      version: data?.version
        ? {
            versionNumber: data.version.versionNumber || null,
            updateTime: data.version.updateTime || null,
            updateOrigin: data.version.updateOrigin || null,
            updateType: data.version.updateType || null,
            updateUser: data.version.updateUser?.email || null,
            description: data.version.description ? redactSecretText(data.version.description) : null,
          }
        : null,
      conditionsCount: conditions.length,
      conditions,
      parametersCount: parameters.length,
      parameters,
      parameterGroupsCount: parameterGroups.length,
      parameterGroups,
    };
  },

  async list_auth_users(args = {}, ctx = {}) {
    const projectId = await resolveProjectId(args, ctx);
    const email = String(args.email || '').trim();

    if (email) {
      const res = await firebaseRequest(
        'FIREBASE_AUTH_API_BASE_URL',
        DEFAULT_AUTH_BASE,
        'POST',
        `/projects/${encodeURIComponent(projectId)}/accounts:lookup`,
        { body: { email: [email] } },
      );
      const users = Array.isArray(res?.users) ? res.users.map(sanitizeAuthUser) : [];
      return {
        projectId,
        mode: 'lookup',
        count: users.length,
        users,
      };
    }

    const maxResults = Math.min(Math.max(Number(args.maxResults) || 20, 1), 100);
    const res = await firebaseRequest(
      'FIREBASE_AUTH_API_BASE_URL',
      DEFAULT_AUTH_BASE,
      'GET',
      `/projects/${encodeURIComponent(projectId)}/accounts:batchGet`,
      {
        query: {
          maxResults,
          nextPageToken: args.nextPageToken,
        },
      },
    );
    const users = Array.isArray(res?.users) ? res.users.map(sanitizeAuthUser) : [];
    return {
      projectId,
      mode: 'list',
      count: users.length,
      users,
      nextPageToken: res?.nextPageToken || null,
    };
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? ctx.state : {};
      const local = await readLocalFirebaseConfig(projectRootFrom(ctx));
      const auth = detectAuthPresence();
      const lastProbe = state.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

      let badgeText = '待配置';
      let badgeTone = 'warning';
      if (lastProbe?.ok) {
        badgeText = local.warnings.length > 0 ? `${local.warnings.length} 提示` : '已连通';
        badgeTone = local.warnings.length > 0 ? 'warning' : 'success';
      } else if (lastProbe?.error) {
        badgeText = '同步异常';
        badgeTone = 'danger';
      } else if (auth.configured && local.selectedProjectId) {
        badgeText = '已绑定';
        badgeTone = 'accent';
      } else if (local.found) {
        badgeText = '本地就绪';
        badgeTone = 'neutral';
      } else if (auth.configured) {
        badgeText = '已配凭据';
        badgeTone = 'neutral';
      }

      const projectLabel =
        lastProbe?.projectId || local.selectedProjectId || process.env.FIREBASE_PROJECT_ID || '未绑定项目';
      const moduleNames = Object.keys(local.products || {});
      const projectMeta = local.found
        ? `模块: ${moduleNames.length > 0 ? moduleNames.join(', ') : '基础配置'}`
        : '未检测到 firebase.json / .firebaserc';

      let listChildren;
      if (lastProbe?.error) {
        listChildren = [
          {
            type: 'text',
            text: `云端巡检失败：${redactSecretText(lastProbe.error)}`,
            size: 'sm',
            tone: 'danger',
          },
          {
            type: 'text',
            text: '请核对 FIREBASE_ACCESS_TOKEN 或 Service Account 凭据与项目 ID 配置。',
            size: 'xs',
            tone: 'muted',
          },
        ];
      } else if (lastProbe?.ok) {
        const apps = Array.isArray(lastProbe.apps) ? lastProbe.apps.slice(0, 6) : [];
        listChildren =
          apps.length > 0
            ? apps.map((a) => ({
                type: 'list_item',
                title: `${a.displayName || a.namespace || a.appId || 'Firebase App'}`,
                subtitle: `${a.platform || 'APP'}${a.namespace ? ` · ${a.namespace}` : ''}`,
                meta: String(a.state || 'ACTIVE'),
                tone: a.state === 'ACTIVE' ? 'success' : 'warning',
                action: {
                  type: 'insert_text',
                  text: `请调用 firebase 插件核对项目 ${lastProbe.projectId} 下应用 ${a.appId} 关联的 Remote Config 与 Hosting 发布状态。`,
                },
              }))
            : [
                {
                  type: 'empty',
                  title: '项目已连通，暂无关联客户端应用',
                  subtitle: `项目名称：${lastProbe.displayName || lastProbe.projectId}`,
                },
              ];
      } else if (local.warnings.length > 0) {
        listChildren = local.warnings.slice(0, 4).map((w) => ({
          type: 'list_item',
          title: w,
          subtitle: '本地配置文件自检提示',
          meta: 'WARN',
          tone: 'warning',
        }));
      } else {
        listChildren = [
          {
            type: 'empty',
            title: auth.configured ? '点击上方按钮拉取 Firebase 项目概览' : '尚未配置 Firebase 云端凭据',
            subtitle: auth.configured
              ? '已识别本地鉴权配置，可立即只读同步项目与应用清单。'
              : '支持设置 FIREBASE_ACCESS_TOKEN 或 GOOGLE_APPLICATION_CREDENTIALS。',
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
                { type: 'text', text: '移动后端 · Firestore / Hosting / Remote Config / Auth', size: 'xs', tone: 'muted' },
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
                  label: 'Firebase 项目',
                  value: projectLabel,
                  meta: projectMeta,
                  tone: local.found ? 'accent' : 'neutral',
                },
                {
                  type: 'stat',
                  label: '云端应用',
                  value: lastProbe?.ok ? `${lastProbe.appsCount ?? 0} 个` : auth.configured ? '待同步' : '未鉴权',
                  meta: lastProbe?.ok
                    ? `Remote Config v${lastProbe.remoteConfigVersion || '-'}`
                    : auth.configured
                      ? `凭据模式: ${auth.mode}`
                      : '需配置令牌或 SA',
                  tone: lastProbe?.ok ? 'success' : auth.configured ? 'neutral' : 'warning',
                },
              ],
            },
            {
              type: 'button',
              label: '同步 Firebase 项目概览',
              variant: 'primary',
              action: { type: 'dispatch', handler: 'probe' },
            },
            {
              type: 'card',
              title: '关联客户端应用与诊断',
              subtitle: '点击应用可快速填入 Remote Config 与 Hosting 排查指令',
              gap: 6,
              children: listChildren,
            },
            {
              type: 'card',
              title: '快捷只读巡检',
              gap: 6,
              children: [
                {
                  type: 'button',
                  label: '检查 Remote Config 模板与条件',
                  variant: 'default',
                  action: {
                    type: 'insert_text',
                    text: '请调用 firebase 插件的 get_remote_config 拉取当前生效模板，列出最新版本号、条件规则与关键参数键。',
                  },
                },
                {
                  type: 'button',
                  label: '查看 Hosting 最近发布版本',
                  variant: 'quiet',
                  action: {
                    type: 'insert_text',
                    text: '请调用 firebase 插件的 list_hosting_releases 查看当前项目 Hosting 站点与最近发布记录。',
                  },
                },
                {
                  type: 'button',
                  label: '自检本地 firebase.json 与规则引用',
                  variant: 'quiet',
                  action: {
                    type: 'insert_text',
                    text: '请调用 firebase 插件的 inspect_local_config 检查 firebase.json、.firebaserc 别名与规则文件健康状态。',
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
        const overview = await tools.get_project_overview({ projectId: payload?.projectId }, ctx);
        let remoteConfigVersion = null;
        try {
          const rc = await tools.get_remote_config({ projectId: overview.projectId, includeValues: false }, ctx);
          remoteConfigVersion = rc?.version?.versionNumber || null;
        } catch {
          remoteConfigVersion = null;
        }

        nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            projectId: overview.projectId,
            displayName: overview.displayName,
            appsCount: overview.appsCount,
            apps: overview.apps.slice(0, 6),
            remoteConfigVersion,
            checkedAt: new Date().toISOString(),
          },
        };
        toast = `已同步 Firebase 项目 ${overview.projectId}（${overview.appsCount} 个客户端应用）`;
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
        toast = `Firebase 同步失败：${safeError}`;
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
