const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_HUB_BASE_URL = 'https://huggingface.co';
const DEFAULT_ENDPOINTS_BASE_URL = 'https://api.endpoints.huggingface.cloud';
const SENSITIVE_KEY_RE =
  /^(?:authorization|x-api-key|api[_-]?key|secret[_-]?key|secret|password|passwd|pwd|token|hf[_-]?token|access[_-]?token|refresh[_-]?token|cookie|set-cookie|private[_-]?key|client[_-]?secret)$/i;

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

function assertSafeHttpBaseUrl(rawUrl, label = 'HF_BASE_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'HF_BASE_URL') {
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
  if (res.status === 204) return null;
  const text = await readBoundedText(res, maxBytes);
  if (!text || !text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    if (res.ok) {
      throw new Error(`Hugging Face 上游接口返回了非 JSON 响应 (HTTP ${res.status})`);
    }
    return null;
  }
}

function getHfConfig({ validateHubUrl = true, validateEndpointsUrl = false } = {}) {
  const token = String(process.env.HF_TOKEN || process.env.HUGGINGFACE_HUB_TOKEN || '').trim();
  const namespace = String(process.env.HF_NAMESPACE || '').trim();
  const rawHub = String(process.env.HF_BASE_URL || DEFAULT_HUB_BASE_URL).trim() || DEFAULT_HUB_BASE_URL;
  const rawEndpoints =
    String(process.env.HF_ENDPOINTS_BASE_URL || DEFAULT_ENDPOINTS_BASE_URL).trim() || DEFAULT_ENDPOINTS_BASE_URL;

  let baseUrl = rawHub;
  let baseUrlError = '';
  if (validateHubUrl) {
    baseUrl = assertSafeHttpBaseUrl(rawHub, 'HF_BASE_URL');
  } else {
    try {
      baseUrl = assertSafeHttpBaseUrl(rawHub, 'HF_BASE_URL');
    } catch (err) {
      baseUrl = '';
      baseUrlError = err?.message || 'HF_BASE_URL 格式无效';
    }
  }

  let endpointsBaseUrl = rawEndpoints;
  let endpointsUrlError = '';
  if (validateEndpointsUrl) {
    endpointsBaseUrl = assertSafeHttpBaseUrl(rawEndpoints, 'HF_ENDPOINTS_BASE_URL');
  } else {
    try {
      endpointsBaseUrl = assertSafeHttpBaseUrl(rawEndpoints, 'HF_ENDPOINTS_BASE_URL');
    } catch (err) {
      endpointsBaseUrl = '';
      endpointsUrlError = err?.message || 'HF_ENDPOINTS_BASE_URL 格式无效';
    }
  }

  return {
    token,
    namespace,
    baseUrl,
    baseUrlError,
    endpointsBaseUrl,
    endpointsUrlError,
    hasToken: Boolean(token),
    hasCustomBase: Boolean(String(process.env.HF_BASE_URL || '').trim()),
  };
}

function sanitizeText(raw) {
  let msg = String(raw ?? '');
  const secrets = [process.env.HF_TOKEN, process.env.HUGGINGFACE_HUB_TOKEN]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9._\-+/=]+/gi, '$1 ***')
    .replace(/\b(?:authorization|x-api-key)\s*[:=]\s*[^\s'",;)}\]]+/gi, 'authorization=***')
    .replace(
      /\b((?:hf[_-]?token|api[_-]?key|secret[_-]?key|secret|password|passwd|token)\s*[:=]\s*["']?)[^\s'",;)}\]]+/gi,
      '$1***',
    )
    .replace(/\bhf_[A-Za-z0-9_-]{6,}\b/g, '***');
}

function sanitizeStructured(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (depth > 8) return '[嵌套过深已截断]';
  if (typeof value === 'string') return sanitizeText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeStructured(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 60)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '***';
      } else {
        out[k] = sanitizeStructured(v, depth + 1);
      }
    }
    return out;
  }
  return sanitizeText(value);
}

function encodeRepoIdPath(rawRepoId) {
  const repoId = String(rawRepoId || '').trim();
  if (!repoId) throw new Error('repoId 不能为空');
  if (/[\x00-\x1f\x7f\\?#]/.test(repoId)) {
    throw new Error('repoId 包含非法字符');
  }
  const parts = repoId.split('/');
  if (parts.length < 1 || parts.length > 2) {
    throw new Error('repoId 格式无效，仅支持 repo 或 owner/repo');
  }
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..') {
      throw new Error('repoId 禁止包含空段或目录穿越段');
    }
  }
  return parts.map((seg) => encodeURIComponent(seg)).join('/');
}

function encodeNamespaceSegment(rawNamespace) {
  const ns = String(rawNamespace || '').trim();
  if (!ns) throw new Error('缺少命名空间参数，请传入 namespace 或配置环境变量 HF_NAMESPACE');
  if (/[\x00-\x1f\x7f\\/ ?#]/.test(ns) || ns === '.' || ns === '..') {
    throw new Error('namespace 格式无效');
  }
  return encodeURIComponent(ns);
}

async function hfRequest(apiPath, options = {}) {
  const useEndpoints = Boolean(options.useEndpoints);
  const cfg = getHfConfig({
    validateHubUrl: !useEndpoints,
    validateEndpointsUrl: useEndpoints,
  });

  if (options.requireAuth && !cfg.token) {
    throw new Error('该操作需要身份凭据，请配置环境变量 HF_TOKEN（或 HUGGINGFACE_HUB_TOKEN）');
  }

  const baseUrl = useEndpoints ? cfg.endpointsBaseUrl : cfg.baseUrl;
  const label = useEndpoints ? 'HF_ENDPOINTS_BASE_URL' : 'HF_BASE_URL';
  const url = buildSafeHttpUrl(baseUrl, apiPath, label);
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }
  }

  const headers = {
    Accept: options.rawText ? 'text/plain, text/markdown;q=0.9, */*;q=0.8' : 'application/json',
    'User-Agent': 'Reeve-HuggingFace-Plugin/1.0',
  };
  if (cfg.token) {
    headers.Authorization = `Bearer ${cfg.token}`;
  }

  let res;
  try {
    res = await fetch(url.toString(), {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new Error(`Hugging Face 网络请求失败：${sanitizeText(err?.message || err)}`);
  }

  if (options.rawText) {
    if (res.status === 404 && options.allowNotFound) {
      return null;
    }
    const text = res.status === 204 ? '' : await readBoundedText(res);
    if (!res.ok) {
      throw new Error(`Hugging Face 文本请求错误 (${res.status})：${sanitizeText(text.slice(0, 200) || res.statusText)}`);
    }
    return text;
  }

  const parsed = await readBoundedJson(res);
  if (!res.ok) {
    const detail =
      (parsed && typeof parsed === 'object' && (parsed.error || parsed.message || parsed.detail)) || res.statusText;
    const msg = typeof detail === 'string' ? detail : JSON.stringify(detail);
    throw new Error(`Hugging Face API 错误 (${res.status})：${sanitizeText(msg)}`);
  }
  return parsed;
}

function formatSpaceItem(s) {
  const runtime = s?.runtime && typeof s.runtime === 'object' ? s.runtime : {};
  const hw = runtime.hardware && typeof runtime.hardware === 'object' ? runtime.hardware : {};
  return {
    id: s?.id || null,
    author: s?.author || (typeof s?.id === 'string' && s.id.includes('/') ? s.id.split('/')[0] : null),
    sdk: s?.sdk || null,
    likes: typeof s?.likes === 'number' ? s.likes : 0,
    private: Boolean(s?.private),
    lastModified: s?.lastModified || null,
    runtime: {
      stage: runtime.stage || null,
      hardware: hw.current || (typeof runtime.hardware === 'string' ? runtime.hardware : null),
      requestedHardware: hw.requested || null,
      storage: runtime.storage ?? null,
      sleepTime: runtime.gcTimeout ?? runtime.sleepTime ?? null,
      domain: runtime.domain || null,
    },
  };
}

function buildHfPanelResult(state = {}) {
  const cfg = getHfConfig({ validateHubUrl: false, validateEndpointsUrl: false });
  const lastProbe = state?.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

  let badgeText = cfg.baseUrlError ? '端点无效' : cfg.hasToken ? '已配 Token' : '公开模式';
  let badgeTone = cfg.baseUrlError ? 'danger' : cfg.hasToken ? 'accent' : 'success';
  if (lastProbe) {
    if (lastProbe.ok) {
      badgeText = lastProbe.endpointCount !== null ? `已连通 · ${lastProbe.endpointCount} 端点` : 'Hub 已连通';
      badgeTone = 'success';
    } else {
      badgeText = '检查异常';
      badgeTone = 'danger';
    }
  }

  const probeChildren = [];
  if (!lastProbe) {
    probeChildren.push({
      type: 'empty',
      title: '尚未执行 Hugging Face Hub 快速检查',
      subtitle: cfg.hasToken
        ? '已识别 HF_TOKEN，点击上方按钮可拉取热门模型并检查 Endpoints。'
        : '当前为免鉴权公开模式，点击上方按钮可直接检索 Hub 热门公开模型。',
    });
  } else if (!lastProbe.ok) {
    probeChildren.push({
      type: 'text',
      text: `检查未通过：${sanitizeText(lastProbe.error || '未知错误')}`,
      size: 'sm',
      tone: 'danger',
    });
  } else if (Array.isArray(lastProbe.models) && lastProbe.models.length > 0) {
    for (const m of lastProbe.models) {
      probeChildren.push({
        type: 'list_item',
        title: sanitizeText(m.id || '未命名模型'),
        subtitle: `${m.pipelineTag || '通用模型'} · 赞 ${m.likes ?? 0}`,
        meta: `${m.downloads ?? 0} 下载`,
        tone: 'accent',
        action: {
          type: 'insert_text',
          text: `请调用 Hugging Face 插件的 get_model_info（repoId="${m.id}", includeReadme=true）分析该模型的规格、依赖与适用场景。`,
        },
      });
    }
  } else {
    probeChildren.push({
      type: 'empty',
      title: 'Hub 连通正常，暂无返回模型条目',
      subtitle: '可在对话中按关键字检索模型、数据集或 Spaces。',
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
            { type: 'text', text: 'Models · Datasets · Spaces · Endpoints', size: 'xs', tone: 'muted', grow: 1 },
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
              grow: 1,
              label: '访问模式',
              value: cfg.hasToken ? 'Token 已就绪' : '公开免鉴权',
              meta: cfg.namespace ? `命名空间: ${sanitizeText(cfg.namespace)}` : '支持公开仓库查询',
              tone: cfg.baseUrlError ? 'danger' : cfg.hasToken ? 'success' : 'accent',
            },
            {
              type: 'stat',
              grow: 1,
              label: '快速探测',
              value: lastProbe?.ok
                ? lastProbe.endpointCount !== null
                  ? `${lastProbe.endpointCount} 端点`
                  : `${lastProbe.modelCount ?? 0} 模型`
                : '—',
              meta: lastProbe?.ok ? 'Hub 接口响应正常' : '点击下方检查',
              tone: lastProbe ? (lastProbe.ok ? 'accent' : 'danger') : 'neutral',
            },
          ],
        },
        {
          type: 'button',
          label: '快速检查 Hub 连通性与热门模型',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        {
          type: 'card',
          title: '热门模型快照',
          subtitle: lastProbe?.checkedAt ? `检查时间：${lastProbe.checkedAt}` : '点击条目可一键查看 Model Card 详情',
          gap: 6,
          children: probeChildren,
        },
        {
          type: 'card',
          title: '快捷探索指令',
          subtitle: '一键填入对话输入框',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '检索文本生成热门开源模型',
              variant: 'default',
              action: {
                type: 'insert_text',
                text: '请调用 Hugging Face 插件的 search_models（filter="text-generation", sort="downloads", limit=10）列出热门开源大模型并总结特点。',
              },
            },
            {
              type: 'button',
              label: '查询 Spaces 运行态与评测数据集',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 Hugging Face 插件的 search_datasets 与 list_spaces 排查目标任务常用的公开数据集与热门 Spaces。',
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
  async search_models(args = {}) {
    const cfg = getHfConfig({ validateHubUrl: true });
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
    const data = await hfRequest('/api/models', {
      query: {
        search: args.search ? String(args.search).trim() : undefined,
        author: args.author ? String(args.author).trim() : undefined,
        filter: args.filter ? String(args.filter).trim() : undefined,
        sort: args.sort ? String(args.sort).trim() : undefined,
        limit,
      },
    });
    const list = Array.isArray(data) ? data : [];
    return {
      authenticated: cfg.hasToken,
      emptyResponse: data === null,
      count: list.length,
      models: list.map((m) => ({
        id: m.id || m.modelId || null,
        author: m.author || (typeof m.id === 'string' && m.id.includes('/') ? m.id.split('/')[0] : null),
        downloads: typeof m.downloads === 'number' ? m.downloads : 0,
        likes: typeof m.likes === 'number' ? m.likes : 0,
        pipelineTag: m.pipeline_tag || null,
        libraryName: m.library_name || null,
        tags: Array.isArray(m.tags) ? m.tags.slice(0, 15).map((t) => sanitizeText(t)) : [],
        private: Boolean(m.private),
        gated: m.gated ?? false,
        lastModified: m.lastModified || null,
      })),
    };
  },

  async get_model_info(args = {}) {
    const repoPath = encodeRepoIdPath(args.repoId);
    const includeReadme = Boolean(args.includeReadme);
    const maxReadmeChars = Math.min(Math.max(Number(args.maxReadmeChars) || 3000, 200), 16_000);
    const data = await hfRequest(`/api/models/${repoPath}`);
    if (!data || typeof data !== 'object') {
      return { id: String(args.repoId).trim(), found: false };
    }

    let readme = null;
    let readmeFound = false;
    let readmeTruncated = false;
    if (includeReadme) {
      const rawReadme = await hfRequest(`/${repoPath}/raw/main/README.md`, {
        rawText: true,
        allowNotFound: true,
      });
      if (typeof rawReadme === 'string' && rawReadme.length > 0) {
        const cleaned = sanitizeText(rawReadme);
        readmeFound = true;
        if (cleaned.length > maxReadmeChars) {
          readme = `${cleaned.slice(0, maxReadmeChars)}…(已截断，原长 ${cleaned.length} 字符)`;
          readmeTruncated = true;
        } else {
          readme = cleaned;
        }
      }
    }

    const result = {
      found: true,
      id: data.id || data.modelId || String(args.repoId).trim(),
      author: data.author || (typeof data.id === 'string' && data.id.includes('/') ? data.id.split('/')[0] : null),
      sha: data.sha || null,
      pipelineTag: data.pipeline_tag || null,
      libraryName: data.library_name || null,
      downloads: typeof data.downloads === 'number' ? data.downloads : 0,
      likes: typeof data.likes === 'number' ? data.likes : 0,
      private: Boolean(data.private),
      gated: data.gated ?? false,
      disabled: Boolean(data.disabled),
      tags: Array.isArray(data.tags) ? data.tags.slice(0, 25).map((t) => sanitizeText(t)) : [],
      cardData: data.cardData ? sanitizeStructured(data.cardData) : null,
      siblingsCount: Array.isArray(data.siblings) ? data.siblings.length : null,
      lastModified: data.lastModified || null,
    };

    if (includeReadme) {
      result.readmeFound = readmeFound;
      result.readmeTruncated = readmeTruncated;
      result.readme = readme;
    }

    return result;
  },

  async search_datasets(args = {}) {
    const cfg = getHfConfig({ validateHubUrl: true });
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
    const data = await hfRequest('/api/datasets', {
      query: {
        search: args.search ? String(args.search).trim() : undefined,
        author: args.author ? String(args.author).trim() : undefined,
        sort: args.sort ? String(args.sort).trim() : undefined,
        limit,
      },
    });
    const list = Array.isArray(data) ? data : [];
    return {
      authenticated: cfg.hasToken,
      emptyResponse: data === null,
      count: list.length,
      datasets: list.map((d) => ({
        id: d.id || null,
        author: d.author || (typeof d.id === 'string' && d.id.includes('/') ? d.id.split('/')[0] : null),
        downloads: typeof d.downloads === 'number' ? d.downloads : 0,
        likes: typeof d.likes === 'number' ? d.likes : 0,
        tags: Array.isArray(d.tags) ? d.tags.slice(0, 15).map((t) => sanitizeText(t)) : [],
        private: Boolean(d.private),
        gated: d.gated ?? false,
        lastModified: d.lastModified || null,
      })),
    };
  },

  async list_spaces(args = {}) {
    const repoId = String(args.repoId || '').trim();
    if (repoId) {
      const repoPath = encodeRepoIdPath(repoId);
      const data = await hfRequest(`/api/spaces/${repoPath}`);
      if (!data || typeof data !== 'object') {
        return { mode: 'detail', count: 0, space: null, spaces: [] };
      }
      const formatted = formatSpaceItem(data);
      return {
        mode: 'detail',
        count: 1,
        space: formatted,
        spaces: [formatted],
      };
    }

    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
    const data = await hfRequest('/api/spaces', {
      query: {
        search: args.search ? String(args.search).trim() : undefined,
        author: args.author ? String(args.author).trim() : undefined,
        sort: args.sort ? String(args.sort).trim() : undefined,
        limit,
      },
    });
    const list = Array.isArray(data) ? data : [];
    return {
      mode: 'list',
      count: list.length,
      spaces: list.map(formatSpaceItem),
    };
  },

  async list_inference_endpoints(args = {}) {
    const cfg = getHfConfig({ validateHubUrl: false, validateEndpointsUrl: true });
    if (!cfg.token) {
      throw new Error('查询 Inference Endpoints 需要配置环境变量 HF_TOKEN（或 HUGGINGFACE_HUB_TOKEN）');
    }
    const rawNamespace = String(args.namespace || cfg.namespace || '').trim();
    const encodedNs = encodeNamespaceSegment(rawNamespace);
    const data = await hfRequest(`/v2/endpoint/${encodedNs}`, {
      useEndpoints: true,
      requireAuth: true,
    });
    const items = Array.isArray(data?.items) ? data.items : Array.isArray(data) ? data : [];
    return {
      namespace: rawNamespace,
      emptyResponse: data === null,
      count: items.length,
      endpoints: items.map((ep) => ({
        name: sanitizeText(ep.name || ''),
        type: ep.type || null,
        statusState: ep.status?.state || null,
        url: ep.status?.url || null,
        modelRepository: ep.model?.repository || null,
        modelFramework: ep.model?.framework || null,
        modelTask: ep.model?.task || null,
        computeVendor: ep.provider?.vendor || null,
        computeRegion: ep.provider?.region || null,
        computeInstanceType: ep.compute?.instanceType || null,
        computeInstanceSize: ep.compute?.instanceSize || null,
        minReplica: ep.compute?.scaling?.minReplica ?? null,
        maxReplica: ep.compute?.scaling?.maxReplica ?? null,
        updatedAt: ep.status?.updatedAt || ep.updatedAt || null,
      })),
    };
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      return buildHfPanelResult(state);
    },

    async action(handler, _payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        return buildHfPanelResult(prevState);
      }

      const checkedAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
      try {
        const cfg = getHfConfig({ validateHubUrl: true, validateEndpointsUrl: false });
        const modelRes = await tools.search_models({ sort: 'downloads', limit: 5 });
        const models = Array.isArray(modelRes?.models) ? modelRes.models.slice(0, 5) : [];

        let endpointCount = null;
        if (cfg.hasToken && cfg.namespace) {
          const epRes = await tools.list_inference_endpoints({ namespace: cfg.namespace }).catch(() => null);
          if (epRes && typeof epRes.count === 'number') {
            endpointCount = epRes.count;
          }
        }

        const nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            checkedAt,
            modelCount: models.length,
            endpointCount,
            models,
          },
        };
        const rendered = buildHfPanelResult(nextState);
        return {
          ...rendered,
          toast:
            endpointCount !== null
              ? `Hugging Face 连通正常（${models.length} 个热门模型，${endpointCount} 个推理端点）`
              : `Hugging Face Hub 连通正常，已拉取 ${models.length} 个热门模型`,
        };
      } catch (err) {
        const safeErr = sanitizeText(err?.message || err);
        const nextState = {
          ...prevState,
          lastProbe: { ok: false, checkedAt, error: safeErr },
        };
        const rendered = buildHfPanelResult(nextState);
        return {
          ...rendered,
          toast: `Hugging Face 检查未通过：${safeErr}`,
        };
      }
    },
  },
};
