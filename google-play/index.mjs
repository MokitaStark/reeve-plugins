import crypto from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';

const DEFAULT_PLAY_API_BASE = 'https://androidpublisher.googleapis.com/androidpublisher/v3';
const DEFAULT_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const ANDROID_PUBLISHER_SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_SA_FILE_BYTES = 256 * 1024;
const ANDROID_PACKAGE_RE = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/;

let pluginContext = null;
let cachedOAuthToken = null;

/** 对日志、异常和错误响应中的私钥、JWT 与 Bearer 令牌执行脱敏。 */
export function redactSecretText(text) {
  return String(text || '')
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
    .replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]+/gi, '$1***')
    .replace(/((?:access_token|refresh_token|assertion|token|api[_-]?key|secret|password|private_key)\s*[=:]\s*["']?)[^\s'",;}\]]+/gi, '$1***');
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

/** 校验目标 HTTP(S) 基础地址，阻断云元数据与保留网段 SSRF。 */
export function assertSafeHttpBaseUrl(rawUrl, label = 'GOOGLE_PLAY_API_BASE_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'GOOGLE_PLAY_API_BASE_URL') {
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

function readSafeServiceAccountFile(filePath, label) {
  const resolved = path.resolve(String(filePath || '').trim());
  let st;
  try {
    st = lstatSync(resolved);
  } catch {
    throw new Error(`${label} 文件不存在或不可读`);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`${label} 必须是独立的常规 JSON 文件（不允许符号链接）`);
  }
  if (st.size > MAX_SA_FILE_BYTES) {
    throw new Error(`${label} 文件体积超过 256 KiB 安全上限`);
  }
  return readFileSync(resolved, 'utf8');
}

function inspectCredentialPresence() {
  const defaultPackageName = String(process.env.GOOGLE_PLAY_PACKAGE_NAME || '').trim() || null;
  if (String(process.env.GOOGLE_PLAY_ACCESS_TOKEN || '').trim()) {
    return { configured: true, source: 'GOOGLE_PLAY_ACCESS_TOKEN', defaultPackageName };
  }
  if (String(process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON || '').trim()) {
    return { configured: true, source: 'GOOGLE_PLAY_SERVICE_ACCOUNT_JSON', defaultPackageName };
  }
  if (String(process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_PATH || '').trim()) {
    return { configured: true, source: 'GOOGLE_PLAY_SERVICE_ACCOUNT_PATH', defaultPackageName };
  }
  if (String(process.env.GOOGLE_APPLICATION_CREDENTIALS || '').trim()) {
    return { configured: true, source: 'GOOGLE_APPLICATION_CREDENTIALS', defaultPackageName };
  }
  return { configured: false, source: 'none', defaultPackageName };
}

function loadServiceAccount() {
  const rawJson = String(process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON || '').trim();
  const saPath = String(
    process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_PATH || process.env.GOOGLE_APPLICATION_CREDENTIALS || '',
  ).trim();
  if (!rawJson && !saPath) {
    return null;
  }

  let text = rawJson;
  let source = 'GOOGLE_PLAY_SERVICE_ACCOUNT_JSON';
  if (!text && saPath) {
    source = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_PATH
      ? 'GOOGLE_PLAY_SERVICE_ACCOUNT_PATH'
      : 'GOOGLE_APPLICATION_CREDENTIALS';
    text = readSafeServiceAccountFile(saPath, source);
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${source} 不是合法的 Service Account JSON`);
  }

  const clientEmail = String(parsed?.client_email || '').trim();
  const privateKey = String(parsed?.private_key || '').replace(/\\n/g, '\n').trim();
  const privateKeyId = String(parsed?.private_key_id || '').trim();
  const tokenUri = String(
    process.env.GOOGLE_PLAY_OAUTH_TOKEN_URL || parsed?.token_uri || DEFAULT_OAUTH_TOKEN_URL,
  ).trim();

  if (!clientEmail || !privateKey) {
    throw new Error(`${source} 缺少必填字段 client_email 或 private_key`);
  }

  return { source, clientEmail, privateKey, privateKeyId, tokenUri };
}

/**
 * 使用原生 node:crypto 生成用于换取 Google Play OAuth2 Access Token 的 RS256 JWT。
 */
export function createGoogleServiceAccountJwt(serviceAccount, options = {}) {
  const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000);
  const ttlSec = Math.min(Math.max(Number(options.ttlSec) || 3600, 60), 3600);
  const tokenUrl = assertSafeHttpBaseUrl(
    options.tokenUrl || serviceAccount.tokenUri || DEFAULT_OAUTH_TOKEN_URL,
    'GOOGLE_PLAY_OAUTH_TOKEN_URL',
  );

  const header = {
    alg: 'RS256',
    typ: 'JWT',
    ...(serviceAccount.privateKeyId ? { kid: serviceAccount.privateKeyId } : {}),
  };
  const payload = {
    iss: serviceAccount.clientEmail,
    scope: options.scope || ANDROID_PUBLISHER_SCOPE,
    aud: tokenUrl,
    iat: nowSec,
    exp: nowSec + ttlSec,
  };

  let keyObj;
  try {
    keyObj = crypto.createPrivateKey(serviceAccount.privateKey);
  } catch {
    throw new Error('Google Service Account 私钥 PEM 格式无效');
  }
  if (keyObj.asymmetricKeyType !== 'rsa') {
    throw new Error('Google Service Account 私钥必须为 RSA 密钥');
  }

  const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(payload))}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(signingInput, 'utf8'), keyObj);

  return {
    assertion: `${signingInput}.${base64UrlEncode(signature)}`,
    tokenUrl,
    issuedAtSec: nowSec,
    expiresAtSec: nowSec + ttlSec,
  };
}

async function resolveAccessToken() {
  const directToken = String(process.env.GOOGLE_PLAY_ACCESS_TOKEN || '').trim();
  if (directToken) return directToken;

  const sa = loadServiceAccount();
  if (!sa) {
    throw new Error(
      '缺少 Google Play 鉴权凭据，请配置 GOOGLE_PLAY_SERVICE_ACCOUNT_JSON / GOOGLE_PLAY_SERVICE_ACCOUNT_PATH / GOOGLE_APPLICATION_CREDENTIALS（或 GOOGLE_PLAY_ACCESS_TOKEN）',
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

  const signed = createGoogleServiceAccountJwt(sa);
  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion: signed.assertion,
  }).toString();

  let res;
  try {
    res = await fetch(signed.tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'User-Agent': 'Reeve-GooglePlay-Plugin/1.0',
      },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new Error(`Google Play OAuth2 换票请求失败：${redactSecretText(err?.message || err)}`);
  }

  const text = await readBoundedText(res);
  let parsed = null;
  if (text && text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      if (res.ok) {
        throw new Error(`Google OAuth2 令牌接口返回了非 JSON 响应 (HTTP ${res.status})`);
      }
      parsed = null;
    }
  }

  if (!res.ok) {
    const errMsg =
      (parsed && typeof parsed === 'object' && (parsed.error_description || parsed.error)) ||
      res.statusText ||
      '换票失败';
    throw new Error(`Google Play OAuth2 换票失败 (${res.status})：${redactSecretText(errMsg)}`);
  }

  const accessToken = String(parsed?.access_token || '').trim();
  if (!accessToken) {
    throw new Error('Google OAuth2 令牌响应缺少 access_token');
  }
  const expiresInSec = Math.max(Number(parsed?.expires_in) || 3600, 120);
  cachedOAuthToken = {
    fingerprint,
    accessToken,
    expiresAtMs: Date.now() + expiresInSec * 1000,
  };
  return accessToken;
}

function resolvePackageName(args = {}) {
  const pkg = String(args.packageName || process.env.GOOGLE_PLAY_PACKAGE_NAME || '').trim();
  if (!pkg) {
    throw new Error('缺少 Android 应用包名 packageName，请传入参数或配置 GOOGLE_PLAY_PACKAGE_NAME');
  }
  if (!ANDROID_PACKAGE_RE.test(pkg)) {
    throw new Error(`Android packageName 格式无效：${pkg}`);
  }
  return pkg;
}

function validateTrackName(track) {
  const cleaned = String(track || '').trim();
  if (!cleaned || /[\x00-\x1f\x7f\\/?#]/.test(cleaned) || cleaned === '.' || cleaned === '..') {
    throw new Error('track 名称非法');
  }
  return cleaned;
}

function resolvePlayApiBase() {
  return assertSafeHttpBaseUrl(
    process.env.GOOGLE_PLAY_API_BASE_URL || DEFAULT_PLAY_API_BASE,
    'GOOGLE_PLAY_API_BASE_URL',
  );
}

async function playRequest(method, apiPath, options = {}) {
  const token = await resolveAccessToken();
  const baseUrl = resolvePlayApiBase();
  const url = buildSafeHttpUrl(baseUrl, apiPath, 'GOOGLE_PLAY_API_BASE_URL');

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'User-Agent': 'Reeve-GooglePlay-Plugin/1.0',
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
    throw new Error(`Google Play API 网络请求失败：${redactSecretText(err?.message || err)}`);
  }

  const text = await readBoundedText(res);
  let parsed = null;
  if (text && text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      if (res.ok) {
        throw new Error(`Google Play API 返回了非 JSON 响应 (HTTP ${res.status})`);
      }
      parsed = null;
    }
  }

  if (!res.ok) {
    const errMsg =
      (parsed && typeof parsed === 'object' && (parsed.error?.message || parsed.message)) ||
      res.statusText ||
      '请求失败';
    throw new Error(`Google Play API 错误 (${res.status})：${redactSecretText(errMsg)}`);
  }

  return parsed;
}

/**
 * 以严格只读方式执行临时 Edit：创建 Edit -> 运行查询回调 -> 无论成败均在 finally 销毁 Edit（绝不 commit）。
 */
async function withReadOnlyEdit(packageName, fn) {
  const created = await playRequest(
    'POST',
    `/applications/${encodeURIComponent(packageName)}/edits`,
    { body: {} },
  );
  const editId = String(created?.id || '').trim();
  if (!editId) {
    throw new Error('创建只读临时 Edit 失败：服务端未返回有效 editId');
  }
  let deleted = false;
  try {
    const result = await fn(editId);
    return { editId, result, editCleanedUp: true };
  } finally {
    try {
      await playRequest(
        'DELETE',
        `/applications/${encodeURIComponent(packageName)}/edits/${encodeURIComponent(editId)}`,
      );
      deleted = true;
    } catch {
      deleted = false;
    }
    void deleted;
  }
}

function formatTrack(trackObj) {
  const releases = Array.isArray(trackObj?.releases) ? trackObj.releases : [];
  return {
    track: trackObj?.track || null,
    releases: releases.map((r) => ({
      name: r.name || null,
      status: r.status || null,
      versionCodes: Array.isArray(r.versionCodes)
        ? r.versionCodes.map((c) => Number(c)).filter((n) => Number.isFinite(n))
        : [],
      userFraction: r.userFraction !== undefined ? Number(r.userFraction) : null,
      inAppUpdatePriority: r.inAppUpdatePriority !== undefined ? Number(r.inAppUpdatePriority) : null,
      releaseNotes: Array.isArray(r.releaseNotes)
        ? r.releaseNotes.map((n) => ({
            language: n.language || null,
            text: n.text ? redactSecretText(n.text) : '',
          }))
        : [],
    })),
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
  async check_service_account() {
    const presence = inspectCredentialPresence();
    if (!presence.configured) {
      return {
        ok: false,
        configured: false,
        source: 'none',
        defaultPackageName: presence.defaultPackageName,
        tokenCached: Boolean(cachedOAuthToken && Date.now() < cachedOAuthToken.expiresAtMs - 60_000),
        message: '尚未配置 Google Play Service Account 凭据或 GOOGLE_PLAY_ACCESS_TOKEN',
      };
    }

    if (presence.source === 'GOOGLE_PLAY_ACCESS_TOKEN') {
      return {
        ok: true,
        configured: true,
        source: presence.source,
        mode: 'direct_access_token',
        defaultPackageName: presence.defaultPackageName,
        tokenCached: true,
      };
    }

    try {
      const sa = loadServiceAccount();
      const signed = createGoogleServiceAccountJwt(sa, { ttlSec: 300 });
      return {
        ok: true,
        configured: true,
        source: sa.source,
        mode: 'service_account_rs256',
        clientEmail: sa.clientEmail,
        tokenUrl: signed.tokenUrl,
        algorithm: 'RS256',
        scope: ANDROID_PUBLISHER_SCOPE,
        selfSignVerified: true,
        defaultPackageName: presence.defaultPackageName,
        tokenCached: Boolean(cachedOAuthToken && Date.now() < cachedOAuthToken.expiresAtMs - 60_000),
      };
    } catch (err) {
      return {
        ok: false,
        configured: true,
        source: presence.source,
        defaultPackageName: presence.defaultPackageName,
        error: redactSecretText(err?.message || err),
      };
    }
  },

  async list_tracks(args = {}) {
    const packageName = resolvePackageName(args);
    const filterSet =
      Array.isArray(args.tracks) && args.tracks.length > 0
        ? new Set(args.tracks.map((t) => String(t).trim().toLowerCase()))
        : null;

    const { editId, result } = await withReadOnlyEdit(packageName, async (id) => {
      const data = await playRequest(
        'GET',
        `/applications/${encodeURIComponent(packageName)}/edits/${encodeURIComponent(id)}/tracks`,
      );
      return Array.isArray(data?.tracks) ? data.tracks.map(formatTrack) : [];
    });

    const tracks = filterSet
      ? result.filter((t) => filterSet.has(String(t.track || '').toLowerCase()))
      : result;

    return {
      packageName,
      readOnlyEditId: editId,
      editDeleted: true,
      count: tracks.length,
      tracks,
    };
  },

  async get_track(args = {}) {
    const packageName = resolvePackageName(args);
    const trackName = validateTrackName(args.track);

    const { editId, result } = await withReadOnlyEdit(packageName, async (id) => {
      const data = await playRequest(
        'GET',
        `/applications/${encodeURIComponent(packageName)}/edits/${encodeURIComponent(id)}/tracks/${encodeURIComponent(trackName)}`,
      );
      return formatTrack(data);
    });

    return {
      packageName,
      readOnlyEditId: editId,
      editDeleted: true,
      ...result,
    };
  },

  async inspect_version_codes(args = {}) {
    const listRes = await tools.list_tracks({ packageName: args.packageName });
    let highestVersionCode = 0;
    const activeRollouts = [];
    const haltedReleases = [];
    const summaryByTrack = [];

    for (const track of listRes.tracks) {
      const allCodes = [];
      for (const rel of track.releases) {
        for (const code of rel.versionCodes) {
          allCodes.push(code);
          if (code > highestVersionCode) highestVersionCode = code;
        }
        if (rel.status === 'inProgress') {
          activeRollouts.push({
            track: track.track,
            name: rel.name,
            versionCodes: rel.versionCodes,
            userFraction: rel.userFraction,
          });
        } else if (rel.status === 'halted') {
          haltedReleases.push({
            track: track.track,
            name: rel.name,
            versionCodes: rel.versionCodes,
          });
        }
      }
      summaryByTrack.push({
        track: track.track,
        latestReleaseName: track.releases[0]?.name || null,
        latestStatus: track.releases[0]?.status || null,
        maxVersionCode: allCodes.length > 0 ? Math.max(...allCodes) : null,
        versionCodes: allCodes.sort((a, b) => b - a),
      });
    }

    return {
      packageName: listRes.packageName,
      tracksCount: listRes.count,
      highestVersionCode: highestVersionCode || null,
      suggestedNextVersionCode: highestVersionCode > 0 ? highestVersionCode + 1 : 1,
      activeRollouts,
      haltedReleases,
      summaryByTrack,
    };
  },

  async list_bundles(args = {}) {
    const packageName = resolvePackageName(args);
    const { editId, result } = await withReadOnlyEdit(packageName, async (id) => {
      const data = await playRequest(
        'GET',
        `/applications/${encodeURIComponent(packageName)}/edits/${encodeURIComponent(id)}/bundles`,
      );
      const list = Array.isArray(data?.bundles) ? data.bundles : [];
      return list.map((b) => ({
        versionCode: Number(b.versionCode),
        sha1: b.sha1 || null,
        sha256: b.sha256 || null,
      }));
    });

    return {
      packageName,
      readOnlyEditId: editId,
      editDeleted: true,
      count: result.length,
      bundles: result.sort((a, b) => b.versionCode - a.versionCode),
    };
  },

  async inspect_edit_overview(args = {}) {
    const packageName = resolvePackageName(args);
    const { editId, result } = await withReadOnlyEdit(packageName, async (id) => {
      const [detailsRes, tracksRes, bundlesRes] = await Promise.all([
        playRequest(
          'GET',
          `/applications/${encodeURIComponent(packageName)}/edits/${encodeURIComponent(id)}/details`,
        ).catch(() => null),
        playRequest(
          'GET',
          `/applications/${encodeURIComponent(packageName)}/edits/${encodeURIComponent(id)}/tracks`,
        ),
        playRequest(
          'GET',
          `/applications/${encodeURIComponent(packageName)}/edits/${encodeURIComponent(id)}/bundles`,
        ).catch(() => ({ bundles: [] })),
      ]);

      const tracks = Array.isArray(tracksRes?.tracks) ? tracksRes.tracks.map(formatTrack) : [];
      const bundles = Array.isArray(bundlesRes?.bundles)
        ? bundlesRes.bundles.map((b) => ({
            versionCode: Number(b.versionCode),
            sha256: b.sha256 || null,
          }))
        : [];

      const allCodes = tracks.flatMap((t) => t.releases.flatMap((r) => r.versionCodes));
      const highestVersionCode = allCodes.length > 0 ? Math.max(...allCodes) : null;

      return {
        details: detailsRes
          ? {
              defaultLanguage: detailsRes.defaultLanguage || null,
              contactEmail: detailsRes.contactEmail || null,
              contactWebsite: detailsRes.contactWebsite || null,
            }
          : null,
        highestVersionCode,
        tracksCount: tracks.length,
        tracks,
        bundlesCount: bundles.length,
        bundles,
      };
    });

    return {
      packageName,
      readOnlyEditId: editId,
      editDeleted: true,
      committed: false,
      ...result,
    };
  },

  async halt_track_release(args = {}) {
    const packageName = resolvePackageName(args);
    const trackName = validateTrackName(args.track);
    const expectedCode = args.versionCode !== undefined ? Number(args.versionCode) : null;

    const created = await playRequest(
      'POST',
      `/applications/${encodeURIComponent(packageName)}/edits`,
      { body: {} },
    );
    const editId = String(created?.id || '').trim();
    if (!editId) {
      throw new Error('创建 Edit 失败：未返回 editId');
    }

    try {
      const currentTrack = await playRequest(
        'GET',
        `/applications/${encodeURIComponent(packageName)}/edits/${encodeURIComponent(editId)}/tracks/${encodeURIComponent(trackName)}`,
      );
      const releases = Array.isArray(currentTrack?.releases) ? currentTrack.releases : [];
      let matchedCount = 0;
      const updatedReleases = releases.map((rel) => {
        if (rel.status !== 'inProgress') return rel;
        const codes = Array.isArray(rel.versionCodes) ? rel.versionCodes.map(Number) : [];
        if (expectedCode !== null && !codes.includes(expectedCode)) {
          return rel;
        }
        matchedCount += 1;
        return { ...rel, status: 'halted' };
      });

      if (matchedCount === 0) {
        throw new Error(
          expectedCode !== null
            ? `轨道 ${trackName} 中未找到包含 versionCode=${expectedCode} 的 inProgress 灰度发布`
            : `轨道 ${trackName} 当前没有正在灰度推送（inProgress）的版本发布`,
        );
      }

      const putRes = await playRequest(
        'PUT',
        `/applications/${encodeURIComponent(packageName)}/edits/${encodeURIComponent(editId)}/tracks/${encodeURIComponent(trackName)}`,
        {
          body: {
            track: trackName,
            releases: updatedReleases,
          },
        },
      );

      await playRequest(
        'POST',
        `/applications/${encodeURIComponent(packageName)}/edits/${encodeURIComponent(editId)}:commit`,
      );

      return {
        ok: true,
        packageName,
        track: trackName,
        editId,
        committed: true,
        haltedCount: matchedCount,
        releases: formatTrack(putRes).releases,
      };
    } catch (err) {
      await playRequest(
        'DELETE',
        `/applications/${encodeURIComponent(packageName)}/edits/${encodeURIComponent(editId)}`,
      ).catch(() => {});
      throw err;
    }
  },
};

function trackStatusTone(status) {
  const s = String(status || '').toLowerCase();
  if (s === 'completed') return 'success';
  if (s === 'halted') return 'danger';
  if (s === 'inprogress' || s === 'draft') return 'warning';
  return 'neutral';
}

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? ctx.state : {};
      const presence = inspectCredentialPresence();
      const lastProbe = state.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

      let badgeText = '待配凭据';
      let badgeTone = 'warning';
      if (lastProbe?.ok) {
        badgeText = lastProbe.haltedCount > 0 ? `${lastProbe.haltedCount} 已暂停` : '已连通';
        badgeTone = lastProbe.haltedCount > 0 ? 'danger' : 'success';
      } else if (lastProbe?.error) {
        badgeText = '同步异常';
        badgeTone = 'danger';
      } else if (presence.configured && presence.defaultPackageName) {
        badgeText = 'SA 就绪';
        badgeTone = 'accent';
      } else if (presence.configured) {
        badgeText = '缺包名';
        badgeTone = 'neutral';
      }

      const tracks = Array.isArray(lastProbe?.tracks) ? lastProbe.tracks.slice(0, 6) : [];
      let listChildren;
      if (lastProbe?.error) {
        listChildren = [
          {
            type: 'text',
            text: `发布轨道巡检失败：${redactSecretText(lastProbe.error)}`,
            size: 'sm',
            tone: 'danger',
          },
          {
            type: 'text',
            text: '请确认 Service Account 已在 Play Console 授予 Release Manager 权限，且包名正确。',
            size: 'xs',
            tone: 'muted',
          },
        ];
      } else if (lastProbe?.ok) {
        listChildren =
          tracks.length > 0
            ? tracks.map((t) => {
                const top = t.releases?.[0] || {};
                const fractionText =
                  top.userFraction != null ? ` · 灰度 ${Math.round(top.userFraction * 100)}%` : '';
                return {
                  type: 'list_item',
                  title: `${t.track} · ${top.name || '未命名版本'}`,
                  subtitle: `versionCodes: ${(top.versionCodes || []).join(', ') || '-'}${fractionText}`,
                  meta: String(top.status || 'EMPTY'),
                  tone: trackStatusTone(top.status),
                  action: {
                    type: 'insert_text',
                    text: `请调用 google-play 插件查看 ${lastProbe.packageName} 的 ${t.track} 轨道详细发布记录与关联 Bundles。`,
                  },
                };
              })
            : [
                {
                  type: 'empty',
                  title: '暂无发布轨道记录',
                  subtitle: `包名：${lastProbe.packageName}`,
                },
              ];
      } else if (!presence.configured) {
        listChildren = [
          {
            type: 'empty',
            title: '尚未配置 Service Account 凭据',
            subtitle: '请设置 GOOGLE_PLAY_SERVICE_ACCOUNT_PATH（或 JSON）与 GOOGLE_PLAY_PACKAGE_NAME。',
          },
        ];
      } else {
        listChildren = [
          {
            type: 'empty',
            title: '凭据已就绪，点击上方按钮只读巡检',
            subtitle: presence.defaultPackageName
              ? `目标包名：${presence.defaultPackageName}`
              : '请先配置 GOOGLE_PLAY_PACKAGE_NAME 后拉取轨道状态。',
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
                { type: 'text', text: 'Google Play · 轨道状态 / versionCode / Bundles', size: 'xs', tone: 'muted' },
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
                  label: '目标应用包名',
                  value: lastProbe?.packageName || presence.defaultPackageName || '未配置',
                  meta: `凭据来源: ${presence.source}`,
                  tone: presence.configured ? 'accent' : 'warning',
                },
                {
                  type: 'stat',
                  label: '最高 versionCode',
                  value: lastProbe?.ok ? String(lastProbe.highestVersionCode ?? '-') : '待巡检',
                  meta: lastProbe?.ok ? `Bundles ${lastProbe.bundlesCount ?? 0} 个` : '只读 Edit 零提交',
                  tone: lastProbe?.ok ? 'success' : 'neutral',
                },
              ],
            },
            {
              type: 'button',
              label: '只读巡检发布轨道与 Bundles',
              variant: 'primary',
              action: { type: 'dispatch', handler: 'probe' },
            },
            {
              type: 'card',
              title: '发布轨道状态',
              subtitle: '点击轨道可填入详细检查指令（只读 Edit 自动清理）',
              gap: 6,
              children: listChildren,
            },
            {
              type: 'card',
              title: '快捷发布核查',
              gap: 6,
              children: [
                {
                  type: 'button',
                  label: '检查最高 versionCode 与灰度占比',
                  variant: 'default',
                  action: {
                    type: 'insert_text',
                    text: '请调用 google-play 插件的 inspect_version_codes 汇总所有轨道最高 versionCode、下一个建议版本号以及正在灰度的发布。',
                  },
                },
                {
                  type: 'button',
                  label: '检查已上传 App Bundles 指纹',
                  variant: 'quiet',
                  action: {
                    type: 'insert_text',
                    text: '请调用 google-play 插件的 list_bundles 检查最新上传的 .aab versionCode 与 SHA-256 校验值。',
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
        const overview = await tools.inspect_edit_overview({ packageName: payload?.packageName });
        const haltedCount = overview.tracks.reduce(
          (acc, t) => acc + t.releases.filter((r) => r.status === 'halted').length,
          0,
        );

        nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            packageName: overview.packageName,
            highestVersionCode: overview.highestVersionCode,
            tracksCount: overview.tracksCount,
            bundlesCount: overview.bundlesCount,
            haltedCount,
            tracks: overview.tracks.slice(0, 6),
            checkedAt: new Date().toISOString(),
          },
        };
        toast = `已完成 ${overview.packageName} 只读巡检（${overview.tracksCount} 条轨道，最高 versionCode ${overview.highestVersionCode ?? '-'}）`;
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
        toast = `Google Play 巡检失败：${safeError}`;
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
