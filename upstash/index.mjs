const DEFAULT_QSTASH_URL = 'https://qstash.upstash.io';
const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const HTTP_TIMEOUT_MS = 15_000;
const MAX_OBJECT_DEPTH = 16;

const READONLY_REDIS_COMMANDS = new Set([
  'PING',
  'DBSIZE',
  'INFO',
  'SCAN',
  'TYPE',
  'TTL',
  'GET',
  'HGETALL',
  'LRANGE',
  'SSCAN',
  'SMEMBERS',
  'ZRANGE',
]);

const SENSITIVE_KEY_RE =
  /(password|passwd|secret|token|api[_-]?key|private[_-]?key|access[_-]?key|session[_-]?id|auth|credential|signature|cookie|hash|salt)/i;
const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,160}$/;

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

export function assertSafeHttpBaseUrl(rawUrl, label = 'UPSTASH_REDIS_REST_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label) {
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

/** 脱敏目标 URL 中的密码与敏感查询参数。 */
export function sanitizeDestinationUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    if (u.username || u.password) {
      u.username = '***';
      u.password = '***';
    }
    for (const key of Array.from(u.searchParams.keys())) {
      if (SENSITIVE_KEY_RE.test(key)) {
        u.searchParams.set(key, '***');
      }
    }
    return u.toString();
  } catch {
    return s;
  }
}

function sanitizeMessage(raw) {
  let msg = String(raw || '');
  const secrets = [process.env.UPSTASH_REDIS_REST_TOKEN, process.env.QSTASH_TOKEN]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***')
    .replace(/((?:token|api[-_]?key|password|secret|signature)\s*[=:]\s*)[^\s'",;]+/gi, '$1***');
}

function redactHeaders(headersObj) {
  if (!headersObj || typeof headersObj !== 'object') return null;
  const out = {};
  for (const [k, v] of Object.entries(headersObj)) {
    out[k] = SENSITIVE_KEY_RE.test(k) ? '***' : v;
  }
  return out;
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
    if (SENSITIVE_KEY_RE.test(k) && v !== null && v !== undefined) {
      out[k] = '***';
    } else {
      out[k] = redactObject(v, depth + 1);
    }
  }
  return out;
}

function redactBodyPreview(rawBody) {
  if (rawBody === null || rawBody === undefined) return null;
  const text = String(rawBody);
  try {
    const parsed = JSON.parse(text);
    return redactObject(parsed);
  } catch {
    return sanitizeMessage(text.slice(0, 500));
  }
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
  const redisUrl = String(process.env.UPSTASH_REDIS_REST_URL || '').trim();
  const redisToken = String(process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
  const qstashUrl = String(process.env.QSTASH_URL || DEFAULT_QSTASH_URL).trim();
  const qstashToken = String(process.env.QSTASH_TOKEN || '').trim();
  return {
    redisUrl,
    redisToken,
    hasRedis: Boolean(redisUrl && redisToken),
    qstashUrl,
    qstashToken,
    hasQstash: Boolean(qstashToken),
  };
}

/** 执行受只读白名单保护的 Upstash Redis REST 命令。 */
async function redisRestCommand(commandParts) {
  const cfg = getConfig();
  if (!cfg.hasRedis) {
    throw new Error('缺少环境变量 UPSTASH_REDIS_REST_URL 或 UPSTASH_REDIS_REST_TOKEN');
  }
  const cmdName = String(commandParts?.[0] || '').toUpperCase();
  if (!READONLY_REDIS_COMMANDS.has(cmdName)) {
    throw new Error(`Upstash Redis 只读门禁拦截命令：${cmdName}`);
  }
  const url = buildSafeHttpUrl(cfg.redisUrl, '/', 'UPSTASH_REDIS_REST_URL');
  let res;
  try {
    res = await fetch(url.toString(), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.redisToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'Reeve-Upstash-Plugin/1.0',
      },
      body: JSON.stringify(commandParts),
      redirect: 'error',
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`Upstash Redis 网络请求失败：${sanitizeMessage(err?.message || err)}`);
  }

  if (res.status === 204) return null;
  const text = await readBoundedText(res);
  let parsed = null;
  if (text && text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      if (res.ok) {
        throw new Error(`Upstash Redis 上游返回了非 JSON 响应 (HTTP ${res.status})`);
      }
      parsed = null;
    }
  }
  if (!res.ok) {
    const errMsg =
      (parsed && typeof parsed === 'object' && (parsed.error || parsed.message)) || res.statusText || '请求失败';
    throw new Error(`Upstash Redis API 错误 (${res.status})：${sanitizeMessage(errMsg)}`);
  }
  if (parsed && typeof parsed === 'object' && parsed.error) {
    throw new Error(`Upstash Redis 命令错误：${sanitizeMessage(parsed.error)}`);
  }
  return parsed?.result ?? null;
}

async function qstashRequest(method, apiPath) {
  const cfg = getConfig();
  if (!cfg.hasQstash) {
    throw new Error('缺少环境变量 QSTASH_TOKEN，无法调用 QStash REST API');
  }
  const url = buildSafeHttpUrl(cfg.qstashUrl, apiPath, 'QSTASH_URL');
  let res;
  try {
    res = await fetch(url.toString(), {
      method,
      headers: {
        Authorization: `Bearer ${cfg.qstashToken}`,
        Accept: 'application/json',
        'User-Agent': 'Reeve-Upstash-Plugin/1.0',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`Upstash QStash 网络请求失败：${sanitizeMessage(err?.message || err)}`);
  }

  if (res.status === 204) return null;
  const text = await readBoundedText(res);
  let parsed = null;
  if (text && text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      if (res.ok) {
        throw new Error(`Upstash QStash 上游返回了非 JSON 响应 (HTTP ${res.status})`);
      }
      parsed = null;
    }
  }
  if (!res.ok) {
    const errMsg =
      (parsed && typeof parsed === 'object' && (parsed.error || parsed.message)) || res.statusText || '请求失败';
    throw new Error(`Upstash QStash API 错误 (${res.status})：${sanitizeMessage(errMsg)}`);
  }
  return parsed;
}

function parseInfoField(infoRaw, field) {
  const escaped = String(field).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = String(infoRaw || '').match(new RegExp(`^${escaped}:([^\\r\\n]+)`, 'm'));
  return m ? m[1].trim() : null;
}

function assertSafeId(raw, label) {
  const val = String(raw || '').trim();
  if (!SAFE_ID_RE.test(val)) {
    throw new Error(`${label} 格式非法`);
  }
  return val;
}

export async function activate() {}
export async function deactivate() {}

export const tools = {
  async status_overview() {
    const cfg = getConfig();
    let redis = { configured: cfg.hasRedis };
    if (cfg.hasRedis) {
      try {
        const info = await tools.redis_info();
        redis = { configured: true, ok: info.ok, dbSize: info.dbSize, usedMemoryHuman: info.usedMemoryHuman };
      } catch (err) {
        redis = { configured: true, ok: false, error: sanitizeMessage(err?.message || err) };
      }
    }

    let qstash = { configured: cfg.hasQstash };
    if (cfg.hasQstash) {
      try {
        const [schedules, dlq] = await Promise.all([
          tools.qstash_list_schedules({ limit: 50 }),
          tools.qstash_inspect_messages_and_dlq({ mode: 'dlq', count: 20 }),
        ]);
        qstash = {
          configured: true,
          ok: true,
          scheduleCount: schedules.count,
          dlqCount: dlq.count,
        };
      } catch (err) {
        qstash = { configured: true, ok: false, error: sanitizeMessage(err?.message || err) };
      }
    }

    return { redis, qstash };
  },

  async redis_info() {
    const [pong, dbSize, infoRaw] = await Promise.all([
      redisRestCommand(['PING']),
      redisRestCommand(['DBSIZE']).catch(() => null),
      redisRestCommand(['INFO']).catch(() => ''),
    ]);
    return {
      ok: String(pong || '').toUpperCase() === 'PONG',
      dbSize: dbSize !== null && dbSize !== undefined ? Number(dbSize) : null,
      redisVersion: parseInfoField(infoRaw, 'redis_version'),
      usedMemoryHuman: parseInfoField(infoRaw, 'used_memory_human'),
      connectedClients: parseInfoField(infoRaw, 'connected_clients'),
      totalCommandsProcessed: parseInfoField(infoRaw, 'total_commands_processed'),
    };
  },

  async redis_scan_keys(args = {}) {
    const pattern = String(args.pattern || '*').trim() || '*';
    const limit = Math.min(Math.max(Number(args.count) || 50, 1), 200);
    const startCursor = String(args.cursor || '0').trim() || '0';
    const scanRes = await redisRestCommand(['SCAN', startCursor, 'MATCH', pattern, 'COUNT', String(limit)]);
    const nextCursor = Array.isArray(scanRes) ? String(scanRes[0] ?? '0') : '0';
    const keys = Array.isArray(scanRes?.[1]) ? scanRes[1].slice(0, limit) : [];

    const items = await Promise.all(
      keys.map(async (k) => {
        const [type, ttl] = await Promise.all([
          redisRestCommand(['TYPE', k]).catch(() => 'unknown'),
          redisRestCommand(['TTL', k]).catch(() => -2),
        ]);
        return { key: k, type: String(type || 'unknown'), ttl: Number(ttl) };
      }),
    );
    return {
      cursor: startCursor,
      nextCursor,
      count: items.length,
      keys: items,
    };
  },

  async redis_get_value(args = {}) {
    const key = String(args.key || '');
    if (!key) throw new Error('key 不能为空');
    const isSensitiveKey = SENSITIVE_KEY_RE.test(key);
    const [typeRaw, ttlRaw] = await Promise.all([
      redisRestCommand(['TYPE', key]),
      redisRestCommand(['TTL', key]),
    ]);
    const type = String(typeRaw || 'none');
    const ttl = Number(ttlRaw);
    if (type === 'none') {
      return { key, exists: false, type: 'none', ttl: -2, value: null, redacted: false };
    }

    let value = null;
    let redacted = isSensitiveKey;
    if (type === 'string') {
      const raw = await redisRestCommand(['GET', key]);
      value = isSensitiveKey && raw !== null ? '***' : raw;
    } else if (type === 'hash') {
      const raw = (await redisRestCommand(['HGETALL', key])) || [];
      const obj = {};
      if (Array.isArray(raw)) {
        for (let i = 0; i < raw.length; i += 2) {
          const field = String(raw[i]);
          const val = raw[i + 1];
          const fieldSensitive = isSensitiveKey || SENSITIVE_KEY_RE.test(field);
          if (fieldSensitive) redacted = true;
          obj[field] = fieldSensitive ? '***' : val;
        }
      } else if (raw && typeof raw === 'object') {
        for (const [field, val] of Object.entries(raw)) {
          const fieldSensitive = isSensitiveKey || SENSITIVE_KEY_RE.test(field);
          if (fieldSensitive) redacted = true;
          obj[field] = fieldSensitive ? '***' : val;
        }
      }
      value = obj;
    } else if (type === 'list') {
      const list = (await redisRestCommand(['LRANGE', key, '0', '99'])) || [];
      value = isSensitiveKey ? list.map(() => '***') : list;
    } else if (type === 'set') {
      let members = [];
      try {
        const sscan = await redisRestCommand(['SSCAN', key, '0', 'COUNT', '100']);
        members = Array.isArray(sscan?.[1]) ? sscan[1].slice(0, 100) : [];
      } catch {
        const sm = await redisRestCommand(['SMEMBERS', key]);
        members = Array.isArray(sm) ? sm.slice(0, 100) : [];
      }
      value = isSensitiveKey ? members.map(() => '***') : members;
    } else if (type === 'zset') {
      const zlist = (await redisRestCommand(['ZRANGE', key, '0', '99', 'WITHSCORES'])) || [];
      value = isSensitiveKey ? zlist.map((v, idx) => (idx % 2 === 0 ? '***' : v)) : zlist;
    }

    return { key, exists: true, type, ttl, redacted, value };
  },

  async qstash_list_schedules(args = {}) {
    const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 100);
    const res = await qstashRequest('GET', '/v2/schedules');
    const list = (Array.isArray(res) ? res : Array.isArray(res?.schedules) ? res.schedules : []).slice(0, limit);
    return {
      count: list.length,
      schedules: list.map((s) => ({
        scheduleId: s.scheduleId || null,
        cron: s.cron || null,
        destination: sanitizeDestinationUrl(s.destination),
        method: s.method || 'POST',
        retries: s.retries ?? null,
        isPaused: Boolean(s.isPaused),
        lastScheduleTime: s.lastScheduleTime ?? null,
        nextScheduleTime: s.nextScheduleTime ?? null,
        createdAt: s.createdAt ?? null,
      })),
    };
  },

  async qstash_inspect_messages_and_dlq(args = {}) {
    const mode = String(args.mode || 'dlq').toLowerCase();
    const count = Math.min(Math.max(Number(args.count) || 20, 1), 100);

    if (mode === 'message') {
      const messageId = assertSafeId(args.messageId, 'messageId');
      const m = await qstashRequest('GET', `/v2/messages/${encodeURIComponent(messageId)}`);
      return {
        mode: 'message',
        message: m
          ? {
              messageId: m.messageId || messageId,
              url: sanitizeDestinationUrl(m.url),
              topicName: m.topicName || null,
              method: m.method || null,
              maxRetries: m.maxRetries ?? null,
              notBefore: m.notBefore ?? null,
              createdAt: m.createdAt ?? null,
              headers: redactHeaders(m.header || m.headers),
              bodyPreview: redactBodyPreview(m.body),
            }
          : null,
      };
    }

    if (mode === 'events') {
      const qs = new URLSearchParams({ count: String(count) });
      if (args.cursor) qs.set('cursor', String(args.cursor).trim());
      if (args.messageId) qs.set('messageId', assertSafeId(args.messageId, 'messageId'));
      if (args.state) qs.set('state', String(args.state).trim().toUpperCase());
      const res = await qstashRequest('GET', `/v2/events?${qs.toString()}`);
      const list = Array.isArray(res?.events) ? res.events.slice(0, count) : [];
      return {
        mode: 'events',
        cursor: res?.cursor || null,
        count: list.length,
        events: list.map((ev) => ({
          time: ev.time ?? null,
          state: ev.state || null,
          messageId: ev.messageId || null,
          url: sanitizeDestinationUrl(ev.url),
          topicName: ev.topicName || null,
          responseStatus: ev.responseStatus ?? null,
          error: ev.error ? sanitizeMessage(ev.error) : null,
          nextDeliveryTime: ev.nextDeliveryTime ?? null,
        })),
      };
    }

    // 默认 mode === 'dlq'
    if (args.dlqId) {
      const dlqId = assertSafeId(args.dlqId, 'dlqId');
      const item = await qstashRequest('GET', `/v2/dlq/${encodeURIComponent(dlqId)}`);
      return {
        mode: 'dlq',
        count: item ? 1 : 0,
        messages: item
          ? [
              {
                dlqId: item.dlqId || dlqId,
                messageId: item.messageId || null,
                url: sanitizeDestinationUrl(item.url),
                method: item.method || null,
                responseStatus: item.responseStatus ?? null,
                responseBody: redactBodyPreview(item.responseBody),
                headers: redactHeaders(item.header || item.headers),
                bodyPreview: redactBodyPreview(item.body),
                createdAt: item.createdAt ?? null,
              },
            ]
          : [],
      };
    }

    const qs = new URLSearchParams({ count: String(count) });
    if (args.cursor) qs.set('cursor', String(args.cursor).trim());
    if (args.messageId) qs.set('messageId', assertSafeId(args.messageId, 'messageId'));
    const res = await qstashRequest('GET', `/v2/dlq?${qs.toString()}`);
    const list = Array.isArray(res?.messages) ? res.messages.slice(0, count) : [];
    return {
      mode: 'dlq',
      cursor: res?.cursor || null,
      count: list.length,
      messages: list.map((item) => ({
        dlqId: item.dlqId || null,
        messageId: item.messageId || null,
        url: sanitizeDestinationUrl(item.url),
        method: item.method || null,
        responseStatus: item.responseStatus ?? null,
        responseBody: redactBodyPreview(item.responseBody),
        headers: redactHeaders(item.header || item.headers),
        createdAt: item.createdAt ?? null,
      })),
    };
  },
};

function renderUpstashPanel(ctx = {}) {
  const state = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
  const cfg = getConfig();
  const ready = cfg.hasRedis || cfg.hasQstash;
  const probe = state.lastProbe || null;

  const modeBadge =
    cfg.hasRedis && cfg.hasQstash
      ? 'Redis + QStash'
      : cfg.hasRedis
        ? '仅 Redis'
        : cfg.hasQstash
          ? '仅 QStash'
          : '待配置';

  const listNodes = [];
  if (probe) {
    if (probe.ok) {
      if (probe.redisSummary) {
        listNodes.push({
          type: 'list_item',
          title: 'Serverless Redis',
          subtitle: probe.redisSummary,
          meta: probe.redisOk ? '在线' : '异常',
          action: {
            type: 'insert_text',
            text: '请调用 plugin_upstash__redis_info 与 redis_scan_keys 检查 Upstash Redis 的内存占用与主要键前缀分布。',
          },
        });
      }
      if (probe.qstashSummary) {
        listNodes.push({
          type: 'list_item',
          title: 'QStash 调度与死信队列',
          subtitle: probe.qstashSummary,
          meta: probe.dlqCount > 0 ? `${probe.dlqCount} 死信` : '正常',
          action: {
            type: 'insert_text',
            text: '请调用 plugin_upstash__qstash_list_schedules 与 qstash_inspect_messages_and_dlq 排查 QStash 定时任务与死信原因。',
          },
        });
      }
    } else {
      listNodes.push({ type: 'text', text: `探测失败：${probe.error}`, size: 'sm', tone: 'danger' });
    }
  } else {
    listNodes.push({
      type: 'empty',
      title: ready ? '点击探测 Upstash Redis 与 QStash 状态' : '待配置 Upstash 环境变量',
      subtitle: '支持 UPSTASH_REDIS_REST_URL/TOKEN 与 QSTASH_TOKEN，首屏零阻塞',
    });
  }

  return {
    badgeText: probe?.ok ? (probe.dlqCount > 0 ? `DLQ ${probe.dlqCount}` : '已同步') : ready ? '已就绪' : '待配置',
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
            { type: 'text', text: 'Serverless Redis · QStash · DLQ', size: 'xs', tone: 'muted' },
            { type: 'badge', text: modeBadge, tone: ready ? 'success' : 'warning' },
          ],
        },
        {
          type: 'row',
          gap: 8,
          children: [
            {
              type: 'stat',
              grow: 1,
              label: 'Redis 键数',
              value: probe?.ok && probe.dbSize !== null ? `${probe.dbSize}` : '—',
              meta: probe?.usedMemoryHuman || '按需探测',
            },
            {
              type: 'stat',
              grow: 1,
              label: 'QStash DLQ',
              value: probe?.ok && probe.dlqCount !== null ? `${probe.dlqCount}` : '—',
              meta: probe?.updatedAt || '零阻塞',
            },
          ],
        },
        {
          type: 'button',
          label: '探测 Redis 与 QStash 状态',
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
              label: '扫描 Upstash Redis 键空间',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请使用 plugin_upstash__redis_scan_keys 扫描当前 Upstash Redis 的键分布与 TTL。',
              },
            },
            {
              type: 'button',
              label: '排查 QStash 失败投递与死信队列',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请使用 plugin_upstash__qstash_inspect_messages_and_dlq（分别查看 dlq 与 events）分析 QStash 消息失败原因。',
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
      return renderUpstashPanel(ctx);
    },
    async action(handler, _payload = {}, ctx = {}) {
      const nextState = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler === 'probe') {
        try {
          const ov = await tools.status_overview();
          const redisOk = Boolean(ov.redis?.ok);
          const qstashOk = Boolean(ov.qstash?.ok);
          nextState.lastProbe = {
            ok: true,
            redisOk,
            dbSize: ov.redis?.dbSize ?? null,
            usedMemoryHuman: ov.redis?.usedMemoryHuman || null,
            redisSummary: ov.redis?.configured
              ? redisOk
                ? `键数 ${ov.redis.dbSize ?? '—'} · 内存 ${ov.redis.usedMemoryHuman || '—'}`
                : `失败：${ov.redis.error}`
              : null,
            dlqCount: ov.qstash?.configured && qstashOk ? ov.qstash.dlqCount : null,
            qstashSummary: ov.qstash?.configured
              ? qstashOk
                ? `定时任务 ${ov.qstash.scheduleCount} · 死信 ${ov.qstash.dlqCount}`
                : `失败：${ov.qstash.error}`
              : null,
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderUpstashPanel({ ...ctx, state: nextState });
          return { ...rendered, toast: 'Upstash 状态探测完成' };
        } catch (err) {
          nextState.lastProbe = {
            ok: false,
            error: sanitizeMessage(err?.message || err),
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderUpstashPanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `探测失败：${nextState.lastProbe.error}` };
        }
      }
      return renderUpstashPanel({ ...ctx, state: nextState });
    },
  },
};
