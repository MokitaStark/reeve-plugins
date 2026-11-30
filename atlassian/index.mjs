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

function assertSafeHttpBaseUrl(rawUrl, label = 'API Base URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'API Base URL') {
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

function getAtlassianConfig() {
  const baseUrlRaw = String(process.env.ATLASSIAN_BASE_URL || '').trim();
  const confluenceBaseRaw = String(process.env.CONFLUENCE_BASE_URL || '').trim();
  const baseUrl = baseUrlRaw ? assertSafeHttpBaseUrl(baseUrlRaw, 'ATLASSIAN_BASE_URL') : '';
  const confluenceBaseUrl = confluenceBaseRaw
    ? assertSafeHttpBaseUrl(confluenceBaseRaw, 'CONFLUENCE_BASE_URL')
    : baseUrl;
  const email = String(process.env.ATLASSIAN_EMAIL || '').trim();
  const apiToken = String(process.env.ATLASSIAN_API_TOKEN || '').trim();
  const pat = String(process.env.ATLASSIAN_PAT || '').trim();
  const jiraVersion = String(process.env.JIRA_API_VERSION || '3').trim() === '2' ? '2' : '3';

  return {
    baseUrl,
    confluenceBaseUrl,
    email,
    apiToken,
    pat,
    jiraVersion,
    authMode: email && apiToken ? 'basic' : pat ? 'pat' : 'none',
    ready: Boolean(baseUrl && ((email && apiToken) || pat)),
  };
}

/** 脱敏 Atlassian 错误信息中的 Token、PAT 与 Basic Auth 凭据。 */
function sanitizeAtlassianMessage(raw) {
  let msg = String(raw || '');
  const secrets = [
    process.env.ATLASSIAN_API_TOKEN,
    process.env.ATLASSIAN_PAT,
  ]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/\b(?:Basic|Bearer)\s+\S+/gi, '***')
    .replace(/\bATATT[A-Za-z0-9_-]+/g, 'ATATT***');
}

function buildAuthHeader(cfg) {
  if (cfg.authMode === 'basic') {
    const encoded = Buffer.from(`${cfg.email}:${cfg.apiToken}`, 'utf8').toString('base64');
    return `Basic ${encoded}`;
  }
  if (cfg.authMode === 'pat') {
    return `Bearer ${cfg.pat}`;
  }
  throw new Error('缺少 Atlassian 鉴权凭据，请配置 ATLASSIAN_BASE_URL 与 ATLASSIAN_EMAIL/ATLASSIAN_API_TOKEN（或 ATLASSIAN_PAT）');
}

/** 将 Jira Cloud Atlassian Document Format (ADF) JSON 递归提取为简洁 Markdown/文本。 */
export function adfToText(node) {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string') return node;
  if (typeof node !== 'object') return String(node);

  if (node.type === 'text') {
    return node.text || '';
  }
  if (node.type === 'hardBreak') {
    return '\n';
  }
  if (node.type === 'mention') {
    return node.attrs?.text || `@${node.attrs?.id || '用户'}`;
  }
  if (node.type === 'inlineCard') {
    return node.attrs?.url || '';
  }

  const childParts = Array.isArray(node.content) ? node.content.map(adfToText) : [];
  switch (node.type) {
    case 'doc':
      return childParts.filter(Boolean).join('\n\n').trim();
    case 'paragraph':
      return childParts.join('').trim();
    case 'heading': {
      const level = Math.min(Math.max(Number(node.attrs?.level) || 2, 1), 6);
      return `${'#'.repeat(level)} ${childParts.join('').trim()}`;
    }
    case 'bulletList':
      return (node.content || [])
        .map((li) => `- ${adfToText(li).replace(/\n+/g, ' ').trim()}`)
        .join('\n');
    case 'orderedList':
      return (node.content || [])
        .map((li, idx) => `${idx + 1}. ${adfToText(li).replace(/\n+/g, ' ').trim()}`)
        .join('\n');
    case 'listItem':
      return childParts.filter(Boolean).join(' ').trim();
    case 'blockquote':
      return childParts
        .filter(Boolean)
        .map((line) => `> ${line}`)
        .join('\n');
    case 'codeBlock': {
      const lang = node.attrs?.language || '';
      return `\`\`\`${lang}\n${childParts.join('')}\n\`\`\``;
    }
    case 'table':
      return (node.content || [])
        .map((row) => `| ${(row.content || []).map((cell) => adfToText(cell).replace(/\n+/g, ' ').trim()).join(' | ')} |`)
        .join('\n');
    case 'tableCell':
    case 'tableHeader':
      return childParts.filter(Boolean).join(' ').trim();
    default:
      return childParts.join('');
  }
}

function textToAdf(text) {
  const paragraphs = String(text || '')
    .split(/\r?\n/)
    .filter((l) => l.length > 0)
    .map((line) => ({
      type: 'paragraph',
      content: [{ type: 'text', text: line }],
    }));
  return {
    type: 'doc',
    version: 1,
    content: paragraphs.length > 0 ? paragraphs : [{ type: 'paragraph', content: [{ type: 'text', text: '' }] }],
  };
}

function decodeHtml(text) {
  return String(text || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function stripTags(raw) {
  return decodeHtml(String(raw || '').replace(/<[^>]+>/g, ' '))
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/** 将 Confluence Storage XHTML 正文转换为简洁 Markdown。 */
export function storageHtmlToMarkdown(html) {
  let s = String(html || '');
  s = s.replace(/<ac:structured-macro\b[^>]*ac:name="code"[^>]*>[\s\S]*?<ac:plain-text-body>\s*(?:<!\[CDATA\[([\s\S]*?)\]\]>|([\s\S]*?))\s*<\/ac:plain-text-body>[\s\S]*?<\/ac:structured-macro>/gi, (_, cdata, plain) => {
    const code = decodeHtml(cdata ?? plain ?? '');
    return `\n\`\`\`\n${code.trim()}\n\`\`\`\n`;
  });
  s = s
    .replace(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi, (_, inner) => `\n# ${stripTags(inner)}\n\n`)
    .replace(/<h2\b[^>]*>([\s\S]*?)<\/h2>/gi, (_, inner) => `\n## ${stripTags(inner)}\n\n`)
    .replace(/<h3\b[^>]*>([\s\S]*?)<\/h3>/gi, (_, inner) => `\n### ${stripTags(inner)}\n\n`)
    .replace(/<h[4-6]\b[^>]*>([\s\S]*?)<\/h[4-6]>/gi, (_, inner) => `\n#### ${stripTags(inner)}\n\n`)
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_, inner) => `\n- ${stripTags(inner)}`)
    .replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, inner) => `\n> ${stripTags(inner)}\n`)
    .replace(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi, (_, rowHtml) => {
      const cells = [];
      const re = /<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi;
      let m;
      while ((m = re.exec(rowHtml)) !== null) {
        cells.push(stripTags(m[1]).replace(/\|/g, '\\|'));
      }
      return cells.length > 0 ? `\n| ${cells.join(' | ')} |` : '\n';
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div)>/gi, '\n\n');

  return decodeHtml(s.replace(/<[^>]+>/g, ''))
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function atlassianRequest(targetProduct, method, apiPath, options = {}) {
  const cfg = getAtlassianConfig();
  if (!cfg.baseUrl) {
    throw new Error('缺少 Atlassian 站点地址，请配置环境变量 ATLASSIAN_BASE_URL（如 https://your-team.atlassian.net）');
  }
  const authHeader = buildAuthHeader(cfg);

  let baseRoot = targetProduct === 'confluence' ? cfg.confluenceBaseUrl : cfg.baseUrl;
  let finalPath = apiPath;
  if (targetProduct === 'confluence' && baseRoot.endsWith('/wiki') && finalPath.startsWith('/wiki/')) {
    finalPath = finalPath.slice('/wiki'.length);
  }

  const url = buildSafeHttpUrl(
    baseRoot,
    finalPath,
    targetProduct === 'confluence' ? 'CONFLUENCE_BASE_URL' : 'ATLASSIAN_BASE_URL',
  );
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }
  }

  const headers = {
    Authorization: authHeader,
    Accept: 'application/json',
    'User-Agent': 'Reeve-Atlassian-Plugin/1.1',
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
    throw new Error(`Atlassian 网络请求失败：${sanitizeAtlassianMessage(err?.message || err)}`);
  }

  if (res.status === 204) {
    return {};
  }
  const parsed = await readBoundedJson(res);
  if (!res.ok) {
    const errList = Array.isArray(parsed?.errorMessages) ? parsed.errorMessages.join('; ') : '';
    const detail = errList || parsed?.message || res.statusText || '请求失败';
    throw new Error(`Atlassian API 错误 (${res.status})：${sanitizeAtlassianMessage(detail)}`);
  }
  return parsed || {};
}

function buildAtlassianPanelResult(state = {}) {
  const cfg = getAtlassianConfig();
  const lastProbe = state?.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

  let badgeText = cfg.ready ? '凭据就绪' : '待配置';
  let badgeTone = cfg.ready ? 'accent' : 'warning';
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
      title: cfg.ready ? '尚未验证 Atlassian 站点连通性' : '未检测到完整 Atlassian 配置',
      subtitle: cfg.ready
        ? '点击上方「立即诊断 Atlassian 连通性」校验当前账号身份。'
        : '请设置 ATLASSIAN_BASE_URL 与 ATLASSIAN_EMAIL/ATLASSIAN_API_TOKEN（或 ATLASSIAN_PAT）。',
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
      title: lastProbe.displayName || '已认证 Atlassian 账号',
      subtitle: `Jira REST API v${cfg.jiraVersion} · ${lastProbe.emailAddress || '身份校验通过'}`,
      meta: '在线',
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
            { type: 'text', text: 'Jira JQL 单据流转 · Confluence 知识库', size: 'xs', tone: 'muted', grow: 1 },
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
              label: '站点与鉴权模式',
              value: cfg.ready ? (cfg.authMode === 'pat' ? 'PAT 就绪' : 'Cloud Basic') : '未配置',
              meta: `Jira REST v${cfg.jiraVersion}`,
              tone: cfg.ready ? 'success' : 'warning',
            },
            {
              type: 'stat',
              grow: 1,
              label: '账号状态',
              value: lastProbe?.ok ? (lastProbe.displayName || '已验证') : '—',
              meta: cfg.confluenceBaseUrl !== cfg.baseUrl ? '已配置独立 Confluence 地址' : '同域 Confluence',
              tone: lastProbe ? (lastProbe.ok ? 'accent' : 'danger') : 'neutral',
            },
          ],
        },
        {
          type: 'button',
          label: '立即诊断 Atlassian 连通性',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        {
          type: 'card',
          title: '最近诊断快照',
          subtitle: lastProbe?.checkedAt ? `检查时间：${lastProbe.checkedAt}` : '点击上方按钮发起 /myself 身份探测',
          gap: 6,
          children: probeChildren,
        },
        {
          type: 'card',
          title: '快捷 Jira / Confluence 指令',
          subtitle: '一键填入对话输入框',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '检索我负责的未完成 Jira Issue',
              variant: 'default',
              action: {
                type: 'insert_text',
                text: '请调用 Atlassian 插件的 search_jira_issues（JQL: assignee = currentUser() AND statusCategory != Done）列出我待处理的任务与缺陷。',
              },
            },
            {
              type: 'button',
              label: '搜索 Confluence 架构与需求文档',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 Atlassian 插件的 search_confluence_pages 搜索相关页面并用 get_confluence_page 转换为 Markdown 阅读要点：',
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
  async search_jira_issues(args = {}) {
    const jql = String(args.jql || '').trim();
    if (!jql) throw new Error('jql 不能为空');
    const cfg = getAtlassianConfig();
    const maxResults = Math.min(Math.max(Number(args.maxResults) || 20, 1), 100);
    const apiPath = cfg.jiraVersion === '2' ? '/rest/api/2/search' : '/rest/api/3/search/jql';
    const data = await atlassianRequest('jira', 'POST', apiPath, {
      body: {
        jql,
        maxResults,
        fields: ['summary', 'status', 'issuetype', 'priority', 'assignee', 'updated'],
      },
    });
    const issues = Array.isArray(data?.issues) ? data.issues : [];
    return {
      jql,
      count: issues.length,
      total: data?.total ?? issues.length,
      issues: issues.map((it) => ({
        id: it.id || null,
        key: it.key || '',
        summary: it.fields?.summary || '',
        status: it.fields?.status?.name || '',
        issueType: it.fields?.issuetype?.name || '',
        priority: it.fields?.priority?.name || null,
        assignee: it.fields?.assignee?.displayName || it.fields?.assignee?.name || null,
        updated: it.fields?.updated || null,
      })),
    };
  },

  async get_jira_issue(args = {}) {
    const issueKey = String(args.issueKey || '').trim();
    if (!issueKey) throw new Error('issueKey 不能为空');
    const cfg = getAtlassianConfig();
    const data = await atlassianRequest(
      'jira',
      'GET',
      `/rest/api/${cfg.jiraVersion}/issue/${encodeURIComponent(issueKey)}`,
    );
    const fields = data?.fields || {};
    const comments = Array.isArray(fields?.comment?.comments)
      ? fields.comment.comments.slice(-10).map((c) => ({
          id: c.id || null,
          author: c.author?.displayName || c.author?.name || null,
          created: c.created || null,
          body: adfToText(c.body),
        }))
      : [];
    return {
      id: data.id || null,
      key: data.key || issueKey,
      summary: fields.summary || '',
      status: fields.status?.name || '',
      issueType: fields.issuetype?.name || '',
      priority: fields.priority?.name || null,
      assignee: fields.assignee?.displayName || fields.assignee?.name || null,
      description: adfToText(fields.description),
      comments,
    };
  },

  async create_jira_issue(args = {}) {
    const projectKey = String(args.projectKey || '').trim();
    const summary = String(args.summary || '').trim();
    if (!projectKey || !summary) throw new Error('projectKey 与 summary 均为必填');
    const cfg = getAtlassianConfig();
    const fields = {
      project: { key: projectKey },
      summary,
      issuetype: { name: String(args.issueType || 'Task').trim() || 'Task' },
    };
    if (args.description) {
      fields.description = cfg.jiraVersion === '2' ? String(args.description) : textToAdf(args.description);
    }
    if (Array.isArray(args.labels) && args.labels.length > 0) {
      fields.labels = args.labels.map((l) => String(l).trim()).filter(Boolean);
    }
    const res = await atlassianRequest('jira', 'POST', `/rest/api/${cfg.jiraVersion}/issue`, {
      body: { fields },
    });
    return {
      ok: true,
      id: res.id || null,
      key: res.key || null,
    };
  },

  async add_jira_comment(args = {}) {
    const issueKey = String(args.issueKey || '').trim();
    const comment = String(args.comment || '').trim();
    if (!issueKey || !comment) throw new Error('issueKey 与 comment 均为必填');
    const cfg = getAtlassianConfig();
    const body = cfg.jiraVersion === '2' ? { body: comment } : { body: textToAdf(comment) };
    const res = await atlassianRequest(
      'jira',
      'POST',
      `/rest/api/${cfg.jiraVersion}/issue/${encodeURIComponent(issueKey)}/comment`,
      { body },
    );
    return {
      ok: true,
      issueKey,
      commentId: res.id || null,
    };
  },

  async transition_jira_issue(args = {}) {
    const issueKey = String(args.issueKey || '').trim();
    const target = String(args.transitionNameOrId || '').trim();
    if (!issueKey || !target) throw new Error('issueKey 与 transitionNameOrId 均为必填');
    const cfg = getAtlassianConfig();
    const trRes = await atlassianRequest(
      'jira',
      'GET',
      `/rest/api/${cfg.jiraVersion}/issue/${encodeURIComponent(issueKey)}/transitions`,
    );
    const transitions = Array.isArray(trRes?.transitions) ? trRes.transitions : [];
    const matched = transitions.find(
      (t) =>
        String(t.id) === target ||
        String(t.name || '').toLowerCase() === target.toLowerCase() ||
        String(t.to?.name || '').toLowerCase() === target.toLowerCase(),
    );
    if (!matched) {
      const avail = transitions.map((t) => `${t.name}(id=${t.id})`).join(' / ') || '无可用状态';
      throw new Error(`未找到匹配的状态流转 "${target}"，当前可选：${avail}`);
    }
    await atlassianRequest(
      'jira',
      'POST',
      `/rest/api/${cfg.jiraVersion}/issue/${encodeURIComponent(issueKey)}/transitions`,
      {
        body: { transition: { id: matched.id } },
      },
    );
    return {
      ok: true,
      issueKey,
      transitionId: matched.id,
      transitionName: matched.name || target,
      toStatus: matched.to?.name || matched.name || null,
    };
  },

  async search_confluence_pages(args = {}) {
    const cql = String(args.cql || '').trim();
    if (!cql) throw new Error('cql 不能为空');
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 50);
    const data = await atlassianRequest('confluence', 'GET', '/wiki/rest/api/content/search', {
      query: { cql, limit },
    });
    const results = Array.isArray(data?.results) ? data.results : [];
    return {
      cql,
      count: results.length,
      pages: results.map((p) => ({
        id: p.id || null,
        title: p.title || '',
        type: p.type || 'page',
        spaceKey: p.space?.key || null,
        url: p._links?.webui || null,
      })),
    };
  },

  async get_confluence_page(args = {}) {
    const pageId = String(args.pageId || '').trim();
    if (!pageId) throw new Error('pageId 不能为空');
    const data = await atlassianRequest(
      'confluence',
      'GET',
      `/wiki/rest/api/content/${encodeURIComponent(pageId)}`,
      {
        query: { expand: 'body.storage,version,space' },
      },
    );
    return {
      id: data.id || pageId,
      title: data.title || '',
      spaceKey: data.space?.key || null,
      version: data.version?.number ?? null,
      markdown: storageHtmlToMarkdown(data?.body?.storage?.value || ''),
    };
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      return buildAtlassianPanelResult(state);
    },

    async action(handler, _payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        return buildAtlassianPanelResult(prevState);
      }

      const checkedAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
      try {
        const cfg = getAtlassianConfig();
        const me = await atlassianRequest('jira', 'GET', `/rest/api/${cfg.jiraVersion}/myself`);
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            checkedAt,
            displayName: me.displayName || me.name || '',
            emailAddress: me.emailAddress || null,
          },
        };
        const rendered = buildAtlassianPanelResult(nextState);
        return {
          ...rendered,
          toast: `Atlassian 连通成功，当前用户：${nextState.lastProbe.displayName || '已认证'}`,
        };
      } catch (err) {
        const safeErr = sanitizeAtlassianMessage(err?.message || err);
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: false,
            checkedAt,
            error: safeErr,
          },
        };
        const rendered = buildAtlassianPanelResult(nextState);
        return {
          ...rendered,
          toast: `Atlassian 诊断未通过：${safeErr}`,
        };
      }
    },
  },
};
