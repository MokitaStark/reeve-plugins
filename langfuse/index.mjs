const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_BASE_URL = 'https://cloud.langfuse.com';
const SENSITIVE_KEY_RE =
  /^(?:authorization|x-api-key|api[_-]?key|public[_-]?key|secret[_-]?key|secret|password|passwd|pwd|token|access[_-]?token|refresh[_-]?token|cookie|set-cookie|private[_-]?key|client[_-]?secret)$/i;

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

function assertSafeHttpBaseUrl(rawUrl, label = 'LANGFUSE_BASE_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'LANGFUSE_BASE_URL') {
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
      throw new Error(`Langfuse 上游接口返回了非 JSON 响应 (HTTP ${res.status})`);
    }
    return null;
  }
}

function getLangfuseConfig({ validateUrl = true } = {}) {
  const publicKey = String(process.env.LANGFUSE_PUBLIC_KEY || '').trim();
  const secretKey = String(process.env.LANGFUSE_SECRET_KEY || '').trim();
  const rawBase = String(process.env.LANGFUSE_BASE_URL || DEFAULT_BASE_URL).trim() || DEFAULT_BASE_URL;
  const hasCustomBase = Boolean(String(process.env.LANGFUSE_BASE_URL || '').trim());
  let baseUrl = rawBase;
  let baseUrlError = '';
  if (validateUrl) {
    baseUrl = assertSafeHttpBaseUrl(rawBase, 'LANGFUSE_BASE_URL');
  } else {
    try {
      baseUrl = assertSafeHttpBaseUrl(rawBase, 'LANGFUSE_BASE_URL');
    } catch (err) {
      baseUrl = '';
      baseUrlError = err?.message || 'LANGFUSE_BASE_URL 格式无效';
    }
  }
  return {
    publicKey,
    secretKey,
    baseUrl,
    baseUrlError,
    hasCustomBase,
    hasPublicKey: Boolean(publicKey),
    hasSecretKey: Boolean(secretKey),
    ready: Boolean(publicKey && secretKey),
  };
}

function sanitizeText(raw) {
  let msg = String(raw ?? '');
  const pk = String(process.env.LANGFUSE_PUBLIC_KEY || '').trim();
  const sk = String(process.env.LANGFUSE_SECRET_KEY || '').trim();
  const secrets = [pk, sk];
  if (pk && sk) {
    secrets.push(Buffer.from(`${pk}:${sk}`, 'utf8').toString('base64'));
  }
  for (const sec of secrets) {
    if (sec && sec.length >= 4) {
      msg = msg.split(sec).join('***');
    }
  }
  return msg
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9._\-+/=]+/gi, '$1 ***')
    .replace(/\b(?:authorization|x-api-key)\s*[:=]\s*[^\s'",;)}\]]+/gi, 'authorization=***')
    .replace(
      /\b((?:api[_-]?key|secret[_-]?key|public[_-]?key|secret|password|passwd|token)\s*[:=]\s*["']?)[^\s'",;)}\]]+/gi,
      '$1***',
    )
    .replace(/\b(?:sk-lf|pk-lf)-[A-Za-z0-9_-]{4,}\b/g, '***');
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
    const entries = Object.entries(value).slice(0, 80);
    for (const [k, v] of entries) {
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

function summarizePayload(value, maxChars = 2000) {
  if (value === null || value === undefined) return null;
  const cleaned = sanitizeStructured(value);
  let serialized;
  if (typeof cleaned === 'string') {
    serialized = cleaned;
  } else {
    try {
      serialized = JSON.stringify(cleaned);
    } catch {
      serialized = sanitizeText(cleaned);
    }
  }
  if (serialized.length <= maxChars) {
    return serialized;
  }
  return `${serialized.slice(0, maxChars)}…(已截断，原长 ${serialized.length} 字符)`;
}

function toFiniteNumber(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function roundNum(val, digits = 4) {
  if (!Number.isFinite(val)) return 0;
  const factor = 10 ** digits;
  return Math.round(val * factor) / factor;
}

function computeObservationLatencyMs(obs) {
  const latencySec = toFiniteNumber(obs?.latency);
  if (latencySec !== null && latencySec >= 0) {
    return Math.round(latencySec * 1000);
  }
  if (obs?.startTime && obs?.endTime) {
    const startMs = Date.parse(obs.startTime);
    const endMs = Date.parse(obs.endTime);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      return Math.round(endMs - startMs);
    }
  }
  return null;
}

function extractObservationUsage(obs) {
  const usage = obs?.usage && typeof obs.usage === 'object' ? obs.usage : {};
  const details = obs?.usageDetails && typeof obs.usageDetails === 'object' ? obs.usageDetails : {};
  const costDetails = obs?.costDetails && typeof obs.costDetails === 'object' ? obs.costDetails : {};

  const promptTokens =
    toFiniteNumber(obs?.promptTokens) ??
    toFiniteNumber(usage.input) ??
    toFiniteNumber(usage.promptTokens) ??
    toFiniteNumber(details.input) ??
    0;
  const completionTokens =
    toFiniteNumber(obs?.completionTokens) ??
    toFiniteNumber(usage.output) ??
    toFiniteNumber(usage.completionTokens) ??
    toFiniteNumber(details.output) ??
    0;
  const rawTotal =
    toFiniteNumber(obs?.totalTokens) ??
    toFiniteNumber(usage.total) ??
    toFiniteNumber(usage.totalTokens) ??
    toFiniteNumber(details.total);
  const totalTokens = rawTotal !== null ? rawTotal : promptTokens + completionTokens;

  const totalCost =
    toFiniteNumber(obs?.calculatedTotalCost) ??
    toFiniteNumber(obs?.totalCost) ??
    toFiniteNumber(costDetails.total) ??
    toFiniteNumber(usage.totalCost) ??
    0;

  return { promptTokens, completionTokens, totalTokens, totalCost };
}

function encodePathSegment(raw, label) {
  const s = String(raw || '').trim();
  if (!s) throw new Error(`${label} 不能为空`);
  if (/[\x00-\x1f\x7f\\]/.test(s)) throw new Error(`${label} 包含非法字符`);
  return encodeURIComponent(s);
}

async function langfuseRequest(method, apiPath, options = {}) {
  const cfg = getLangfuseConfig({ validateUrl: true });
  if (!cfg.publicKey || !cfg.secretKey) {
    throw new Error('缺少 Langfuse 凭据，请配置环境变量 LANGFUSE_PUBLIC_KEY 与 LANGFUSE_SECRET_KEY');
  }

  const url = buildSafeHttpUrl(cfg.baseUrl, apiPath, 'LANGFUSE_BASE_URL');
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v === undefined || v === null || v === '') continue;
      if (Array.isArray(v)) {
        for (const item of v) {
          const text = String(item ?? '').trim();
          if (text) url.searchParams.append(k, text);
        }
      } else {
        url.searchParams.set(k, String(v));
      }
    }
  }

  const basicToken = Buffer.from(`${cfg.publicKey}:${cfg.secretKey}`, 'utf8').toString('base64');
  const headers = {
    Authorization: `Basic ${basicToken}`,
    Accept: 'application/json',
    'User-Agent': 'Reeve-Langfuse-Plugin/1.0',
  };

  let res;
  try {
    res = await fetch(url.toString(), {
      method,
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new Error(`Langfuse 网络请求失败：${sanitizeText(err?.message || err)}`);
  }

  const parsed = await readBoundedJson(res);
  if (!res.ok) {
    const detail =
      (parsed && typeof parsed === 'object' && (parsed.message || parsed.error || parsed.detail)) || res.statusText;
    const err = new Error(`Langfuse API 错误 (${res.status})：${sanitizeText(detail)}`);
    err.status = res.status;
    throw err;
  }
  return parsed;
}

function buildLangfusePanelResult(state = {}) {
  const cfg = getLangfuseConfig({ validateUrl: false });
  const lastProbe = state?.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

  let badgeText = cfg.ready ? (cfg.baseUrlError ? '端点无效' : '凭据就绪') : '待配置';
  let badgeTone = cfg.ready ? (cfg.baseUrlError ? 'danger' : 'accent') : 'warning';
  if (lastProbe) {
    if (lastProbe.ok) {
      badgeText = lastProbe.traceCount > 0 ? `已连通 · ${lastProbe.traceCount} Traces` : '已连通';
      badgeTone = 'success';
    } else {
      badgeText = '连接异常';
      badgeTone = 'danger';
    }
  }

  const endpointHost = (() => {
    if (cfg.baseUrlError) return '地址配置无效';
    try {
      return new URL(cfg.baseUrl).host;
    } catch {
      return 'cloud.langfuse.com';
    }
  })();

  const probeChildren = [];
  if (!lastProbe) {
    probeChildren.push({
      type: 'empty',
      title: cfg.ready ? '尚未执行 Langfuse 连通性检查' : '未检测到完整 Langfuse 凭据',
      subtitle: cfg.ready
        ? '点击上方「立即检查 Langfuse 连通性」验证密钥并拉取近期 Traces 概览。'
        : '请配置 LANGFUSE_PUBLIC_KEY 与 LANGFUSE_SECRET_KEY（可选 LANGFUSE_BASE_URL）。',
    });
  } else if (!lastProbe.ok) {
    probeChildren.push({
      type: 'text',
      text: `检查未通过：${sanitizeText(lastProbe.error || '未知错误')}`,
      size: 'sm',
      tone: 'danger',
    });
  } else if (Array.isArray(lastProbe.traces) && lastProbe.traces.length > 0) {
    for (const tr of lastProbe.traces) {
      const latencyLabel = tr.latency !== null && tr.latency !== undefined ? `${roundNum(tr.latency, 2)}s` : '—';
      probeChildren.push({
        type: 'list_item',
        title: sanitizeText(tr.name || tr.id || '未命名 Trace'),
        subtitle: `ID: ${tr.id}${tr.userId ? ` · 用户: ${sanitizeText(tr.userId)}` : ''}`,
        meta: latencyLabel,
        tone: 'accent',
        action: {
          type: 'insert_text',
          text: `请调用 Langfuse 插件的 get_trace（traceId="${tr.id}"）、list_observations 与 list_scores 分析该链路耗时、Token 消耗与评测得分。`,
        },
      });
    }
  } else {
    probeChildren.push({
      type: 'empty',
      title: 'Langfuse 连通正常，暂无近期 Traces',
      subtitle: '可直接在对话中查询 Prompts 或指定时间窗的历史 Traces。',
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
            { type: 'text', text: 'Traces · Observations · Prompts · Scores', size: 'xs', tone: 'muted', grow: 1 },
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
              label: '凭据与端点',
              value: cfg.ready ? '已就绪' : '待补充',
              meta: cfg.hasCustomBase ? endpointHost : 'Langfuse Cloud',
              tone: cfg.ready && !cfg.baseUrlError ? 'success' : 'warning',
            },
            {
              type: 'stat',
              grow: 1,
              label: '近期 Traces',
              value: lastProbe?.ok ? String(lastProbe.traceCount ?? 0) : '—',
              meta: lastProbe?.ok
                ? lastProbe.projectCount > 0
                  ? `${lastProbe.projectCount} 个项目`
                  : '端点响应正常'
                : '点击下方检查',
              tone: lastProbe ? (lastProbe.ok ? 'accent' : 'danger') : 'neutral',
            },
          ],
        },
        {
          type: 'button',
          label: '立即检查 Langfuse 连通性',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        {
          type: 'card',
          title: '近期 Traces 快照',
          subtitle: lastProbe?.checkedAt ? `检查时间：${lastProbe.checkedAt}` : '点击条目可一键填入链路诊断指令',
          gap: 6,
          children: probeChildren,
        },
        {
          type: 'card',
          title: '快捷诊断指令',
          subtitle: '一键填入对话输入框',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '分析近期高耗时与 Token 热点',
              variant: 'default',
              action: {
                type: 'insert_text',
                text: '请调用 Langfuse 插件的 list_traces 与 list_observations（type="GENERATION"）汇总近期调用的总耗时、Token 分布与费用热点。',
              },
            },
            {
              type: 'button',
              label: '检查线上 Prompts 与评测 Scores',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 Langfuse 插件的 list_prompts 与 list_scores 核查当前线上 Prompt 版本及各评测指标均值。',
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
  async check_connection() {
    const cfg = getLangfuseConfig({ validateUrl: true });
    let data = null;
    let endpoint = '/api/public/projects';
    try {
      data = await langfuseRequest('GET', '/api/public/projects');
    } catch (err) {
      if (err?.status === 404 || err?.status === 405) {
        endpoint = '/api/public/traces';
        data = await langfuseRequest('GET', '/api/public/traces', { query: { limit: 1 } });
      } else {
        throw err;
      }
    }

    const items = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
    return {
      connected: true,
      baseUrl: cfg.baseUrl,
      endpoint,
      emptyResponse: data === null,
      projectCount: endpoint === '/api/public/projects' ? items.length : null,
      projects:
        endpoint === '/api/public/projects'
          ? items.slice(0, 20).map((p) => ({
              id: p.id || null,
              name: sanitizeText(p.name || ''),
              retentionDays: p.retentionDays ?? null,
            }))
          : [],
      sampleTraceCount: endpoint === '/api/public/traces' ? items.length : null,
    };
  },

  async list_traces(args = {}) {
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
    const page = Math.max(Number(args.page) || 1, 1);
    const tags = Array.isArray(args.tags)
      ? args.tags.map((t) => String(t || '').trim()).filter(Boolean)
      : typeof args.tags === 'string' && args.tags.trim()
        ? args.tags
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean)
        : undefined;

    const data = await langfuseRequest('GET', '/api/public/traces', {
      query: {
        name: args.name ? String(args.name).trim() : undefined,
        userId: args.userId ? String(args.userId).trim() : undefined,
        sessionId: args.sessionId ? String(args.sessionId).trim() : undefined,
        tags,
        fromTimestamp: args.fromTimestamp ? String(args.fromTimestamp).trim() : undefined,
        toTimestamp: args.toTimestamp ? String(args.toTimestamp).trim() : undefined,
        limit,
        page,
      },
    });

    const list = Array.isArray(data?.data) ? data.data : [];
    return {
      page,
      limit,
      count: list.length,
      meta: data?.meta
        ? {
            page: data.meta.page ?? page,
            limit: data.meta.limit ?? limit,
            totalItems: data.meta.totalItems ?? list.length,
            totalPages: data.meta.totalPages ?? null,
          }
        : null,
      traces: list.map((t) => ({
        id: t.id || null,
        name: sanitizeText(t.name || ''),
        timestamp: t.timestamp || null,
        userId: t.userId ? sanitizeText(t.userId) : null,
        sessionId: t.sessionId ? sanitizeText(t.sessionId) : null,
        release: t.release || null,
        version: t.version || null,
        tags: Array.isArray(t.tags) ? t.tags.map((tag) => sanitizeText(tag)) : [],
        latency: toFiniteNumber(t.latency),
        totalCost: toFiniteNumber(t.totalCost),
        public: Boolean(t.public),
      })),
    };
  },

  async get_trace(args = {}) {
    const traceId = encodePathSegment(args.traceId, 'traceId');
    const maxPayloadChars = Math.min(Math.max(Number(args.maxPayloadChars) || 2000, 200), 10_000);
    const data = await langfuseRequest('GET', `/api/public/traces/${traceId}`);
    if (!data || typeof data !== 'object') {
      return { id: String(args.traceId).trim(), found: false };
    }
    const observations = Array.isArray(data.observations) ? data.observations : [];
    const scores = Array.isArray(data.scores) ? data.scores : [];
    return {
      found: true,
      id: data.id || String(args.traceId).trim(),
      name: sanitizeText(data.name || ''),
      timestamp: data.timestamp || null,
      userId: data.userId ? sanitizeText(data.userId) : null,
      sessionId: data.sessionId ? sanitizeText(data.sessionId) : null,
      release: data.release || null,
      version: data.version || null,
      tags: Array.isArray(data.tags) ? data.tags.map((tag) => sanitizeText(tag)) : [],
      latency: toFiniteNumber(data.latency),
      totalCost: toFiniteNumber(data.totalCost),
      inputSummary: summarizePayload(data.input, maxPayloadChars),
      outputSummary: summarizePayload(data.output, maxPayloadChars),
      metadata: data.metadata ? sanitizeStructured(data.metadata) : null,
      observationCount: observations.length,
      observations: observations.slice(0, 30).map((o) => {
        const usage = extractObservationUsage(o);
        return {
          id: o.id || null,
          type: o.type || null,
          name: sanitizeText(o.name || ''),
          model: o.model || null,
          level: o.level || null,
          latencyMs: computeObservationLatencyMs(o),
          totalTokens: usage.totalTokens,
          totalCost: roundNum(usage.totalCost, 6),
        };
      }),
      scoreCount: scores.length,
      scores: scores.slice(0, 30).map((s) => ({
        id: s.id || null,
        name: sanitizeText(s.name || ''),
        value: s.value ?? null,
        stringValue: s.stringValue ? sanitizeText(s.stringValue) : null,
        source: s.source || null,
        comment: s.comment ? sanitizeText(s.comment) : null,
      })),
    };
  },

  async list_observations(args = {}) {
    const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 100);
    const page = Math.max(Number(args.page) || 1, 1);
    const data = await langfuseRequest('GET', '/api/public/observations', {
      query: {
        traceId: args.traceId ? String(args.traceId).trim() : undefined,
        type: args.type ? String(args.type).trim() : undefined,
        name: args.name ? String(args.name).trim() : undefined,
        level: args.level ? String(args.level).trim() : undefined,
        limit,
        page,
      },
    });

    const list = Array.isArray(data?.data) ? data.data : [];
    const byType = {};
    const byLevel = {};
    let totalLatencyMs = 0;
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let totalTokens = 0;
    let totalCost = 0;

    const observations = list.map((o) => {
      const obsType = o.type || 'UNKNOWN';
      const obsLevel = o.level || 'DEFAULT';
      byType[obsType] = (byType[obsType] || 0) + 1;
      byLevel[obsLevel] = (byLevel[obsLevel] || 0) + 1;

      const latencyMs = computeObservationLatencyMs(o);
      if (latencyMs !== null) totalLatencyMs += latencyMs;

      const usage = extractObservationUsage(o);
      totalPromptTokens += usage.promptTokens;
      totalCompletionTokens += usage.completionTokens;
      totalTokens += usage.totalTokens;
      totalCost += usage.totalCost;

      return {
        id: o.id || null,
        traceId: o.traceId || null,
        parentObservationId: o.parentObservationId || null,
        type: obsType,
        name: sanitizeText(o.name || ''),
        model: o.model || null,
        level: obsLevel,
        statusMessage: o.statusMessage ? sanitizeText(o.statusMessage) : null,
        startTime: o.startTime || null,
        endTime: o.endTime || null,
        latencyMs,
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        totalTokens: usage.totalTokens,
        totalCost: roundNum(usage.totalCost, 6),
      };
    });

    return {
      page,
      limit,
      count: observations.length,
      summary: {
        observationCount: observations.length,
        byType,
        byLevel,
        totalLatencyMs,
        totalPromptTokens,
        totalCompletionTokens,
        totalTokens,
        totalCost: roundNum(totalCost, 6),
      },
      observations,
    };
  },

  async list_prompts(args = {}) {
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
    const page = Math.max(Number(args.page) || 1, 1);
    const data = await langfuseRequest('GET', '/api/public/v2/prompts', {
      query: {
        name: args.name ? String(args.name).trim() : undefined,
        label: args.label ? String(args.label).trim() : undefined,
        tag: args.tag ? String(args.tag).trim() : undefined,
        limit,
        page,
      },
    });
    const list = Array.isArray(data?.data) ? data.data : [];
    return {
      page,
      limit,
      count: list.length,
      meta: data?.meta
        ? {
            page: data.meta.page ?? page,
            limit: data.meta.limit ?? limit,
            totalItems: data.meta.totalItems ?? list.length,
            totalPages: data.meta.totalPages ?? null,
          }
        : null,
      prompts: list.map((p) => ({
        name: sanitizeText(p.name || ''),
        versions: Array.isArray(p.versions) ? p.versions : [],
        labels: Array.isArray(p.labels) ? p.labels : [],
        tags: Array.isArray(p.tags) ? p.tags : [],
        lastUpdatedAt: p.lastUpdatedAt || null,
        lastConfig: p.lastConfig ? sanitizeStructured(p.lastConfig) : null,
      })),
    };
  },

  async get_prompt(args = {}) {
    const encodedName = encodePathSegment(args.name, 'name');
    const data = await langfuseRequest('GET', `/api/public/v2/prompts/${encodedName}`, {
      query: {
        version: args.version !== undefined && args.version !== null ? Number(args.version) : undefined,
        label: args.label ? String(args.label).trim() : undefined,
      },
    });
    if (!data || typeof data !== 'object') {
      return { name: String(args.name).trim(), found: false };
    }
    return {
      found: true,
      name: sanitizeText(data.name || String(args.name).trim()),
      version: data.version ?? null,
      type: data.type || (Array.isArray(data.prompt) ? 'chat' : 'text'),
      labels: Array.isArray(data.labels) ? data.labels : [],
      tags: Array.isArray(data.tags) ? data.tags : [],
      prompt: sanitizeStructured(data.prompt),
      config: data.config ? sanitizeStructured(data.config) : null,
    };
  },

  async list_scores(args = {}) {
    const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 100);
    const page = Math.max(Number(args.page) || 1, 1);
    const data = await langfuseRequest('GET', '/api/public/scores', {
      query: {
        traceId: args.traceId ? String(args.traceId).trim() : undefined,
        name: args.name ? String(args.name).trim() : undefined,
        source: args.source ? String(args.source).trim() : undefined,
        limit,
        page,
      },
    });

    const list = Array.isArray(data?.data) ? data.data : [];
    const grouped = new Map();
    const scores = list.map((s) => {
      const metricName = sanitizeText(s.name || 'unnamed');
      const numVal = toFiniteNumber(s.value);
      let bucket = grouped.get(metricName);
      if (!bucket) {
        bucket = { name: metricName, count: 0, numericCount: 0, sum: 0, min: null, max: null };
        grouped.set(metricName, bucket);
      }
      bucket.count += 1;
      if (numVal !== null) {
        bucket.numericCount += 1;
        bucket.sum += numVal;
        bucket.min = bucket.min === null ? numVal : Math.min(bucket.min, numVal);
        bucket.max = bucket.max === null ? numVal : Math.max(bucket.max, numVal);
      }
      return {
        id: s.id || null,
        traceId: s.traceId || null,
        observationId: s.observationId || null,
        name: metricName,
        value: numVal !== null ? numVal : s.value ?? null,
        stringValue: s.stringValue ? sanitizeText(s.stringValue) : null,
        dataType: s.dataType || null,
        source: s.source || null,
        comment: s.comment ? sanitizeText(s.comment) : null,
        timestamp: s.timestamp || null,
      };
    });

    const summaryByName = Array.from(grouped.values())
      .map((b) => ({
        name: b.name,
        count: b.count,
        numericCount: b.numericCount,
        avg: b.numericCount > 0 ? roundNum(b.sum / b.numericCount, 4) : null,
        min: b.min,
        max: b.max,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    return {
      page,
      limit,
      count: scores.length,
      summaryByName,
      scores,
    };
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      return buildLangfusePanelResult(state);
    },

    async action(handler, _payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        return buildLangfusePanelResult(prevState);
      }

      const checkedAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
      try {
        const conn = await tools.check_connection();
        const traceRes = await tools.list_traces({ limit: 5 }).catch(() => ({ count: 0, traces: [] }));
        const traces = Array.isArray(traceRes?.traces) ? traceRes.traces.slice(0, 5) : [];
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            checkedAt,
            projectCount: conn.projectCount ?? 0,
            traceCount: traces.length,
            traces,
          },
        };
        const rendered = buildLangfusePanelResult(nextState);
        return {
          ...rendered,
          toast: `Langfuse 连通正常，已拉取最近 ${traces.length} 条 Traces`,
        };
      } catch (err) {
        const safeErr = sanitizeText(err?.message || err);
        const nextState = {
          ...prevState,
          lastProbe: { ok: false, checkedAt, error: safeErr },
        };
        const rendered = buildLangfusePanelResult(nextState);
        return {
          ...rendered,
          toast: `Langfuse 检查未通过：${safeErr}`,
        };
      }
    },
  },
};
