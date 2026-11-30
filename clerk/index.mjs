const DEFAULT_BASE_URL = 'https://api.clerk.com/v1';
const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const ALLOWED_SESSION_STATUSES = new Set([
  'abandoned',
  'active',
  'ended',
  'expired',
  'removed',
  'replaced',
  'revoked',
]);
const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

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

function assertSafeHttpBaseUrl(rawUrl, label = 'CLERK_API_BASE_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'CLERK_API_BASE_URL') {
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
      throw new Error(`Clerk API 返回了非 JSON 响应 (HTTP ${res.status})`);
    }
    return null;
  }
}

function resolveSecretKey() {
  return String(process.env.CLERK_SECRET_KEY || process.env.CLERK_API_KEY || '').trim();
}

/** 脱敏 Clerk 报错与输出中的敏感密钥。 */
export function sanitizeClerkMessage(raw) {
  let msg = String(raw || '');
  const secrets = [process.env.CLERK_SECRET_KEY, process.env.CLERK_API_KEY]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***')
    .replace(/\bsk_(?:live|test)_[A-Za-z0-9_-]+/g, 'sk_***');
}

function inspectClerkEnvStatus() {
  const key = resolveSecretKey();
  const ready = Boolean(key);
  const envMode = !ready
    ? '未配置'
    : key.startsWith('sk_test_')
      ? '测试环境 (Test)'
      : key.startsWith('sk_live_')
        ? '生产环境 (Live)'
        : '自定义密钥';
  const sourceLabel = String(process.env.CLERK_SECRET_KEY || '').trim()
    ? 'CLERK_SECRET_KEY'
    : String(process.env.CLERK_API_KEY || '').trim()
      ? 'CLERK_API_KEY'
      : '未配置';
  const hasCustomBase = Boolean(String(process.env.CLERK_API_BASE_URL || '').trim());
  return { ready, envMode, sourceLabel, hasCustomBase };
}

function assertSafeIdentifier(raw, label) {
  const val = String(raw || '').trim();
  if (!val || /[\x00-\x1f\x7f/\\]/.test(val) || val.includes('..')) {
    throw new Error(`${label} 格式无效`);
  }
  return val;
}

async function clerkRequest(method, apiPath, options = {}) {
  const secretKey = resolveSecretKey();
  if (!secretKey) {
    throw new Error('缺少 Clerk 后端密钥，请配置环境变量 CLERK_SECRET_KEY');
  }
  const base = assertSafeHttpBaseUrl(process.env.CLERK_API_BASE_URL || DEFAULT_BASE_URL, 'CLERK_API_BASE_URL');
  const url = buildSafeHttpUrl(base, apiPath, 'CLERK_API_BASE_URL');
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }
  }

  const headers = {
    Authorization: `Bearer ${secretKey}`,
    Accept: 'application/json',
    'User-Agent': 'Reeve-Clerk-Plugin/1.0',
  };
  let body;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json; charset=utf-8';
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
    throw new Error(`Clerk 网络请求失败：${sanitizeClerkMessage(err?.message || err)}`);
  }

  const parsed = await readBoundedJson(res);
  if (!res.ok) {
    const firstErr = Array.isArray(parsed?.errors)
      ? parsed.errors.map((e) => e?.long_message || e?.message || e?.code).filter(Boolean).join('; ')
      : '';
    const detail = firstErr || parsed?.message || res.statusText || '请求失败';
    throw new Error(`Clerk API 错误 (${res.status})：${sanitizeClerkMessage(detail)}`);
  }
  return parsed;
}

function summarizeUser(u) {
  if (!u || typeof u !== 'object') return null;
  const emails = Array.isArray(u.email_addresses) ? u.email_addresses : [];
  const primaryEmail =
    emails.find((e) => e?.id === u.primary_email_address_id)?.email_address ||
    emails[0]?.email_address ||
    null;
  const fullName = [u.first_name, u.last_name].filter(Boolean).join(' ').trim();
  return {
    id: u.id || null,
    username: u.username || null,
    name: fullName || null,
    primaryEmail,
    banned: Boolean(u.banned),
    locked: Boolean(u.locked),
    twoFactorEnabled: Boolean(u.two_factor_enabled),
    lastSignInAt: u.last_sign_in_at || null,
    createdAt: u.created_at || null,
  };
}

function summarizeSession(s) {
  if (!s || typeof s !== 'object') return null;
  return {
    id: s.id || null,
    userId: s.user_id || null,
    clientId: s.client_id || null,
    status: s.status || null,
    lastActiveOrganizationId: s.last_active_organization_id || null,
    lastActiveAt: s.last_active_at || null,
    expireAt: s.expire_at || null,
    abandonAt: s.abandon_at || null,
  };
}

function buildClerkPanelResult(state = {}) {
  const envStatus = inspectClerkEnvStatus();
  const lastProbe = state?.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

  let badgeText = envStatus.ready ? envStatus.envMode.split(' ')[0] : '待配置';
  let badgeTone = envStatus.ready ? 'accent' : 'warning';
  if (lastProbe) {
    if (lastProbe.ok) {
      badgeText = '已连通';
      badgeTone = 'success';
    } else {
      badgeText = '诊断异常';
      badgeTone = 'danger';
    }
  }

  const probeChildren = [];
  if (!lastProbe) {
    probeChildren.push({
      type: 'empty',
      title: envStatus.ready ? '尚未诊断 Clerk 连通性' : '未检测到 CLERK_SECRET_KEY',
      subtitle: envStatus.ready
        ? '点击上方「诊断 Clerk 连通性」只读拉取近期用户与组织概况。'
        : '请在运行环境中设置 CLERK_SECRET_KEY（sk_test_ 或 sk_live_）后再试。',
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
      title: `近期抽样 ${lastProbe.userSampleCount} 位用户 · ${lastProbe.orgSampleCount} 个组织`,
      subtitle: lastProbe.latestUserEmail
        ? `最近用户：${lastProbe.latestUserEmail}`
        : 'Clerk Backend API v1 鉴权有效',
      meta: envStatus.envMode,
      tone: 'success',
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
            { type: 'text', text: 'Users · Organizations · Sessions', size: 'xs', tone: 'muted', grow: 1 },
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
              label: '密钥与环境',
              value: envStatus.ready ? envStatus.envMode : '未配置',
              meta: envStatus.ready ? `来源：${envStatus.sourceLabel}` : '需设 CLERK_SECRET_KEY',
              tone: envStatus.ready ? 'success' : 'warning',
            },
            {
              type: 'stat',
              grow: 1,
              label: '用户 / 组织抽样',
              value: lastProbe?.ok ? `${lastProbe.userSampleCount} / ${lastProbe.orgSampleCount}` : '—',
              meta: envStatus.hasCustomBase ? '自定义 API 端点' : 'Backend API v1',
              tone: lastProbe ? (lastProbe.ok ? 'accent' : 'danger') : 'neutral',
            },
          ],
        },
        {
          type: 'button',
          label: '诊断 Clerk 连通性',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        {
          type: 'card',
          title: '最近诊断快照',
          subtitle: lastProbe?.checkedAt ? `检查时间：${lastProbe.checkedAt}` : '点击上方按钮发起只读连通性校验',
          gap: 6,
          children: probeChildren,
        },
        {
          type: 'card',
          title: '快捷认证运维指令',
          subtitle: '一键填入对话输入框',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '检索用户与锁定/MFA 状态',
              variant: 'default',
              action: {
                type: 'insert_text',
                text: '请调用 Clerk 插件的 list_users 检索目标用户并核对邮箱验证、锁定状态与 MFA 配置：',
              },
            },
            {
              type: 'button',
              label: '排查用户活跃 Session 会话',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 Clerk 插件的 list_sessions（status: "active"）检查以下用户的活跃会话分布：',
              },
            },
            {
              type: 'button',
              label: '查看组织与成员角色归属',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 Clerk 插件的 list_organizations 与 list_organization_members 核查以下组织的成员与权限角色：',
              },
            },
          ],
        },
      ],
    },
  };
}

export async function activate() {}
export async function deactivate() {}

export const tools = {
  async list_users(args = {}) {
    const limit = Math.min(Math.max(Math.floor(Number(args.limit) || 20), 1), 100);
    const offset = Math.max(Math.floor(Number(args.offset) || 0), 0);
    const data = await clerkRequest('GET', '/users', {
      query: {
        query: String(args.query || '').trim() || undefined,
        email_address: String(args.emailAddress || '').trim() || undefined,
        limit,
        offset,
      },
    });
    const list = Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : [];
    return {
      count: list.length,
      limit,
      offset,
      users: list.map(summarizeUser).filter(Boolean),
    };
  },

  async get_user(args = {}) {
    const userId = assertSafeIdentifier(args.userId, 'userId');
    const u = await clerkRequest('GET', `/users/${encodeURIComponent(userId)}`);
    if (!u || typeof u !== 'object') {
      return { user: null };
    }
    const base = summarizeUser(u);
    return {
      user: {
        ...base,
        emailAddresses: Array.isArray(u.email_addresses)
          ? u.email_addresses.map((e) => ({
              id: e.id || null,
              emailAddress: e.email_address || null,
              verified: e.verification?.status === 'verified',
            }))
          : [],
        externalAccounts: Array.isArray(u.external_accounts)
          ? u.external_accounts.map((a) => ({
              id: a.id || null,
              provider: a.provider || null,
              emailAddress: a.email_address || null,
              username: a.username || null,
              verified: a.verification?.status === 'verified',
            }))
          : [],
        publicMetadata: u.public_metadata && typeof u.public_metadata === 'object' ? u.public_metadata : {},
      },
    };
  },

  async list_organizations(args = {}) {
    const limit = Math.min(Math.max(Math.floor(Number(args.limit) || 20), 1), 100);
    const offset = Math.max(Math.floor(Number(args.offset) || 0), 0);
    const data = await clerkRequest('GET', '/organizations', {
      query: {
        query: String(args.query || '').trim() || undefined,
        include_members_count: 'true',
        limit,
        offset,
      },
    });
    const list = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
    return {
      totalCount: typeof data?.total_count === 'number' ? data.total_count : list.length,
      count: list.length,
      organizations: list.map((o) => ({
        id: o.id || null,
        name: o.name || '',
        slug: o.slug || null,
        membersCount: typeof o.members_count === 'number' ? o.members_count : null,
        maxAllowedMemberships: o.max_allowed_memberships ?? null,
        createdAt: o.created_at || null,
      })),
    };
  },

  async list_organization_members(args = {}) {
    const orgId = assertSafeIdentifier(args.organizationId, 'organizationId');
    const limit = Math.min(Math.max(Math.floor(Number(args.limit) || 20), 1), 100);
    const offset = Math.max(Math.floor(Number(args.offset) || 0), 0);
    const data = await clerkRequest('GET', `/organizations/${encodeURIComponent(orgId)}/memberships`, {
      query: { limit, offset },
    });
    const list = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
    return {
      organizationId: orgId,
      totalCount: typeof data?.total_count === 'number' ? data.total_count : list.length,
      count: list.length,
      members: list.map((m) => ({
        id: m.id || null,
        role: m.role || null,
        userId: m.public_user_data?.user_id || null,
        identifier: m.public_user_data?.identifier || null,
        name: [m.public_user_data?.first_name, m.public_user_data?.last_name].filter(Boolean).join(' ').trim() || null,
        createdAt: m.created_at || null,
      })),
    };
  },

  async list_sessions(args = {}) {
    const limit = Math.min(Math.max(Math.floor(Number(args.limit) || 20), 1), 100);
    const offset = Math.max(Math.floor(Number(args.offset) || 0), 0);
    const status = String(args.status || '').trim().toLowerCase();
    if (status && !ALLOWED_SESSION_STATUSES.has(status)) {
      throw new Error('status 取值不在允许范围内');
    }
    const data = await clerkRequest('GET', '/sessions', {
      query: {
        user_id: String(args.userId || '').trim() || undefined,
        client_id: String(args.clientId || '').trim() || undefined,
        status: status || undefined,
        limit,
        offset,
      },
    });
    const list = Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : [];
    return {
      count: list.length,
      sessions: list.map(summarizeSession).filter(Boolean),
    };
  },

  async revoke_session(args = {}) {
    const sessionId = assertSafeIdentifier(args.sessionId, 'sessionId');
    const data = await clerkRequest('POST', `/sessions/${encodeURIComponent(sessionId)}/revoke`);
    return {
      ok: true,
      session: summarizeSession(data) || { id: sessionId, status: 'revoked' },
    };
  },

  async create_organization_invitation(args = {}) {
    const orgId = assertSafeIdentifier(args.organizationId, 'organizationId');
    const emailAddress = String(args.emailAddress || '').trim();
    if (!EMAIL_RE.test(emailAddress)) {
      throw new Error('emailAddress 邮箱格式无效');
    }
    const role = String(args.role || 'org:member').trim() || 'org:member';
    const body = {
      email_address: emailAddress,
      role,
    };
    if (args.inviterUserId) {
      body.inviter_user_id = assertSafeIdentifier(args.inviterUserId, 'inviterUserId');
    }
    if (args.redirectUrl) {
      body.redirect_url = assertSafeHttpBaseUrl(args.redirectUrl, 'redirectUrl');
    }
    const data = await clerkRequest('POST', `/organizations/${encodeURIComponent(orgId)}/invitations`, {
      body,
    });
    return {
      ok: true,
      invitation: {
        id: data?.id || null,
        organizationId: data?.organization_id || orgId,
        emailAddress: data?.email_address || emailAddress,
        role: data?.role || role,
        status: data?.status || 'pending',
        createdAt: data?.created_at || null,
      },
    };
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      return buildClerkPanelResult(state);
    },

    async action(handler, _payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        return buildClerkPanelResult(prevState);
      }
      const checkedAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
      try {
        const [usersRes, orgsRes] = await Promise.all([
          tools.list_users({ limit: 5 }),
          tools.list_organizations({ limit: 5 }),
        ]);
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            checkedAt,
            userSampleCount: usersRes.count,
            orgSampleCount: orgsRes.totalCount,
            latestUserEmail: usersRes.users[0]?.primaryEmail || null,
          },
        };
        const rendered = buildClerkPanelResult(nextState);
        return {
          ...rendered,
          toast: `Clerk 连通成功：抽样 ${usersRes.count} 位用户，${orgsRes.totalCount} 个组织`,
        };
      } catch (err) {
        const safeErr = sanitizeClerkMessage(err?.message || err);
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: false,
            checkedAt,
            error: safeErr,
          },
        };
        const rendered = buildClerkPanelResult(nextState);
        return {
          ...rendered,
          toast: `Clerk 诊断未通过：${safeErr}`,
        };
      }
    },
  },
};
