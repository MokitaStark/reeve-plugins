const DEFAULT_BASE_URL = 'https://api.figma.com/v1';
const FIGMA_PATH_PREFIXES = new Set(['file', 'design', 'proto', 'board']);
const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost');
}

function assertSafeHttpBaseUrl(rawUrl, label = 'FIGMA_API_BASE_URL') {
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
  if (host === '169.254.169.254' || host === 'metadata.google.internal') {
    throw new Error(`${label} 禁止指向云厂商元数据地址`);
  }
  if (u.protocol === 'https:') {
    return u.toString().replace(/\/+$/, '');
  }
  if (u.protocol === 'http:' && isLoopbackHost(host)) {
    return u.toString().replace(/\/+$/, '');
  }
  throw new Error(`${label} 仅支持 HTTPS（仅本机回环地址允许 HTTP）`);
}

function buildSafeHttpUrl(baseUrl, apiPath, label = 'FIGMA_API_BASE_URL') {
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
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function resolveFigmaToken() {
  return String(
    process.env.FIGMA_TOKEN ||
      process.env.FIGMA_ACCESS_TOKEN ||
      process.env.FIGMA_PERSONAL_ACCESS_TOKEN ||
      '',
  ).trim();
}

/** 脱敏 Figma 错误信息中的潜在凭据片段，严禁泄露环境变量明文。 */
function sanitizeFigmaMessage(raw) {
  let msg = String(raw || '');
  const secrets = [
    process.env.FIGMA_TOKEN,
    process.env.FIGMA_ACCESS_TOKEN,
    process.env.FIGMA_PERSONAL_ACCESS_TOKEN,
  ]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/\bX-Figma-Token\s*[:=]\s*[^\s"',;)]+/gi, 'X-Figma-Token: ***')
    .replace(/\bfigd_[A-Za-z0-9_-]+/g, 'figd_***')
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***');
}

function inspectFigmaEnvStatus() {
  const hasFigmaToken = Boolean(String(process.env.FIGMA_TOKEN || '').trim());
  const hasAccessToken = Boolean(String(process.env.FIGMA_ACCESS_TOKEN || '').trim());
  const hasPAT = Boolean(String(process.env.FIGMA_PERSONAL_ACCESS_TOKEN || '').trim());
  const ready = hasFigmaToken || hasAccessToken || hasPAT;
  const sourceLabel = hasFigmaToken
    ? 'FIGMA_TOKEN'
    : hasAccessToken
      ? 'FIGMA_ACCESS_TOKEN'
      : hasPAT
        ? 'FIGMA_PERSONAL_ACCESS_TOKEN'
        : '未配置';
  const hasCustomBase = Boolean(String(process.env.FIGMA_API_BASE_URL || '').trim());
  return { ready, sourceLabel, hasCustomBase };
}

function normalizeNodeId(raw) {
  return String(raw || '')
    .trim()
    .replace(/-/g, ':');
}

/**
 * 解析 Figma 设计稿链接或文件 Key。
 * 支持 figma.com/(file|design|proto|board)/<key>?node-id=12-34。
 */
export function parseFigmaUrl(raw) {
  const input = String(raw || '').trim();
  if (!input) {
    throw new Error('Figma 文件 Key 或链接不能为空');
  }

  if (/^https?:\/\//i.test(input)) {
    let parsed;
    try {
      parsed = new URL(input);
    } catch {
      throw new Error('Figma 链接格式无效');
    }
    const host = parsed.hostname.toLowerCase();
    if (host !== 'figma.com' && !host.endsWith('.figma.com')) {
      throw new Error('仅支持官方 Figma 设计稿链接（figma.com）');
    }
    const segs = parsed.pathname.split('/').filter(Boolean);
    if (segs.length < 2 || !FIGMA_PATH_PREFIXES.has(segs[0].toLowerCase())) {
      throw new Error('无法从该 Figma 链接中解析 fileKey');
    }
    const fileKey = decodeURIComponent(segs[1]);
    const rawNodeId = parsed.searchParams.get('node-id') || parsed.searchParams.get('node_id') || '';
    const nodeId = rawNodeId ? normalizeNodeId(decodeURIComponent(rawNodeId)) : null;
    return {
      fileKey,
      fileType: segs[0].toLowerCase(),
      nodeId,
    };
  }

  if (!/^[A-Za-z0-9_-]{6,80}$/.test(input)) {
    throw new Error('Figma fileKey 格式无效');
  }
  return {
    fileKey: input,
    fileType: 'design',
    nodeId: null,
  };
}

function rgbaToHex(color, opacity = 1) {
  if (!color || typeof color !== 'object') return null;
  const r = Math.round(Math.min(Math.max(Number(color.r ?? 0), 0), 1) * 255);
  const g = Math.round(Math.min(Math.max(Number(color.g ?? 0), 0), 1) * 255);
  const b = Math.round(Math.min(Math.max(Number(color.b ?? 0), 0), 1) * 255);
  const a = Math.min(Math.max(Number(color.a ?? 1) * Number(opacity ?? 1), 0), 1);
  const hex = `#${[r, g, b].map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
  if (a < 0.999) {
    return `${hex} (${Math.round(a * 100)}%)`;
  }
  return hex;
}

function collectPaintColors(paints) {
  if (!Array.isArray(paints)) return [];
  const out = [];
  for (const paint of paints) {
    if (!paint || paint.visible === false) continue;
    if (paint.type === 'SOLID' && paint.color) {
      const hex = rgbaToHex(paint.color, paint.opacity ?? 1);
      if (hex) out.push(hex);
    } else if (paint.type && Array.isArray(paint.gradientStops)) {
      const stops = paint.gradientStops
        .slice(0, 3)
        .map((s) => rgbaToHex(s.color))
        .filter(Boolean);
      if (stops.length > 0) {
        out.push(`${paint.type}(${stops.join(' -> ')})`);
      }
    }
  }
  return out;
}

/**
 * 递归提取 Figma 节点布局、配色、排版字体、圆角与间距等 Design Tokens。
 */
export function extractDesignSummary(node, options = {}, depth = 0) {
  if (!node || typeof node !== 'object') return null;
  const maxDepth = Math.min(Math.max(Number(options.maxDepth) || 3, 1), 6);
  if (depth > maxDepth) return null;
  const counter = options._counter || { visited: 0 };
  if (counter.visited >= 1000) return null;
  counter.visited += 1;
  const tokenSets = options._tokenSets || {
    colors: new Set(),
    fonts: new Set(),
    radii: new Set(),
    spacings: new Set(),
  };

  const fills = collectPaintColors(node.fills);
  const strokes = collectPaintColors(node.strokes);
  for (const c of [...fills, ...strokes]) {
    tokenSets.colors.add(c);
  }
  if (node.backgroundColor) {
    const bgHex = rgbaToHex(node.backgroundColor);
    if (bgHex) tokenSets.colors.add(bgHex);
  }

  let typography = null;
  if (node.style && (node.style.fontFamily || node.style.fontSize)) {
    typography = {
      fontFamily: node.style.fontFamily || null,
      fontSize: node.style.fontSize || null,
      fontWeight: node.style.fontWeight || null,
      lineHeightPx: node.style.lineHeightPx ? Math.round(node.style.lineHeightPx * 10) / 10 : null,
      letterSpacing: node.style.letterSpacing || null,
    };
    const fontLabel = `${typography.fontFamily || 'sans'} ${typography.fontSize || '?'}px/${typography.fontWeight || 400}`;
    tokenSets.fonts.add(fontLabel);
  }

  if (typeof node.cornerRadius === 'number' && node.cornerRadius > 0) {
    tokenSets.radii.add(`${node.cornerRadius}px`);
  }

  let layout = null;
  if (node.layoutMode && node.layoutMode !== 'NONE') {
    layout = {
      mode: node.layoutMode,
      itemSpacing: node.itemSpacing ?? 0,
      paddingTop: node.paddingTop ?? 0,
      paddingRight: node.paddingRight ?? 0,
      paddingBottom: node.paddingBottom ?? 0,
      paddingLeft: node.paddingLeft ?? 0,
      primaryAxisAlign: node.primaryAxisAlignItems || null,
      counterAxisAlign: node.counterAxisAlignItems || null,
    };
    if (typeof layout.itemSpacing === 'number') {
      tokenSets.spacings.add(`${layout.itemSpacing}px`);
    }
    for (const p of [layout.paddingTop, layout.paddingRight, layout.paddingBottom, layout.paddingLeft]) {
      if (typeof p === 'number' && p > 0) {
        tokenSets.spacings.add(`${p}px`);
      }
    }
  }

  const bbox = node.absoluteBoundingBox
    ? {
        width: Math.round(node.absoluteBoundingBox.width),
        height: Math.round(node.absoluteBoundingBox.height),
      }
    : null;

  const summary = {
    id: node.id || null,
    name: node.name || '',
    type: node.type || 'UNKNOWN',
  };
  if (bbox) summary.size = bbox;
  if (node.characters) summary.text = String(node.characters).slice(0, 300);
  if (fills.length > 0) summary.fills = fills;
  if (strokes.length > 0) summary.strokes = strokes;
  if (typeof node.cornerRadius === 'number' && node.cornerRadius > 0) summary.cornerRadius = node.cornerRadius;
  if (typography) summary.typography = typography;
  if (layout) summary.layout = layout;

  if (Array.isArray(node.children) && node.children.length > 0 && depth < maxDepth && counter.visited < 1000) {
    summary.children = node.children
      .filter((ch) => ch && ch.visible !== false)
      .slice(0, 40)
      .map((ch) => extractDesignSummary(ch, { ...options, _tokenSets: tokenSets, _counter: counter }, depth + 1))
      .filter(Boolean);
    if (node.children.length > 40) {
      summary.truncatedChildrenCount = node.children.length - 40;
    }
  }

  if (depth === 0) {
    return {
      node: summary,
      tokens: {
        colors: [...tokenSets.colors].slice(0, 30),
        fonts: [...tokenSets.fonts].slice(0, 20),
        radii: [...tokenSets.radii].slice(0, 15),
        spacings: [...tokenSets.spacings].slice(0, 20),
      },
    };
  }
  return summary;
}

async function figmaRequest(method, apiPath, options = {}) {
  const token = resolveFigmaToken();
  if (!token) {
    throw new Error('缺少 Figma 访问令牌，请配置环境变量 FIGMA_TOKEN（或 FIGMA_ACCESS_TOKEN）');
  }
  const base = assertSafeHttpBaseUrl(process.env.FIGMA_API_BASE_URL || DEFAULT_BASE_URL, 'FIGMA_API_BASE_URL');
  const url = buildSafeHttpUrl(base, apiPath, 'FIGMA_API_BASE_URL');
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }
  }

  const headers = {
    'X-Figma-Token': token,
    Accept: 'application/json',
    'User-Agent': 'Reeve-Figma-Plugin/1.1',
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
    throw new Error(`Figma 网络请求失败：${sanitizeFigmaMessage(err?.message || err)}`);
  }

  const parsed = await readBoundedJson(res);
  if (!res.ok) {
    const rawMsg = parsed?.err || parsed?.message || res.statusText || '请求失败';
    throw new Error(`Figma API 错误 (${res.status})：${sanitizeFigmaMessage(rawMsg)}`);
  }
  return parsed || {};
}

function buildFigmaPanelResult(state = {}) {
  const envStatus = inspectFigmaEnvStatus();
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
      title: envStatus.ready ? '尚未验证 Figma 账号连通性' : '未检测到 Figma 访问令牌',
      subtitle: envStatus.ready
        ? '点击上方「立即诊断 Figma 连通性」校验 Token 是否有效。'
        : '请在运行环境中设置 FIGMA_TOKEN（Personal Access Token）后再试。',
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
      title: lastProbe.handle || '已认证 Figma 用户',
      subtitle: lastProbe.email || 'Figma Personal Access Token 有效',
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
            { type: 'text', text: 'Design Tokens · 节点树 · 切图导出', size: 'xs', tone: 'muted', grow: 1 },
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
              meta: envStatus.ready ? `来源：${envStatus.sourceLabel}` : '需设 FIGMA_TOKEN',
              tone: envStatus.ready ? 'success' : 'warning',
            },
            {
              type: 'stat',
              grow: 1,
              label: '当前账号状态',
              value: lastProbe?.ok ? (lastProbe.handle || '已验证') : '—',
              meta: envStatus.hasCustomBase ? '自定义 API 端点' : '官方 REST v1',
              tone: lastProbe ? (lastProbe.ok ? 'accent' : 'danger') : 'neutral',
            },
          ],
        },
        {
          type: 'button',
          label: '立即诊断 Figma 连通性',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        {
          type: 'card',
          title: '最近诊断快照',
          subtitle: lastProbe?.checkedAt ? `检查时间：${lastProbe.checkedAt}` : '点击上方按钮发起只读账号验证',
          gap: 6,
          children: probeChildren,
        },
        {
          type: 'card',
          title: '快捷设计还原指令',
          subtitle: '一键填入对话输入框',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '解析 Figma 节点并提取 Design Tokens',
              variant: 'default',
              action: {
                type: 'insert_text',
                text: '请调用 Figma 插件的 get_node_design 解析这个设计稿链接的布局间距、配色、字体等 Design Tokens：',
              },
            },
            {
              type: 'button',
              label: '导出组件 SVG/PNG 切图资源',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 Figma 插件的 export_node_images 将目标设计节点导出为 SVG/PNG 切图链接：',
              },
            },
            {
              type: 'button',
              label: '查看设计稿评论与评审意见',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 Figma 插件的 list_comments 读取当前设计稿的标注评论，整理需要调整的 UI 细节：',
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
  async get_me() {
    const data = await figmaRequest('GET', '/me');
    return {
      id: data.id || null,
      handle: data.handle || '',
      email: data.email || null,
    };
  },

  async get_file_summary(args = {}) {
    const ref = parseFigmaUrl(args.fileKeyOrUrl);
    const depth = Math.min(Math.max(Number(args.depth) || 2, 1), 5);
    const data = await figmaRequest('GET', `/files/${encodeURIComponent(ref.fileKey)}`, {
      query: { depth },
    });
    const pages = Array.isArray(data?.document?.children)
      ? data.document.children.map((page) => ({
          id: page.id,
          name: page.name || '未命名画布',
          type: page.type,
          frames: Array.isArray(page.children)
            ? page.children.slice(0, 30).map((f) => ({
                id: f.id,
                name: f.name || '',
                type: f.type,
              }))
            : [],
        }))
      : [];
    return {
      fileKey: ref.fileKey,
      name: data.name || '未命名设计稿',
      lastModified: data.lastModified || null,
      version: data.version || null,
      nodeIdHint: ref.nodeId,
      pagesCount: pages.length,
      pages,
    };
  },

  async get_node_design(args = {}) {
    const ref = parseFigmaUrl(args.fileKeyOrUrl);
    const rawIds = Array.isArray(args.nodeIds) && args.nodeIds.length > 0
      ? args.nodeIds.map(normalizeNodeId).filter(Boolean)
      : ref.nodeId
        ? [ref.nodeId]
        : [];
    if (rawIds.length === 0) {
      throw new Error('请传入 nodeIds，或提供包含 ?node-id= 参数的 Figma 设计稿链接');
    }
    const maxDepth = Math.min(Math.max(Number(args.depth) || 3, 1), 5);
    const data = await figmaRequest('GET', `/files/${encodeURIComponent(ref.fileKey)}/nodes`, {
      query: {
        ids: rawIds.join(','),
        depth: maxDepth,
      },
    });
    const nodesMap = data?.nodes || {};
    const nodes = [];
    for (const id of rawIds) {
      const entry = nodesMap[id] || nodesMap[id.replace(/:/g, '-')];
      if (entry?.document) {
        nodes.push(extractDesignSummary(entry.document, { maxDepth }));
      }
    }
    return {
      fileKey: ref.fileKey,
      fileName: data.name || '',
      requestedIds: rawIds,
      count: nodes.length,
      nodes,
    };
  },

  async export_node_images(args = {}) {
    const ref = parseFigmaUrl(args.fileKeyOrUrl);
    const rawIds = Array.isArray(args.nodeIds) && args.nodeIds.length > 0
      ? args.nodeIds.map(normalizeNodeId).filter(Boolean)
      : ref.nodeId
        ? [ref.nodeId]
        : [];
    if (rawIds.length === 0) {
      throw new Error('请传入要导出的 nodeIds，或提供包含 ?node-id= 的 Figma 链接');
    }
    const format = String(args.format || 'png').trim().toLowerCase() || 'png';
    const scale = Math.min(Math.max(Number(args.scale) || 2, 0.5), 4);
    const data = await figmaRequest('GET', `/images/${encodeURIComponent(ref.fileKey)}`, {
      query: {
        ids: rawIds.join(','),
        format,
        scale: format === 'svg' || format === 'pdf' ? undefined : scale,
      },
    });
    return {
      fileKey: ref.fileKey,
      format,
      images: data.images || {},
      err: data.err || null,
    };
  },

  async list_comments(args = {}) {
    const ref = parseFigmaUrl(args.fileKeyOrUrl);
    const data = await figmaRequest('GET', `/files/${encodeURIComponent(ref.fileKey)}/comments`);
    const comments = Array.isArray(data?.comments) ? data.comments : [];
    return {
      fileKey: ref.fileKey,
      count: comments.length,
      comments: comments.map((c) => ({
        id: c.id,
        message: c.message || '',
        author: c.user?.handle || null,
        createdAt: c.created_at || null,
        resolvedAt: c.resolved_at || null,
        parentId: c.parent_id || null,
        nodeId: c.client_meta?.node_id || null,
      })),
    };
  },

  async post_comment(args = {}) {
    const ref = parseFigmaUrl(args.fileKeyOrUrl);
    const message = String(args.message || '').trim();
    if (!message) {
      throw new Error('message 不能为空');
    }
    const body = { message };
    if (args.commentId) {
      body.comment_id = String(args.commentId).trim();
    }
    if (args.nodeId) {
      body.client_meta = {
        node_id: normalizeNodeId(args.nodeId),
        node_offset: { x: 0, y: 0 },
      };
    }
    const res = await figmaRequest('POST', `/files/${encodeURIComponent(ref.fileKey)}/comments`, {
      body,
    });
    return {
      ok: true,
      fileKey: ref.fileKey,
      id: res.id || null,
      message: res.message || message,
    };
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      return buildFigmaPanelResult(state);
    },

    async action(handler, _payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        return buildFigmaPanelResult(prevState);
      }

      const checkedAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
      try {
        const me = await tools.get_me();
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            checkedAt,
            handle: me.handle,
            email: me.email,
          },
        };
        const rendered = buildFigmaPanelResult(nextState);
        return {
          ...rendered,
          toast: `Figma 连通成功，当前账号：${me.handle || '已认证'}`,
        };
      } catch (err) {
        const safeErr = sanitizeFigmaMessage(err?.message || err);
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: false,
            checkedAt,
            error: safeErr,
          },
        };
        const rendered = buildFigmaPanelResult(nextState);
        return {
          ...rendered,
          toast: `Figma 诊断未通过：${safeErr}`,
        };
      }
    },
  },
};
