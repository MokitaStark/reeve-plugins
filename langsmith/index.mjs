const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_BASE_URL = 'https://api.smith.langchain.com';
const SENSITIVE_KEY_RE =
  /^(?:authorization|x-api-key|api[_-]?key|secret[_-]?key|secret|password|passwd|pwd|token|access[_-]?token|refresh[_-]?token|cookie|set-cookie|private[_-]?key|client[_-]?secret)$/i;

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

function assertSafeHttpBaseUrl(rawUrl, label = 'LANGSMITH_BASE_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'LANGSMITH_BASE_URL') {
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
      throw new Error(`LangSmith 上游接口返回了非 JSON 响应 (HTTP ${res.status})`);
    }
    return null;
  }
}

function getLangsmithConfig({ validateUrl = true } = {}) {
  const apiKey = String(process.env.LANGSMITH_API_KEY || process.env.LANGCHAIN_API_KEY || '').trim();
  const rawBaseInput = String(process.env.LANGSMITH_BASE_URL || process.env.LANGCHAIN_ENDPOINT || '').trim();
  const rawBase = rawBaseInput || DEFAULT_BASE_URL;
  const envLabel = process.env.LANGSMITH_BASE_URL ? 'LANGSMITH_BASE_URL' : 'LANGCHAIN_ENDPOINT';
  let baseUrl = rawBase;
  let baseUrlError = '';
  if (validateUrl) {
    baseUrl = assertSafeHttpBaseUrl(rawBase, rawBaseInput ? envLabel : 'LANGSMITH_BASE_URL');
  } else {
    try {
      baseUrl = assertSafeHttpBaseUrl(rawBase, rawBaseInput ? envLabel : 'LANGSMITH_BASE_URL');
    } catch (err) {
      baseUrl = '';
      baseUrlError = err?.message || 'LANGSMITH_BASE_URL 格式无效';
    }
  }
  return {
    apiKey,
    baseUrl,
    baseUrlError,
    hasCustomBase: Boolean(rawBaseInput),
    ready: Boolean(apiKey),
  };
}

function sanitizeText(raw) {
  let msg = String(raw ?? '');
  const secrets = [process.env.LANGSMITH_API_KEY, process.env.LANGCHAIN_API_KEY]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9._\-+/=]+/gi, '$1 ***')
    .replace(/\b(?:authorization|x-api-key)\s*[:=]\s*[^\s'",;)}\]]+/gi, 'x-api-key=***')
    .replace(
      /\b((?:api[_-]?key|secret[_-]?key|secret|password|passwd|token)\s*[:=]\s*["']?)[^\s'",;)}\]]+/gi,
      '$1***',
    )
    .replace(/\b(?:lsv2_[A-Za-z0-9_-]+|ls__[A-Za-z0-9_-]+)\b/g, '***');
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
    for (const [k, v] of Object.entries(value).slice(0, 80)) {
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
  if (serialized.length <= maxChars) return serialized;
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

function computeRunLatencyMs(run) {
  const latencySec = toFiniteNumber(run?.latency);
  if (latencySec !== null && latencySec >= 0) {
    return Math.round(latencySec * 1000);
  }
  if (run?.start_time && run?.end_time) {
    const startMs = Date.parse(run.start_time);
    const endMs = Date.parse(run.end_time);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      return Math.round(endMs - startMs);
    }
  }
  return null;
}

function encodePathSegment(raw, label) {
  const s = String(raw || '').trim();
  if (!s) throw new Error(`${label} 不能为空`);
  if (/[\x00-\x1f\x7f\\]/.test(s)) throw new Error(`${label} 包含非法字符`);
  return encodeURIComponent(s);
}

async function langsmithRequest(method, apiPath, options = {}) {
  const cfg = getLangsmithConfig({ validateUrl: true });
  if (!cfg.apiKey) {
    throw new Error('缺少 LangSmith API Key，请配置环境变量 LANGSMITH_API_KEY（或 LANGCHAIN_API_KEY）');
  }

  const url = buildSafeHttpUrl(cfg.baseUrl, apiPath, 'LANGSMITH_BASE_URL');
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

  const headers = {
    'x-api-key': cfg.apiKey,
    Accept: 'application/json',
    'User-Agent': 'Reeve-LangSmith-Plugin/1.0',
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
    throw new Error(`LangSmith 网络请求失败：${sanitizeText(err?.message || err)}`);
  }

  const parsed = await readBoundedJson(res);
  if (!res.ok) {
    const detail =
      (parsed && typeof parsed === 'object' && (parsed.detail || parsed.message || parsed.error)) || res.statusText;
    const msg = typeof detail === 'string' ? detail : JSON.stringify(detail);
    throw new Error(`LangSmith API 错误 (${res.status})：${sanitizeText(msg)}`);
  }
  return parsed;
}

function buildLangsmithPanelResult(state = {}) {
  const cfg = getLangsmithConfig({ validateUrl: false });
  const lastProbe = state?.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

  let badgeText = cfg.ready ? (cfg.baseUrlError ? '端点无效' : '凭据就绪') : '待配置';
  let badgeTone = cfg.ready ? (cfg.baseUrlError ? 'danger' : 'accent') : 'warning';
  if (lastProbe) {
    if (lastProbe.ok) {
      badgeText = lastProbe.projectCount > 0 ? `已连通 · ${lastProbe.projectCount} 项目` : '已连通';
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
      return 'api.smith.langchain.com';
    }
  })();

  const probeChildren = [];
  if (!lastProbe) {
    probeChildren.push({
      type: 'empty',
      title: cfg.ready ? '尚未执行 LangSmith 连通性检查' : '未检测到 LangSmith API Key',
      subtitle: cfg.ready
        ? '点击上方「立即检查 LangSmith 连通性」验证密钥并同步 Tracing Projects 概览。'
        : '请配置 LANGSMITH_API_KEY（或 LANGCHAIN_API_KEY）。',
    });
  } else if (!lastProbe.ok) {
    probeChildren.push({
      type: 'text',
      text: `检查未通过：${sanitizeText(lastProbe.error || '未知错误')}`,
      size: 'sm',
      tone: 'danger',
    });
  } else if (Array.isArray(lastProbe.projects) && lastProbe.projects.length > 0) {
    for (const p of lastProbe.projects) {
      const errPct = p.errorRate !== null && p.errorRate !== undefined ? `错误率 ${roundNum(p.errorRate * 100, 1)}%` : '运行概览';
      probeChildren.push({
        type: 'list_item',
        title: sanitizeText(p.name || p.id || '未命名项目'),
        subtitle: `${errPct} · Runs: ${p.runCount ?? 0}`,
        meta: p.totalTokens ? `${p.totalTokens} tok` : '项目',
        tone: (p.errorRate ?? 0) > 0.05 ? 'warning' : 'accent',
        action: {
          type: 'insert_text',
          text: `请调用 LangSmith 插件的 query_runs（sessionId="${p.id}", error=true）排查项目「${sanitizeText(p.name)}」近期失败链路并分析异常堆栈。`,
        },
      });
    }
  } else {
    probeChildren.push({
      type: 'empty',
      title: 'LangSmith 连通正常，暂无 Tracing Projects',
      subtitle: '可使用 list_datasets 或 list_feedback 查看评测集与反馈指标。',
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
            { type: 'text', text: 'Projects · Runs · Datasets · Feedback', size: 'xs', tone: 'muted', grow: 1 },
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
              meta: cfg.hasCustomBase ? endpointHost : 'LangSmith Cloud',
              tone: cfg.ready && !cfg.baseUrlError ? 'success' : 'warning',
            },
            {
              type: 'stat',
              grow: 1,
              label: 'Tracing 项目',
              value: lastProbe?.ok ? String(lastProbe.projectCount ?? 0) : '—',
              meta: lastProbe?.ok ? '端点连通正常' : '点击下方检查',
              tone: lastProbe ? (lastProbe.ok ? 'accent' : 'danger') : 'neutral',
            },
          ],
        },
        {
          type: 'button',
          label: '立即检查 LangSmith 连通性',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        {
          type: 'card',
          title: 'Tracing Projects 快照',
          subtitle: lastProbe?.checkedAt ? `检查时间：${lastProbe.checkedAt}` : '点击项目可一键排查报错 Runs',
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
              label: '检索近期出错 Runs 与异常堆栈',
              variant: 'default',
              action: {
                type: 'insert_text',
                text: '请调用 LangSmith 插件的 query_runs（error=true, limit=20）与 get_run 排查近期失败链路的报错原因与 Token 消耗。',
              },
            },
            {
              type: 'button',
              label: '查看评测 Datasets 与 Feedback 均分',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 LangSmith 插件的 list_datasets 与 list_feedback 汇总评测数据集规模及各 Feedback key 的平均得分。',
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
    const cfg = getLangsmithConfig({ validateUrl: true });
    const data = await langsmithRequest('GET', '/api/v1/sessions', { query: { limit: 1 } });
    const list = Array.isArray(data) ? data : [];
    return {
      connected: true,
      baseUrl: cfg.baseUrl,
      emptyResponse: data === null,
      sampleProjectCount: list.length,
      sampleProjects: list.map((p) => ({
        id: p.id || null,
        name: sanitizeText(p.name || ''),
      })),
    };
  },

  async list_projects(args = {}) {
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
    const data = await langsmithRequest('GET', '/api/v1/sessions', {
      query: {
        name_contains: args.nameContains ? String(args.nameContains).trim() : undefined,
        limit,
        include_stats: true,
      },
    });
    const list = Array.isArray(data) ? data : [];
    return {
      count: list.length,
      projects: list.map((p) => ({
        id: p.id || null,
        name: sanitizeText(p.name || ''),
        description: p.description ? sanitizeText(p.description) : null,
        startTime: p.start_time || null,
        endTime: p.end_time || null,
        lastRunStartTime: p.last_run_start_time || null,
        runCount: toFiniteNumber(p.run_count) ?? 0,
        errorRate: toFiniteNumber(p.error_rate),
        latencyP50: toFiniteNumber(p.latency_p50),
        latencyP99: toFiniteNumber(p.latency_p99),
        promptTokens: toFiniteNumber(p.prompt_tokens) ?? 0,
        completionTokens: toFiniteNumber(p.completion_tokens) ?? 0,
        totalTokens: toFiniteNumber(p.total_tokens) ?? 0,
        totalCost: toFiniteNumber(p.total_cost),
      })),
    };
  },

  async query_runs(args = {}) {
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
    let sessionId = String(args.sessionId || '').trim();
    const projectName = String(args.projectName || '').trim();

    if (!sessionId && projectName) {
      const matched = await langsmithRequest('GET', '/api/v1/sessions', {
        query: { name: projectName, limit: 5 },
      });
      const list = Array.isArray(matched) ? matched : [];
      const exact = list.find((s) => s?.name === projectName) || list[0];
      if (!exact?.id) {
        throw new Error(`未找到名称为 "${sanitizeText(projectName)}" 的 LangSmith 项目`);
      }
      sessionId = String(exact.id);
    }

    const body = { limit };
    if (sessionId) body.session = [sessionId];
    if (args.runType) body.run_type = String(args.runType).trim();
    if (typeof args.error === 'boolean') body.error = args.error;
    if (args.filter) body.filter = String(args.filter).trim();
    if (typeof args.isRoot === 'boolean') body.is_root = args.isRoot;

    const data = await langsmithRequest('POST', '/api/v1/runs/query', { body });
    const rawRuns = Array.isArray(data?.runs) ? data.runs : Array.isArray(data) ? data : [];

    let errorCount = 0;
    let totalLatencyMs = 0;
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let totalTokens = 0;
    let totalCost = 0;

    const runs = rawRuns.map((r) => {
      const latencyMs = computeRunLatencyMs(r);
      if (latencyMs !== null) totalLatencyMs += latencyMs;

      const promptTokens = toFiniteNumber(r.prompt_tokens) ?? 0;
      const completionTokens = toFiniteNumber(r.completion_tokens) ?? 0;
      const runTotalTokens = toFiniteNumber(r.total_tokens) ?? promptTokens + completionTokens;
      const runCost = toFiniteNumber(r.total_cost) ?? 0;
      totalPromptTokens += promptTokens;
      totalCompletionTokens += completionTokens;
      totalTokens += runTotalTokens;
      totalCost += runCost;

      const hasError = Boolean(r.error);
      if (hasError) errorCount += 1;

      return {
        id: r.id || null,
        traceId: r.trace_id || null,
        sessionId: r.session_id || sessionId || null,
        name: sanitizeText(r.name || ''),
        runType: r.run_type || null,
        status: r.status || (hasError ? 'error' : 'success'),
        startTime: r.start_time || null,
        endTime: r.end_time || null,
        latencyMs,
        error: r.error ? summarizePayload(r.error, 500) : null,
        promptTokens,
        completionTokens,
        totalTokens: runTotalTokens,
        totalCost: roundNum(runCost, 6),
        tags: Array.isArray(r.tags) ? r.tags.map((t) => sanitizeText(t)) : [],
      };
    });

    return {
      sessionId: sessionId || null,
      projectName: projectName || null,
      count: runs.length,
      summary: {
        runCount: runs.length,
        errorCount,
        totalLatencyMs,
        totalPromptTokens,
        totalCompletionTokens,
        totalTokens,
        totalCost: roundNum(totalCost, 6),
      },
      runs,
    };
  },

  async get_run(args = {}) {
    const runId = encodePathSegment(args.runId, 'runId');
    const maxPayloadChars = Math.min(Math.max(Number(args.maxPayloadChars) || 2000, 200), 10_000);
    const data = await langsmithRequest('GET', `/api/v1/runs/${runId}`);
    if (!data || typeof data !== 'object') {
      return { id: String(args.runId).trim(), found: false };
    }
    const promptTokens = toFiniteNumber(data.prompt_tokens) ?? 0;
    const completionTokens = toFiniteNumber(data.completion_tokens) ?? 0;
    const totalTokens = toFiniteNumber(data.total_tokens) ?? promptTokens + completionTokens;
    return {
      found: true,
      id: data.id || String(args.runId).trim(),
      traceId: data.trace_id || null,
      sessionId: data.session_id || null,
      parentRunId: data.parent_run_id || null,
      name: sanitizeText(data.name || ''),
      runType: data.run_type || null,
      status: data.status || (data.error ? 'error' : 'success'),
      startTime: data.start_time || null,
      endTime: data.end_time || null,
      latencyMs: computeRunLatencyMs(data),
      error: data.error ? summarizePayload(data.error, maxPayloadChars) : null,
      inputsSummary: summarizePayload(data.inputs, maxPayloadChars),
      outputsSummary: summarizePayload(data.outputs, maxPayloadChars),
      promptTokens,
      completionTokens,
      totalTokens,
      totalCost: roundNum(toFiniteNumber(data.total_cost) ?? 0, 6),
      tags: Array.isArray(data.tags) ? data.tags.map((t) => sanitizeText(t)) : [],
      extraMetadata: data.extra?.metadata ? sanitizeStructured(data.extra.metadata) : null,
    };
  },

  async list_datasets(args = {}) {
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
    const data = await langsmithRequest('GET', '/api/v1/datasets', {
      query: {
        name_contains: args.nameContains ? String(args.nameContains).trim() : undefined,
        limit,
      },
    });
    const list = Array.isArray(data) ? data : [];
    return {
      count: list.length,
      datasets: list.map((d) => ({
        id: d.id || null,
        name: sanitizeText(d.name || ''),
        description: d.description ? sanitizeText(d.description) : null,
        dataType: d.data_type || null,
        exampleCount: toFiniteNumber(d.example_count) ?? 0,
        sessionCount: toFiniteNumber(d.session_count) ?? 0,
        createdAt: d.created_at || null,
        modifiedAt: d.modified_at || null,
      })),
    };
  },

  async list_feedback(args = {}) {
    const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 100);
    const runIds = Array.isArray(args.runIds)
      ? args.runIds.map((id) => String(id || '').trim()).filter(Boolean)
      : undefined;
    const data = await langsmithRequest('GET', '/api/v1/feedback', {
      query: {
        run: runIds && runIds.length > 0 ? runIds : undefined,
        key: args.key ? String(args.key).trim() : undefined,
        limit,
      },
    });

    const list = Array.isArray(data) ? data : [];
    const grouped = new Map();
    const feedback = list.map((f) => {
      const key = sanitizeText(f.key || 'unnamed');
      const score = toFiniteNumber(f.score);
      let bucket = grouped.get(key);
      if (!bucket) {
        bucket = { key, count: 0, numericCount: 0, sum: 0, minScore: null, maxScore: null };
        grouped.set(key, bucket);
      }
      bucket.count += 1;
      if (score !== null) {
        bucket.numericCount += 1;
        bucket.sum += score;
        bucket.minScore = bucket.minScore === null ? score : Math.min(bucket.minScore, score);
        bucket.maxScore = bucket.maxScore === null ? score : Math.max(bucket.maxScore, score);
      }
      return {
        id: f.id || null,
        runId: f.run_id || null,
        key,
        score,
        value: typeof f.value === 'string' ? sanitizeText(f.value) : f.value ?? null,
        comment: f.comment ? sanitizeText(f.comment) : null,
        sourceType: f.feedback_source?.type || null,
        createdAt: f.created_at || null,
      };
    });

    const summaryByKey = Array.from(grouped.values())
      .map((b) => ({
        key: b.key,
        count: b.count,
        numericCount: b.numericCount,
        avgScore: b.numericCount > 0 ? roundNum(b.sum / b.numericCount, 4) : null,
        minScore: b.minScore,
        maxScore: b.maxScore,
      }))
      .sort((a, b) => a.key.localeCompare(b.key));

    return {
      count: feedback.length,
      summaryByKey,
      feedback,
    };
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      return buildLangsmithPanelResult(state);
    },

    async action(handler, _payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        return buildLangsmithPanelResult(prevState);
      }

      const checkedAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
      try {
        await tools.check_connection();
        const projRes = await tools.list_projects({ limit: 5 });
        const projects = Array.isArray(projRes?.projects) ? projRes.projects.slice(0, 5) : [];
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            checkedAt,
            projectCount: projects.length,
            projects,
          },
        };
        const rendered = buildLangsmithPanelResult(nextState);
        return {
          ...rendered,
          toast: `LangSmith 连通正常，已拉取 ${projects.length} 个 Tracing 项目`,
        };
      } catch (err) {
        const safeErr = sanitizeText(err?.message || err);
        const nextState = {
          ...prevState,
          lastProbe: { ok: false, checkedAt, error: safeErr },
        };
        const rendered = buildLangsmithPanelResult(nextState);
        return {
          ...rendered,
          toast: `LangSmith 检查未通过：${safeErr}`,
        };
      }
    },
  },
};
