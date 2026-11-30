const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const HTTP_TIMEOUT_MS = 15_000;
const MAX_OBJECT_DEPTH = 16;

const SENSITIVE_FIELD_RE =
  /(password|passwd|secret|token|api[_-]?key|private[_-]?key|access[_-]?key|credential|authorization|cookie|hash|salt)/i;
const INDEX_PATTERN_RE = /^[A-Za-z0-9._,*+][A-Za-z0-9._,*+-]{0,254}$/;
const FORBIDDEN_DSL_KEYS = new Set(['script', 'script_fields', 'runtime_mappings']);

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

export function assertSafeHttpBaseUrl(rawUrl, label = 'ELASTICSEARCH_URL') {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error(`${label} 格式无效`);
  }
  if (u.username || u.password) {
    throw new Error(`${label} 禁止包含 URL 凭据，请改用 ELASTICSEARCH_USERNAME / ELASTICSEARCH_PASSWORD 或 API Key`);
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'ELASTICSEARCH_URL') {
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

function sanitizeMessage(raw) {
  let msg = String(raw || '');
  const secrets = [
    process.env.ELASTICSEARCH_API_KEY,
    process.env.ELASTICSEARCH_BEARER_TOKEN,
    process.env.ELASTICSEARCH_PASSWORD,
    process.env.OPENSEARCH_PASSWORD,
  ]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/\b(Bearer|Basic|ApiKey)\s+[^\s,;]+/gi, '$1 ***')
    .replace(/((?:api[-_]?key|token|password|secret)\s*[=:]\s*)[^\s'",;]+/gi, '$1***');
}

/** 校验索引名或通配模式，阻止路径穿越与控制字符。 */
export function assertSafeIndexPattern(indexRaw, { allowEmpty = false } = {}) {
  const value = String(indexRaw || '').trim();
  if (!value) {
    if (allowEmpty) return '';
    throw new Error('index 不能为空');
  }
  if (value.includes('..') || !INDEX_PATTERN_RE.test(value)) {
    throw new Error('index 格式非法：仅允许字母、数字及 . _ , * + - 且禁止包含 .. 或以 - 开头');
  }
  return value;
}

/** 递归校验只读 DSL，禁止 script / script_fields / runtime_mappings。 */
export function assertSafeReadonlyDsl(obj, depth = 0) {
  if (depth > MAX_OBJECT_DEPTH) {
    throw new Error(`查询 DSL 嵌套深度超过上限（最大 ${MAX_OBJECT_DEPTH} 层）`);
  }
  if (obj === null || obj === undefined || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    for (const item of obj) {
      assertSafeReadonlyDsl(item, depth + 1);
    }
    return;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (FORBIDDEN_DSL_KEYS.has(String(k || '').toLowerCase())) {
      throw new Error(`只读搜索禁止使用脚本字段或运行时脚本：${k}`);
    }
    assertSafeReadonlyDsl(v, depth + 1);
  }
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
  const baseUrlRaw = String(process.env.ELASTICSEARCH_URL || process.env.OPENSEARCH_URL || '').trim();
  const apiKey = String(process.env.ELASTICSEARCH_API_KEY || '').trim();
  const bearerToken = String(process.env.ELASTICSEARCH_BEARER_TOKEN || '').trim();
  const username = String(process.env.ELASTICSEARCH_USERNAME || process.env.OPENSEARCH_USERNAME || '').trim();
  const password = String(process.env.ELASTICSEARCH_PASSWORD || process.env.OPENSEARCH_PASSWORD || '').trim();
  const authMode = apiKey
    ? 'ApiKey'
    : bearerToken
      ? 'Bearer'
      : username && password
        ? 'Basic'
        : 'none';
  return { baseUrlRaw, apiKey, bearerToken, username, password, authMode };
}

async function esRequest(method, apiPath, body) {
  const cfg = getConfig();
  if (!cfg.baseUrlRaw) {
    throw new Error('缺少环境变量 ELASTICSEARCH_URL（或 OPENSEARCH_URL）');
  }
  const url = buildSafeHttpUrl(cfg.baseUrlRaw, apiPath, 'ELASTICSEARCH_URL');
  const headers = {
    Accept: 'application/json',
    'User-Agent': 'Reeve-Elasticsearch-Plugin/1.0',
  };
  if (cfg.apiKey) {
    headers.Authorization = `ApiKey ${cfg.apiKey}`;
  } else if (cfg.bearerToken) {
    headers.Authorization = `Bearer ${cfg.bearerToken}`;
  } else if (cfg.username && cfg.password) {
    headers.Authorization = `Basic ${Buffer.from(`${cfg.username}:${cfg.password}`, 'utf8').toString('base64')}`;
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
    throw new Error(`Elasticsearch 网络请求失败：${sanitizeMessage(err?.message || err)}`);
  }

  if (res.status === 204) return null;
  const text = await readBoundedText(res);
  let parsed = null;
  if (text && text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      if (res.ok) {
        throw new Error(`Elasticsearch 上游返回了非 JSON 响应 (HTTP ${res.status})`);
      }
      parsed = null;
    }
  }
  if (!res.ok) {
    const reason =
      (parsed &&
        typeof parsed === 'object' &&
        (parsed.error?.reason || (typeof parsed.error === 'string' ? parsed.error : '') || parsed.message)) ||
      res.statusText ||
      '请求失败';
    throw new Error(`Elasticsearch API 错误 (${res.status})：${sanitizeMessage(reason)}`);
  }
  return parsed;
}

export async function activate() {}
export async function deactivate() {}

export const tools = {
  async cluster_health(args = {}) {
    const index = assertSafeIndexPattern(args.index, { allowEmpty: true });
    const healthPath = index ? `/_cluster/health/${encodeURIComponent(index)}` : '/_cluster/health';
    const [health, rootInfo] = await Promise.all([
      esRequest('GET', healthPath),
      esRequest('GET', '/').catch(() => null),
    ]);
    const ver = rootInfo?.version || {};
    const distribution =
      ver.distribution || (String(rootInfo?.tagline || '').toLowerCase().includes('opensearch') ? 'opensearch' : 'elasticsearch');
    return {
      clusterName: health?.cluster_name || rootInfo?.cluster_name || null,
      distribution,
      version: ver.number || null,
      status: health?.status || 'unknown',
      numberOfNodes: Number(health?.number_of_nodes) || 0,
      numberOfDataNodes: Number(health?.number_of_data_nodes) || 0,
      activePrimaryShards: Number(health?.active_primary_shards) || 0,
      activeShards: Number(health?.active_shards) || 0,
      relocatingShards: Number(health?.relocating_shards) || 0,
      initializingShards: Number(health?.initializing_shards) || 0,
      unassignedShards: Number(health?.unassigned_shards) || 0,
      activeShardsPercent: health?.active_shards_percent_as_number ?? null,
    };
  },

  async list_indices(args = {}) {
    const pattern = assertSafeIndexPattern(args.pattern, { allowEmpty: true });
    const includeHidden = Boolean(args.includeHidden);
    const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 200);
    const apiPath = pattern
      ? `/_cat/indices/${encodeURIComponent(pattern)}?format=json&bytes=b`
      : '/_cat/indices?format=json&bytes=b';
    const raw = await esRequest('GET', apiPath);
    const list = (Array.isArray(raw) ? raw : [])
      .filter((item) => includeHidden || !String(item.index || '').startsWith('.'))
      .slice(0, limit)
      .map((item) => ({
        index: item.index,
        health: item.health || null,
        status: item.status || null,
        primaryShards: Number(item.pri) || 0,
        replicaShards: Number(item.rep) || 0,
        docsCount: Number(item['docs.count']) || 0,
        docsDeleted: Number(item['docs.deleted']) || 0,
        storeSizeBytes: Number(item['store.size']) || 0,
      }));
    return { count: list.length, indices: list };
  },

  async list_shards(args = {}) {
    const index = assertSafeIndexPattern(args.index, { allowEmpty: true });
    const stateFilter = String(args.state || 'ALL').toUpperCase();
    const limit = Math.min(Math.max(Number(args.limit) || 100, 1), 200);
    const apiPath = index
      ? `/_cat/shards/${encodeURIComponent(index)}?format=json&h=index,shard,prirep,state,docs,store,node,unassigned.reason`
      : '/_cat/shards?format=json&h=index,shard,prirep,state,docs,store,node,unassigned.reason';
    const raw = await esRequest('GET', apiPath);
    const list = (Array.isArray(raw) ? raw : [])
      .filter((s) => stateFilter === 'ALL' || String(s.state || '').toUpperCase() === stateFilter)
      .slice(0, limit)
      .map((s) => ({
        index: s.index,
        shard: s.shard,
        role: s.prirep === 'p' ? 'primary' : 'replica',
        state: s.state || null,
        docs: s.docs ?? null,
        store: s.store ?? null,
        node: s.node || null,
        unassignedReason: s['unassigned.reason'] || null,
      }));
    return { count: list.length, stateFilter, shards: list };
  },

  async get_mapping(args = {}) {
    const index = assertSafeIndexPattern(args.index);
    const [mappings, settings] = await Promise.all([
      esRequest('GET', `/${encodeURIComponent(index)}/_mapping`),
      esRequest('GET', `/${encodeURIComponent(index)}/_settings`).catch(() => null),
    ]);
    const indices = {};
    for (const [idxName, info] of Object.entries(mappings || {})) {
      const idxSetting = settings?.[idxName]?.settings?.index || {};
      indices[idxName] = {
        mappings: info?.mappings || info || {},
        settingsSummary: {
          numberOfShards: idxSetting.number_of_shards || null,
          numberOfReplicas: idxSetting.number_of_replicas || null,
          creationDate: idxSetting.creation_date || null,
        },
      };
    }
    return { indexPattern: index, indexCount: Object.keys(indices).length, indices };
  },

  async search_readonly(args = {}) {
    const index = assertSafeIndexPattern(args.index);
    const query = args.query && typeof args.query === 'object' ? args.query : { match_all: {} };
    assertSafeReadonlyDsl(query);
    if (args.aggs !== undefined) assertSafeReadonlyDsl(args.aggs);
    if (args.sort !== undefined) assertSafeReadonlyDsl(args.sort);

    const size = Math.min(Math.max(Number(args.size ?? 20), 0), 100);
    const from = Math.min(Math.max(Number(args.from ?? 0), 0), 10_000);
    const body = { query, from, size };
    if (args.aggs) body.aggs = args.aggs;
    if (Array.isArray(args.sort) && args.sort.length > 0) body.sort = args.sort;
    if (Array.isArray(args.sourceFields) && args.sourceFields.length > 0) {
      body._source = args.sourceFields;
    }

    const res = await esRequest('POST', `/${encodeURIComponent(index)}/_search`, body);
    const hitsRaw = Array.isArray(res?.hits?.hits) ? res.hits.hits.slice(0, size) : [];
    const total = typeof res?.hits?.total === 'object' ? res.hits.total.value : Number(res?.hits?.total) || 0;
    return {
      readOnly: true,
      index,
      tookMs: Number(res?.took) || 0,
      timedOut: Boolean(res?.timed_out),
      total,
      returned: hitsRaw.length,
      hits: hitsRaw.map((h) => ({
        index: h._index,
        id: h._id,
        score: h._score ?? null,
        source: redactObject(h._source ?? null),
      })),
      aggregations: res?.aggregations ? redactObject(res.aggregations) : null,
    };
  },

  async count_documents(args = {}) {
    const index = assertSafeIndexPattern(args.index);
    let body;
    if (args.query !== undefined) {
      assertSafeReadonlyDsl(args.query);
      body = { query: args.query };
    }
    const res = await esRequest(body ? 'POST' : 'GET', `/${encodeURIComponent(index)}/_count`, body);
    return {
      index,
      count: Number(res?.count) || 0,
      shards: res?._shards || null,
    };
  },
};

function renderEsPanel(ctx = {}) {
  const state = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
  const cfg = getConfig();
  const ready = Boolean(cfg.baseUrlRaw);
  const probe = state.lastProbe || null;

  const listNodes = [];
  if (probe) {
    if (probe.ok) {
      for (const idx of (probe.indices || []).slice(0, 6)) {
        listNodes.push({
          type: 'list_item',
          title: idx.index,
          subtitle: `文档 ${idx.docsCount} · 主/副分片 ${idx.primaryShards}/${idx.replicaShards}`,
          meta: String(idx.health || 'unknown').toUpperCase(),
          action: {
            type: 'insert_text',
            text: `请使用 plugin_elasticsearch__get_mapping 与 count_documents 分析索引「${idx.index}」的字段结构与文档规模。`,
          },
        });
      }
      if ((probe.indices || []).length === 0) {
        listNodes.push({ type: 'empty', title: '未发现用户索引', subtitle: `集群状态：${probe.status}` });
      }
    } else {
      listNodes.push({ type: 'text', text: `探测失败：${probe.error}`, size: 'sm', tone: 'danger' });
    }
  } else {
    listNodes.push({
      type: 'empty',
      title: ready ? '点击巡检集群健康与索引概览' : '待配置 ELASTICSEARCH_URL / OPENSEARCH_URL',
      subtitle: '支持 ApiKey / Bearer / Basic 鉴权，首屏零阻塞',
    });
  }

  return {
    badgeText: probe?.ok ? String(probe.status).toUpperCase() : ready ? '已就绪' : '待配置',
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
            { type: 'text', text: '集群健康 · 分片 · Mapping · 只读 DSL', size: 'xs', tone: 'muted' },
            {
              type: 'badge',
              text: ready ? `鉴权：${cfg.authMode}` : '未配置地址',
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
              label: '集群状态',
              value: probe?.ok ? String(probe.status).toUpperCase() : '—',
              meta: probe?.ok ? `${probe.nodes} 节点 · 未分配 ${probe.unassigned}` : '点击按需巡检',
            },
            {
              type: 'stat',
              grow: 1,
              label: '索引数',
              value: probe?.ok ? `${probe.indexCount}` : '—',
              meta: probe?.updatedAt || '零阻塞',
            },
          ],
        },
        {
          type: 'button',
          label: '巡检集群健康与索引列表',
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
              label: '排查未分配（UNASSIGNED）分片',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 plugin_elasticsearch__list_shards（state: "UNASSIGNED"）排查当前集群的异常未分配分片及原因。',
              },
            },
            {
              type: 'button',
              label: '执行只读 DSL 抽样检索',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请先查看索引 Mapping，再使用 plugin_elasticsearch__search_readonly 执行只读 DSL 抽样检索。',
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
      return renderEsPanel(ctx);
    },
    async action(handler, _payload = {}, ctx = {}) {
      const nextState = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler === 'probe') {
        try {
          const [health, idxRes] = await Promise.all([
            tools.cluster_health({}),
            tools.list_indices({ limit: 10 }),
          ]);
          nextState.lastProbe = {
            ok: true,
            status: health.status,
            nodes: health.numberOfNodes,
            unassigned: health.unassignedShards,
            indexCount: idxRes.count,
            indices: idxRes.indices,
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderEsPanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `集群 ${health.status}，已同步 ${idxRes.count} 个索引` };
        } catch (err) {
          nextState.lastProbe = {
            ok: false,
            error: sanitizeMessage(err?.message || err),
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderEsPanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `巡检失败：${nextState.lastProbe.error}` };
        }
      }
      return renderEsPanel({ ...ctx, state: nextState });
    },
  },
};
