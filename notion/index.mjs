function richTextToPlain(arr) {
  if (!Array.isArray(arr)) return '';
  return arr.map((r) => r?.plain_text || '').join('');
}

function extractTitle(item) {
  if (item?.title) return richTextToPlain(item.title);
  const props = item?.properties || {};
  for (const val of Object.values(props)) {
    if (val?.type === 'title') return richTextToPlain(val.title);
  }
  return 'Untitled';
}

function blockToMarkdown(block) {
  const t = block?.type;
  const data = block?.[t] || {};
  const text = richTextToPlain(data.rich_text);
  switch (t) {
    case 'heading_1':
      return `# ${text}`;
    case 'heading_2':
      return `## ${text}`;
    case 'heading_3':
      return `### ${text}`;
    case 'bulleted_list_item':
      return `- ${text}`;
    case 'numbered_list_item':
      return `1. ${text}`;
    case 'to_do':
      return `- [${data.checked ? 'x' : ' '}] ${text}`;
    case 'code':
      return `\`\`\`${data.language || ''}\n${text}\n\`\`\``;
    case 'quote':
      return `> ${text}`;
    case 'divider':
      return '---';
    default:
      return text;
  }
}

/** 仅做环境变量布尔就绪检查，绝不读取或返回明文令牌。 */
function inspectNotionEnvStatus() {
  const hasNotionApiKey = Boolean(String(process.env.NOTION_API_KEY || '').trim());
  const hasNotionToken = Boolean(String(process.env.NOTION_TOKEN || '').trim());
  const ready = hasNotionApiKey || hasNotionToken;
  const sourceLabel = hasNotionApiKey
    ? 'NOTION_API_KEY'
    : hasNotionToken
      ? 'NOTION_TOKEN'
      : '未配置';
  const hasCustomBase = Boolean(String(process.env.NOTION_API_BASE_URL || '').trim());
  return { ready, sourceLabel, hasCustomBase };
}

/** 构建 Notion 右侧栏声明式视图节点树。 */
function buildNotionPanelResult(state = {}) {
  const envStatus = inspectNotionEnvStatus();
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

  const probeCardChildren = [];
  if (!lastProbe) {
    probeCardChildren.push({
      type: 'empty',
      title: envStatus.ready ? '尚未执行连通性诊断' : '未检测到 Notion 访问令牌',
      subtitle: envStatus.ready
        ? '点击上方「立即诊断」检索最近授权的页面与数据库。'
        : '请在运行环境中设置 NOTION_TOKEN 或 NOTION_API_KEY 后再试。',
    });
  } else if (!lastProbe.ok) {
    probeCardChildren.push({
      type: 'text',
      text: `诊断未通过：${lastProbe.error || '未知错误'}`,
      size: 'sm',
      tone: 'danger',
    });
  } else if (Array.isArray(lastProbe.items) && lastProbe.items.length > 0) {
    for (const item of lastProbe.items) {
      probeCardChildren.push({
        type: 'list_item',
        title: item.title || '未命名条目',
        subtitle: item.object === 'database' ? 'Notion 数据库' : 'Notion 页面',
        meta: item.object === 'database' ? 'DB' : 'Page',
        tone: 'default',
      });
    }
  } else {
    probeCardChildren.push({
      type: 'empty',
      title: '连接正常，暂无授权条目',
      subtitle: '请在 Notion 页面右上角 Connections 中将页面授权给当前集成。',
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
            { type: 'text', text: '知识库检索 · 页面 Markdown 提取', size: 'xs', tone: 'muted', grow: 1 },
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
              meta: envStatus.ready ? `来源：${envStatus.sourceLabel}` : '需设 NOTION_TOKEN',
              tone: envStatus.ready ? 'success' : 'warning',
            },
            {
              type: 'stat',
              grow: 1,
              label: '可访问条目',
              value: lastProbe?.ok ? String(lastProbe.count ?? 0) : '—',
              meta: lastProbe
                ? lastProbe.ok
                  ? '最近一次检索返回数'
                  : '上次探测失败'
                : envStatus.hasCustomBase
                  ? '自定义 API 端点'
                  : '官方 REST v1',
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
          subtitle: lastProbe?.checkedAt ? `检查时间：${lastProbe.checkedAt}` : '点击上方按钮发起只读搜索验证',
          gap: 6,
          children: probeCardChildren,
        },
        {
          type: 'card',
          title: '快捷协同指令',
          subtitle: '一键填入对话输入框',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '检索并总结相关文档',
              variant: 'default',
              action: {
                type: 'insert_text',
                text: '请使用 Notion 插件搜索与当前项目相关的架构或需求文档，读取正文 Markdown 并总结关键约束。',
              },
            },
            {
              type: 'button',
              label: '查询任务数据库状态',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请先在 Notion 中检索项目数据库（filterType="database"），再调用 query_database 列出最新条目进展。',
              },
            },
            {
              type: 'button',
              label: '将研发结论沉淀到页面',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请整理本次排查结论与后续待办，确认目标 Notion 页面后调用 append_paragraph 追加归档。',
              },
            },
          ],
        },
      ],
    },
  };
}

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

function assertSafeHttpBaseUrl(rawUrl, label = 'NOTION_API_BASE_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'NOTION_API_BASE_URL') {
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

function sanitizeNotionMessage(raw) {
  let msg = String(raw || '');
  const secrets = [process.env.NOTION_TOKEN, process.env.NOTION_API_KEY]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/\b(?:secret|ntn)_[A-Za-z0-9_]+/g, '***')
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***');
}

async function notionRequest(_args, method, apiPath, body) {
  const token = String(process.env.NOTION_API_KEY || process.env.NOTION_TOKEN || '').trim();
  if (!token) {
    throw new Error('缺少 Notion 访问令牌，请配置环境变量 NOTION_API_KEY（或 NOTION_TOKEN）');
  }
  const url = buildSafeHttpUrl(
    process.env.NOTION_API_BASE_URL || 'https://api.notion.com/v1',
    apiPath,
    'NOTION_API_BASE_URL',
  );
  const headers = {
    Authorization: `Bearer ${token}`,
    'Notion-Version': '2022-06-28',
    Accept: 'application/json',
    'User-Agent': 'Reeve-Notion-Plugin/1.1',
  };
  let payload;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(url.toString(), {
      method,
      headers,
      body: payload,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new Error(`Notion 网络请求失败：${sanitizeNotionMessage(err?.message || err)}`);
  }
  const parsed = await readBoundedJson(res);
  if (!res.ok) {
    const msg = parsed?.message || res.statusText || '请求失败';
    throw new Error(`Notion API 错误 (${res.status})：${sanitizeNotionMessage(msg)}`);
  }
  return parsed;
}

export async function activate() {}
export async function deactivate() {}

export const tools = {
  async search(args = {}) {
    const body = {
      query: args.query || undefined,
      page_size: Math.min(Math.max(Number(args.limit) || 20, 1), 50),
    };
    if (args.filterType) {
      body.filter = { property: 'object', value: args.filterType };
    }
    const data = await notionRequest(args, 'POST', '/search', body);
    const results = Array.isArray(data?.results) ? data.results : [];
    return {
      count: results.length,
      results: results.map((r) => ({
        id: r.id,
        object: r.object,
        title: extractTitle(r),
        url: r.url || null,
        lastEditedTime: r.last_edited_time || null,
      })),
    };
  },

  async get_page_markdown(args = {}) {
    const pageId = String(args.pageId || '').trim();
    if (!pageId) throw new Error('pageId 不能为空');
    const [page, blocksRes] = await Promise.all([
      notionRequest(args, 'GET', `/pages/${encodeURIComponent(pageId)}`),
      notionRequest(args, 'GET', `/blocks/${encodeURIComponent(pageId)}/children?page_size=100`),
    ]);
    const blocks = Array.isArray(blocksRes?.results) ? blocksRes.results : [];
    const lines = blocks.map(blockToMarkdown).filter((l) => l !== '');
    return {
      id: page.id,
      title: extractTitle(page),
      url: page.url || null,
      markdown: lines.join('\n\n'),
    };
  },

  async query_database(args = {}) {
    const databaseId = String(args.databaseId || '').trim();
    if (!databaseId) throw new Error('databaseId 不能为空');
    const limit = Math.min(Math.max(Number(args.limit) || 25, 1), 100);
    const data = await notionRequest(args, 'POST', `/databases/${encodeURIComponent(databaseId)}/query`, {
      page_size: limit,
    });
    const results = Array.isArray(data?.results) ? data.results : [];
    return {
      databaseId,
      count: results.length,
      items: results.map((r) => ({
        id: r.id,
        title: extractTitle(r),
        url: r.url || null,
        lastEditedTime: r.last_edited_time || null,
      })),
    };
  },

  async append_paragraph(args = {}) {
    const pageId = String(args.pageId || '').trim();
    const text = String(args.text || '');
    if (!pageId || !text.trim()) throw new Error('pageId 与 text 均为必填');
    const children = text
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .slice(0, 50)
      .map((line) => ({
        object: 'block',
        type: 'paragraph',
        paragraph: {
          rich_text: [{ type: 'text', text: { content: line.slice(0, 2000) } }],
        },
      }));
    const res = await notionRequest(args, 'PATCH', `/blocks/${encodeURIComponent(pageId)}/children`, {
      children,
    });
    return {
      ok: true,
      pageId,
      appendedCount: Array.isArray(res?.results) ? res.results.length : children.length,
    };
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      return buildNotionPanelResult(state);
    },

    async action(handler, _payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        return buildNotionPanelResult(prevState);
      }

      const checkedAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
      try {
        const res = await tools.search({ limit: 10 });
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            checkedAt,
            count: res.count,
            items: (res.results || []).slice(0, 5).map((r) => ({
              title: r.title,
              object: r.object,
            })),
          },
        };
        const rendered = buildNotionPanelResult(nextState);
        return {
          ...rendered,
          toast: `Notion 连通成功，共检索到 ${res.count} 个条目`,
        };
      } catch (err) {
        const safeErr = sanitizeNotionMessage(err?.message || err);
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: false,
            checkedAt,
            error: safeErr,
          },
        };
        const rendered = buildNotionPanelResult(nextState);
        return {
          ...rendered,
          toast: `Notion 诊断未通过：${safeErr}`,
        };
      }
    },
  },
};
