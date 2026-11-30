import crypto from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';

const DEFAULT_ASC_API_BASE = 'https://api.appstoreconnect.apple.com/v1';
const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_P8_KEY_BYTES = 64 * 1024;
const MAX_APPLE_JWT_TTL_SEC = 1200;
const DEFAULT_APPLE_JWT_TTL_SEC = 900;

let pluginContext = null;
let cachedJwt = null;

/** 对日志、错误文本中的 Bearer 令牌、JWT 和 PEM 私钥进行脱敏。 */
export function redactSecretText(text) {
  return String(text || '')
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
    .replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]+/gi, '$1***')
    .replace(/((?:token|api[_-]?key|secret|password|private_key)\s*[=:]\s*["']?)[^\s'",;}\]]+/gi, '$1***');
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
export function assertSafeHttpBaseUrl(rawUrl, label = 'APP_STORE_CONNECT_API_BASE_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'APP_STORE_CONNECT_API_BASE_URL') {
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

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function readSafePrivateKeyFile(filePath) {
  const resolved = path.resolve(String(filePath || '').trim());
  let st;
  try {
    st = lstatSync(resolved);
  } catch {
    throw new Error('APP_STORE_CONNECT_PRIVATE_KEY_PATH 指定的 .p8 文件不存在或不可读');
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('APP_STORE_CONNECT_PRIVATE_KEY_PATH 必须是独立的常规 .p8 文件（不允许符号链接）');
  }
  if (st.size > MAX_P8_KEY_BYTES) {
    throw new Error('APP_STORE_CONNECT_PRIVATE_KEY_PATH 文件体积超过 64 KiB 安全上限');
  }
  return readFileSync(resolved, 'utf8');
}

function inspectCredentialPresence() {
  const hasIssuerId = Boolean(String(process.env.APP_STORE_CONNECT_ISSUER_ID || '').trim());
  const hasKeyId = Boolean(String(process.env.APP_STORE_CONNECT_KEY_ID || '').trim());
  let keySource = 'none';
  if (String(process.env.APP_STORE_CONNECT_PRIVATE_KEY || '').trim()) {
    keySource = 'env_pem';
  } else if (String(process.env.APP_STORE_CONNECT_PRIVATE_KEY_BASE64 || '').trim()) {
    keySource = 'env_base64';
  } else if (String(process.env.APP_STORE_CONNECT_PRIVATE_KEY_PATH || '').trim()) {
    keySource = 'file_path';
  }
  return {
    configured: hasIssuerId && hasKeyId && keySource !== 'none',
    hasIssuerId,
    hasKeyId,
    keySource,
    defaultAppId: String(process.env.APP_STORE_CONNECT_DEFAULT_APP_ID || '').trim() || null,
  };
}

function loadAscCredentials() {
  const issuerId = String(process.env.APP_STORE_CONNECT_ISSUER_ID || '').trim();
  const keyId = String(process.env.APP_STORE_CONNECT_KEY_ID || '').trim();
  if (!issuerId) {
    throw new Error('缺少 App Store Connect Issuer ID，请配置环境变量 APP_STORE_CONNECT_ISSUER_ID');
  }
  if (!keyId) {
    throw new Error('缺少 App Store Connect Key ID，请配置环境变量 APP_STORE_CONNECT_KEY_ID');
  }

  let privateKeyPem = '';
  let keySource = '';
  const rawPem = String(process.env.APP_STORE_CONNECT_PRIVATE_KEY || '').trim();
  const rawB64 = String(process.env.APP_STORE_CONNECT_PRIVATE_KEY_BASE64 || '').trim();
  const keyPath = String(process.env.APP_STORE_CONNECT_PRIVATE_KEY_PATH || '').trim();

  if (rawPem) {
    privateKeyPem = rawPem.replace(/\\n/g, '\n');
    keySource = 'APP_STORE_CONNECT_PRIVATE_KEY';
  } else if (rawB64) {
    privateKeyPem = Buffer.from(rawB64, 'base64').toString('utf8').trim();
    keySource = 'APP_STORE_CONNECT_PRIVATE_KEY_BASE64';
  } else if (keyPath) {
    privateKeyPem = readSafePrivateKeyFile(keyPath).trim();
    keySource = 'APP_STORE_CONNECT_PRIVATE_KEY_PATH';
  } else {
    throw new Error(
      '缺少 App Store Connect .p8 私钥，请配置 APP_STORE_CONNECT_PRIVATE_KEY、APP_STORE_CONNECT_PRIVATE_KEY_BASE64 或 APP_STORE_CONNECT_PRIVATE_KEY_PATH',
    );
  }

  return { issuerId, keyId, privateKeyPem, keySource };
}

/**
 * 使用原生 node:crypto 生成符合 Apple App Store Connect API v1 规范的 ES256 JWT
 *（采用 IEEE P1363 64 字节 r||s 签名编码）。
 */
export function createAppStoreConnectJwt({ issuerId, keyId, privateKeyPem, nowMs, ttlSec }) {
  const cleanIssuer = String(issuerId || '').trim();
  const cleanKeyId = String(keyId || '').trim();
  if (!cleanIssuer || !cleanKeyId || !privateKeyPem) {
    throw new Error('生成 ES256 JWT 需要完整的 issuerId、keyId 与 P-256 .p8 私钥');
  }
  const nowSec = Math.floor((nowMs ?? Date.now()) / 1000);
  const clampedTtl = Math.min(Math.max(Number(ttlSec) || DEFAULT_APPLE_JWT_TTL_SEC, 60), MAX_APPLE_JWT_TTL_SEC);

  const header = {
    alg: 'ES256',
    kid: cleanKeyId,
    typ: 'JWT',
  };
  const payload = {
    iss: cleanIssuer,
    iat: nowSec,
    exp: nowSec + clampedTtl,
    aud: 'appstoreconnect-v1',
  };

  let keyObj;
  try {
    keyObj = crypto.createPrivateKey(privateKeyPem);
  } catch {
    throw new Error('App Store Connect .p8 私钥 PEM 格式无效，无法解析');
  }
  if (keyObj.asymmetricKeyType !== 'ec') {
    throw new Error('App Store Connect 私钥必须为 P-256 ECDSA (.p8) 密钥');
  }
  const curve = String(keyObj.asymmetricKeyDetails?.namedCurve || '').toLowerCase();
  if (curve && curve !== 'prime256v1' && curve !== 'p-256' && curve !== 'secp256r1') {
    throw new Error(`App Store Connect ES256 仅支持 P-256 椭圆曲线，当前曲线为 ${curve}`);
  }

  const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(payload))}`;
  const signature = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
    key: keyObj,
    dsaEncoding: 'ieee-p1363',
  });
  if (signature.byteLength !== 64) {
    throw new Error('ES256 签名长度异常，请确认为标准 P-256 私钥');
  }

  return {
    token: `${signingInput}.${base64UrlEncode(signature)}`,
    issuedAtSec: nowSec,
    expiresAtSec: nowSec + clampedTtl,
  };
}

function getBearerJwt() {
  const creds = loadAscCredentials();
  const fingerprint = crypto
    .createHash('sha256')
    .update(`${creds.issuerId}|${creds.keyId}|${creds.privateKeyPem}`)
    .digest('hex')
    .slice(0, 16);

  if (cachedJwt && cachedJwt.fingerprint === fingerprint && Date.now() < cachedJwt.expiresAtMs - 60_000) {
    return cachedJwt.token;
  }

  const signed = createAppStoreConnectJwt(creds);
  cachedJwt = {
    fingerprint,
    token: signed.token,
    expiresAtMs: signed.expiresAtSec * 1000,
  };
  return signed.token;
}

function validateId(value, label) {
  const cleaned = String(value || '').trim();
  if (!cleaned || /[\x00-\x1f\x7f\\/?#]/.test(cleaned) || cleaned === '.' || cleaned === '..') {
    throw new Error(`${label} 包含非法字符`);
  }
  return cleaned;
}

function resolveApiBaseUrl() {
  return assertSafeHttpBaseUrl(
    process.env.APP_STORE_CONNECT_API_BASE_URL || DEFAULT_ASC_API_BASE,
    'APP_STORE_CONNECT_API_BASE_URL',
  );
}

async function ascRequest(method, apiPath, options = {}) {
  const jwt = getBearerJwt();
  const baseUrl = resolveApiBaseUrl();
  const url = buildSafeHttpUrl(baseUrl, apiPath, 'APP_STORE_CONNECT_API_BASE_URL');

  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }
  }

  const headers = {
    Authorization: `Bearer ${jwt}`,
    Accept: 'application/json',
    'User-Agent': 'Reeve-AppStoreConnect-Plugin/1.0',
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
    throw new Error(`App Store Connect 网络请求失败：${redactSecretText(err?.message || err)}`);
  }

  const text = await readBoundedText(res);
  let parsed = null;
  if (text && text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      if (res.ok) {
        throw new Error(`App Store Connect API 返回了非 JSON 响应 (HTTP ${res.status})`);
      }
      parsed = null;
    }
  }

  if (!res.ok) {
    const firstErr = Array.isArray(parsed?.errors) ? parsed.errors[0] : null;
    const errMsg =
      firstErr?.detail ||
      firstErr?.title ||
      (parsed && typeof parsed === 'object' && parsed.message) ||
      res.statusText ||
      '请求失败';
    throw new Error(`App Store Connect API 错误 (${res.status})：${redactSecretText(errMsg)}`);
  }

  return parsed;
}

function indexIncluded(included) {
  const map = new Map();
  if (!Array.isArray(included)) return map;
  for (const item of included) {
    if (item?.type && item?.id) {
      map.set(`${item.type}:${item.id}`, item);
    }
  }
  return map;
}

function resolveIncluded(includedMap, relData) {
  if (!relData || typeof relData !== 'object') return null;
  if (relData.type && relData.id) {
    return includedMap.get(`${relData.type}:${relData.id}`) || null;
  }
  return null;
}

function formatBuildItem(item, includedMap) {
  const attrs = item?.attributes || {};
  const rels = item?.relationships || {};
  const preRel = resolveIncluded(includedMap, rels.preReleaseVersion?.data);
  const betaDetail = resolveIncluded(includedMap, rels.buildBetaDetail?.data);

  return {
    id: item?.id || null,
    version: attrs.version || null,
    marketingVersion: preRel?.attributes?.version || null,
    platform: preRel?.attributes?.platform || null,
    processingState: attrs.processingState || null,
    expired: Boolean(attrs.expired),
    uploadedDate: attrs.uploadedDate || null,
    expirationDate: attrs.expirationDate || null,
    minOsVersion: attrs.minOsVersion || null,
    usesNonExemptEncryption:
      attrs.usesNonExemptEncryption === undefined ? null : Boolean(attrs.usesNonExemptEncryption),
    internalBuildState: betaDetail?.attributes?.internalBuildState || null,
    externalBuildState: betaDetail?.attributes?.externalBuildState || null,
    autoNotifyEnabled:
      betaDetail?.attributes?.autoNotifyEnabled === undefined
        ? null
        : Boolean(betaDetail.attributes.autoNotifyEnabled),
  };
}

export async function activate(context) {
  pluginContext = context || null;
}

export async function deactivate() {
  pluginContext = null;
  cachedJwt = null;
}

export const tools = {
  async check_auth_status() {
    const presence = inspectCredentialPresence();
    if (!presence.configured) {
      return {
        ok: false,
        configured: false,
        hasIssuerId: presence.hasIssuerId,
        hasKeyId: presence.hasKeyId,
        keySource: presence.keySource,
        defaultAppId: presence.defaultAppId,
        message: '凭据不完整，请配置 APP_STORE_CONNECT_ISSUER_ID、APP_STORE_CONNECT_KEY_ID 与 .p8 私钥',
      };
    }
    try {
      const creds = loadAscCredentials();
      const signed = createAppStoreConnectJwt({ ...creds, ttlSec: 300 });
      return {
        ok: true,
        configured: true,
        keyId: creds.keyId,
        issuerIdSuffix: creds.issuerId.length > 6 ? `***${creds.issuerId.slice(-6)}` : '***',
        keySource: creds.keySource,
        algorithm: 'ES256',
        audience: 'appstoreconnect-v1',
        selfSignVerified: true,
        sampleExpiresAt: new Date(signed.expiresAtSec * 1000).toISOString(),
        defaultAppId: presence.defaultAppId,
      };
    } catch (err) {
      return {
        ok: false,
        configured: true,
        keySource: presence.keySource,
        defaultAppId: presence.defaultAppId,
        error: redactSecretText(err?.message || err),
      };
    }
  },

  async list_apps(args = {}) {
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 200);
    const data = await ascRequest('GET', '/apps', {
      query: {
        'filter[bundleId]': args.bundleId,
        'filter[sku]': args.sku,
        'filter[name]': args.name,
        limit,
      },
    });
    const list = Array.isArray(data?.data) ? data.data : [];
    return {
      count: list.length,
      apps: list.map((a) => ({
        id: a.id,
        name: a.attributes?.name || null,
        bundleId: a.attributes?.bundleId || null,
        sku: a.attributes?.sku || null,
        primaryLocale: a.attributes?.primaryLocale || null,
        contentRightsDeclaration: a.attributes?.contentRightsDeclaration || null,
      })),
    };
  },

  async list_builds(args = {}) {
    const appId = String(args.appId || process.env.APP_STORE_CONNECT_DEFAULT_APP_ID || '').trim();
    const limit = Math.min(Math.max(Number(args.limit) || 15, 1), 100);
    const query = {
      'filter[app]': appId ? validateId(appId, 'appId') : undefined,
      'filter[version]': args.version,
      'filter[processingState]': args.processingState,
      'filter[expired]': args.expired === undefined ? undefined : String(Boolean(args.expired)),
      include: 'preReleaseVersion,buildBetaDetail',
      sort: '-uploadedDate',
      limit,
    };
    const data = await ascRequest('GET', '/builds', { query });
    const includedMap = indexIncluded(data?.included);
    const list = Array.isArray(data?.data) ? data.data : [];
    return {
      appId: appId || null,
      count: list.length,
      builds: list.map((b) => formatBuildItem(b, includedMap)),
    };
  },

  async get_build_beta_detail(args = {}) {
    const buildId = validateId(args.buildId, 'buildId');
    const data = await ascRequest('GET', `/builds/${encodeURIComponent(buildId)}`, {
      query: {
        include: 'buildBetaDetail,preReleaseVersion,betaGroups',
      },
    });
    const includedMap = indexIncluded(data?.included);
    const build = formatBuildItem(data?.data, includedMap);
    const betaGroupsRel = Array.isArray(data?.data?.relationships?.betaGroups?.data)
      ? data.data.relationships.betaGroups.data
      : [];
    const betaGroups = betaGroupsRel
      .map((ref) => resolveIncluded(includedMap, ref))
      .filter(Boolean)
      .map((g) => ({
        id: g.id,
        name: g.attributes?.name || null,
        isInternalGroup: Boolean(g.attributes?.isInternalGroup),
        publicLinkEnabled: Boolean(g.attributes?.publicLinkEnabled),
      }));

    return {
      ...build,
      betaGroupsCount: betaGroups.length,
      betaGroups,
    };
  },

  async list_app_store_versions(args = {}) {
    const rawAppId = String(args.appId || process.env.APP_STORE_CONNECT_DEFAULT_APP_ID || '').trim();
    if (!rawAppId) {
      throw new Error('缺少 appId 参数，且未配置 APP_STORE_CONNECT_DEFAULT_APP_ID');
    }
    const appId = validateId(rawAppId, 'appId');
    const limit = Math.min(Math.max(Number(args.limit) || 15, 1), 100);
    const data = await ascRequest('GET', `/apps/${encodeURIComponent(appId)}/appStoreVersions`, {
      query: {
        'filter[platform]': args.platform,
        'filter[appStoreState]': args.appStoreState,
        include: 'build',
        limit,
      },
    });
    const includedMap = indexIncluded(data?.included);
    const list = Array.isArray(data?.data) ? data.data : [];
    return {
      appId,
      count: list.length,
      versions: list.map((v) => {
        const linkedBuild = resolveIncluded(includedMap, v.relationships?.build?.data);
        return {
          id: v.id,
          platform: v.attributes?.platform || null,
          versionString: v.attributes?.versionString || null,
          appStoreState: v.attributes?.appStoreState || null,
          releaseType: v.attributes?.releaseType || null,
          earliestReleaseDate: v.attributes?.earliestReleaseDate || null,
          createdDate: v.attributes?.createdDate || null,
          build: linkedBuild
            ? {
                id: linkedBuild.id,
                version: linkedBuild.attributes?.version || null,
                processingState: linkedBuild.attributes?.processingState || null,
              }
            : null,
        };
      }),
    };
  },

  async list_beta_groups(args = {}) {
    const appId = String(args.appId || process.env.APP_STORE_CONNECT_DEFAULT_APP_ID || '').trim();
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
    const apiPath = appId
      ? `/apps/${encodeURIComponent(validateId(appId, 'appId'))}/betaGroups`
      : '/betaGroups';
    const data = await ascRequest('GET', apiPath, {
      query: {
        'filter[isInternalGroup]':
          args.isInternalGroup === undefined ? undefined : String(Boolean(args.isInternalGroup)),
        limit,
      },
    });
    const list = Array.isArray(data?.data) ? data.data : [];
    return {
      appId: appId || null,
      count: list.length,
      betaGroups: list.map((g) => ({
        id: g.id,
        name: g.attributes?.name || null,
        isInternalGroup: Boolean(g.attributes?.isInternalGroup),
        hasAccessToAllBuilds: Boolean(g.attributes?.hasAccessToAllBuilds),
        publicLinkEnabled: Boolean(g.attributes?.publicLinkEnabled),
        publicLinkLimit: g.attributes?.publicLinkLimit ?? null,
        createdDate: g.attributes?.createdDate || null,
      })),
    };
  },

  async expire_build(args = {}) {
    const buildId = validateId(args.buildId, 'buildId');
    const data = await ascRequest('PATCH', `/builds/${encodeURIComponent(buildId)}`, {
      body: {
        data: {
          type: 'builds',
          id: buildId,
          attributes: {
            expired: true,
          },
        },
      },
    });
    return {
      ok: true,
      id: data?.data?.id || buildId,
      version: data?.data?.attributes?.version || null,
      expired: Boolean(data?.data?.attributes?.expired ?? true),
      processingState: data?.data?.attributes?.processingState || null,
    };
  },
};

function buildStateTone(state) {
  const upper = String(state || '').toUpperCase();
  if (upper === 'VALID') return 'success';
  if (upper === 'FAILED' || upper === 'INVALID') return 'danger';
  if (upper === 'PROCESSING') return 'warning';
  return 'neutral';
}

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? ctx.state : {};
      const presence = inspectCredentialPresence();
      const lastProbe = state.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

      let badgeText = '待配密钥';
      let badgeTone = 'warning';
      if (lastProbe?.ok) {
        badgeText = lastProbe.failedBuilds > 0 ? `${lastProbe.failedBuilds} 异常包` : '已连通';
        badgeTone = lastProbe.failedBuilds > 0 ? 'danger' : 'success';
      } else if (lastProbe?.error) {
        badgeText = '同步异常';
        badgeTone = 'danger';
      } else if (presence.configured) {
        badgeText = 'ES256 就绪';
        badgeTone = 'accent';
      }

      const builds = Array.isArray(lastProbe?.builds) ? lastProbe.builds.slice(0, 6) : [];
      let listChildren;
      if (lastProbe?.error) {
        listChildren = [
          {
            type: 'text',
            text: `发布状态同步失败：${redactSecretText(lastProbe.error)}`,
            size: 'sm',
            tone: 'danger',
          },
          {
            type: 'text',
            text: '请核对 Issuer ID、Key ID 与 P-256 .p8 私钥权限（需 App Manager 或以上角色）。',
            size: 'xs',
            tone: 'muted',
          },
        ];
      } else if (lastProbe?.ok) {
        listChildren =
          builds.length > 0
            ? builds.map((b) => ({
                type: 'list_item',
                title: `${b.marketingVersion ? `v${b.marketingVersion} ` : ''}(#${b.version || b.id})`,
                subtitle: `${b.platform || 'IOS'} · TestFlight: ${b.externalBuildState || b.internalBuildState || '待分发'}`,
                meta: String(b.processingState || 'UNKNOWN'),
                tone: buildStateTone(b.processingState),
                action: {
                  type: 'insert_text',
                  text: `请调用 app-store-connect 插件查看 Build ${b.id} 的 TestFlight 详情与关联测试组状态。`,
                },
              }))
            : [
                {
                  type: 'empty',
                  title: '暂无最近上传的 Builds',
                  subtitle: `账号下已识别 ${lastProbe.appsCount ?? 0} 个应用`,
                },
              ];
      } else if (!presence.configured) {
        listChildren = [
          {
            type: 'empty',
            title: '尚未完成 .p8 密钥配置',
            subtitle: '请配置 APP_STORE_CONNECT_ISSUER_ID、APP_STORE_CONNECT_KEY_ID 与 .p8 私钥。',
          },
        ];
      } else {
        listChildren = [
          {
            type: 'empty',
            title: '凭据已就绪，等待同步',
            subtitle: '点击上方按钮使用原生 ES256 JWT 拉取应用与 TestFlight 构建状态。',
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
                { type: 'text', text: 'App Store Connect · TestFlight 与审核状态', size: 'xs', tone: 'muted' },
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
                  label: 'ES256 鉴权',
                  value: presence.configured ? '已就绪' : '缺凭据',
                  meta: `私钥来源: ${presence.keySource}`,
                  tone: presence.configured ? 'accent' : 'warning',
                },
                {
                  type: 'stat',
                  label: '应用 / 构建',
                  value: lastProbe?.ok
                    ? `${lastProbe.appsCount ?? 0} / ${lastProbe.buildsCount ?? 0}`
                    : '待拉取',
                  meta: lastProbe?.ok
                    ? `异常构建 ${lastProbe.failedBuilds ?? 0} 个`
                    : presence.defaultAppId
                      ? `默认 App: ${presence.defaultAppId}`
                      : '点击按钮同步',
                  tone: lastProbe?.failedBuilds > 0 ? 'danger' : lastProbe?.ok ? 'success' : 'neutral',
                },
              ],
            },
            {
              type: 'button',
              label: '同步应用与 TestFlight 状态',
              variant: 'primary',
              action: { type: 'dispatch', handler: 'probe' },
            },
            {
              type: 'card',
              title: '最近 Builds 与处理状态',
              subtitle: '点击构建记录可快速查询 TestFlight 分发详情',
              gap: 6,
              children: listChildren,
            },
            {
              type: 'card',
              title: '快捷发布巡检',
              gap: 6,
              children: [
                {
                  type: 'button',
                  label: '检查 App Store 版本审核状态',
                  variant: 'default',
                  action: {
                    type: 'insert_text',
                    text: '请调用 app-store-connect 插件列出应用及最新 App Store 版本的审核状态，重点标注被拒或待审版本。',
                  },
                },
                {
                  type: 'button',
                  label: '查看 TestFlight Beta 测试组',
                  variant: 'quiet',
                  action: {
                    type: 'insert_text',
                    text: '请调用 app-store-connect 插件的 list_beta_groups 汇总内部与外部测试组及公开测试链接状态。',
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
        const appsRes = await tools.list_apps({ limit: 10 });
        const targetAppId = payload?.appId || process.env.APP_STORE_CONNECT_DEFAULT_APP_ID || appsRes.apps[0]?.id;
        const buildsRes = await tools.list_builds({ appId: targetAppId, limit: 6 });
        const builds = Array.isArray(buildsRes?.builds) ? buildsRes.builds : [];
        const failedBuilds = builds.filter((b) =>
          ['FAILED', 'INVALID'].includes(String(b.processingState || '').toUpperCase()),
        ).length;

        nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            appsCount: appsRes.count,
            buildsCount: buildsRes.count,
            failedBuilds,
            builds,
            checkedAt: new Date().toISOString(),
          },
        };
        toast =
          failedBuilds > 0
            ? `已同步 ${builds.length} 个构建，发现 ${failedBuilds} 个处理异常`
            : `已同步 ${appsRes.count} 个应用与 ${builds.length} 个 TestFlight 构建`;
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
        toast = `App Store Connect 同步失败：${safeError}`;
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
