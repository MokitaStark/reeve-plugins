import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const DEFAULT_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DEFAULT_OAUTH_PORT = 43822;
const OAUTH_PENDING_TTL_MS = 5 * 60 * 1000;
const REFRESH_SKEW_MS = 5 * 60 * 1000;
const DEFAULT_SCOPES = [
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/documents',
  'https://www.googleapis.com/auth/spreadsheets',
].join(' ');

let pendingSession = null;
let refreshInFlight = null;

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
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

function assertSafeOAuthEndpoint(raw, label) {
  let u;
  try {
    u = new URL(String(raw || '').trim());
  } catch {
    throw new Error(`${label} 地址格式无效`);
  }
  if (u.username || u.password) {
    throw new Error(`${label} 不允许携带用户信息`);
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isBlockedMetadataOrLinkLocalHost(host)) {
    throw new Error(`${label} 禁止指向云厂商元数据地址或保留地址`);
  }
  if (u.protocol === 'https:') return u.toString();
  if (u.protocol === 'http:' && isLoopbackHost(host)) return u.toString();
  throw new Error(`${label} 仅允许 https:// 地址（本机调试允许回环 http://）`);
}

function assertSafeRedirectUri(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    throw new Error('redirectUri 格式无效');
  }
  if (u.username || u.password || u.hash) {
    throw new Error('redirectUri 不允许包含用户信息或片段标识符');
  }
  if (u.protocol === 'https:' && u.hostname) return u.toString();
  if (u.protocol === 'http:' && isLoopbackHost(u.hostname)) return u.toString();
  throw new Error('redirectUri 仅允许本机回环 http:// 或 https:// 地址');
}

function assertSafeOAuthScope(raw) {
  const scope = String(raw || DEFAULT_SCOPES).trim() || DEFAULT_SCOPES;
  if (scope.length > 1024 || /[\r\n\0]/.test(scope)) {
    throw new Error('OAuth scope 参数包含非法字符或超出长度上限');
  }
  return scope;
}

export function getTokenEndpoint() {
  return assertSafeOAuthEndpoint(
    String(process.env.GOOGLE_OAUTH_TOKEN_URL || DEFAULT_TOKEN_URL).trim(),
    'Google OAuth Token 端点',
  );
}

export function getAuthEndpoint() {
  return assertSafeOAuthEndpoint(
    String(process.env.GOOGLE_OAUTH_AUTH_URL || DEFAULT_AUTH_URL).trim(),
    'Google OAuth 授权端点',
  );
}

export function getCredentialsFilePath() {
  const override = String(process.env.GOOGLE_DRIVE_CREDENTIALS_FILE || '').trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), '.reeve', 'credentials', 'google-drive.json');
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
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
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
    // 忽略平台权限差异
  }

  const tmpPath = `${safeFilePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {
    // 忽略
  }
  fs.renameSync(tmpPath, safeFilePath);
  try {
    fs.chmodSync(safeFilePath, 0o600);
  } catch {
    // 忽略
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
    // 忽略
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

function sendCallbackHtml(res, statusCode, { ok, title, detail }) {
  const color = ok ? '#15803d' : '#b91c1c';
  const badge = ok ? '授权成功' : '授权未完成';
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Google Workspace 授权 - Reeve</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #f5f7fb; color: #111827; padding: 40px 16px; }
    .card { max-width: 460px; margin: 0 auto; background: #fff; border-radius: 14px; padding: 28px; box-shadow: 0 8px 24px rgba(15, 23, 42, 0.08); border: 1px solid #e5e7eb; }
    .tag { display: inline-block; font-size: 12px; font-weight: 600; color: ${color}; background: rgba(37, 99, 235, 0.08); padding: 4px 10px; border-radius: 999px; margin-bottom: 12px; }
    h1 { font-size: 20px; margin: 0 0 10px; }
    p { font-size: 14px; line-height: 1.6; color: #4b5563; margin: 0; }
  </style>
</head>
<body>
  <div class="card">
    <div class="tag">${escapeHtml(badge)}</div>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(detail)}</p>
  </div>
</body>
</html>`;
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(html);
}

function timingSafeMatch(expected, actual) {
  const a = Buffer.from(String(expected || ''), 'utf8');
  const b = Buffer.from(String(actual || ''), 'utf8');
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** 脱敏错误信息中的 Google OAuth 令牌与密钥明文。 */
export function sanitizeGoogleMessage(raw) {
  let msg = String(raw || '');
  const saved = readSavedCredentialsRaw();
  const secrets = [
    process.env.GOOGLE_ACCESS_TOKEN,
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REFRESH_TOKEN,
    saved?.accessToken,
    saved?.refreshToken,
    saved?.clientId,
    saved?.clientSecret,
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
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***')
    .replace(/\bya29\.[A-Za-z0-9._-]+/g, 'ya29.***')
    .replace(/([?&](?:client_secret|access_token|refresh_token|code)=)[^&\s"']+/gi, '$1***');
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
      // 忽略
    }
    current.server = null;
  }
}

export async function cleanupAuthResources() {
  closePendingSession();
  refreshInFlight = null;
}

function resolveMergedOAuthRecord() {
  const saved = readSavedCredentialsRaw();
  const envClientId = String(process.env.GOOGLE_CLIENT_ID || '').trim();
  const envClientSecret = String(process.env.GOOGLE_CLIENT_SECRET || '').trim();
  const envRefreshToken = String(process.env.GOOGLE_REFRESH_TOKEN || '').trim();
  const envRedirectUri = String(process.env.GOOGLE_OAUTH_REDIRECT_URI || '').trim();

  const clientId = envClientId || String(saved?.clientId || '').trim();
  const clientSecret = envClientSecret || String(saved?.clientSecret || '').trim();
  const redirectUri = envRedirectUri || String(saved?.redirectUri || '').trim();
  const accessToken = String(saved?.accessToken || '').trim();
  const refreshToken = envRefreshToken || String(saved?.refreshToken || '').trim();
  const expiresAt = typeof saved?.expiresAt === 'number' && Number.isFinite(saved.expiresAt) ? saved.expiresAt : null;
  const scope = String(saved?.scope || '').trim();

  return {
    clientId,
    clientSecret,
    redirectUri,
    accessToken,
    refreshToken,
    expiresAt,
    scope,
    ready: Boolean(accessToken),
    hasAppConfig: Boolean(clientId && clientSecret),
  };
}

export function inspectGoogleAuthStatus() {
  const envToken = String(process.env.GOOGLE_ACCESS_TOKEN || '').trim();
  const oauth = resolveMergedOAuthRecord();
  const now = Date.now();
  const isExpired = Boolean(oauth.expiresAt && oauth.expiresAt <= now);

  return {
    ready: Boolean(envToken || oauth.ready || (oauth.refreshToken && oauth.hasAppConfig)),
    source: envToken ? 'env' : oauth.ready ? 'oauth' : oauth.refreshToken && oauth.hasAppConfig ? 'oauth_refreshable' : 'none',
    hasEnvToken: Boolean(envToken),
    hasSavedOAuth: oauth.ready,
    hasAppConfig: oauth.hasAppConfig,
    hasRefreshToken: Boolean(oauth.refreshToken),
    expiresAt: oauth.expiresAt ? new Date(oauth.expiresAt).toISOString() : null,
    isExpired,
    pendingOAuth: pendingSession
      ? {
          active: true,
          redirectUri: pendingSession.redirectUri,
          loopbackListening: Boolean(pendingSession.server),
          expiresAt: new Date(pendingSession.expiresAt).toISOString(),
        }
      : null,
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

async function requestGoogleToken(formParams) {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(formParams)) {
    if (v !== undefined && v !== null && v !== '') {
      body.set(k, String(v));
    }
  }

  let res;
  try {
    res = await fetch(getTokenEndpoint(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: body.toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(12_000),
    });
  } catch (err) {
    throw new Error(`请求 Google OAuth Token 接口失败：${sanitizeGoogleMessage(err?.message || err)}`);
  }

  const parsed = await readBoundedOAuthJson(res);
  const accessToken = String(parsed?.access_token || '').trim();
  if (!res.ok || !accessToken || parsed?.error) {
    const detail = parsed?.error_description || parsed?.error || res.statusText || '未知错误';
    throw new Error(`Google OAuth 换取/刷新令牌失败 (${res.status})：${sanitizeGoogleMessage(detail)}`);
  }

  const expiresInSec = Number(parsed?.expires_in);
  const expiresAt = Number.isFinite(expiresInSec) && expiresInSec > 0
    ? Date.now() + expiresInSec * 1000
    : Date.now() + 3600 * 1000;

  return {
    accessToken,
    refreshToken: String(parsed?.refresh_token || '').trim(),
    scope: String(parsed?.scope || '').trim(),
    expiresAt,
  };
}

async function refreshGoogleTokenLocked() {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    const oauth = resolveMergedOAuthRecord();
    if (!oauth.refreshToken || !oauth.clientId || !oauth.clientSecret) {
      throw new Error('缺少 refresh_token 或 Google OAuth 应用凭据，请重新完成 OAuth 登录');
    }
    const refreshed = await requestGoogleToken({
      client_id: oauth.clientId,
      client_secret: oauth.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: oauth.refreshToken,
    });
    const nextRecord = {
      clientId: oauth.clientId,
      clientSecret: oauth.clientSecret,
      redirectUri: oauth.redirectUri || undefined,
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken || oauth.refreshToken,
      scope: refreshed.scope || oauth.scope,
      expiresAt: refreshed.expiresAt,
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

export async function getGoogleAccessToken({ forceRefresh = false } = {}) {
  const envToken = String(process.env.GOOGLE_ACCESS_TOKEN || '').trim();
  if (envToken && !forceRefresh) {
    return {
      accessToken: envToken,
      canRefresh: false,
      source: 'env',
    };
  }

  let oauth = resolveMergedOAuthRecord();
  const canRefresh = Boolean(oauth.refreshToken && oauth.clientId && oauth.clientSecret);
  if (!oauth.ready && !canRefresh) {
    throw new Error('缺少 Google 访问令牌，请先调用 start_oauth_login 完成授权或设置环境变量 GOOGLE_ACCESS_TOKEN');
  }

  const needsRefresh =
    forceRefresh ||
    !oauth.ready ||
    (oauth.expiresAt !== null && oauth.expiresAt - Date.now() <= REFRESH_SKEW_MS);

  if (needsRefresh && canRefresh) {
    oauth = await refreshGoogleTokenLocked();
  } else if (forceRefresh && !canRefresh) {
    throw new Error('当前令牌无法自动刷新（缺少 refresh_token 或应用密钥），请重新授权');
  }

  return {
    accessToken: oauth.accessToken,
    canRefresh,
    source: 'oauth',
  };
}

function tryListenLoopback(host, port, callbackPath) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', `http://${host}:${port || 80}`);
        if (req.method !== 'GET' || reqUrl.pathname !== callbackPath) {
          sendCallbackHtml(res, 404, {
            ok: false,
            title: '无效回调路径',
            detail: '请返回 Reeve 重新发起 Google OAuth 登录。',
          });
          return;
        }
        const session = pendingSession;
        if (!session || session.expiresAt <= Date.now()) {
          closePendingSession();
          sendCallbackHtml(res, 400, {
            ok: false,
            title: '授权会话已过期',
            detail: '本次登录请求已超时（5 分钟），请返回 Reeve 重新发起。',
          });
          return;
        }
        const oauthErr = reqUrl.searchParams.get('error');
        if (oauthErr) {
          closePendingSession();
          sendCallbackHtml(res, 400, {
            ok: false,
            title: '授权被取消或拒绝',
            detail: sanitizeGoogleMessage(reqUrl.searchParams.get('error_description') || oauthErr),
          });
          return;
        }
        const stateParam = reqUrl.searchParams.get('state') || '';
        if (!timingSafeMatch(session.state, stateParam)) {
          sendCallbackHtml(res, 400, {
            ok: false,
            title: '安全校验失败（state 不匹配）',
            detail: '回调 state 与当前会话不一致，已拒绝写入凭据。',
          });
          return;
        }
        const code = String(reqUrl.searchParams.get('code') || '').trim();
        if (!code) {
          sendCallbackHtml(res, 400, {
            ok: false,
            title: '缺少授权码（code）',
            detail: '回调参数中未携带有效的 code。',
          });
          return;
        }

        const tokenData = await requestGoogleToken({
          client_id: session.clientId,
          client_secret: session.clientSecret,
          redirect_uri: session.redirectUri,
          grant_type: 'authorization_code',
          code,
          code_verifier: session.codeVerifier,
        });

        writeSavedCredentials({
          clientId: session.clientId,
          clientSecret: session.clientSecret,
          redirectUri: session.redirectUri,
          accessToken: tokenData.accessToken,
          refreshToken: tokenData.refreshToken || '',
          scope: tokenData.scope || session.scope,
          expiresAt: tokenData.expiresAt,
          updatedAt: new Date().toISOString(),
        });

        closePendingSession();
        sendCallbackHtml(res, 200, {
          ok: true,
          title: 'Google Workspace 授权成功',
          detail: '访问令牌与自动刷新凭据已安全保存至本地（0600 权限）。您可以关闭本页面并返回 Reeve。',
        });
      } catch (err) {
        closePendingSession();
        sendCallbackHtml(res, 500, {
          ok: false,
          title: '换取 Google 令牌失败',
          detail: sanitizeGoogleMessage(err?.message || err),
        });
      }
    });

    server.once('error', (err) => resolve({ ok: false, error: err?.message || String(err) }));
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ ok: true, server, port: typeof addr === 'object' && addr ? addr.port : port });
    });
  });
}

function saveAppConfig({ clientId, clientSecret, redirectUri }) {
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

export async function startOAuthLogin(options = {}) {
  const oauth = resolveMergedOAuthRecord();
  const clientId = String(options.clientId || oauth.clientId || '').trim();
  const clientSecret = String(options.clientSecret || oauth.clientSecret || '').trim();
  const rawRedirect = String(options.redirectUri || oauth.redirectUri || '').trim();
  const scope = assertSafeOAuthScope(options.scope);

  if (!clientId || !clientSecret) {
    throw new Error('缺少 Google OAuth Client ID 或 Client Secret，请传入参数或配置 GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET');
  }
  const explicitRedirect = assertSafeRedirectUri(rawRedirect);
  const authEndpoint = getAuthEndpoint();

  closePendingSession();
  saveAppConfig({ clientId, clientSecret, redirectUri: explicitRedirect });

  const state = crypto.randomBytes(16).toString('hex');
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  let redirectUri = explicitRedirect;
  let loopbackServer = null;

  if (!redirectUri) {
    const rawPort = String(process.env.GOOGLE_OAUTH_PORT || '').trim();
    const preferredPort = rawPort !== '' ? Number(rawPort) : DEFAULT_OAUTH_PORT;
    let bound = Number.isFinite(preferredPort) && preferredPort >= 0
      ? await tryListenLoopback('127.0.0.1', preferredPort, '/callback')
      : { ok: false };
    if (!bound.ok && preferredPort !== 0) {
      bound = await tryListenLoopback('127.0.0.1', 0, '/callback');
    }
    if (!bound.ok) {
      throw new Error(`启动 Google OAuth 本地回调服务失败：${bound.error || '端口绑定受限'}`);
    }
    loopbackServer = bound.server;
    redirectUri = `http://127.0.0.1:${bound.port}/callback`;
  } else {
    const parsedRedirect = new URL(redirectUri);
    const host = parsedRedirect.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (parsedRedirect.protocol === 'http:' && isLoopbackHost(host)) {
      const bindHost = host === '::1' ? '::1' : '127.0.0.1';
      const reqPort = parsedRedirect.port ? Number(parsedRedirect.port) : 0;
      const bound = await tryListenLoopback(bindHost, reqPort, parsedRedirect.pathname || '/callback');
      if (bound.ok) {
        loopbackServer = bound.server;
        parsedRedirect.port = String(bound.port);
        redirectUri = parsedRedirect.toString();
      }
    }
  }

  const authUrl = new URL(authEndpoint);
  authUrl.searchParams.set('client_id', clientId);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('scope', scope);
  authUrl.searchParams.set('access_type', 'offline');
  authUrl.searchParams.set('prompt', 'consent');
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');

  const expiresAt = Date.now() + OAUTH_PENDING_TTL_MS;
  const timer = setTimeout(() => closePendingSession(), OAUTH_PENDING_TTL_MS);
  if (typeof timer.unref === 'function') timer.unref();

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
    authorizeUrl: authUrl.toString(),
    redirectUri,
    loopbackListening: Boolean(loopbackServer),
    expiresInSec: Math.round(OAUTH_PENDING_TTL_MS / 1000),
  };
}

export async function completeOAuthLogin(options = {}) {
  const codeOrUrl = String(options.codeOrUrl || options.code || '').trim();
  if (!codeOrUrl) {
    throw new Error('请传入授权码 code 或包含 code 参数的完整回调 URL');
  }

  const oauth = resolveMergedOAuthRecord();
  const session = pendingSession;
  const clientId = String(options.clientId || session?.clientId || oauth.clientId || '').trim();
  const clientSecret = String(options.clientSecret || session?.clientSecret || oauth.clientSecret || '').trim();
  let redirectUri = String(options.redirectUri || session?.redirectUri || oauth.redirectUri || '').trim();

  if (!clientId || !clientSecret) {
    throw new Error('缺少 Google OAuth Client ID 或 Client Secret');
  }

  let code = codeOrUrl;
  let stateParam = '';
  if (/^https?:\/\//i.test(codeOrUrl) || codeOrUrl.includes('code=')) {
    const parsedUrl = /^https?:\/\//i.test(codeOrUrl)
      ? new URL(codeOrUrl)
      : new URL(`http://127.0.0.1/callback?${codeOrUrl.replace(/^\?/, '')}`);
    const errParam = parsedUrl.searchParams.get('error');
    if (errParam) {
      throw new Error(`Google OAuth 授权失败：${sanitizeGoogleMessage(parsedUrl.searchParams.get('error_description') || errParam)}`);
    }
    code = String(parsedUrl.searchParams.get('code') || '').trim();
    stateParam = String(parsedUrl.searchParams.get('state') || '').trim();
    if (!redirectUri && /^https?:\/\//i.test(codeOrUrl)) {
      redirectUri = `${parsedUrl.origin}${parsedUrl.pathname}`;
    }
  }

  if (!code) throw new Error('未能解析有效授权码 code');
  if (session && !timingSafeMatch(session.state, stateParam)) {
    throw new Error('缺少或无效的回调 state 参数，请粘贴完整回调 URL 或重新发起授权');
  }
  if (!redirectUri) {
    redirectUri = `http://127.0.0.1:${DEFAULT_OAUTH_PORT}/callback`;
  } else {
    redirectUri = assertSafeRedirectUri(redirectUri);
  }

  const tokenData = await requestGoogleToken({
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
    code,
    ...(session?.codeVerifier ? { code_verifier: session.codeVerifier } : {}),
  });

  const savedAt = new Date().toISOString();
  writeSavedCredentials({
    clientId,
    clientSecret,
    redirectUri,
    accessToken: tokenData.accessToken,
    refreshToken: tokenData.refreshToken || oauth.refreshToken || '',
    scope: tokenData.scope || oauth.scope || DEFAULT_SCOPES,
    expiresAt: tokenData.expiresAt,
    updatedAt: savedAt,
  });

  closePendingSession();

  return {
    ok: true,
    status: 'authorized',
    hasRefreshToken: Boolean(tokenData.refreshToken || oauth.refreshToken),
    expiresAt: new Date(tokenData.expiresAt).toISOString(),
    updatedAt: savedAt,
  };
}

export async function logoutOAuth() {
  closePendingSession();
  refreshInFlight = null;
  removeSavedCredentialsFile();
  return { ok: true };
}
