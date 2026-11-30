const DEFAULT_BASE_URL = 'https://api.airtable.com/v0';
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

function getAirtableToken() {
  return String(process.env.AIRTABLE_TOKEN || process.env.AIRTABLE_API_KEY || '').trim();
}

function getAirtableBaseUrl() {
  return assertSafeHttpBaseUrl(
    process.env.AIRTABLE_API_BASE_URL || DEFAULT_BASE_URL,
    'AIRTABLE_API_BASE_URL',
  );
}

/** 脱敏 Airtable 错误信息中的 PAT 与 Token 明文。 */
function sanitizeAirtableMessage(raw) {
  let msg = String(raw || '');
  const secrets = [process.env.AIRTABLE_TOKEN, process.env.AIRTABLE_API_KEY]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/\bpat[A-Za-z0-9._-]+/g, 'pat***')
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***');
}

function inspectAirtableEnvStatus() {
  const hasToken = Boolean(String(process.env.AIRTABLE_TOKEN || '').trim());
  const hasKey = Boolean(String(process.env.AIRTABLE_API_KEY || '').trim());
  const ready = hasToken || hasKey;
  const sourceLabel = hasToken ? 'AIRTABLE_TOKEN' : hasKey ? 'AIRTABLE_API_KEY' : '未配置';
  const hasCustomBase = Boolean(String(process.env.AIRTABLE_API_BASE_URL || '').trim());
  return { ready, sourceLabel, hasCustomBase };
}

async function airtableRequest(method, apiPath, options = {}) {
  const token = getAirtableToken();
  if (!token) {
    throw new Error('缺少 Airtable 访问令牌，请配置环境变量 AIRTABLE_TOKEN');
  }
  const url = buildSafeHttpUrl(getAirtableBaseUrl(), apiPath, 'AIRTABLE_API_BASE_URL');
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }
  }
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'User-Agent': 'Reeve-Airtable-Plugin/1.1',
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
    throw new Error(`Airtable 网络请求失败：${sanitizeAirtableMessage(err?.message || err)}`);
  }
  const parsed = await readBoundedJson(res);
  if (!res.ok) {
    const detail = parsed?.error?.message || parsed?.error || res.statusText || '请求失败';
    throw new Error(`Airtable API 错误 (${res.status})：${sanitizeAirtableMessage(detail)}`);
  }
  return parsed || {};
}

function buildAirtablePanelResult(state = {}) {
  const envStatus = inspectAirtableEnvStatus();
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
      title: envStatus.ready ? '尚未诊断 Airtable Base 连通性' : '未检测到 Airtable 访问令牌',
      subtitle: envStatus.ready
        ? '点击上方「立即诊断 Airtable 连通性」列出可见 Base。'
        : '请在运行环境中设置 AIRTABLE_TOKEN（Personal Access Token）。',
    });
  } else if (!lastProbe.ok) {
    probeChildren.push({
      type: 'text',
      text: `诊断未通过：${lastProbe.error || '未知错误'}`,
      size: 'sm',
      tone: 'danger',
    });
  } else if (Array.isArray(lastProbe.bases) && lastProbe.bases.length > 0) {
    for (const b of lastProbe.bases) {
      probeChildren.push({
        type: 'list_item',
        title: b.name || '未命名 Base',
        subtitle: `Base ID：${b.id}`,
        meta: b.permissionLevel || 'Base',
        tone: 'default',
      });
    }
  } else {
    probeChildren.push({
      type: 'empty',
      title: '鉴权通过，暂无可访问 Base',
      subtitle: '请确保在 Airtable PAT 设置中已勾选目标 Base 权限。',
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
            { type: 'text', text: 'Base 自省 · 公式检索 · 结构化记录', size: 'xs', tone: 'muted', grow: 1 },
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
              meta: envStatus.ready ? `来源：${envStatus.sourceLabel}` : '需设 AIRTABLE_TOKEN',
              tone: envStatus.ready ? 'success' : 'warning',
            },
            {
              type: 'stat',
              grow: 1,
              label: '可见 Base 数',
              value: lastProbe?.ok ? String(lastProbe.count ?? 0) : '—',
              meta: envStatus.hasCustomBase ? '自定义 API 端点' : '官方 API v0',
              tone: lastProbe ? (lastProbe.ok ? 'accent' : 'danger') : 'neutral',
            },
          ],
        },
        {
          type: 'button',
          label: '立即诊断 Airtable 连通性',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        {
          type: 'card',
          title: '最近诊断快照',
          subtitle: lastProbe?.checkedAt ? `检查时间：${lastProbe.checkedAt}` : '点击上方按钮发起只读 Base 探测',
          gap: 6,
          children: probeChildren,
        },
        {
          type: 'card',
          title: '快捷 Airtable 指令',
          subtitle: '一键填入对话输入框',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '自省表结构并查询记录',
              variant: 'default',
              action: {
                type: 'insert_text',
                text: '请调用 Airtable 插件的 list_bases 与 get_base_schema 检查目标 Base 字段，再调用 list_records 检索相关记录。',
              },
            },
            {
              type: 'button',
              label: '写入或更新 Airtable 记录',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请根据当前结论整理字段对象，经我确认 Base 与表名后调用 create_record 或 update_record 写入 Airtable。',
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
  async list_bases() {
    const data = await airtableRequest('GET', '/meta/bases');
    const bases = Array.isArray(data?.bases) ? data.bases : [];
    return {
      count: bases.length,
      bases: bases.map((b) => ({
        id: b.id,
        name: b.name || '',
        permissionLevel: b.permissionLevel || null,
      })),
    };
  },

  async get_base_schema(args = {}) {
    const baseId = String(args.baseId || '').trim();
    if (!baseId) throw new Error('baseId 不能为空');
    const data = await airtableRequest('GET', `/meta/bases/${encodeURIComponent(baseId)}/tables`);
    const tables = Array.isArray(data?.tables) ? data.tables : [];
    return {
      baseId,
      count: tables.length,
      tables: tables.map((t) => ({
        id: t.id,
        name: t.name || '',
        primaryFieldId: t.primaryFieldId || null,
        fields: Array.isArray(t.fields)
          ? t.fields.map((f) => ({ id: f.id, name: f.name, type: f.type }))
          : [],
      })),
    };
  },

  async list_records(args = {}) {
    const baseId = String(args.baseId || '').trim();
    const tableIdOrName = String(args.tableIdOrName || '').trim();
    if (!baseId || !tableIdOrName) throw new Error('baseId 与 tableIdOrName 均为必填');
    const maxRecords = Math.min(Math.max(Number(args.maxRecords) || 25, 1), 100);
    const data = await airtableRequest(
      'GET',
      `/${encodeURIComponent(baseId)}/${encodeURIComponent(tableIdOrName)}`,
      {
        query: {
          maxRecords,
          filterByFormula: args.filterByFormula ? String(args.filterByFormula).trim() : undefined,
          view: args.view ? String(args.view).trim() : undefined,
        },
      },
    );
    const records = Array.isArray(data?.records) ? data.records : [];
    return {
      baseId,
      tableIdOrName,
      count: records.length,
      records: records.map((r) => ({
        id: r.id,
        createdTime: r.createdTime || null,
        fields: r.fields || {},
      })),
    };
  },

  async create_record(args = {}) {
    const baseId = String(args.baseId || '').trim();
    const tableIdOrName = String(args.tableIdOrName || '').trim();
    if (!baseId || !tableIdOrName) throw new Error('baseId 与 tableIdOrName 均为必填');
    if (!args.fields || typeof args.fields !== 'object' || Array.isArray(args.fields)) {
      throw new Error('fields 必须为包含列值的 JSON 对象');
    }
    const res = await airtableRequest(
      'POST',
      `/${encodeURIComponent(baseId)}/${encodeURIComponent(tableIdOrName)}`,
      { body: { fields: args.fields } },
    );
    return {
      ok: true,
      id: res.id || null,
      fields: res.fields || args.fields,
    };
  },

  async update_record(args = {}) {
    const baseId = String(args.baseId || '').trim();
    const tableIdOrName = String(args.tableIdOrName || '').trim();
    const recordId = String(args.recordId || '').trim();
    if (!baseId || !tableIdOrName || !recordId) {
      throw new Error('baseId、tableIdOrName 与 recordId 均为必填');
    }
    if (!args.fields || typeof args.fields !== 'object' || Array.isArray(args.fields)) {
      throw new Error('fields 必须为包含更新字段的 JSON 对象');
    }
    const res = await airtableRequest(
      'PATCH',
      `/${encodeURIComponent(baseId)}/${encodeURIComponent(tableIdOrName)}/${encodeURIComponent(recordId)}`,
      { body: { fields: args.fields } },
    );
    return {
      ok: true,
      id: res.id || recordId,
      fields: res.fields || args.fields,
    };
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      return buildAirtablePanelResult(state);
    },

    async action(handler, _payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        return buildAirtablePanelResult(prevState);
      }

      const checkedAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
      try {
        const res = await tools.list_bases();
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            checkedAt,
            count: res.count,
            bases: (res.bases || []).slice(0, 5),
          },
        };
        const rendered = buildAirtablePanelResult(nextState);
        return {
          ...rendered,
          toast: `Airtable 连通成功，共发现 ${res.count} 个 Base`,
        };
      } catch (err) {
        const safeErr = sanitizeAirtableMessage(err?.message || err);
        const nextState = {
          ...prevState,
          lastProbe: { ok: false, checkedAt, error: safeErr },
        };
        const rendered = buildAirtablePanelResult(nextState);
        return {
          ...rendered,
          toast: `Airtable 诊断未通过：${safeErr}`,
        };
      }
    },
  },
};
