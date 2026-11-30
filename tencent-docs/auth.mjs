import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_BASE_URL = 'https://docs.qq.com';
const DEFAULT_OAUTH_PORT = 43821;
const OAUTH_PENDING_TTL_MS = 5 * 60 * 1000;
const REFRESH_SKEW_MS = 5 * 60 * 1000;

let pendingSession = null;
let refreshInFlight = null;

function isLoopbackHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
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
  if (h.startsWith('169.254.') || h.startsWith('0.')) return true;
  if (/^fe[89ab][0-9a-f]:/i.test(h) || h.startsWith('::ffff:')) return true;
  return false;
}

function assertSafeEndpointUrl(raw, label) {
  let u;
  try {
    u = new URL(String(raw || '').trim());
  } catch {
    throw new Error(`${label} 格式无效`);
  }
  if (u.username || u.password) {
    throw new Error(`${label} 不允许携带用户信息`);
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isBlockedMetadataOrLinkLocalHost(host)) {
    throw new Error(`${label} 禁止指向云厂商元数据地址或保留地址`);
  }
  if (u.protocol === 'https:') return u.toString().replace(/\/+$/, '');
  if (u.protocol === 'http:' && isLoopbackHost(host)) return u.toString().replace(/\/+$/, '');
  throw new Error(`${label} 仅允许 https:// 地址（本机调试允许回环 http://）`);
}

function assertSafeRedirectUri(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    throw new Error('redirectUri 格式无效，请填写完整的 http(s):// 回调地址');
  }
  if (u.username || u.password || u.hash) {
    throw new Error('redirectUri 不允许包含用户信息或片段标识符');
  }
  if (u.protocol === 'https:' && u.hostname) return u.toString();
  if (u.protocol === 'http:' && isLoopbackHost(u.hostname)) return u.toString();
  throw new Error('redirectUri 仅允许本机回环 http:// 或 https:// 地址');
}

function assertSafeOAuthScope(raw) {
  const scope = String(raw || 'all').trim() || 'all';
  if (scope.length > 256 || /[\r\n\0]/.test(scope)) {
    throw new Error('OAuth scope 参数包含非法字符或超出长度上限');
  }
  return scope;
}

export function getApiBase() {
  const raw = String(process.env.TENCENT_DOCS_API_BASE_URL || DEFAULT_BASE_URL)
    .trim()
    .replace(/\/+$/, '');
  const normalized = raw.replace(/\/openapi$/i, '') || DEFAULT_BASE_URL;
  return assertSafeEndpointUrl(normalized, '腾讯文档 API 地址');
}

export function getCredentialsFilePath() {
  const override = String(process.env.TENCENT_DOCS_CREDENTIALS_FILE || '').trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), '.reeve', 'credentials', 'tencent-docs.json');
}

function assertNotSymlinkPath(targetPath, label) {
  let st = null;
  try {
    st = fs.lstatSync(targetPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`${label}禁止使用符号链接路径`);
  }
}

function readSavedCredentialsRaw() {
  const filePath = getCredentialsFilePath();
  try {
    assertNotSymlinkPath(path.dirname(filePath), '凭据目录');
    assertNotSymlinkPath(filePath, '凭据文件');
  } catch {
    return null;
  }
  if (!fs.existsSync(filePath)) {
    return null;
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeSavedCredentials(data) {
  const filePath = getCredentialsFilePath();
  const dir = path.dirname(filePath);
  assertNotSymlinkPath(dir, '凭据目录');
  assertNotSymlinkPath(filePath, '凭据文件');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertNotSymlinkPath(dir, '凭据目录');
  const realDir = fs.realpathSync(dir);
  const safeFilePath = path.join(realDir, path.basename(filePath));
  assertNotSymlinkPath(safeFilePath, '凭据文件');
  try {
    fs.chmodSync(realDir, 0o700);
  } catch {
    // 某些文件系统不支持 chmod 时忽略
  }

  const tmpPath = `${safeFilePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {
    // 忽略平台权限差异
  }
  fs.renameSync(tmpPath, safeFilePath);
  try {
    fs.chmodSync(safeFilePath, 0o600);
  } catch {
    // 忽略平台权限差异
  }
}

function removeSavedCredentialsFile() {
  const filePath = getCredentialsFilePath();
  try {
    assertNotSymlinkPath(path.dirname(filePath), '凭据目录');
    assertNotSymlinkPath(filePath, '凭据文件');
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // 忽略删除异常
  }
}

function escapeHtml(raw) {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildCallbackHtml({ ok, title, detail }) {
  const safeTitle = escapeHtml(title);
  const safeDetail = escapeHtml(detail);
  const color = ok ? '#15803d' : '#b91c1c';
  const badge = ok ? '授权成功' : '授权未完成';
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>腾讯文档授权 - Reeve</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #f5f7fb; color: #111827; margin: 0; padding: 40px 16px; }
    .card { max-width: 460px; margin: 0 auto; background: #ffffff; border-radius: 14px; padding: 28px; box-shadow: 0 8px 28px rgba(15, 23, 42, 0.08); border: 1px solid #e5e7eb; }
    .tag { display: inline-block; font-size: 12px; font-weight: 600; color: ${color}; background: rgba(30, 111, 255, 0.08); padding: 4px 10px; border-radius: 999px; margin-bottom: 12px; }
    h1 { font-size: 20px; margin: 0 0 10px; }
    p { font-size: 14px; line-height: 1.6; color: #4b5563; margin: 0; }
  </style>
</head>
<body>
  <div class="card">
    <div class="tag">${escapeHtml(badge)}</div>
    <h1>${safeTitle}</h1>
    <p>${safeDetail}</p>
  </div>
</body>
</html>`;
}

function sendCallbackHtml(res, statusCode, bodyObj) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(buildCallbackHtml(bodyObj));
}

function timingSafeMatch(expected, actual) {
  const a = Buffer.from(String(expected || ''), 'utf8');
  const b = Buffer.from(String(actual || ''), 'utf8');
  if (a.length === 0 || a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

/** 收集内存中已知全部敏感字段以做兜底脱敏，严禁泄露任意密钥明文。 */
export function sanitizeTencentDocsMessage(raw) {
  let msg = String(raw || '');
  const saved = readSavedCredentialsRaw();
  const secrets = [
    process.env.TENCENT_DOCS_ACCESS_TOKEN,
    process.env.TENCENT_DOCS_CLIENT_ID,
    process.env.TENCENT_DOCS_CLIENT_SECRET,
    process.env.TENCENT_DOCS_OPEN_ID,
    process.env.TENCENT_DOCS_REFRESH_TOKEN,
    saved?.accessToken,
    saved?.refreshToken,
    saved?.clientId,
    saved?.clientSecret,
    saved?.openId,
    pendingSession?.clientId,
    pendingSession?.clientSecret,
    pendingSession?.state,
    pendingSession?.codeVerifier,
  ]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);

  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }

  return msg
    .replace(/\b(?:Access-Token|Client-Id|Client-Secret|Open-Id|Cookie|Set-Cookie)\s*[:=]\s*[^\s"',;)]+/gi, (match) => {
      const idx = match.search(/[:=]/);
      return `${match.slice(0, idx + 1)} ***`;
    })
    .replace(/([?&](?:client_secret|access_token|refresh_token|code)=)[^&\s"']+/gi, '$1***')
    .replace(/(\bBearer\s+\S+)/gi, 'Bearer ***');
}

function closePendingSession() {
  if (!pendingSession) return;
  const current = pendingSession;
  pendingSession = null;
  if (current.timer) {
    clearTimeout(current.timer);
    current.timer = null;
  }
  if (current.server) {
    try {
      current.server.close();
    } catch {
      // 忽略关闭异常
    }
    current.server = null;
  }
}

export async function cleanupAuthResources() {
  closePendingSession();
  refreshInFlight = null;
}

function resolveEnvOpenApiCredentials() {
  const accessToken = String(process.env.TENCENT_DOCS_ACCESS_TOKEN || '').trim();
  const clientId = String(process.env.TENCENT_DOCS_CLIENT_ID || '').trim();
  const openId = String(process.env.TENCENT_DOCS_OPEN_ID || '').trim();
  const missing = [];
  if (!accessToken) missing.push('TENCENT_DOCS_ACCESS_TOKEN');
  if (!clientId) missing.push('TENCENT_DOCS_CLIENT_ID');
  if (!openId) missing.push('TENCENT_DOCS_OPEN_ID');
  return {
    ready: missing.length === 0,
    accessToken,
    clientId,
    openId,
    missing,
  };
}

function resolveMergedOAuthRecord() {
  const saved = readSavedCredentialsRaw();
  const envClientId = String(process.env.TENCENT_DOCS_CLIENT_ID || '').trim();
  const envClientSecret = String(process.env.TENCENT_DOCS_CLIENT_SECRET || '').trim();
  const envRedirectUri = String(process.env.TENCENT_DOCS_OAUTH_REDIRECT_URI || '').trim();

  const clientId = envClientId || String(saved?.clientId || '').trim();
  const clientSecret = envClientSecret || String(saved?.clientSecret || '').trim();
  const redirectUri = envRedirectUri || String(saved?.redirectUri || '').trim();
  const accessToken = String(saved?.accessToken || '').trim();
  const refreshToken = String(saved?.refreshToken || '').trim();
  const openId = String(saved?.openId || '').trim();
  const expiresAt = typeof saved?.expiresAt === 'number' && Number.isFinite(saved.expiresAt) ? saved.expiresAt : null;
  const scope = String(saved?.scope || '').trim();
  const updatedAt = saved?.updatedAt || null;

  return {
    clientId,
    clientSecret,
    redirectUri,
    accessToken,
    refreshToken,
    openId,
    expiresAt,
    scope,
    updatedAt,
    ready: Boolean(accessToken && clientId && openId),
    hasAppConfig: Boolean(clientId && clientSecret),
  };
}

/** 纯只读状态检查：仅输出布尔状态、过期时间戳与来源，绝不返回任何明文凭据。 */
export function inspectOpenApiAuthStatus() {
  const envCreds = resolveEnvOpenApiCredentials();
  const oauth = resolveMergedOAuthRecord();
  const now = Date.now();
  const isExpired = Boolean(oauth.expiresAt && oauth.expiresAt <= now);
  const willExpireSoon = Boolean(oauth.expiresAt && oauth.expiresAt - now <= REFRESH_SKEW_MS);

  const source = envCreds.ready ? 'env' : oauth.ready ? 'oauth' : 'none';
  const ready = envCreds.ready || oauth.ready;
  const hasCustomBase = Boolean(String(process.env.TENCENT_DOCS_API_BASE_URL || '').trim());

  return {
    ready,
    source,
    hasEnvCredentials: envCreds.ready,
    missingEnv: envCreds.missing,
    hasSavedOAuth: oauth.ready,
    hasAppConfig: oauth.hasAppConfig,
    hasRefreshToken: Boolean(oauth.refreshToken),
    expiresAt: oauth.expiresAt ? new Date(oauth.expiresAt).toISOString() : null,
    isExpired,
    willExpireSoon,
    scope: oauth.scope || null,
    updatedAt: oauth.updatedAt,
    pendingOAuth: pendingSession
      ? {
          active: true,
          redirectUri: pendingSession.redirectUri,
          loopbackListening: Boolean(pendingSession.server),
          expiresAt: new Date(pendingSession.expiresAt).toISOString(),
        }
      : null,
    hasCustomBase,
  };
}

const MAX_OAUTH_RESPONSE_BYTES = 2 * 1024 * 1024;

async function readBoundedOAuthJson(res, maxBytes = MAX_OAUTH_RESPONSE_BYTES) {
  if (!res?.body || typeof res.body.getReader !== 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`OAuth 响应体超过 ${maxBytes} 字节安全上限`);
    }
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      return null;
    }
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
        throw new Error(`OAuth 响应体超过 ${maxBytes} 字节安全上限`);
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  const text = Buffer.concat(chunks, total).toString('utf8');
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function requestOAuthToken(params) {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      body.set(key, String(value));
    }
  }

  let res;
  try {
    res = await fetch(`${getApiBase()}/oauth/v2/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'User-Agent': 'Reeve-TencentDocs-Plugin/1.2',
      },
      body: body.toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(12_000),
    });
  } catch (err) {
    throw new Error(`请求腾讯文档 OAuth 令牌接口失败：${sanitizeTencentDocsMessage(err?.message || err)}`);
  }

  const parsed = await readBoundedOAuthJson(res);
  const accessToken = String(parsed?.access_token || '').trim();
  if (!res.ok || !accessToken || parsed?.error || (typeof parsed?.ret === 'number' && parsed.ret !== 0)) {
    const rawErr = parsed?.error_description || parsed?.msg || parsed?.error || res.statusText || '未知错误';
    throw new Error(`腾讯文档 OAuth 换取/刷新令牌失败 (${res.status})：${sanitizeTencentDocsMessage(rawErr)}`);
  }

  const expiresInSec = Number(parsed?.expires_in);
  const expiresAt = Number.isFinite(expiresInSec) && expiresInSec > 0
    ? Date.now() + expiresInSec * 1000
    : Date.now() + 30 * 24 * 3600 * 1000;

  return {
    accessToken,
    refreshToken: String(parsed?.refresh_token || '').trim(),
    openId: String(parsed?.user_id || parsed?.open_id || parsed?.openid || '').trim(),
    scope: String(parsed?.scope || '').trim(),
    expiresAt,
  };
}

async function refreshOAuthTokenLocked() {
  if (refreshInFlight) {
    return refreshInFlight;
  }
  refreshInFlight = (async () => {
    const oauth = resolveMergedOAuthRecord();
    if (!oauth.refreshToken) {
      throw new Error('缺少 refresh_token，无法自动刷新腾讯文档访问令牌，请重新授权登录');
    }
    if (!oauth.clientId || !oauth.clientSecret) {
      throw new Error('缺少 OAuth 应用凭据（Client-Id / Client-Secret），无法自动刷新令牌');
    }

    const tokenData = await requestOAuthToken({
      client_id: oauth.clientId,
      client_secret: oauth.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: oauth.refreshToken,
    });

    const nextRecord = {
      clientId: oauth.clientId,
      clientSecret: oauth.clientSecret,
      redirectUri: oauth.redirectUri || undefined,
      accessToken: tokenData.accessToken,
      refreshToken: tokenData.refreshToken || oauth.refreshToken,
      openId: tokenData.openId || oauth.openId,
      scope: tokenData.scope || oauth.scope,
      expiresAt: tokenData.expiresAt,
      updatedAt: new Date().toISOString(),
    };
    writeSavedCredentials(nextRecord);
    return nextRecord;
  })();

  try {
    return await refreshInFlight;
  } finally {
    refreshInFlight = null;
  }
}

/** 获取有效 OpenAPI 鉴权请求头，支持 OAuth 令牌过期前自动刷新。 */
export async function getOpenApiAuthHeaders(options = {}) {
  const forceRefresh = Boolean(options.forceRefresh);
  const envCreds = resolveEnvOpenApiCredentials();
  if (envCreds.ready) {
    return {
      source: 'env',
      headers: {
        'Access-Token': envCreds.accessToken,
        'Client-Id': envCreds.clientId,
        'Open-Id': envCreds.openId,
      },
      canRefresh: false,
    };
  }

  let oauth = resolveMergedOAuthRecord();
  if (!oauth.ready) {
    throw new Error('未完成腾讯文档开放平台 OAuth 授权（也未检测到完整环境变量）');
  }

  const needsRefresh = forceRefresh || (oauth.expiresAt !== null && oauth.expiresAt - Date.now() <= REFRESH_SKEW_MS);
  if (needsRefresh && oauth.refreshToken && oauth.clientId && oauth.clientSecret) {
    oauth = await refreshOAuthTokenLocked();
  } else if (forceRefresh) {
    throw new Error('当前 OAuth 会话无 refresh_token 或应用密钥，无法刷新，请重新登录');
  }

  if (!oauth.openId) {
    throw new Error('已保存的 OAuth 凭据缺少 Open-Id，请重新授权登录或补充 TENCENT_DOCS_OPEN_ID');
  }

  return {
    source: 'oauth',
    headers: {
      'Access-Token': oauth.accessToken,
      'Client-Id': oauth.clientId,
      'Open-Id': oauth.openId,
    },
    canRefresh: Boolean(oauth.refreshToken && oauth.clientId && oauth.clientSecret),
  };
}

function buildAuthorizeUrl({ clientId, redirectUri, state, scope, codeChallenge }) {
  const url = new URL(`${getApiBase()}/oauth/v2/authorize`);
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', scope || 'all');
  url.searchParams.set('state', state);
  if (codeChallenge) {
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
  }
  return url.toString();
}

function tryListenLoopback(host, port, callbackPath) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', `http://${host}:${port || 80}`);
        if (req.method !== 'GET' || reqUrl.pathname !== callbackPath) {
          sendCallbackHtml(res, 404, {
            ok: false,
            title: '无效的回调路径',
            detail: '请回到 Reeve 点击「OAuth 开放平台授权」重新发起登录。',
          });
          return;
        }

        const session = pendingSession;
        if (!session || session.expiresAt <= Date.now()) {
          closePendingSession();
          sendCallbackHtml(res, 400, {
            ok: false,
            title: '授权会话已过期',
            detail: '本次登录请求已超时（5 分钟），请返回 Reeve 重新发起授权。',
          });
          return;
        }

        const oauthError = reqUrl.searchParams.get('error');
        if (oauthError) {
          const desc = reqUrl.searchParams.get('error_description') || oauthError;
          closePendingSession();
          sendCallbackHtml(res, 400, {
            ok: false,
            title: '未通过授权确认',
            detail: `腾讯文档返回授权取消或拒绝：${sanitizeTencentDocsMessage(desc)}`,
          });
          return;
        }

        const stateParam = reqUrl.searchParams.get('state') || '';
        if (!timingSafeMatch(session.state, stateParam)) {
          sendCallbackHtml(res, 400, {
            ok: false,
            title: '安全校验失败（state 不匹配）',
            detail: '检测到回调参数与当前会话不一致，已拒绝写入凭据，请重试授权。',
          });
          return;
        }

        const code = String(reqUrl.searchParams.get('code') || '').trim();
        if (!code) {
          sendCallbackHtml(res, 400, {
            ok: false,
            title: '缺少授权码（code）',
            detail: '回调地址未携带有效的 code 参数，请回到 Reeve 重新授权。',
          });
          return;
        }

        const tokenData = await requestOAuthToken({
          client_id: session.clientId,
          client_secret: session.clientSecret,
          redirect_uri: session.redirectUri,
          grant_type: 'authorization_code',
          code,
          code_verifier: session.codeVerifier,
        });

        const existing = readSavedCredentialsRaw();
        const resolvedOpenId = tokenData.openId || String(process.env.TENCENT_DOCS_OPEN_ID || existing?.openId || '').trim();
        if (!resolvedOpenId) {
          throw new Error('授权回包缺少 user_id/open_id，无法绑定用户身份');
        }

        writeSavedCredentials({
          clientId: session.clientId,
          clientSecret: session.clientSecret,
          redirectUri: session.redirectUri,
          accessToken: tokenData.accessToken,
          refreshToken: tokenData.refreshToken || '',
          openId: resolvedOpenId,
          scope: tokenData.scope || 'all',
          expiresAt: tokenData.expiresAt,
          updatedAt: new Date().toISOString(),
        });

        closePendingSession();
        sendCallbackHtml(res, 200, {
          ok: true,
          title: '腾讯文档授权成功',
          detail: '访问令牌与自动刷新凭据已安全保存至本地（0600 权限）。您可以关闭此标签页并返回 Reeve。',
        });
      } catch (err) {
        closePendingSession();
        sendCallbackHtml(res, 500, {
          ok: false,
          title: '换取令牌失败',
          detail: sanitizeTencentDocsMessage(err?.message || err),
        });
      }
    });

    server.once('error', (err) => {
      resolve({ ok: false, error: err?.message || String(err) });
    });

    server.listen(port, host || '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        ok: true,
        server,
        port: typeof addr === 'object' && addr ? addr.port : port,
      });
    });
  });
}

function saveAppConfigSafely({ clientId, clientSecret, redirectUri }) {
  const prev = readSavedCredentialsRaw();
  const sameClient = prev && String(prev.clientId || '').trim() === clientId;
  writeSavedCredentials({
    ...(sameClient ? prev : {}),
    clientId,
    clientSecret,
    redirectUri: redirectUri || (sameClient ? prev?.redirectUri : undefined),
    updatedAt: new Date().toISOString(),
  });
}

/** 启动腾讯文档开放平台 OAuth 2.0 授权流程，优先绑定本地回环回调端口。 */
export async function startOAuthLogin(options = {}) {
  const oauth = resolveMergedOAuthRecord();
  const clientId = String(options.clientId || oauth.clientId || '').trim();
  const clientSecret = String(options.clientSecret || oauth.clientSecret || '').trim();
  const rawRedirect = String(options.redirectUri || process.env.TENCENT_DOCS_OAUTH_REDIRECT_URI || oauth.redirectUri || '').trim();
  const scope = assertSafeOAuthScope(options.scope);

  if (!clientId || !clientSecret) {
    throw new Error(
      '缺少腾讯文档开放平台应用的 Client-Id 或 Client-Secret。若您尚未申请开放平台应用，可直接改用「微信/QQ 浏览器扫码登录」免配置读取文档。',
    );
  }
  const explicitRedirect = assertSafeRedirectUri(rawRedirect);
  getApiBase();

  closePendingSession();
  saveAppConfigSafely({ clientId, clientSecret, redirectUri: explicitRedirect });

  const state = crypto.randomBytes(16).toString('hex');
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  let redirectUri = explicitRedirect;
  let loopbackServer = null;

  if (!redirectUri) {
    const rawEnvPort = String(process.env.TENCENT_DOCS_OAUTH_PORT || '').trim();
    const preferredPort = rawEnvPort !== '' ? Number(rawEnvPort) : DEFAULT_OAUTH_PORT;
    let bound = Number.isFinite(preferredPort) && preferredPort >= 0
      ? await tryListenLoopback('127.0.0.1', preferredPort, '/callback')
      : { ok: false };
    if (!bound.ok && preferredPort !== 0) {
      bound = await tryListenLoopback('127.0.0.1', 0, '/callback');
    }
    if (!bound.ok) {
      throw new Error(`启动本地 OAuth 回调服务失败：${bound.error || '端口绑定受限'}`);
    }
    loopbackServer = bound.server;
    redirectUri = `http://127.0.0.1:${bound.port}/callback`;
  } else {
    const parsedRedirect = new URL(redirectUri);
    const host = parsedRedirect.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (parsedRedirect.protocol === 'http:' && isLoopbackHost(host)) {
      const bindHost = host === '::1' ? '::1' : '127.0.0.1';
      const requestedPort = parsedRedirect.port ? Number(parsedRedirect.port) : 0;
      const callbackPath = parsedRedirect.pathname || '/callback';
      const bound = await tryListenLoopback(bindHost, requestedPort, callbackPath);
      if (bound.ok) {
        loopbackServer = bound.server;
        parsedRedirect.port = String(bound.port);
        redirectUri = parsedRedirect.toString();
      }
    }
  }

  const expiresAt = Date.now() + OAUTH_PENDING_TTL_MS;
  const authorizeUrl = buildAuthorizeUrl({ clientId, redirectUri, state, scope, codeChallenge });
  const timer = setTimeout(() => {
    closePendingSession();
  }, OAUTH_PENDING_TTL_MS);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  pendingSession = {
    clientId,
    clientSecret,
    redirectUri,
    state,
    codeVerifier,
    scope,
    expiresAt,
    server: loopbackServer,
    timer,
  };

  return {
    ok: true,
    status: 'pending',
    authorizeUrl,
    redirectUri,
    loopbackListening: Boolean(loopbackServer),
    expiresInSec: Math.round(OAUTH_PENDING_TTL_MS / 1000),
  };
}

/** 通过手动粘贴授权码或完整回调 URL 完成 OAuth 2.0 授权。 */
export async function completeOAuthLogin(options = {}) {
  const codeOrUrl = String(options.codeOrUrl || options.code || '').trim();
  if (!codeOrUrl) {
    throw new Error('请传入授权码 code 或浏览器跳转后的完整回调 URL');
  }

  const oauth = resolveMergedOAuthRecord();
  const session = pendingSession;
  const clientId = String(options.clientId || session?.clientId || oauth.clientId || '').trim();
  const clientSecret = String(options.clientSecret || session?.clientSecret || oauth.clientSecret || '').trim();
  let redirectUri = String(options.redirectUri || session?.redirectUri || oauth.redirectUri || '').trim();

  if (!clientId || !clientSecret) {
    throw new Error('缺少 OAuth 应用凭据（Client-Id / Client-Secret），请先填写或配置环境变量');
  }

  let code = codeOrUrl;
  let stateParam = '';
  let isCallbackUrl = false;
  if (/^https?:\/\//i.test(codeOrUrl) || codeOrUrl.includes('code=')) {
    isCallbackUrl = true;
    let parsedUrl;
    try {
      parsedUrl = /^https?:\/\//i.test(codeOrUrl)
        ? new URL(codeOrUrl)
        : new URL(`http://127.0.0.1/callback?${codeOrUrl.replace(/^\?/, '')}`);
    } catch {
      throw new Error('回调链接格式无效，未能解析 code 参数');
    }
    const errParam = parsedUrl.searchParams.get('error');
    if (errParam) {
      throw new Error(`腾讯文档 OAuth 授权失败：${sanitizeTencentDocsMessage(parsedUrl.searchParams.get('error_description') || errParam)}`);
    }
    code = String(parsedUrl.searchParams.get('code') || '').trim();
    stateParam = String(parsedUrl.searchParams.get('state') || '').trim();
    if (!redirectUri && /^https?:\/\//i.test(codeOrUrl)) {
      redirectUri = `${parsedUrl.origin}${parsedUrl.pathname}`;
    }
  }

  if (!code) {
    throw new Error('未能从输入中解析有效的授权码 code');
  }

  if ((session || isCallbackUrl) && (!session || !timingSafeMatch(session.state, stateParam))) {
    throw new Error('缺少或无效的回调 state 参数，请粘贴完整回调链接或重新发起授权');
  }

  if (!redirectUri) {
    redirectUri = `http://127.0.0.1:${DEFAULT_OAUTH_PORT}/callback`;
  } else {
    redirectUri = assertSafeRedirectUri(redirectUri);
  }

  const tokenData = await requestOAuthToken({
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
    code,
    ...(session?.codeVerifier ? { code_verifier: session.codeVerifier } : {}),
  });

  const existing = readSavedCredentialsRaw();
  const resolvedOpenId = tokenData.openId || String(process.env.TENCENT_DOCS_OPEN_ID || existing?.openId || '').trim();
  if (!resolvedOpenId) {
    throw new Error('OAuth 响应未包含 user_id/open_id，且未配置 TENCENT_DOCS_OPEN_ID');
  }

  const savedAt = new Date().toISOString();
  writeSavedCredentials({
    clientId,
    clientSecret,
    redirectUri,
    accessToken: tokenData.accessToken,
    refreshToken: tokenData.refreshToken || '',
    openId: resolvedOpenId,
    scope: tokenData.scope || 'all',
    expiresAt: tokenData.expiresAt,
    updatedAt: savedAt,
  });

  closePendingSession();

  return {
    ok: true,
    status: 'authorized',
    hasRefreshToken: Boolean(tokenData.refreshToken),
    expiresAt: new Date(tokenData.expiresAt).toISOString(),
    scope: tokenData.scope || 'all',
    updatedAt: savedAt,
  };
}

export async function logoutOAuth() {
  closePendingSession();
  refreshInFlight = null;
  removeSavedCredentialsFile();
  return { ok: true };
}
