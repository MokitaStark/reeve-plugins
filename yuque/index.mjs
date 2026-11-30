const DEFAULT_BASE_URL = 'https://www.yuque.com/api/v2';
const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;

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

function assertSafeHttpBaseUrl(rawUrl, label = 'YUQUE_API_BASE_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'YUQUE_API_BASE_URL') {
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

function getYuqueToken() {
  return String(process.env.YUQUE_TOKEN || process.env.YUQUE_AUTH_TOKEN || '').trim();
}

function getYuqueBaseUrl() {
  return assertSafeHttpBaseUrl(
    process.env.YUQUE_API_BASE_URL || DEFAULT_BASE_URL,
    'YUQUE_API_BASE_URL',
  );
}

/** 脱敏语雀错误信息中的 Token 明文，严禁暴露凭据。 */
function sanitizeYuqueMessage(raw) {
  let msg = String(raw || '');
  const secrets = [process.env.YUQUE_TOKEN, process.env.YUQUE_AUTH_TOKEN]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/\bX-Auth-Token\s*[:=]\s*[^\s"',;)]+/gi, 'X-Auth-Token: ***')
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***');
}

function inspectYuqueEnvStatus() {
  const hasToken = Boolean(String(process.env.YUQUE_TOKEN || '').trim());
  const hasAltToken = Boolean(String(process.env.YUQUE_AUTH_TOKEN || '').trim());
  const ready = hasToken || hasAltToken;
  const sourceLabel = hasToken ? 'YUQUE_TOKEN' : hasAltToken ? 'YUQUE_AUTH_TOKEN' : '未配置';
  const hasCustomBase = Boolean(String(process.env.YUQUE_API_BASE_URL || '').trim());
  return { ready, sourceLabel, hasCustomBase };
}

/**
 * 解析语雀知识库或文档引用（group/book、group/book/slug 或完整语雀 URL）。
 * 返回结构：{ namespace: string, slug: string | null }
 */
export function parseYuqueRef(raw) {
  const input = String(raw || '').trim();
  if (!input) {
    throw new Error('语雀知识库或文档标识不能为空');
  }

  if (/^https?:\/\//i.test(input)) {
    let parsed;
    try {
      parsed = new URL(input);
    } catch {
      throw new Error('语雀链接格式无效');
    }
    const baseHost = new URL(getYuqueBaseUrl()).hostname.toLowerCase();
    const host = parsed.hostname.toLowerCase();
    const allowedYuqueHost =
      host === 'yuque.com' ||
      host.endsWith('.yuque.com') ||
      host === baseHost ||
      host.endsWith(`.${baseHost}`);
    if (!allowedYuqueHost) {
      throw new Error('仅支持官方 yuque.com 或配置的 YUQUE_API_BASE_URL 同域语雀链接');
    }
    const segs = parsed.pathname.split('/').filter(Boolean);
    if (segs.length < 2) {
      throw new Error('无法从该语雀链接中识别 group/book 知识库命名空间');
    }
    return {
      namespace: `${decodeURIComponent(segs[0])}/${decodeURIComponent(segs[1])}`,
      slug: segs[2] ? decodeURIComponent(segs[2]) : null,
    };
  }

  const segs = input.split('/').filter(Boolean);
  if (segs.length < 2) {
    throw new Error('语雀知识库标识格式应为 group/book（或直接传入完整语雀链接）');
  }
  return {
    namespace: `${segs[0]}/${segs[1]}`,
    slug: segs[2] || null,
  };
}

async function yuqueRequest(method, apiPath, options = {}) {
  const token = getYuqueToken();
  if (!token) {
    throw new Error('缺少语雀访问令牌，请配置环境变量 YUQUE_TOKEN');
  }
  const url = buildSafeHttpUrl(getYuqueBaseUrl(), apiPath, 'YUQUE_API_BASE_URL');
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }
  }

  const headers = {
    'X-Auth-Token': token,
    Accept: 'application/json',
    'User-Agent': 'Reeve-Yuque-Plugin/1.1',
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
    throw new Error(`语雀网络请求失败：${sanitizeYuqueMessage(err?.message || err)}`);
  }

  const parsed = await readBoundedJson(res);
  if (!res.ok) {
    const rawMsg = parsed?.message || parsed?.error || res.statusText || '请求失败';
    throw new Error(`语雀 API 错误 (${res.status})：${sanitizeYuqueMessage(rawMsg)}`);
  }
  if (parsed && typeof parsed === 'object' && 'data' in parsed) {
    return parsed.data;
  }
  return parsed || {};
}

function buildYuquePanelResult(state = {}) {
  const envStatus = inspectYuqueEnvStatus();
  const lastProbe = state?.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

  let badgeText = envStatus.ready ? '凭据就绪' : '待配置';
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
      title: envStatus.ready ? '尚未诊断语雀知识库连通性' : '未检测到语雀访问令牌',
      subtitle: envStatus.ready
        ? '点击上方「立即诊断知识库连通性」获取可见知识库列表。'
        : '请在运行环境中设置 YUQUE_TOKEN 后再试。',
    });
  } else if (!lastProbe.ok) {
    probeChildren.push({
      type: 'text',
      text: `诊断未通过：${lastProbe.error || '未知错误'}`,
      size: 'sm',
      tone: 'danger',
    });
  } else if (Array.isArray(lastProbe.repos) && lastProbe.repos.length > 0) {
    for (const repo of lastProbe.repos) {
      probeChildren.push({
        type: 'list_item',
        title: repo.name || '未命名知识库',
        subtitle: repo.namespace || repo.description || '语雀知识库',
        meta: repo.itemsCount != null ? `${repo.itemsCount} 篇` : '知识库',
        tone: 'default',
      });
    }
  } else {
    probeChildren.push({
      type: 'empty',
      title: 'Token 验证通过，暂无可见知识库',
      subtitle: '可通过 search_docs 检索企业公开空间或传入指定团队 login 查询。',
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
            { type: 'text', text: '知识库目录 · 全文检索 · Markdown 读写', size: 'xs', tone: 'muted', grow: 1 },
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
              label: '鉴权环境变量',
              value: envStatus.ready ? '已就绪' : '未配置',
              meta: envStatus.ready ? `来源：${envStatus.sourceLabel}` : '需设 YUQUE_TOKEN',
              tone: envStatus.ready ? 'success' : 'warning',
            },
            {
              type: 'stat',
              grow: 1,
              label: '可见知识库',
              value: lastProbe?.ok ? String(lastProbe.count ?? 0) : '—',
              meta: lastProbe?.ok
                ? `账号：${lastProbe.userName || lastProbe.login || '已验证'}`
                : envStatus.hasCustomBase
                  ? '企业定制端点'
                  : '官方 OpenAPI v2',
              tone: lastProbe ? (lastProbe.ok ? 'accent' : 'danger') : 'neutral',
            },
          ],
        },
        {
          type: 'button',
          label: '立即诊断知识库连通性',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        {
          type: 'card',
          title: '最近诊断快照',
          subtitle: lastProbe?.checkedAt ? `检查时间：${lastProbe.checkedAt}` : '点击上方按钮发起只读账号与知识库验证',
          gap: 6,
          children: probeChildren,
        },
        {
          type: 'card',
          title: '快捷知识库指令',
          subtitle: '一键填入对话输入框',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '搜索并解读语雀技术文档',
              variant: 'default',
              action: {
                type: 'insert_text',
                text: '请调用语雀插件的 search_docs 检索与当前任务相关的规范或设计文档，并用 get_doc 读取 Markdown 正文总结要点。',
              },
            },
            {
              type: 'button',
              label: '浏览指定团队知识库目录',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用语雀插件的 list_repos 与 list_docs 列出目标知识库中的最新技术文档目录：',
              },
            },
            {
              type: 'button',
              label: '将研发总结发布到语雀',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请整理本次设计或排查结论为 Markdown，经我确认目标知识库后调用 upsert_doc 发布归档。',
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
  async get_user() {
    const data = await yuqueRequest('GET', '/user');
    return {
      id: data.id || null,
      login: data.login || '',
      name: data.name || '',
      booksCount: data.books_count ?? null,
    };
  },

  async list_repos(args = {}) {
    let login = String(args.login || '').trim();
    if (!login) {
      const me = await tools.get_user();
      login = String(me.login || me.id || '').trim();
      if (!login) {
        throw new Error('未能获取当前语雀用户 login');
      }
    }
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
    const data = await yuqueRequest('GET', `/users/${encodeURIComponent(login)}/repos`, {
      query: {
        type: args.type && args.type !== 'all' ? args.type : undefined,
      },
    });
    const repos = Array.isArray(data) ? data : [];
    return {
      login,
      count: Math.min(repos.length, limit),
      repos: repos.slice(0, limit).map((r) => ({
        id: r.id || null,
        namespace: r.namespace || '',
        slug: r.slug || '',
        name: r.name || '',
        description: r.description || '',
        type: r.type || 'Book',
        itemsCount: r.items_count ?? null,
        updatedAt: r.updated_at || null,
      })),
    };
  },

  async list_docs(args = {}) {
    const ref = parseYuqueRef(args.namespaceOrUrl);
    const [groupLogin, bookSlug] = ref.namespace.split('/');
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
    const offset = Math.max(Number(args.offset) || 0, 0);
    const data = await yuqueRequest(
      'GET',
      `/repos/${encodeURIComponent(groupLogin)}/${encodeURIComponent(bookSlug)}/docs`,
      {
        query: { limit, offset },
      },
    );
    const docs = Array.isArray(data) ? data : [];
    return {
      namespace: ref.namespace,
      count: docs.length,
      docs: docs.map((d) => ({
        id: d.id || null,
        slug: d.slug || '',
        title: d.title || '未命名文档',
        description: d.description || '',
        wordCount: d.word_count ?? null,
        updatedAt: d.updated_at || null,
      })),
    };
  },

  async search_docs(args = {}) {
    const query = String(args.query || '').trim();
    if (!query) {
      throw new Error('query 不能为空');
    }
    const data = await yuqueRequest('GET', '/search', {
      query: {
        q: query,
        type: 'doc',
        scope: args.scope ? String(args.scope).trim() : undefined,
        page: Math.max(Number(args.page) || 1, 1),
      },
    });
    const list = Array.isArray(data) ? data : [];
    return {
      query,
      count: list.length,
      results: list.map((item) => ({
        id: item.id || null,
        title: item.title || item.target?.title || '未命名文档',
        summary: item.summary || '',
        url: item.url || null,
        slug: item.target?.slug || null,
        namespace: item.target?.book?.namespace || null,
      })),
    };
  },

  async get_doc(args = {}) {
    const ref = parseYuqueRef(args.namespaceOrUrl);
    const slug = String(args.slug || ref.slug || '').trim();
    if (!slug) {
      throw new Error('请提供文档 slug，或传入包含文档路径的完整语雀 URL');
    }
    const [groupLogin, bookSlug] = ref.namespace.split('/');
    const doc = await yuqueRequest(
      'GET',
      `/repos/${encodeURIComponent(groupLogin)}/${encodeURIComponent(bookSlug)}/docs/${encodeURIComponent(slug)}`,
    );
    return {
      id: doc.id || null,
      namespace: ref.namespace,
      slug: doc.slug || slug,
      title: doc.title || '未命名文档',
      format: doc.format || 'markdown',
      wordCount: doc.word_count ?? null,
      updatedAt: doc.updated_at || null,
      body: doc.body || '',
    };
  },

  async upsert_doc(args = {}) {
    const ref = parseYuqueRef(args.namespaceOrUrl);
    const title = String(args.title || '').trim();
    const body = String(args.body || '');
    if (!title || !body.trim()) {
      throw new Error('title 与 body 均为必填');
    }
    const [groupLogin, bookSlug] = ref.namespace.split('/');
    const targetSlug = String(args.slug || ref.slug || '').trim();
    const payload = {
      title,
      format: 'markdown',
      body,
    };
    if (args.public !== undefined) {
      payload.public = Number(args.public);
    }

    const res = targetSlug
      ? await yuqueRequest(
          'PUT',
          `/repos/${encodeURIComponent(groupLogin)}/${encodeURIComponent(bookSlug)}/docs/${encodeURIComponent(targetSlug)}`,
          { body: payload },
        )
      : await yuqueRequest(
          'POST',
          `/repos/${encodeURIComponent(groupLogin)}/${encodeURIComponent(bookSlug)}/docs`,
          { body: payload },
        );

    return {
      ok: true,
      mode: targetSlug ? 'updated' : 'created',
      namespace: ref.namespace,
      id: res.id || null,
      slug: res.slug || targetSlug || null,
      title: res.title || title,
    };
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      return buildYuquePanelResult(state);
    },

    async action(handler, _payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        return buildYuquePanelResult(prevState);
      }

      const checkedAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
      try {
        const me = await tools.get_user();
        const repoRes = await tools.list_repos({ login: me.login, limit: 10 });
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            checkedAt,
            login: me.login,
            userName: me.name,
            count: repoRes.count,
            repos: (repoRes.repos || []).slice(0, 5),
          },
        };
        const rendered = buildYuquePanelResult(nextState);
        return {
          ...rendered,
          toast: `语雀连通成功，共发现 ${repoRes.count} 个知识库`,
        };
      } catch (err) {
        const safeErr = sanitizeYuqueMessage(err?.message || err);
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: false,
            checkedAt,
            error: safeErr,
          },
        };
        const rendered = buildYuquePanelResult(nextState);
        return {
          ...rendered,
          toast: `语雀诊断未通过：${safeErr}`,
        };
      }
    },
  },
};
