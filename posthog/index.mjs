const DEFAULT_HOST = 'https://us.posthog.com';
const MAX_HOGQL_LENGTH = 8192;
const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const WRITE_KEYWORD_RE = /\b(?:INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE|REPLACE|ATTACH|DETACH|RENAME|INTO\s+OUTFILE|EXEC|CALL|SYSTEM)\b/i;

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

function assertSafeHttpBaseUrl(rawUrl, label = 'POSTHOG_HOST') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'POSTHOG_HOST') {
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
      throw new Error(`上游接口返回了非 JSON 响应 (HTTP ${res.status})`);
    }
    return null;
  }
}

function getPostHogConfig() {
  const apiKey = String(process.env.POSTHOG_PERSONAL_API_KEY || process.env.POSTHOG_API_KEY || '').trim();
  const projectId = String(process.env.POSTHOG_PROJECT_ID || '').trim();
  const host = assertSafeHttpBaseUrl(process.env.POSTHOG_HOST || DEFAULT_HOST, 'POSTHOG_HOST');
  return {
    apiKey,
    projectId,
    host,
    hasCustomHost: Boolean(String(process.env.POSTHOG_HOST || '').trim()),
    ready: Boolean(apiKey),
  };
}

/** 脱敏 PostHog 错误信息中的 Personal API Key 明文。 */
function sanitizePostHogMessage(raw) {
  let msg = String(raw || '');
  const secrets = [process.env.POSTHOG_PERSONAL_API_KEY, process.env.POSTHOG_API_KEY]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/\bphx_[A-Za-z0-9_]+/g, 'phx_***')
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***');
}

function resolveProjectId(explicitId) {
  const pid = String(explicitId || process.env.POSTHOG_PROJECT_ID || '').trim();
  if (!pid) {
    throw new Error('缺少 PostHog projectId，请传入参数或配置环境变量 POSTHOG_PROJECT_ID');
  }
  return pid;
}

/** 校验 HogQL 仅为单条只读 SELECT / WITH 查询，禁止写语句或多语句注入。 */
export function assertReadOnlyHogQL(sql) {
  const raw = String(sql || '');
  if (raw.length > MAX_HOGQL_LENGTH) {
    throw new Error(`HogQL 查询语句超过 ${MAX_HOGQL_LENGTH} 字符上限`);
  }
  const stripped = raw
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\r\n]*/g, ' ')
    .trim();
  if (!stripped) {
    throw new Error('HogQL 查询语句不能为空');
  }
  const withoutTrailingSemicolon = stripped.replace(/;+$/, '').trim();
  // 先剥离带 \' 或 '' 转义的字面量字符串再检查多语句与写关键字，避免转义引号绕过
  const withoutStringLiterals = withoutTrailingSemicolon
    .replace(/'(?:\\.|''|[^'\\])*'/g, "''")
    .replace(/"(?:\\.|""|[^"\\])*"/g, '""');
  if (withoutStringLiterals.includes(';')) {
    throw new Error('出于安全限制，run_hogql 不允许一次执行多条语句');
  }
  if (!/^(?:SELECT|WITH)\b/i.test(withoutTrailingSemicolon)) {
    throw new Error('run_hogql 仅支持 SELECT 或 WITH 只读查询语句');
  }
  if (WRITE_KEYWORD_RE.test(withoutStringLiterals)) {
    throw new Error('run_hogql 拒绝执行包含写入或 DDL 关键字的语句');
  }
  return withoutTrailingSemicolon;
}

async function posthogRequest(method, apiPath, options = {}) {
  const cfg = getPostHogConfig();
  if (!cfg.apiKey) {
    throw new Error('缺少 PostHog 访问密钥，请配置环境变量 POSTHOG_PERSONAL_API_KEY');
  }
  const url = buildSafeHttpUrl(cfg.host, apiPath, 'POSTHOG_HOST');
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }
  }
  const headers = {
    Authorization: `Bearer ${cfg.apiKey}`,
    Accept: 'application/json',
    'User-Agent': 'Reeve-PostHog-Plugin/1.1',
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
    throw new Error(`PostHog 网络请求失败：${sanitizePostHogMessage(err?.message || err)}`);
  }
  const parsed = await readBoundedJson(res);
  if (!res.ok) {
    const detail = parsed?.detail || parsed?.message || res.statusText || '请求失败';
    throw new Error(`PostHog API 错误 (${res.status})：${sanitizePostHogMessage(detail)}`);
  }
  return parsed || {};
}

function buildPostHogPanelResult(state = {}) {
  const cfg = getPostHogConfig();
  const lastProbe = state?.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

  let badgeText = cfg.ready ? (cfg.projectId ? '凭据就绪' : '缺少项目 ID') : '待配置';
  let badgeTone = cfg.ready && cfg.projectId ? 'accent' : 'warning';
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
      title: cfg.ready ? '尚未诊断 PostHog Feature Flags' : '未检测到 PostHog Personal API Key',
      subtitle: cfg.ready
        ? cfg.projectId
          ? '点击上方「立即诊断 PostHog 连通性」读取特性开关快照。'
          : '请补充 POSTHOG_PROJECT_ID 环境变量以支持面板一键诊断。'
        : '请配置 POSTHOG_PERSONAL_API_KEY 与 POSTHOG_PROJECT_ID。',
    });
  } else if (!lastProbe.ok) {
    probeChildren.push({
      type: 'text',
      text: `诊断未通过：${lastProbe.error || '未知错误'}`,
      size: 'sm',
      tone: 'danger',
    });
  } else if (Array.isArray(lastProbe.flags) && lastProbe.flags.length > 0) {
    for (const f of lastProbe.flags) {
      probeChildren.push({
        type: 'list_item',
        title: f.key || 'flag',
        subtitle: f.name || 'PostHog Feature Flag',
        meta: f.active ? '已启用' : '已关闭',
        tone: f.active ? 'success' : 'neutral',
      });
    }
  } else {
    probeChildren.push({
      type: 'empty',
      title: '连接正常，当前项目暂无 Feature Flags',
      subtitle: '可通过 run_hogql 直接查询项目事件统计数据。',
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
            { type: 'text', text: 'Feature Flags · HogQL · Insights', size: 'xs', tone: 'muted', grow: 1 },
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
              label: 'API Key 状态',
              value: cfg.ready ? '已就绪' : '未配置',
              meta: cfg.projectId ? `默认项目：${cfg.projectId}` : '建议设 POSTHOG_PROJECT_ID',
              tone: cfg.ready ? 'success' : 'warning',
            },
            {
              type: 'stat',
              grow: 1,
              label: '特性开关数量',
              value: lastProbe?.ok ? String(lastProbe.count ?? 0) : '—',
              meta: cfg.hasCustomHost ? '自定义实例域名' : 'US Cloud (us.posthog.com)',
              tone: lastProbe ? (lastProbe.ok ? 'accent' : 'danger') : 'neutral',
            },
          ],
        },
        {
          type: 'button',
          label: '立即诊断 PostHog 连通性',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        {
          type: 'card',
          title: '最近诊断快照',
          subtitle: lastProbe?.checkedAt ? `检查时间：${lastProbe.checkedAt}` : '点击上方按钮拉取 Feature Flags 状态',
          gap: 6,
          children: probeChildren,
        },
        {
          type: 'card',
          title: '快捷 PostHog 分析指令',
          subtitle: '一键填入对话输入框',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '统计最近 24 小时高频事件与异常',
              variant: 'default',
              action: {
                type: 'insert_text',
                text: '请调用 PostHog 插件的 run_hogql 查询最近 24 小时内各事件触发次数 Top 15 及核心漏斗表现。',
              },
            },
            {
              type: 'button',
              label: '核对 Feature Flags 与代码引用',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 PostHog 插件的 list_feature_flags 列出当前线上开关，并在本仓库代码中查找对应 flag key 的使用分支。',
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
  async list_feature_flags(args = {}) {
    const projectId = resolveProjectId(args.projectId);
    const limit = Math.min(Math.max(Number(args.limit) || 25, 1), 100);
    const data = await posthogRequest('GET', `/api/projects/${encodeURIComponent(projectId)}/feature_flags/`, {
      query: { limit },
    });
    const list = Array.isArray(data?.results) ? data.results : [];
    return {
      projectId,
      count: list.length,
      flags: list.map((f) => ({
        id: f.id,
        key: f.key || '',
        name: f.name || '',
        active: Boolean(f.active),
        rolloutPercentage: f.filters?.groups?.[0]?.rollout_percentage ?? null,
      })),
    };
  },

  async toggle_feature_flag(args = {}) {
    const projectId = resolveProjectId(args.projectId);
    const flagId = String(args.flagId || '').trim();
    if (!flagId || typeof args.active !== 'boolean') {
      throw new Error('flagId 与布尔值 active 均为必填');
    }
    const res = await posthogRequest(
      'PATCH',
      `/api/projects/${encodeURIComponent(projectId)}/feature_flags/${encodeURIComponent(flagId)}/`,
      { body: { active: args.active } },
    );
    return {
      ok: true,
      projectId,
      id: res.id || flagId,
      key: res.key || null,
      active: Boolean(res.active),
    };
  },

  async run_hogql(args = {}) {
    const projectId = resolveProjectId(args.projectId);
    const safeQuery = assertReadOnlyHogQL(args.query);
    const res = await posthogRequest('POST', `/api/projects/${encodeURIComponent(projectId)}/query/`, {
      body: {
        query: {
          kind: 'HogQLQuery',
          query: safeQuery,
        },
      },
    });
    const results = Array.isArray(res?.results) ? res.results : [];
    return {
      projectId,
      columns: Array.isArray(res?.columns) ? res.columns : [],
      rowCount: results.length,
      results: results.slice(0, 100),
    };
  },

  async list_insights(args = {}) {
    const projectId = resolveProjectId(args.projectId);
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
    const data = await posthogRequest('GET', `/api/projects/${encodeURIComponent(projectId)}/insights/`, {
      query: { limit },
    });
    const list = Array.isArray(data?.results) ? data.results : [];
    return {
      projectId,
      count: list.length,
      insights: list.map((i) => ({
        id: i.id,
        shortId: i.short_id || null,
        name: i.name || i.derived_name || '未命名报表',
        lastModifiedAt: i.last_modified_at || null,
      })),
    };
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      return buildPostHogPanelResult(state);
    },

    async action(handler, _payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        return buildPostHogPanelResult(prevState);
      }

      const checkedAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
      try {
        const res = await tools.list_feature_flags({ limit: 25 });
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            checkedAt,
            count: res.count,
            flags: (res.flags || []).slice(0, 5),
          },
        };
        const rendered = buildPostHogPanelResult(nextState);
        return {
          ...rendered,
          toast: `PostHog 连通成功，共发现 ${res.count} 个特性开关`,
        };
      } catch (err) {
        const safeErr = sanitizePostHogMessage(err?.message || err);
        const nextState = {
          ...prevState,
          lastProbe: { ok: false, checkedAt, error: safeErr },
        };
        const rendered = buildPostHogPanelResult(nextState);
        return {
          ...rendered,
          toast: `PostHog 诊断未通过：${safeErr}`,
        };
      }
    },
  },
};
