import { execFile } from 'node:child_process';

const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
const CLI_MAX_BUFFER_BYTES = 2 * 1024 * 1024;

let customExecRunner = null;

/** 仅用于单测注入 mock nats CLI 执行器。 */
export function setExecRunner(fn) {
  customExecRunner = typeof fn === 'function' ? fn : null;
}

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

export function assertSafeHttpBaseUrl(rawUrl, label = 'NATS_MONITOR_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'NATS_MONITOR_URL') {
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

function assertSafeNatsServerUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('-') || /[\s\x00-\x1f\x7f]/.test(s)) {
    throw new Error('NATS_URL 格式非法');
  }
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error('NATS_URL 格式无效');
  }
  if (!['nats:', 'tls:', 'ws:', 'wss:'].includes(u.protocol)) {
    throw new Error('NATS_URL 仅支持 nats://、tls://、ws:// 或 wss:// 协议');
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isBlockedMetadataOrLinkLocalHost(host)) {
    throw new Error('NATS_URL 禁止指向云厂商元数据地址或保留地址');
  }
  return s;
}

function assertSafeToken(value, fieldName) {
  const s = String(value || '').trim();
  if (!s) throw new Error(`${fieldName} 不能为空`);
  if (s.startsWith('-') || /[\s\x00-\x1f\x7f]/.test(s)) {
    throw new Error(`${fieldName} 格式非法：禁止以 '-' 开头或包含空白/控制字符`);
  }
  if (!/^[A-Za-z0-9._:@/-]{1,128}$/.test(s) || s === '.' || s === '..') {
    throw new Error(`${fieldName} 格式非法：包含不允许的字符`);
  }
  return s;
}

/** 脱敏错误信息中的 NATS 令牌与连接凭据。 */
export function sanitizeNatsText(raw) {
  let msg = String(raw ?? '');
  const secrets = [process.env.NATS_MONITOR_TOKEN, process.env.NATS_TOKEN]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi, '$1 ***')
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^:\s/]+:)([^@\s/]+)(@)/g, '$1***$3')
    .replace(/\b(nkey|seed|token|password|secret)\s*[=:]\s*[^\s'",;]+/gi, '$1=***');
}

function getNatsConfig(overrideContext) {
  const monitorRaw = String(process.env.NATS_MONITOR_URL || '').trim();
  const monitorUrl = monitorRaw ? assertSafeHttpBaseUrl(monitorRaw, 'NATS_MONITOR_URL') : '';
  const monitorToken = String(process.env.NATS_MONITOR_TOKEN || '').trim();
  const serverUrlRaw = String(process.env.NATS_URL || '').trim();
  const serverUrl = serverUrlRaw ? assertSafeNatsServerUrl(serverUrlRaw) : '';
  const contextRaw = String(overrideContext ?? process.env.NATS_CONTEXT ?? '').trim();
  const context = contextRaw ? assertSafeToken(contextRaw, 'context') : '';
  return {
    monitorUrl,
    monitorToken,
    serverUrl,
    context,
    httpReady: Boolean(monitorUrl),
    cliReady: Boolean(serverUrl || context || customExecRunner),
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

async function natsMonitorGet(apiPath) {
  const cfg = getNatsConfig();
  if (!cfg.httpReady) {
    throw new Error('缺少 NATS Monitoring 配置：请设置 NATS_MONITOR_URL（例如 http://127.0.0.1:8222 或 HTTPS 地址）');
  }
  const url = buildSafeHttpUrl(cfg.monitorUrl, apiPath, 'NATS_MONITOR_URL');
  const headers = {
    Accept: 'application/json',
    'User-Agent': 'Reeve-NATS-Plugin/1.0',
  };
  if (cfg.monitorToken) {
    headers.Authorization = `Bearer ${cfg.monitorToken}`;
  }
  let res;
  try {
    res = await fetch(url.toString(), {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`NATS Monitoring 请求失败：${sanitizeNatsText(err?.message || err)}`);
  }
  const parsed = await readBoundedJson(res);
  if (!res.ok) {
    const detail = parsed?.error || parsed?.message || res.statusText || '请求失败';
    throw new Error(`NATS Monitoring 错误 (${res.status})：${sanitizeNatsText(detail)}`);
  }
  return parsed;
}

function runNatsCli(args, cfg) {
  const finalArgs = [];
  if (cfg.context) {
    finalArgs.push('--context', cfg.context);
  } else if (cfg.serverUrl) {
    finalArgs.push('--server', cfg.serverUrl);
  }
  finalArgs.push(...args);

  if (customExecRunner) {
    return customExecRunner('nats', finalArgs);
  }
  return new Promise((resolve, reject) => {
    execFile(
      'nats',
      finalArgs,
      { timeout: TIMEOUT_MS, maxBuffer: CLI_MAX_BUFFER_BYTES },
      (err, stdout, stderr) => {
        if (err) {
          if (err.code === 'ENOENT') {
            reject(new Error('未找到本机 nats CLI，请安装 natscli 或配置 NATS_MONITOR_URL 使用 HTTP Monitoring'));
            return;
          }
          reject(new Error(sanitizeNatsText((stderr || err.message || 'nats CLI 执行失败').trim())));
          return;
        }
        resolve(String(stdout || ''));
      },
    );
  });
}

function parseCliJson(raw, label) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    throw new Error(`无法解析 nats CLI (${label}) 返回的 JSON 输出`);
  }
}

function resolveJsMode(requested, cfg) {
  const m = String(requested || 'auto').trim().toLowerCase();
  if (m === 'http') {
    if (!cfg.httpReady) throw new Error('未配置 NATS_MONITOR_URL，无法使用 HTTP 模式');
    return 'http';
  }
  if (m === 'cli') {
    return 'cli';
  }
  return cfg.httpReady ? 'http' : 'cli';
}

function extractStreamsFromJsz(jsz) {
  const accounts = Array.isArray(jsz?.account_details) ? jsz.account_details : [];
  const streams = [];
  for (const acc of accounts) {
    const list = Array.isArray(acc?.stream_detail) ? acc.stream_detail : [];
    for (const st of list) {
      streams.push({
        account: acc.name || '$G',
        name: st.name || st.config?.name || '',
        subjects: Array.isArray(st.config?.subjects) ? st.config.subjects : [],
        storage: st.config?.storage || 'file',
        retention: st.config?.retention || 'limits',
        messages: st.state?.messages ?? 0,
        bytes: st.state?.bytes ?? 0,
        firstSeq: st.state?.first_seq ?? 0,
        lastSeq: st.state?.last_seq ?? 0,
        consumerCount: st.state?.consumer_count ?? (Array.isArray(st.consumer_detail) ? st.consumer_detail.length : 0),
        consumersRaw: Array.isArray(st.consumer_detail) ? st.consumer_detail : [],
      });
    }
  }
  return streams;
}

export async function activate() {}
export async function deactivate() {
  customExecRunner = null;
}

export const tools = {
  async server_health() {
    const [varz, healthz] = await Promise.all([
      natsMonitorGet('/varz'),
      natsMonitorGet('/healthz').catch(() => null),
    ]);
    const data = varz || {};
    const slowConsumers = Number(data.slow_consumers ?? 0);
    return {
      serverId: data.server_id || '',
      serverName: data.server_name || '',
      version: data.version || '',
      uptime: data.uptime || '',
      healthStatus: healthz?.status || (data.version ? 'ok' : 'unknown'),
      connections: data.connections ?? 0,
      totalConnections: data.total_connections ?? 0,
      subscriptions: data.subscriptions ?? 0,
      routes: data.routes ?? 0,
      slowConsumers,
      hasSlowConsumerAlert: slowConsumers > 0,
      cpuPercent: data.cpu ?? 0,
      memBytes: data.mem ?? 0,
      inMsgs: data.in_msgs ?? 0,
      outMsgs: data.out_msgs ?? 0,
      inBytes: data.in_bytes ?? 0,
      outBytes: data.out_bytes ?? 0,
      jetstreamEnabled: Boolean(data.jetstream && Object.keys(data.jetstream).length > 0),
    };
  },

  async list_connections(args = {}) {
    const sort = args.sort || 'pending';
    const limit = Math.max(1, Math.min(Number(args.limit) || 50, 200));
    const data = await natsMonitorGet(`/connz?sort=${encodeURIComponent(sort)}&limit=${limit}`);
    let list = Array.isArray(data?.connections) ? data.connections : [];
    let connections = list.map((c) => ({
      cid: c.cid,
      name: c.name || '',
      ip: c.ip || '',
      port: c.port ?? null,
      lang: c.lang || '',
      version: c.version || '',
      uptime: c.uptime || '',
      subscriptions: c.subscriptions ?? 0,
      pendingBytes: c.pending_bytes ?? 0,
      inMsgs: c.in_msgs ?? 0,
      outMsgs: c.out_msgs ?? 0,
      account: c.account || '$G',
    }));
    if (args.onlyHighPending) {
      connections = connections.filter((c) => c.pendingBytes > 0);
    }
    const highPendingCount = connections.filter((c) => c.pendingBytes > 0).length;
    return {
      numConnections: data?.num_connections ?? connections.length,
      total: data?.total ?? connections.length,
      highPendingCount,
      connections: connections.slice(0, limit),
    };
  },

  async list_subscriptions(args = {}) {
    const limit = Math.max(1, Math.min(Number(args.limit) || 100, 500));
    const filter = String(args.filter || '').trim().toLowerCase();
    const data = await natsMonitorGet('/subsz?subs=1');
    const rawSubs = Array.isArray(data?.subscriptions_list) ? data.subscriptions_list : [];
    let subscriptions = rawSubs.map((s) => ({
      subject: s.subject || '',
      qgroup: s.qgroup || null,
      cid: s.cid ?? null,
      msgs: s.msgs ?? 0,
      account: s.account || '$G',
    }));
    if (filter) {
      subscriptions = subscriptions.filter((s) => s.subject.toLowerCase().includes(filter));
    }
    const queueGroups = [...new Set(subscriptions.map((s) => s.qgroup).filter(Boolean))];
    return {
      numSubscriptions: data?.num_subscriptions ?? subscriptions.length,
      numCache: data?.num_cache ?? 0,
      cacheHitRate: data?.cache_hit_rate ?? null,
      queueGroupCount: queueGroups.length,
      matchedCount: subscriptions.length,
      subscriptions: subscriptions.slice(0, limit),
    };
  },

  async jetstream_overview(args = {}) {
    const cfg = getNatsConfig(args.context);
    const mode = resolveJsMode(args.mode, cfg);
    if (mode === 'http') {
      const jsz = await natsMonitorGet('/jsz?accounts=true');
      const data = jsz || {};
      return {
        mode: 'http',
        disabled: Boolean(data.disabled),
        memoryBytes: data.memory ?? 0,
        storageBytes: data.storage ?? 0,
        reservedMemoryBytes: data.reserved_memory ?? 0,
        reservedStorageBytes: data.reserved_storage ?? 0,
        accounts: data.accounts ?? 0,
        streams: data.streams ?? 0,
        consumers: data.consumers ?? 0,
        messages: data.messages ?? 0,
        bytes: data.bytes ?? 0,
        apiTotal: data.api?.total ?? 0,
        apiErrors: data.api?.errors ?? 0,
        haAssets: data.ha_assets ?? 0,
      };
    }

    const out = await runNatsCli(['account', 'info', '--json'], cfg);
    const info = parseCliJson(out, 'account info') || {};
    return {
      mode: 'cli',
      disabled: false,
      memoryBytes: info.memory ?? 0,
      storageBytes: info.storage ?? 0,
      streams: info.streams ?? 0,
      consumers: info.consumers ?? 0,
      apiTotal: info.api?.total ?? 0,
      apiErrors: info.api?.errors ?? 0,
      limits: info.limits || null,
    };
  },

  async list_streams(args = {}) {
    const cfg = getNatsConfig(args.context);
    const mode = resolveJsMode(args.mode, cfg);
    const filter = String(args.filter || '').trim().toLowerCase();
    const limit = Math.max(1, Math.min(Number(args.limit) || 50, 200));

    let streams = [];
    if (mode === 'http') {
      const jsz = await natsMonitorGet('/jsz?accounts=true&streams=true&config=true');
      streams = extractStreamsFromJsz(jsz).map(({ consumersRaw: _raw, ...rest }) => rest);
    } else {
      const out = await runNatsCli(['stream', 'ls', '--json'], cfg);
      const parsed = parseCliJson(out, 'stream ls');
      const arr = Array.isArray(parsed) ? parsed : [];
      streams = arr.map((item) => {
        if (typeof item === 'string') {
          return {
            account: '$G',
            name: item,
            subjects: [],
            storage: '',
            retention: '',
            messages: null,
            bytes: null,
            firstSeq: null,
            lastSeq: null,
            consumerCount: null,
          };
        }
        return {
          account: '$G',
          name: item.config?.name || item.name || '',
          subjects: Array.isArray(item.config?.subjects) ? item.config.subjects : [],
          storage: item.config?.storage || '',
          retention: item.config?.retention || '',
          messages: item.state?.messages ?? 0,
          bytes: item.state?.bytes ?? 0,
          firstSeq: item.state?.first_seq ?? 0,
          lastSeq: item.state?.last_seq ?? 0,
          consumerCount: item.state?.consumer_count ?? 0,
        };
      });
    }

    if (filter) {
      streams = streams.filter((s) => s.name.toLowerCase().includes(filter));
    }
    streams.sort((a, b) => (b.messages ?? 0) - (a.messages ?? 0) || a.name.localeCompare(b.name));
    return {
      mode,
      total: streams.length,
      streams: streams.slice(0, limit),
    };
  },

  async inspect_consumers(args = {}) {
    const cfg = getNatsConfig(args.context);
    const mode = resolveJsMode(args.mode, cfg);
    const streamFilter = args.stream ? assertSafeToken(args.stream, 'stream') : '';
    const onlyLagging = Boolean(args.onlyLagging);
    const limit = Math.max(1, Math.min(Number(args.limit) || 50, 200));

    let consumers = [];
    if (mode === 'http') {
      const jsz = await natsMonitorGet('/jsz?accounts=true&streams=true&consumers=true&config=true');
      for (const st of extractStreamsFromJsz(jsz)) {
        if (streamFilter && st.name !== streamFilter) continue;
        for (const c of st.consumersRaw) {
          const numPending = Number(c.num_pending ?? 0);
          const numAckPending = Number(c.num_ack_pending ?? 0);
          const numRedelivered = Number(c.num_redelivered ?? 0);
          consumers.push({
            stream: st.name,
            name: c.name || c.config?.durable_name || '',
            durable: Boolean(c.config?.durable_name),
            deliverPolicy: c.config?.deliver_policy || '',
            ackPolicy: c.config?.ack_policy || '',
            numPending,
            numAckPending,
            numRedelivered,
            numWaiting: Number(c.num_waiting ?? 0),
            isSlowOrLagging: numPending > 0 || numRedelivered > 0 || numAckPending > 100,
          });
        }
      }
    } else {
      if (!streamFilter) {
        throw new Error('CLI 模式下 inspect_consumers 必须指定 stream 名称');
      }
      const out = await runNatsCli(['consumer', 'ls', streamFilter, '--json'], cfg);
      const parsed = parseCliJson(out, 'consumer ls');
      const arr = Array.isArray(parsed) ? parsed : [];
      consumers = arr.map((c) => {
        if (typeof c === 'string') {
          return {
            stream: streamFilter,
            name: c,
            durable: true,
            deliverPolicy: '',
            ackPolicy: '',
            numPending: 0,
            numAckPending: 0,
            numRedelivered: 0,
            numWaiting: 0,
            isSlowOrLagging: false,
          };
        }
        const numPending = Number(c.num_pending ?? 0);
        const numAckPending = Number(c.num_ack_pending ?? 0);
        const numRedelivered = Number(c.num_redelivered ?? 0);
        return {
          stream: streamFilter,
          name: c.name || c.config?.durable_name || '',
          durable: Boolean(c.config?.durable_name),
          deliverPolicy: c.config?.deliver_policy || '',
          ackPolicy: c.config?.ack_policy || '',
          numPending,
          numAckPending,
          numRedelivered,
          numWaiting: Number(c.num_waiting ?? 0),
          isSlowOrLagging: numPending > 0 || numRedelivered > 0 || numAckPending > 100,
        };
      });
    }

    if (onlyLagging) {
      consumers = consumers.filter((c) => c.isSlowOrLagging);
    }
    consumers.sort(
      (a, b) =>
        b.numPending - a.numPending ||
        b.numRedelivered - a.numRedelivered ||
        b.numAckPending - a.numAckPending,
    );

    const totalPending = consumers.reduce((sum, c) => sum + c.numPending, 0);
    const totalRedelivered = consumers.reduce((sum, c) => sum + c.numRedelivered, 0);
    return {
      mode,
      stream: streamFilter || 'all',
      total: consumers.length,
      totalPending,
      totalRedelivered,
      consumers: consumers.slice(0, limit),
    };
  },
};

function buildNatsPanel(state = {}) {
  let cfg;
  let configError = '';
  try {
    cfg = getNatsConfig();
  } catch (err) {
    cfg = { monitorUrl: '', serverUrl: '', context: '', httpReady: false, cliReady: false };
    configError = err?.message || String(err);
  }
  const lastProbe = state?.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;
  const anyReady = cfg.httpReady || Boolean(cfg.serverUrl || cfg.context);

  let badgeText = cfg.httpReady ? 'HTTP 就绪' : anyReady ? 'CLI 就绪' : '待配置';
  let badgeTone = anyReady ? 'accent' : 'warning';
  if (configError) {
    badgeText = '配置异常';
    badgeTone = 'danger';
  } else if (lastProbe?.ok === true) {
    badgeText = lastProbe.slowConsumers > 0 || lastProbe.totalPending > 0
      ? `慢/滞后告警`
      : '运行正常';
    badgeTone = lastProbe.slowConsumers > 0 || lastProbe.totalPending > 0 ? 'warning' : 'success';
  } else if (lastProbe?.ok === false) {
    badgeText = '诊断异常';
    badgeTone = 'danger';
  }

  const children = [];
  if (configError) {
    children.push({ type: 'text', text: `配置校验失败：${configError}`, size: 'sm', tone: 'danger' });
  } else if (!lastProbe) {
    children.push({
      type: 'empty',
      title: anyReady ? '尚未执行 NATS 健康探测' : '未检测到 NATS 配置',
      subtitle: anyReady
        ? '点击上方「立即健康检查」拉取 /varz 与 JetStream 滞后摘要。'
        : '请设置 NATS_MONITOR_URL（如 http://127.0.0.1:8222）或 NATS_URL / NATS_CONTEXT。',
    });
  } else if (!lastProbe.ok) {
    children.push({
      type: 'text',
      text: `健康探测失败：${lastProbe.error || '无法连接 NATS'}`,
      size: 'sm',
      tone: 'danger',
    });
  } else if (Array.isArray(lastProbe.laggingConsumers) && lastProbe.laggingConsumers.length > 0) {
    for (const c of lastProbe.laggingConsumers.slice(0, 6)) {
      children.push({
        type: 'list_item',
        title: `${c.stream} / ${c.name}`,
        subtitle: `未消费 ${c.numPending} · 待确认 ${c.numAckPending} · 重投递 ${c.numRedelivered}`,
        meta: c.numRedelivered > 0 ? '重投递' : '滞后',
        tone: c.numRedelivered > 0 ? 'danger' : 'warning',
        action: {
          type: 'insert_text',
          text: `请调用 plugin_nats__inspect_consumers（stream: "${c.stream}"）深入分析消费者 ${c.name} 的滞后与重投递原因。`,
        },
      });
    }
  } else {
    children.push({
      type: 'empty',
      title: 'JetStream 与核心服务健康',
      subtitle: `版本 ${lastProbe.version || '未知'} · 连接 ${lastProbe.connections ?? 0} · Streams ${lastProbe.streams ?? 0}`,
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
            { type: 'text', text: 'NATS Monitoring · JetStream 滞后诊断', size: 'xs', tone: 'muted' },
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
              label: '连接 / 慢消费者',
              value: lastProbe?.ok ? `${lastProbe.connections ?? 0} / ${lastProbe.slowConsumers ?? 0}` : '待探测',
              meta: cfg.monitorUrl || cfg.context || cfg.serverUrl || '首屏零阻塞',
              tone: lastProbe?.ok ? (lastProbe.slowConsumers > 0 ? 'danger' : 'success') : 'muted',
              grow: 1,
            },
            {
              type: 'stat',
              label: 'JetStream 滞后',
              value: lastProbe?.ok ? `${lastProbe.totalPending ?? 0}` : '待探测',
              meta: lastProbe?.ok ? `${lastProbe.streams ?? 0} Streams` : '支持 /jsz 与 CLI',
              tone: lastProbe?.ok ? (lastProbe.totalPending > 0 ? 'warning' : 'accent') : 'neutral',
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
              type: 'button',
              label: '立即健康检查',
              variant: 'primary',
              action: { type: 'dispatch', handler: 'probe' },
            },
            {
              type: 'button',
              label: '排查高 Pending 连接',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 plugin_nats__list_connections（onlyHighPending: true）排查积压和慢消费者连接。',
              },
            },
          ],
        },
        {
          type: 'card',
          title: lastProbe ? '最近一次健康诊断' : '连接配置指引',
          subtitle: lastProbe?.version ? `NATS Server v${lastProbe.version}` : '只读监控与诊断',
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
      return buildNatsPanel(state);
    },

    async action(handler, _payload = {}, ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        return buildNatsPanel(state);
      }
      try {
        const cfg = getNatsConfig();
        if (cfg.httpReady) {
          const [health, js, cons] = await Promise.all([
            tools.server_health(),
            tools.jetstream_overview({ mode: 'http' }).catch(() => ({ streams: 0 })),
            tools.inspect_consumers({ mode: 'http', onlyLagging: true, limit: 6 }).catch(() => ({
              totalPending: 0,
              consumers: [],
            })),
          ]);
          state.lastProbe = {
            ok: true,
            version: health.version,
            connections: health.connections,
            slowConsumers: health.slowConsumers,
            streams: js.streams ?? 0,
            totalPending: cons.totalPending ?? 0,
            laggingConsumers: cons.consumers || [],
            updatedAt: new Date().toISOString(),
          };
        } else {
          const js = await tools.jetstream_overview({ mode: 'cli' });
          state.lastProbe = {
            ok: true,
            version: 'CLI',
            connections: 0,
            slowConsumers: 0,
            streams: js.streams ?? 0,
            totalPending: 0,
            laggingConsumers: [],
            updatedAt: new Date().toISOString(),
          };
        }
        const rendered = buildNatsPanel(state);
        return {
          ...rendered,
          toast: `NATS 诊断完成（Streams: ${state.lastProbe.streams}，慢消费者: ${state.lastProbe.slowConsumers}）`,
        };
      } catch (err) {
        const errMsg = sanitizeNatsText(err?.message || String(err));
        state.lastProbe = {
          ok: false,
          error: errMsg,
          updatedAt: new Date().toISOString(),
        };
        const rendered = buildNatsPanel(state);
        return {
          ...rendered,
          toast: `NATS 诊断失败：${errMsg.slice(0, 60)}`,
        };
      }
    },
  },
};
