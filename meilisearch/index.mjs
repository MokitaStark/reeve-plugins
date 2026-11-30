const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const HTTP_TIMEOUT_MS = 15_000;
const MAX_OBJECT_DEPTH = 16;

const INDEX_UID_RE = /^[A-Za-z0-9_-]{1,256}$/;
const TASK_TYPE_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const ALLOWED_TASK_STATUSES = new Set(['enqueued', 'processing', 'succeeded', 'failed', 'canceled']);
const SENSITIVE_FIELD_RE =
  /(password|passwd|secret|token|api[_-]?key|private[_-]?key|access[_-]?key|credential|authorization|hash|salt)/i;

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost');
}

/** 纵深拦截云元数据、链路本地、保留 IPv4/IPv6 与映射地址。 */
export function isBlockedMetadataOrLinkLocalHost(hostname) {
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

export function assertSafeHttpBaseUrl(rawUrl, label = 'MEILISEARCH_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'MEILISEARCH_URL') {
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

export function assertSafeIndexUid(uidRaw) {
  const uid = String(uidRaw || '').trim();
  if (!INDEX_UID_RE.test(uid)) {
    throw new Error('indexUid 格式非法：仅允许字母、数字、连字符与下划线');
  }
  return uid;
}

function sanitizeMessage(raw) {
  let msg = String(raw || '');
  const secrets = [process.env.MEILISEARCH_API_KEY, process.env.MEILI_MASTER_KEY]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***')
    .replace(/((?:api[-_]?key|master[-_]?key|token|secret)\s*[=:]\s*)[^\s'",;]+/gi, '$1***');
}

function redactObject(value, depth = 0) {
  if (depth > MAX_OBJECT_DEPTH || value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactObject(item, depth + 1));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_FIELD_RE.test(k) && v !== null && v !== undefined) {
      out[k] = '***';
    } else {
      out[k] = redactObject(v, depth + 1);
    }
  }
  return out;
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

function getConfig() {
  const baseUrlRaw = String(process.env.MEILISEARCH_URL || process.env.MEILI_HOST || '').trim();
  const apiKey = String(process.env.MEILISEARCH_API_KEY || process.env.MEILI_MASTER_KEY || '').trim();
  return { baseUrlRaw, apiKey, hasApiKey: Boolean(apiKey) };
}

async function meiliRequest(method, apiPath, body) {
  const cfg = getConfig();
  if (!cfg.baseUrlRaw) {
    throw new Error('缺少环境变量 MEILISEARCH_URL（或 MEILI_HOST）');
  }
  const url = buildSafeHttpUrl(cfg.baseUrlRaw, apiPath, 'MEILISEARCH_URL');
  const headers = {
    Accept: 'application/json',
    'User-Agent': 'Reeve-Meilisearch-Plugin/1.0',
  };
  if (cfg.apiKey) {
    headers.Authorization = `Bearer ${cfg.apiKey}`;
  }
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
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`Meilisearch 网络请求失败：${sanitizeMessage(err?.message || err)}`);
  }

  if (res.status === 204) return null;
  const text = await readBoundedText(res);
  let parsed = null;
  if (text && text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      if (res.ok) {
        throw new Error(`Meilisearch 上游返回了非 JSON 响应 (HTTP ${res.status})`);
      }
      parsed = null;
    }
  }
  if (!res.ok) {
    const msg =
      (parsed && typeof parsed === 'object' && (parsed.message || parsed.code || parsed.error)) ||
      res.statusText ||
      '请求失败';
    throw new Error(`Meilisearch API 错误 (${res.status})：${sanitizeMessage(msg)}`);
  }
  return parsed;
}

export async function activate() {}
export async function deactivate() {}

export const tools = {
  async health_and_stats() {
    const health = await meiliRequest('GET', '/health');
    const [version, stats] = await Promise.all([
      meiliRequest('GET', '/version').catch(() => null),
      meiliRequest('GET', '/stats').catch((err) => ({ _error: sanitizeMessage(err?.message || err) })),
    ]);
    const statsUnavailable = Boolean(stats?._error);
    const indexesSummary = !statsUnavailable && stats?.indexes && typeof stats.indexes === 'object'
      ? Object.entries(stats.indexes).map(([uid, s]) => ({
          uid,
          numberOfDocuments: Number(s?.numberOfDocuments) || 0,
          isIndexing: Boolean(s?.isIndexing),
        }))
      : [];

    return {
      status: health?.status || 'unknown',
      version: version
        ? {
            pkgVersion: version.pkgVersion || null,
            commitSha: version.commitSha || null,
            commitDate: version.commitDate || null,
          }
        : null,
      stats: statsUnavailable
        ? { degraded: true, error: stats._error }
        : {
            databaseSizeBytes: Number(stats?.databaseSize) || 0,
            lastUpdate: stats?.lastUpdate || null,
            indexCount: indexesSummary.length,
            indexes: indexesSummary,
          },
    };
  },

  async list_indexes(args = {}) {
    const limit = Math.min(Math.max(Number(args.limit) || 30, 1), 100);
    const offset = Math.min(Math.max(Number(args.offset) || 0, 0), 10_000);
    const res = await meiliRequest('GET', `/indexes?limit=${limit}&offset=${offset}`);
    const list = Array.isArray(res?.results) ? res.results : Array.isArray(res) ? res : [];
    return {
      total: Number(res?.total) || list.length,
      limit,
      offset,
      indexes: list.map((idx) => ({
        uid: idx.uid,
        primaryKey: idx.primaryKey || null,
        createdAt: idx.createdAt || null,
        updatedAt: idx.updatedAt || null,
      })),
    };
  },

  async get_index_settings(args = {}) {
    const uid = assertSafeIndexUid(args.indexUid);
    const [settings, stats] = await Promise.all([
      meiliRequest('GET', `/indexes/${encodeURIComponent(uid)}/settings`),
      meiliRequest('GET', `/indexes/${encodeURIComponent(uid)}/stats`).catch(() => null),
    ]);
    return {
      indexUid: uid,
      stats: stats
        ? {
            numberOfDocuments: Number(stats.numberOfDocuments) || 0,
            isIndexing: Boolean(stats.isIndexing),
            fieldDistribution: stats.fieldDistribution || {},
          }
        : null,
      settings: settings || {},
    };
  },

  async search_documents(args = {}) {
    const uid = assertSafeIndexUid(args.indexUid);
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
    const offset = Math.min(Math.max(Number(args.offset) || 0, 0), 5000);
    const payload = {
      q: typeof args.q === 'string' ? args.q : '',
      limit,
      offset,
    };
    if (typeof args.filter === 'string' && args.filter.trim()) payload.filter = args.filter.trim();
    if (Array.isArray(args.sort) && args.sort.length > 0) payload.sort = args.sort;
    if (Array.isArray(args.facets) && args.facets.length > 0) payload.facets = args.facets;
    if (Array.isArray(args.attributesToRetrieve) && args.attributesToRetrieve.length > 0) {
      payload.attributesToRetrieve = args.attributesToRetrieve;
    }

    const res = await meiliRequest('POST', `/indexes/${encodeURIComponent(uid)}/search`, payload);
    const hits = Array.isArray(res?.hits) ? res.hits.slice(0, limit) : [];
    return {
      readOnly: true,
      indexUid: uid,
      query: res?.query ?? payload.q,
      processingTimeMs: Number(res?.processingTimeMs) || 0,
      estimatedTotalHits: res?.estimatedTotalHits ?? res?.totalHits ?? hits.length,
      returned: hits.length,
      hits: hits.map((h) => redactObject(h)),
      facetDistribution: res?.facetDistribution || null,
    };
  },

  async list_tasks(args = {}) {
    const params = new URLSearchParams();
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
    params.set('limit', String(limit));

    if (Array.isArray(args.statuses) && args.statuses.length > 0) {
      const valid = args.statuses.map((s) => String(s || '').trim().toLowerCase());
      for (const s of valid) {
        if (!ALLOWED_TASK_STATUSES.has(s)) {
          throw new Error(`不支持的任务状态：${s}`);
        }
      }
      params.set('statuses', valid.join(','));
    }
    if (Array.isArray(args.types) && args.types.length > 0) {
      const types = args.types.map((t) => String(t || '').trim());
      for (const t of types) {
        if (!TASK_TYPE_RE.test(t)) {
          throw new Error(`非法的任务类型：${t}`);
        }
      }
      params.set('types', types.join(','));
    }
    if (Array.isArray(args.indexUids) && args.indexUids.length > 0) {
      params.set('indexUids', args.indexUids.map(assertSafeIndexUid).join(','));
    }

    const res = await meiliRequest('GET', `/tasks?${params.toString()}`);
    const list = Array.isArray(res?.results) ? res.results.slice(0, limit) : [];
    return {
      total: Number(res?.total) || list.length,
      next: res?.next ?? null,
      tasks: list.map((t) => ({
        uid: t.uid,
        indexUid: t.indexUid || null,
        status: t.status,
        type: t.type,
        duration: t.duration || null,
        enqueuedAt: t.enqueuedAt || null,
        finishedAt: t.finishedAt || null,
        error: t.error ? { code: t.error.code, type: t.error.type, message: sanitizeMessage(t.error.message) } : null,
      })),
    };
  },

  async get_task(args = {}) {
    const taskUid = Number(args.taskUid);
    if (!Number.isInteger(taskUid) || taskUid < 0) {
      throw new Error('taskUid 必须为非负整数');
    }
    const t = await meiliRequest('GET', `/tasks/${taskUid}`);
    return {
      uid: t?.uid ?? taskUid,
      indexUid: t?.indexUid || null,
      status: t?.status || null,
      type: t?.type || null,
      duration: t?.duration || null,
      enqueuedAt: t?.enqueuedAt || null,
      startedAt: t?.startedAt || null,
      finishedAt: t?.finishedAt || null,
      details: t?.details ? redactObject(t.details) : null,
      error: t?.error
        ? { code: t.error.code, type: t.error.type, message: sanitizeMessage(t.error.message) }
        : null,
    };
  },
};

function renderMeiliPanel(ctx = {}) {
  const state = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
  const cfg = getConfig();
  const ready = Boolean(cfg.baseUrlRaw);
  const probe = state.lastProbe || null;

  const listNodes = [];
  if (probe) {
    if (probe.ok) {
      for (const idx of (probe.indexes || []).slice(0, 6)) {
        listNodes.push({
          type: 'list_item',
          title: idx.uid,
          subtitle: `文档 ${idx.numberOfDocuments} · ${idx.isIndexing ? '索引构建中' : '空闲'}`,
          meta: '只读',
          action: {
            type: 'insert_text',
            text: `请使用 plugin_meilisearch__get_index_settings 检查索引「${idx.uid}」的搜索/过滤/排序配置。`,
          },
        });
      }
      if ((probe.indexes || []).length === 0) {
        listNodes.push({ type: 'empty', title: '暂无索引', subtitle: `引擎版本：${probe.version || '未知'}` });
      }
    } else {
      listNodes.push({ type: 'text', text: `探测失败：${probe.error}`, size: 'sm', tone: 'danger' });
    }
  } else {
    listNodes.push({
      type: 'empty',
      title: ready ? '点击同步 Meilisearch 健康与任务概览' : '待配置 MEILISEARCH_URL（或 MEILI_HOST）',
      subtitle: '可选配置 MEILISEARCH_API_KEY / MEILI_MASTER_KEY，首屏零阻塞',
    });
  }

  return {
    badgeText: probe?.ok ? `${probe.status}` : ready ? '已就绪' : '待配置',
    state,
    view: {
      type: 'column',
      gap: 10,
      children: [
        {
          type: 'row',
          justify: 'between',
          align: 'center',
          children: [
            { type: 'text', text: '索引自省 · 全文搜索 · Tasks 排障', size: 'xs', tone: 'muted' },
            {
              type: 'badge',
              text: ready ? (cfg.hasApiKey ? 'API Key 就绪' : '无密钥模式') : '未配置地址',
              tone: ready ? 'success' : 'warning',
            },
          ],
        },
        {
          type: 'row',
          gap: 8,
          children: [
            {
              type: 'stat',
              grow: 1,
              label: '引擎状态',
              value: probe?.ok ? probe.status : '—',
              meta: probe?.version ? `v${probe.version}` : '按需探测',
            },
            {
              type: 'stat',
              grow: 1,
              label: '失败任务',
              value: probe?.ok ? `${probe.failedTasks}` : '—',
              meta: probe?.updatedAt || '零阻塞',
            },
          ],
        },
        {
          type: 'button',
          label: '探测健康状态与异步任务',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        ...listNodes,
        { type: 'divider' },
        {
          type: 'card',
          title: '快捷诊断指令',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '排查失败或排队中的 Tasks',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 plugin_meilisearch__list_tasks（statuses: ["failed", "enqueued", "processing"]）排查异常异步任务。',
              },
            },
            {
              type: 'button',
              label: '执行只读搜索验证相关性',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请使用 plugin_meilisearch__search_documents 对指定索引执行只读搜索，并结合 get_index_settings 提出优化建议。',
              },
            },
          ],
        },
      ],
    },
  };
}

export const slots = {
  panel: {
    async render(ctx = {}) {
      return renderMeiliPanel(ctx);
    },
    async action(handler, _payload = {}, ctx = {}) {
      const nextState = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler === 'probe') {
        try {
          const [hs, failedRes] = await Promise.all([
            tools.health_and_stats(),
            tools.list_tasks({ statuses: ['failed'], limit: 10 }).catch(() => ({ total: 0, tasks: [] })),
          ]);
          const indexes = Array.isArray(hs.stats?.indexes) ? hs.stats.indexes : [];
          nextState.lastProbe = {
            ok: true,
            status: hs.status,
            version: hs.version?.pkgVersion || null,
            failedTasks: failedRes.total || failedRes.tasks.length,
            indexes,
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderMeiliPanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `Meilisearch ${hs.status}（${indexes.length} 个索引）` };
        } catch (err) {
          nextState.lastProbe = {
            ok: false,
            error: sanitizeMessage(err?.message || err),
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderMeiliPanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `探测失败：${nextState.lastProbe.error}` };
        }
      }
      return renderMeiliPanel({ ...ctx, state: nextState });
    },
  },
};
