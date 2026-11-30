const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const TOKEN_REFRESH_SKEW_MS = 60 * 1000;
const AUTH0_ERROR_LOG_FILTER =
  'type:(f OR fu OR fp OR fc OR fcoa OR fcp OR fn OR fs OR fsa OR feacft OR feccft OR fede OR fens OR feoobft OR feotpft OR fepft OR fercft OR fertft OR flo OR limit_wc OR limit_mu OR limit_ui OR pwd_leak)';

let cachedM2MToken = null;
let inflightM2M = null;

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

function assertSafeHttpBaseUrl(rawUrl, label = 'AUTH0_API_BASE_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'AUTH0_API_BASE_URL') {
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

async function readBoundedJson(res, maxBytes = MAX_HTTP_RESPONSE_BYTES) {
  const text = await readBoundedText(res, maxBytes);
  if (!text || !text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    if (res.ok) {
      throw new Error(`Auth0 API 返回了非 JSON 响应 (HTTP ${res.status})`);
    }
    return null;
  }
}

function normalizeDomain(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) {
    const u = new URL(assertSafeHttpBaseUrl(s, 'AUTH0_DOMAIN'));
    return u.host;
  }
  if (/[/\\?#\s]/.test(s)) {
    throw new Error('AUTH0_DOMAIN 格式无效（请填写如 tenant.us.auth0.com）');
  }
  const safe = assertSafeHttpBaseUrl(`https://${s}`, 'AUTH0_DOMAIN');
  return new URL(safe).host;
}

function getAuth0Config() {
  const rawDomain = String(process.env.AUTH0_DOMAIN || '').trim();
  const rawBaseOverride = String(process.env.AUTH0_API_BASE_URL || '').trim();
  const rawTokenUrlOverride = String(process.env.AUTH0_OAUTH_TOKEN_URL || '').trim();
  const directToken = String(
    process.env.AUTH0_MGMT_TOKEN ||
      process.env.AUTH0_MANAGEMENT_TOKEN ||
      process.env.AUTH0_ACCESS_TOKEN ||
      '',
  ).trim();
  const clientId = String(process.env.AUTH0_CLIENT_ID || '').trim();
  const clientSecret = String(process.env.AUTH0_CLIENT_SECRET || '').trim();
  const audienceOverride = String(process.env.AUTH0_AUDIENCE || '').trim();

  const authMode = directToken
    ? 'direct_token'
    : clientId && clientSecret
      ? 'm2m_client_credentials'
      : 'none';

  return {
    rawDomain,
    rawBaseOverride,
    rawTokenUrlOverride,
    directToken,
    clientId,
    clientSecret,
    audienceOverride,
    authMode,
  };
}

/** 脱敏 Auth0 报错消息与内存缓存令牌，防止密钥泄露。 */
export function sanitizeAuth0Message(raw) {
  let msg = String(raw || '');
  const secrets = [
    process.env.AUTH0_MGMT_TOKEN,
    process.env.AUTH0_MANAGEMENT_TOKEN,
    process.env.AUTH0_ACCESS_TOKEN,
    process.env.AUTH0_CLIENT_SECRET,
    cachedM2MToken?.accessToken,
  ]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***')
    .replace(/((?:client_secret|access_token|refresh_token|secret)\s*["':=]\s*["']?)[^\s"',;}]+/gi, '$1***');
}

function resolveApiBase(cfg) {
  if (cfg.rawBaseOverride) {
    return assertSafeHttpBaseUrl(cfg.rawBaseOverride, 'AUTH0_API_BASE_URL');
  }
  const domain = normalizeDomain(cfg.rawDomain);
  if (!domain) {
    throw new Error('缺少 Auth0 租户域名，请配置环境变量 AUTH0_DOMAIN（或 AUTH0_API_BASE_URL）');
  }
  return assertSafeHttpBaseUrl(`https://${domain}/api/v2`, 'AUTH0_DOMAIN');
}

function resolveOAuthTokenEndpoint(cfg) {
  if (cfg.rawTokenUrlOverride) {
    return assertSafeHttpBaseUrl(cfg.rawTokenUrlOverride, 'AUTH0_OAUTH_TOKEN_URL');
  }
  const domain = normalizeDomain(cfg.rawDomain);
  if (!domain) {
    throw new Error('使用 M2M Client Credentials 模式必须配置 AUTH0_DOMAIN（或 AUTH0_OAUTH_TOKEN_URL）');
  }
  return assertSafeHttpBaseUrl(`https://${domain}/oauth/token`, 'AUTH0_DOMAIN');
}

function resolveAudience(cfg) {
  if (cfg.audienceOverride) return cfg.audienceOverride;
  const domain = cfg.rawDomain ? normalizeDomain(cfg.rawDomain) : '';
  if (domain) return `https://${domain}/api/v2/`;
  const base = resolveApiBase(cfg);
  return base.endsWith('/') ? base : `${base}/`;
}

async function fetchM2MAccessToken(cfg, forceRefresh = false) {
  const cacheKey = `${cfg.clientId}@${cfg.rawTokenUrlOverride || cfg.rawDomain}`;
  if (
    !forceRefresh &&
    cachedM2MToken &&
    cachedM2MToken.cacheKey === cacheKey &&
    cachedM2MToken.expiresAt > Date.now() + TOKEN_REFRESH_SKEW_MS
  ) {
    return cachedM2MToken.accessToken;
  }
  if (!forceRefresh && inflightM2M && inflightM2M.cacheKey === cacheKey) {
    return inflightM2M.promise;
  }

  const tokenUrl = resolveOAuthTokenEndpoint(cfg);
  const audience = resolveAudience(cfg);
  const promise = (async () => {
    let res;
    try {
      res = await fetch(tokenUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          Accept: 'application/json',
          'User-Agent': 'Reeve-Auth0-Plugin/1.0',
        },
        body: JSON.stringify({
          grant_type: 'client_credentials',
          client_id: cfg.clientId,
          client_secret: cfg.clientSecret,
          audience,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new Error(`Auth0 OAuth 换取令牌网络失败：${sanitizeAuth0Message(err?.message || err)}`);
    }
    const parsed = await readBoundedJson(res);
    if (!res.ok || !parsed?.access_token) {
      const detail = parsed?.error_description || parsed?.error || res.statusText || '换取令牌失败';
      throw new Error(`Auth0 M2M 鉴权失败 (${res.status})：${sanitizeAuth0Message(detail)}`);
    }
    const expiresInSec = Math.max(Number(parsed.expires_in) || 3600, 120);
    cachedM2MToken = {
      cacheKey,
      accessToken: String(parsed.access_token),
      expiresAt: Date.now() + expiresInSec * 1000,
    };
    return cachedM2MToken.accessToken;
  })();

  inflightM2M = { cacheKey, promise };
  try {
    return await promise;
  } finally {
    if (inflightM2M?.promise === promise) {
      inflightM2M = null;
    }
  }
}

async function resolveBearerToken(cfg, forceRefresh = false) {
  if (cfg.directToken) {
    return { token: cfg.directToken, canRefresh: false };
  }
  if (cfg.clientId && cfg.clientSecret) {
    const token = await fetchM2MAccessToken(cfg, forceRefresh);
    return { token, canRefresh: true };
  }
  throw new Error(
    '缺少 Auth0 鉴权凭据，请配置 AUTH0_MGMT_TOKEN，或同时配置 AUTH0_DOMAIN、AUTH0_CLIENT_ID 与 AUTH0_CLIENT_SECRET',
  );
}

function assertSafeIdentifier(raw, label) {
  const val = String(raw || '').trim();
  if (!val || /[\x00-\x1f\x7f/\\]/.test(val) || val.includes('..')) {
    throw new Error(`${label} 格式无效`);
  }
  return val;
}

async function auth0Request(method, apiPath, options = {}, retried = false) {
  const cfg = getAuth0Config();
  const base = resolveApiBase(cfg);
  const url = buildSafeHttpUrl(base, apiPath, 'AUTH0_API_BASE_URL');
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }
  }
  const auth = await resolveBearerToken(cfg, retried);

  let res;
  try {
    res = await fetch(url.toString(), {
      method,
      headers: {
        Authorization: `Bearer ${auth.token}`,
        Accept: 'application/json',
        'User-Agent': 'Reeve-Auth0-Plugin/1.0',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new Error(`Auth0 网络请求失败：${sanitizeAuth0Message(err?.message || err)}`);
  }

  if (res.status === 401 && !retried && auth.canRefresh) {
    cachedM2MToken = null;
    return auth0Request(method, apiPath, options, true);
  }

  const parsed = await readBoundedJson(res);
  if (!res.ok) {
    const detail = parsed?.message || parsed?.error_description || parsed?.error || res.statusText || '请求失败';
    throw new Error(`Auth0 API 错误 (${res.status})：${sanitizeAuth0Message(detail)}`);
  }
  return parsed;
}

function buildAuth0PanelResult(state = {}) {
  const cfg = getAuth0Config();
  const lastProbe = state?.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;
  const hasHost = Boolean(cfg.rawDomain || cfg.rawBaseOverride);
  const ready = hasHost && cfg.authMode !== 'none';

  const modeLabel =
    cfg.authMode === 'direct_token'
      ? '直连 Token'
      : cfg.authMode === 'm2m_client_credentials'
        ? 'M2M 自动换取'
        : '未配置';

  let badgeText = ready ? modeLabel : '待配置';
  let badgeTone = ready ? 'accent' : 'warning';
  if (lastProbe) {
    if (lastProbe.ok) {
      badgeText = lastProbe.errorLogCount > 0 ? `${lastProbe.errorLogCount} 条异常登录` : '已连通';
      badgeTone = lastProbe.errorLogCount > 0 ? 'warning' : 'success';
    } else {
      badgeText = '诊断异常';
      badgeTone = 'danger';
    }
  }

  const probeChildren = [];
  if (!lastProbe) {
    probeChildren.push({
      type: 'empty',
      title: ready ? '尚未诊断 Auth0 Tenant 连通性' : '未完成 Auth0 环境变量配置',
      subtitle: ready
        ? '点击上方「诊断 Auth0 连通性」校验鉴权并汇总最近异常登录日志。'
        : '请设置 AUTH0_DOMAIN 与 AUTH0_MGMT_TOKEN（或 AUTH0_CLIENT_ID + AUTH0_CLIENT_SECRET）。',
    });
  } else if (!lastProbe.ok) {
    probeChildren.push({
      type: 'text',
      text: `诊断未通过：${lastProbe.error || '未知错误'}`,
      size: 'sm',
      tone: 'danger',
    });
  } else {
    probeChildren.push({
      type: 'list_item',
      title: `Clients: ${lastProbe.clientCount} · 近期异常日志: ${lastProbe.errorLogCount}`,
      subtitle: lastProbe.latestErrorDesc || '近期未发现认证失败日志',
      meta: modeLabel,
      tone: lastProbe.errorLogCount > 0 ? 'warning' : 'success',
    });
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
            { type: 'text', text: cfg.rawDomain || 'Auth0 Management v2', size: 'xs', tone: 'muted', grow: 1 },
            { type: 'badge', text: badgeText, tone: badgeTone },
          ],
        },
        {
          type: 'row',
          gap: 8,
          wrap: true,
          children: [
            {
              type: 'stat',
              label: '鉴权模式',
              value: modeLabel,
              meta: hasHost ? (cfg.rawDomain || '自定义端点') : '需设 AUTH0_DOMAIN',
              tone: ready ? 'success' : 'warning',
            },
            {
              type: 'stat',
              grow: 1,
              label: '应用 / 异常日志',
              value: lastProbe?.ok ? `${lastProbe.clientCount} / ${lastProbe.errorLogCount}` : '—',
              meta: '100% 只读审计',
              tone: lastProbe ? (lastProbe.ok ? 'accent' : 'danger') : 'neutral',
            },
          ],
        },
        {
          type: 'button',
          label: '诊断 Auth0 连通性',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        {
          type: 'card',
          title: '最近诊断快照',
          subtitle: lastProbe?.checkedAt ? `检查时间：${lastProbe.checkedAt}` : '点击上方按钮执行只读连通性与异常日志检查',
          gap: 6,
          children: probeChildren,
        },
        {
          type: 'card',
          title: '快捷租户审计指令',
          subtitle: '一键填入对话输入框',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '排查近期异常登录与失败日志',
              variant: 'default',
              action: {
                type: 'insert_text',
                text: '请调用 Auth0 插件的 list_logs（onlyErrors: true）排查近期失败登录事件并归纳主要根因：',
              },
            },
            {
              type: 'button',
              label: '检索用户与身份源状态',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 Auth0 插件的 search_users 检索以下用户的邮箱验证、锁定状态与登录次数：',
              },
            },
            {
              type: 'button',
              label: '审计 RBAC 角色与权限矩阵',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 Auth0 插件的 list_roles 与 get_role_permissions 梳理当前租户的角色与 API 权限配置：',
              },
            },
          ],
        },
      ],
    },
  };
}

export async function activate() {}
export async function deactivate() {
  cachedM2MToken = null;
  inflightM2M = null;
}

export const tools = {
  async search_users(args = {}) {
    const perPage = Math.min(Math.max(Math.floor(Number(args.perPage) || 20), 1), 50);
    const page = Math.max(Math.floor(Number(args.page) || 0), 0);
    const q = String(args.query || '').trim();
    const data = await auth0Request('GET', '/users', {
      query: {
        q: q || undefined,
        search_engine: q ? 'v3' : undefined,
        per_page: perPage,
        page,
      },
    });
    const list = Array.isArray(data) ? data : Array.isArray(data?.users) ? data.users : [];
    return {
      count: list.length,
      page,
      perPage,
      users: list.map((u) => ({
        userId: u.user_id || null,
        email: u.email || null,
        emailVerified: Boolean(u.email_verified),
        name: u.name || u.nickname || null,
        blocked: Boolean(u.blocked),
        loginsCount: typeof u.logins_count === 'number' ? u.logins_count : null,
        lastLogin: u.last_login || null,
        createdAt: u.created_at || null,
        providers: Array.isArray(u.identities) ? u.identities.map((id) => id?.provider).filter(Boolean) : [],
      })),
    };
  },

  async list_roles(args = {}) {
    const perPage = Math.min(Math.max(Math.floor(Number(args.perPage) || 20), 1), 50);
    const page = Math.max(Math.floor(Number(args.page) || 0), 0);
    const nameFilter = String(args.nameFilter || '').trim();
    const data = await auth0Request('GET', '/roles', {
      query: {
        name_filter: nameFilter || undefined,
        per_page: perPage,
        page,
      },
    });
    const list = Array.isArray(data) ? data : Array.isArray(data?.roles) ? data.roles : [];
    return {
      count: list.length,
      roles: list.map((r) => ({
        id: r.id || null,
        name: r.name || '',
        description: r.description || '',
      })),
    };
  },

  async get_role_permissions(args = {}) {
    const roleId = assertSafeIdentifier(args.roleId, 'roleId');
    const perPage = Math.min(Math.max(Math.floor(Number(args.perPage) || 50), 1), 50);
    const page = Math.max(Math.floor(Number(args.page) || 0), 0);
    const data = await auth0Request('GET', `/roles/${encodeURIComponent(roleId)}/permissions`, {
      query: { per_page: perPage, page },
    });
    const list = Array.isArray(data) ? data : Array.isArray(data?.permissions) ? data.permissions : [];
    return {
      roleId,
      count: list.length,
      permissions: list.map((p) => ({
        permissionName: p.permission_name || '',
        description: p.description || '',
        resourceServerIdentifier: p.resource_server_identifier || null,
        resourceServerName: p.resource_server_name || null,
      })),
    };
  },

  async list_clients(args = {}) {
    const perPage = Math.min(Math.max(Math.floor(Number(args.perPage) || 20), 1), 50);
    const page = Math.max(Math.floor(Number(args.page) || 0), 0);
    const appType = String(args.appType || '').trim();
    const data = await auth0Request('GET', '/clients', {
      query: {
        app_type: appType || undefined,
        per_page: perPage,
        page,
        fields: 'client_id,name,app_type,callbacks,allowed_logout_urls,web_origins,grant_types,is_first_party,oidc_conformant',
        include_fields: 'true',
      },
    });
    const list = Array.isArray(data) ? data : Array.isArray(data?.clients) ? data.clients : [];
    // 即使上游忽略 fields 参数返回了 client_secret/signing_keys，此处也按白名单投影彻底剥离
    return {
      count: list.length,
      clients: list.map((c) => ({
        clientId: c.client_id || null,
        name: c.name || '',
        appType: c.app_type || null,
        isFirstParty: Boolean(c.is_first_party),
        oidcConformant: Boolean(c.oidc_conformant),
        callbacks: Array.isArray(c.callbacks) ? c.callbacks : [],
        allowedLogoutUrls: Array.isArray(c.allowed_logout_urls) ? c.allowed_logout_urls : [],
        webOrigins: Array.isArray(c.web_origins) ? c.web_origins : [],
        grantTypes: Array.isArray(c.grant_types) ? c.grant_types : [],
      })),
    };
  },

  async list_logs(args = {}) {
    const perPage = Math.min(Math.max(Math.floor(Number(args.perPage) || 25), 1), 50);
    const page = Math.max(Math.floor(Number(args.page) || 0), 0);
    const rawQuery = String(args.query || '').trim();
    const onlyErrors = Boolean(args.onlyErrors);
    const combinedQuery = onlyErrors
      ? rawQuery
        ? `(${rawQuery}) AND ${AUTH0_ERROR_LOG_FILTER}`
        : AUTH0_ERROR_LOG_FILTER
      : rawQuery;

    const data = await auth0Request('GET', '/logs', {
      query: {
        q: combinedQuery || undefined,
        sort: 'date:-1',
        per_page: perPage,
        page,
      },
    });
    const list = Array.isArray(data) ? data : Array.isArray(data?.logs) ? data.logs : [];
    return {
      count: list.length,
      onlyErrors,
      logs: list.map((entry) => ({
        logId: entry.log_id || entry._id || null,
        date: entry.date || null,
        type: entry.type || null,
        description: sanitizeAuth0Message(entry.description || ''),
        clientId: entry.client_id || null,
        clientName: entry.client_name || null,
        userId: entry.user_id || null,
        userName: entry.user_name || null,
        ip: entry.ip || null,
        connection: entry.connection || null,
      })),
    };
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      return buildAuth0PanelResult(state);
    },

    async action(handler, _payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        return buildAuth0PanelResult(prevState);
      }
      const checkedAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
      try {
        const [clientsRes, errLogsRes] = await Promise.all([
          tools.list_clients({ perPage: 20 }),
          tools.list_logs({ onlyErrors: true, perPage: 10 }),
        ]);
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            checkedAt,
            clientCount: clientsRes.count,
            errorLogCount: errLogsRes.count,
            latestErrorDesc: errLogsRes.logs[0]?.description || null,
          },
        };
        const rendered = buildAuth0PanelResult(nextState);
        return {
          ...rendered,
          toast: `Auth0 连通成功：${clientsRes.count} 个应用，近期 ${errLogsRes.count} 条异常日志`,
        };
      } catch (err) {
        const safeErr = sanitizeAuth0Message(err?.message || err);
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: false,
            checkedAt,
            error: safeErr,
          },
        };
        const rendered = buildAuth0PanelResult(nextState);
        return {
          ...rendered,
          toast: `Auth0 诊断未通过：${safeErr}`,
        };
      }
    },
  },
};
