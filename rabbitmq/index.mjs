const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const HTTP_TIMEOUT_MS = 15_000;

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
    h === '::' ||
    h === '0:0:0:0:0:0:0:0'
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

export function assertSafeHttpBaseUrl(rawUrl, label = 'RABBITMQ_URL') {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error(`${label} 格式无效`);
  }
  if (u.username || u.password) {
    throw new Error(`${label} 禁止包含 URL 凭据，请改用 RABBITMQ_USERNAME / RABBITMQ_PASSWORD`);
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'RABBITMQ_URL') {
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

/** 脱敏错误信息与队列消息载荷中的认证凭据。 */
export function sanitizeRabbitText(raw) {
  let msg = String(raw ?? '');
  const secrets = [process.env.RABBITMQ_PASSWORD, process.env.RABBITMQ_TOKEN]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi, '$1 ***')
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^:\s/]+:)([^@\s/]+)(@)/g, '$1***$3')
    .replace(
      /("(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|authorization)"\s*:\s*")([^"]*)(")/gi,
      '$1***$3',
    )
    .replace(
      /(\b(?:password|passwd|secret|token|api[_-]?key|access[_-]?key)\s*[=:]\s*)([^\s'",;}{]+)/gi,
      '$1***',
    );
}

function assertSafeQueueName(name) {
  const s = String(name || '').trim();
  if (!s) throw new Error('queue 名称不能为空');
  if (/[\x00-\x1f\x7f]/.test(s) || s === '.' || s === '..' || s.includes('..') || s.includes('/')) {
    throw new Error('queue 名称格式非法');
  }
  return s;
}

function assertSafeVhost(vhost) {
  const s = String(vhost ?? '').trim();
  if (!s) return '/';
  if (/[\x00-\x1f\x7f\\]/.test(s) || s === '.' || s === '..' || s.split('/').some((seg) => seg === '..' || seg === '.')) {
    throw new Error('vhost 格式非法');
  }
  return s;
}

function getRabbitConfig() {
  const urlRaw = String(process.env.RABBITMQ_URL || '').trim();
  const baseUrl = urlRaw ? assertSafeHttpBaseUrl(urlRaw, 'RABBITMQ_URL') : '';
  const username = String(process.env.RABBITMQ_USERNAME || '').trim();
  const password = String(process.env.RABBITMQ_PASSWORD || '').trim();
  const token = String(process.env.RABBITMQ_TOKEN || '').trim();
  const defaultVhost = String(process.env.RABBITMQ_VHOST || '').trim();
  const hasAuth = Boolean((username && password) || token);
  return {
    baseUrl,
    username,
    password,
    token,
    defaultVhost,
    ready: Boolean(baseUrl && hasAuth),
  };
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

async function rabbitApiRequest(apiPath, { method = 'GET', body } = {}) {
  const cfg = getRabbitConfig();
  if (!cfg.baseUrl) {
    throw new Error('缺少 RabbitMQ 配置：请设置 RABBITMQ_URL');
  }
  if (!cfg.ready) {
    throw new Error('缺少 RabbitMQ 认证信息：请设置 RABBITMQ_USERNAME 与 RABBITMQ_PASSWORD（或 RABBITMQ_TOKEN）');
  }
  const url = buildSafeHttpUrl(cfg.baseUrl, apiPath, 'RABBITMQ_URL');
  const headers = {
    Accept: 'application/json',
    'User-Agent': 'Reeve-RabbitMQ-Plugin/1.0',
  };
  if (cfg.token) {
    headers.Authorization = `Bearer ${cfg.token}`;
  } else {
    headers.Authorization = `Basic ${Buffer.from(`${cfg.username}:${cfg.password}`, 'utf8').toString('base64')}`;
  }
  const init = {
    method,
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  let res;
  try {
    res = await fetch(url.toString(), init);
  } catch (err) {
    throw new Error(`RabbitMQ HTTP 请求失败：${sanitizeRabbitText(err?.message || err)}`);
  }
  const parsed = await readBoundedJson(res);
  if (!res.ok) {
    const detail = parsed?.reason || parsed?.error || res.statusText || '请求失败';
    throw new Error(`RabbitMQ API 错误 (${res.status})：${sanitizeRabbitText(detail)}`);
  }
  return parsed;
}

function isDeadLetterQueue(q) {
  const name = String(q?.name || '').toLowerCase();
  if (name.includes('dlq') || name.includes('dead-letter') || name.includes('dead_letter') || name.endsWith('.dlx')) {
    return true;
  }
  return false;
}

export async function activate() {}
export async function deactivate() {}

export const tools = {
  async cluster_overview() {
    const [overview, nodesRaw] = await Promise.all([
      rabbitApiRequest('/api/overview'),
      rabbitApiRequest('/api/nodes').catch(() => []),
    ]);
    const nodes = Array.isArray(nodesRaw)
      ? nodesRaw.map((n) => ({
          name: n.name || '',
          running: Boolean(n.running),
          type: n.type || 'disc',
          memUsedBytes: n.mem_used ?? 0,
          memLimitBytes: n.mem_limit ?? 0,
          memAlarm: Boolean(n.mem_alarm),
          diskFreeBytes: n.disk_free ?? 0,
          diskFreeAlarm: Boolean(n.disk_free_alarm),
          fdUsed: n.fd_used ?? 0,
          fdTotal: n.fd_total ?? 0,
          procUsed: n.proc_used ?? 0,
          procTotal: n.proc_total ?? 0,
        }))
      : [];
    const alarms = nodes.filter((n) => !n.running || n.memAlarm || n.diskFreeAlarm).map((n) => ({
      node: n.name,
      running: n.running,
      memAlarm: n.memAlarm,
      diskFreeAlarm: n.diskFreeAlarm,
    }));

    return {
      clusterName: overview?.cluster_name || '',
      rabbitmqVersion: overview?.rabbitmq_version || '',
      erlangVersion: overview?.erlang_version || '',
      nodeCount: nodes.length,
      alarmCount: alarms.length,
      alarms,
      totals: {
        queues: overview?.object_totals?.queues ?? 0,
        exchanges: overview?.object_totals?.exchanges ?? 0,
        connections: overview?.object_totals?.connections ?? 0,
        channels: overview?.object_totals?.channels ?? 0,
        consumers: overview?.object_totals?.consumers ?? 0,
      },
      queueTotals: {
        messages: overview?.queue_totals?.messages ?? 0,
        messagesReady: overview?.queue_totals?.messages_ready ?? 0,
        messagesUnacknowledged: overview?.queue_totals?.messages_unacknowledged ?? 0,
      },
      messageRates: {
        publishRate: overview?.message_stats?.publish_details?.rate ?? 0,
        deliverGetRate: overview?.message_stats?.deliver_get_details?.rate ?? 0,
        ackRate: overview?.message_stats?.ack_details?.rate ?? 0,
      },
      nodes,
    };
  },

  async list_queues(args = {}) {
    const cfg = getRabbitConfig();
    const rawVhost = args.vhost !== undefined ? String(args.vhost).trim() : cfg.defaultVhost;
    const apiPath = rawVhost
      ? `/api/queues/${encodeURIComponent(assertSafeVhost(rawVhost))}`
      : '/api/queues';
    const rawList = await rabbitApiRequest(apiPath);
    const list = Array.isArray(rawList) ? rawList : [];
    const filter = String(args.filter || '').trim().toLowerCase();
    const onlyBacklog = Boolean(args.onlyBacklog);
    const limit = Math.max(1, Math.min(Number(args.limit) || 50, 200));

    let queues = list.map((q) => {
      const qArgs = q?.arguments && typeof q.arguments === 'object' ? q.arguments : {};
      const dlx = qArgs['x-dead-letter-exchange'] || null;
      const dlRoutingKey = qArgs['x-dead-letter-routing-key'] || null;
      const messages = Number(q?.messages ?? 0);
      const messagesReady = Number(q?.messages_ready ?? 0);
      const messagesUnacknowledged = Number(q?.messages_unacknowledged ?? 0);
      const consumers = Number(q?.consumers ?? 0);
      const dlq = isDeadLetterQueue(q);
      return {
        name: q?.name || '',
        vhost: q?.vhost || '/',
        state: q?.state || 'unknown',
        type: q?.type || 'classic',
        durable: Boolean(q?.durable),
        messages,
        messagesReady,
        messagesUnacknowledged,
        consumers,
        noConsumerWithBacklog: messagesReady > 0 && consumers === 0,
        isDeadLetter: dlq,
        deadLetterExchange: dlx,
        deadLetterRoutingKey: dlRoutingKey,
        memoryBytes: q?.memory ?? 0,
      };
    });

    if (filter) {
      queues = queues.filter((q) => q.name.toLowerCase().includes(filter));
    }
    if (onlyBacklog) {
      queues = queues.filter((q) => q.messages > 0 || q.isDeadLetter);
    }
    queues.sort((a, b) => b.messages - a.messages || a.name.localeCompare(b.name));

    const totalMessages = queues.reduce((sum, q) => sum + q.messages, 0);
    const dlqCount = queues.filter((q) => q.isDeadLetter && q.messages > 0).length;

    return {
      vhost: rawVhost || 'all',
      total: queues.length,
      totalMessages,
      activeDeadLetterQueues: dlqCount,
      queues: queues.slice(0, limit),
    };
  },

  async list_exchanges_bindings(args = {}) {
    const cfg = getRabbitConfig();
    const vhost = assertSafeVhost(args.vhost ?? (cfg.defaultVhost || '/'));
    const encVhost = encodeURIComponent(vhost);
    const [exchangesRaw, bindingsRaw] = await Promise.all([
      rabbitApiRequest(`/api/exchanges/${encVhost}`),
      rabbitApiRequest(`/api/bindings/${encVhost}`),
    ]);
    const exFilter = String(args.exchange || '').trim().toLowerCase();
    const qFilter = String(args.queue || '').trim().toLowerCase();
    const includeDefault = Boolean(args.includeDefault);

    let exchanges = (Array.isArray(exchangesRaw) ? exchangesRaw : []).map((e) => ({
      name: e.name || '(AMQP default)',
      rawName: e.name || '',
      type: e.type || '',
      durable: Boolean(e.durable),
      internal: Boolean(e.internal),
      autoDelete: Boolean(e.auto_delete),
    }));
    if (!includeDefault) {
      exchanges = exchanges.filter((e) => e.rawName && !e.rawName.startsWith('amq.'));
    }
    if (exFilter) {
      exchanges = exchanges.filter((e) => e.rawName.toLowerCase().includes(exFilter));
    }

    let bindings = (Array.isArray(bindingsRaw) ? bindingsRaw : []).map((b) => ({
      source: b.source || '(AMQP default)',
      destination: b.destination || '',
      destinationType: b.destination_type || 'queue',
      routingKey: b.routing_key || '',
      arguments: b.arguments || {},
    }));
    if (!includeDefault) {
      bindings = bindings.filter((b) => b.source !== '(AMQP default)');
    }
    if (exFilter) {
      bindings = bindings.filter((b) => b.source.toLowerCase().includes(exFilter));
    }
    if (qFilter) {
      bindings = bindings.filter((b) => b.destination.toLowerCase().includes(qFilter));
    }

    return {
      vhost,
      exchangeCount: exchanges.length,
      bindingCount: bindings.length,
      exchanges: exchanges.slice(0, 100).map(({ rawName: _raw, ...rest }) => rest),
      bindings: bindings.slice(0, 200),
    };
  },

  async list_connections(args = {}) {
    const rawList = await rabbitApiRequest('/api/connections');
    const list = Array.isArray(rawList) ? rawList : [];
    const vhostFilter = args.vhost !== undefined ? String(args.vhost).trim() : '';
    const onlyAbnormal = Boolean(args.onlyAbnormal);
    const limit = Math.max(1, Math.min(Number(args.limit) || 50, 200));

    let connections = list.map((c) => ({
      name: sanitizeRabbitText(c.name || ''),
      vhost: c.vhost || '/',
      user: c.user || '',
      state: c.state || 'unknown',
      channels: c.channels ?? 0,
      protocol: c.protocol || '',
      peerHost: c.peer_host || '',
      peerPort: c.peer_port ?? null,
      clientProduct: c.client_properties?.product || '',
      sendPendingBytes: c.send_pend ?? 0,
      recvOct: c.recv_oct ?? 0,
      sendOct: c.send_oct ?? 0,
    }));

    if (vhostFilter) {
      connections = connections.filter((c) => c.vhost === vhostFilter);
    }
    if (onlyAbnormal) {
      connections = connections.filter((c) => c.state !== 'running');
    }

    const blockedCount = connections.filter((c) => c.state === 'blocked' || c.state === 'blocking').length;
    return {
      total: connections.length,
      blockedCount,
      connections: connections.slice(0, limit),
    };
  },

  async peek_messages(args = {}) {
    const cfg = getRabbitConfig();
    const vhost = assertSafeVhost(args.vhost ?? (cfg.defaultVhost || '/'));
    const queue = assertSafeQueueName(args.queue);
    const count = Math.max(1, Math.min(Number(args.count) || 5, 10));
    const truncateBytes = Math.max(128, Math.min(Number(args.truncateBytes) || 1024, 8192));

    // 强制只读 Peek：ack_requeue_true 确保消息重新入队不丢失
    const rawMessages = await rabbitApiRequest(
      `/api/queues/${encodeURIComponent(vhost)}/${encodeURIComponent(queue)}/get`,
      {
        method: 'POST',
        body: {
          count,
          ackmode: 'ack_requeue_true',
          encoding: 'auto',
          truncate: truncateBytes,
        },
      },
    );
    const list = Array.isArray(rawMessages) ? rawMessages : [];
    const messages = list.map((m) => ({
      exchange: m.exchange || '',
      routingKey: m.routing_key || '',
      redelivered: Boolean(m.redelivered),
      messageCountRemaining: m.message_count ?? null,
      payloadEncoding: m.payload_encoding || 'string',
      payloadBytes: m.payload_bytes ?? 0,
      contentType: m.properties?.content_type || null,
      messageId: m.properties?.message_id || null,
      payload: sanitizeRabbitText(m.payload ?? '').slice(0, truncateBytes),
    }));

    return {
      vhost,
      queue,
      ackmode: 'ack_requeue_true',
      redacted: true,
      count: messages.length,
      messages,
    };
  },

  async purge_queue(args = {}) {
    const cfg = getRabbitConfig();
    const vhost = assertSafeVhost(args.vhost ?? (cfg.defaultVhost || '/'));
    const queue = assertSafeQueueName(args.queue);
    const confirm = String(args.confirmQueueName || '').trim();
    if (confirm !== queue) {
      throw new Error('安全拦截：confirmQueueName 必须与目标 queue 名称完全一致，拒绝清空队列');
    }
    await rabbitApiRequest(
      `/api/queues/${encodeURIComponent(vhost)}/${encodeURIComponent(queue)}/contents`,
      { method: 'DELETE' },
    );
    return {
      purged: true,
      vhost,
      queue,
      message: `已清空 vhost "${vhost}" 下队列 "${queue}" 中的就绪消息`,
    };
  },
};

function buildRabbitPanel(state = {}) {
  let cfg;
  let configError = '';
  try {
    cfg = getRabbitConfig();
  } catch (err) {
    cfg = { baseUrl: '', defaultVhost: '', ready: false };
    configError = err?.message || String(err);
  }
  const lastProbe = state?.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;
  const vhostInput = typeof state.vhost === 'string' ? state.vhost : cfg.defaultVhost || '';

  let badgeText = cfg.ready ? '已配置' : '待配置';
  let badgeTone = cfg.ready ? 'accent' : 'warning';
  if (configError) {
    badgeText = '配置异常';
    badgeTone = 'danger';
  } else if (lastProbe?.ok === true) {
    badgeText = lastProbe.alarmCount > 0
      ? `${lastProbe.alarmCount} 节点告警`
      : lastProbe.totalMessages > 0
        ? `积压 ${lastProbe.totalMessages}`
        : '健康';
    badgeTone = lastProbe.alarmCount > 0 ? 'danger' : lastProbe.totalMessages > 0 ? 'warning' : 'success';
  } else if (lastProbe?.ok === false) {
    badgeText = '诊断异常';
    badgeTone = 'danger';
  }

  const children = [];
  if (configError) {
    children.push({ type: 'text', text: `配置错误：${configError}`, size: 'sm', tone: 'danger' });
  } else if (!lastProbe) {
    children.push({
      type: 'empty',
      title: cfg.ready ? '尚未探测 RabbitMQ 集群' : '未配置 RabbitMQ Management API',
      subtitle: cfg.ready
        ? '点击上方「立即探测集群」拉取节点告警与 Top 积压队列。'
        : '请设置 RABBITMQ_URL、RABBITMQ_USERNAME 与 RABBITMQ_PASSWORD。',
    });
  } else if (!lastProbe.ok) {
    children.push({
      type: 'text',
      text: `探测失败：${lastProbe.error || '无法连接 RabbitMQ'}`,
      size: 'sm',
      tone: 'danger',
    });
  } else if (Array.isArray(lastProbe.topQueues) && lastProbe.topQueues.length > 0) {
    for (const q of lastProbe.topQueues.slice(0, 8)) {
      const tone = q.noConsumerWithBacklog || q.isDeadLetter ? 'danger' : q.messages > 0 ? 'warning' : 'default';
      children.push({
        type: 'list_item',
        title: q.name,
        subtitle: `vhost: ${q.vhost} · 就绪 ${q.messagesReady} · 未确认 ${q.messagesUnacknowledged} · 消费者 ${q.consumers}`,
        meta: q.isDeadLetter ? `DLQ (${q.messages})` : `${q.messages} 条`,
        tone,
        action: {
          type: 'insert_text',
          text: `请调用 plugin_rabbitmq__peek_messages 查看 vhost "${q.vhost}" 中队列 "${q.name}" 的前 5 条消息样本（只读不消费）并分析积压原因。`,
        },
      });
    }
  } else {
    children.push({
      type: 'empty',
      title: '当前 vhost 暂无队列',
      subtitle: `集群版本 ${lastProbe.version || '未知'} · 在线节点 ${lastProbe.nodeCount ?? 0} 个`,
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
          justify: 'between',
          children: [
            { type: 'text', text: 'RabbitMQ 节点 · 队列积压与死信诊断', size: 'xs', tone: 'muted' },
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
              label: '集群节点',
              value: lastProbe?.ok ? `${lastProbe.nodeCount ?? 0} 个` : cfg.ready ? '已配置' : '未配置',
              meta: lastProbe?.ok ? `告警 ${lastProbe.alarmCount ?? 0} 个` : cfg.baseUrl || '需配置 RABBITMQ_URL',
              tone: lastProbe?.ok ? (lastProbe.alarmCount > 0 ? 'danger' : 'success') : 'muted',
              grow: 1,
            },
            {
              type: 'stat',
              label: '队列消息总量',
              value: lastProbe?.ok ? `${lastProbe.totalMessages ?? 0}` : '待探测',
              meta: lastProbe?.ok ? `队列数 ${lastProbe.queueCount ?? 0}` : '首屏零阻塞',
              tone: lastProbe?.ok ? (lastProbe.totalMessages > 0 ? 'warning' : 'accent') : 'neutral',
              grow: 1,
            },
          ],
        },
        {
          type: 'row',
          gap: 8,
          align: 'center',
          children: [
            {
              type: 'input',
              field: 'vhost',
              placeholder: 'vhost（留空查全部，如 /）',
              value: vhostInput,
              grow: 1,
              action: { type: 'dispatch', handler: 'probe' },
            },
            {
              type: 'button',
              label: '立即探测集群',
              variant: 'primary',
              action: { type: 'dispatch', handler: 'probe' },
            },
          ],
        },
        {
          type: 'card',
          title: lastProbe ? 'Top 积压与死信队列' : '连接配置状态',
          subtitle: lastProbe?.version ? `RabbitMQ ${lastProbe.version}` : 'Management HTTP API',
          gap: 6,
          children,
        },
      ],
    },
  };
}

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      return buildRabbitPanel(state);
    },

    async action(handler, payload = {}, ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        return buildRabbitPanel(state);
      }
      const submittedVhost = payload?.field === 'vhost' ? payload.value : payload?.vhost;
      if (submittedVhost !== undefined) {
        state.vhost = String(submittedVhost).trim();
      }
      try {
        const [overview, queuesRes] = await Promise.all([
          tools.cluster_overview(),
          tools.list_queues({ vhost: state.vhost || undefined, limit: 8 }),
        ]);
        state.lastProbe = {
          ok: true,
          version: overview.rabbitmqVersion,
          nodeCount: overview.nodeCount,
          alarmCount: overview.alarmCount,
          queueCount: queuesRes.total,
          totalMessages: queuesRes.totalMessages,
          topQueues: queuesRes.queues,
          updatedAt: new Date().toISOString(),
        };
        const rendered = buildRabbitPanel(state);
        return {
          ...rendered,
          toast: `RabbitMQ 已连通（节点 ${overview.nodeCount}，队列 ${queuesRes.total}，总积压 ${queuesRes.totalMessages}）`,
        };
      } catch (err) {
        const errMsg = sanitizeRabbitText(err?.message || String(err));
        state.lastProbe = {
          ok: false,
          error: errMsg,
          updatedAt: new Date().toISOString(),
        };
        const rendered = buildRabbitPanel(state);
        return {
          ...rendered,
          toast: `RabbitMQ 诊断失败：${errMsg.slice(0, 60)}`,
        };
      }
    },
  },
};
