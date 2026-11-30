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

function assertSafeHttpBaseUrl(rawUrl, label = 'DATADOG_API_BASE_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'DATADOG_API_BASE_URL') {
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

function getDatadogCreds() {
  const apiKey = String(process.env.DATADOG_API_KEY || process.env.DD_API_KEY || '').trim();
  const appKey = String(process.env.DATADOG_APP_KEY || process.env.DD_APP_KEY || '').trim();
  const site = String(process.env.DATADOG_SITE || process.env.DD_SITE || 'datadoghq.com').trim() || 'datadoghq.com';
  if (!/^[A-Za-z0-9.-]+$/.test(site)) {
    throw new Error('DATADOG_SITE 格式无效');
  }
  const customBaseRaw = String(process.env.DATADOG_API_BASE_URL || '').trim();
  const baseUrl = assertSafeHttpBaseUrl(customBaseRaw || `https://api.${site}`, 'DATADOG_API_BASE_URL');
  return {
    apiKey,
    appKey,
    site,
    baseUrl,
    hasCustomBase: Boolean(customBaseRaw),
    ready: Boolean(apiKey),
    fullReady: Boolean(apiKey && appKey),
  };
}

/** 脱敏 Datadog 错误信息中的 API Key 与 Application Key 明文。 */
function sanitizeDatadogMessage(raw) {
  let msg = String(raw || '');
  const secrets = [
    process.env.DATADOG_API_KEY,
    process.env.DD_API_KEY,
    process.env.DATADOG_APP_KEY,
    process.env.DD_APP_KEY,
  ]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg.replace(/\b(?:DD-API-KEY|DD-APPLICATION-KEY)\s*[:=]\s*[^\s"',;)]+/gi, '***');
}

async function datadogRequest(method, apiPath, options = {}) {
  const cfg = getDatadogCreds();
  if (!cfg.apiKey) {
    throw new Error('缺少 Datadog API Key，请配置 DATADOG_API_KEY（或 DD_API_KEY）');
  }
  if (!options.apiKeyOnly && !cfg.appKey) {
    throw new Error('缺少 Datadog Application Key，请配置 DATADOG_APP_KEY（或 DD_APP_KEY）');
  }

  const url = buildSafeHttpUrl(cfg.baseUrl, apiPath, 'DATADOG_API_BASE_URL');
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }
  }

  const headers = {
    'DD-API-KEY': cfg.apiKey,
    Accept: 'application/json',
    'User-Agent': 'Reeve-Datadog-Plugin/1.1',
  };
  if (cfg.appKey) {
    headers['DD-APPLICATION-KEY'] = cfg.appKey;
  }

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
    throw new Error(`Datadog 网络请求失败：${sanitizeDatadogMessage(err?.message || err)}`);
  }
  const parsed = await readBoundedJson(res);
  if (!res.ok) {
    const errs = Array.isArray(parsed?.errors) ? parsed.errors.join('; ') : '';
    throw new Error(`Datadog API 错误 (${res.status})：${sanitizeDatadogMessage(errs || parsed?.message || res.statusText)}`);
  }
  return parsed || {};
}

function buildDatadogPanelResult(state = {}) {
  const cfg = getDatadogCreds();
  const lastProbe = state?.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

  let badgeText = cfg.fullReady ? '凭据就绪' : cfg.ready ? '缺少 APP_KEY' : '待配置';
  let badgeTone = cfg.fullReady ? 'accent' : 'warning';
  if (lastProbe) {
    if (lastProbe.ok) {
      badgeText = lastProbe.alertCount > 0 ? `${lastProbe.alertCount} 条告警` : '已连通';
      badgeTone = lastProbe.alertCount > 0 ? 'warning' : 'success';
    } else {
      badgeText = '诊断异常';
      badgeTone = 'danger';
    }
  }

  const probeChildren = [];
  if (!lastProbe) {
    probeChildren.push({
      type: 'empty',
      title: cfg.fullReady ? '尚未执行 Datadog 连通性与告警诊断' : '未检测到完整 Datadog 凭据',
      subtitle: cfg.fullReady
        ? '点击上方「立即诊断 Datadog 连通性」校验密钥并拉取告警 Monitor 概览。'
        : '请配置 DATADOG_API_KEY 与 DATADOG_APP_KEY。',
    });
  } else if (!lastProbe.ok) {
    probeChildren.push({
      type: 'text',
      text: `诊断未通过：${lastProbe.error || '未知错误'}`,
      size: 'sm',
      tone: 'danger',
    });
  } else if (Array.isArray(lastProbe.alerts) && lastProbe.alerts.length > 0) {
    for (const m of lastProbe.alerts) {
      probeChildren.push({
        type: 'list_item',
        title: m.name || '未命名 Monitor',
        subtitle: m.query || 'Datadog Monitor',
        meta: m.overallState || 'Alert',
        tone: String(m.overallState).toLowerCase() === 'alert' ? 'danger' : 'warning',
      });
    }
  } else {
    probeChildren.push({
      type: 'empty',
      title: '鉴权通过，当前无告警中 Monitor',
      subtitle: '可使用 search_logs 或 query_metrics 深入排查具体服务。',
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
            { type: 'text', text: 'Monitors · Logs v2 · Metrics v1', size: 'xs', tone: 'muted', grow: 1 },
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
              label: '凭据与站点',
              value: cfg.fullReady ? '已就绪' : '待补充',
              meta: cfg.hasCustomBase ? '自定义端点' : cfg.site,
              tone: cfg.fullReady ? 'success' : 'warning',
            },
            {
              type: 'stat',
              grow: 1,
              label: '异常 Monitors',
              value: lastProbe?.ok ? String(lastProbe.alertCount ?? 0) : '—',
              meta: lastProbe?.ok ? `共检查 ${lastProbe.totalMonitors ?? 0} 项监控` : '点击下方诊断',
              tone: lastProbe ? (lastProbe.alertCount > 0 ? 'danger' : 'accent') : 'neutral',
            },
          ],
        },
        {
          type: 'button',
          label: '立即诊断 Datadog 连通性',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        {
          type: 'card',
          title: '告警快照',
          subtitle: lastProbe?.checkedAt ? `检查时间：${lastProbe.checkedAt}` : '点击上方按钮核验凭据与告警',
          gap: 6,
          children: probeChildren,
        },
        {
          type: 'card',
          title: '快捷排障指令',
          subtitle: '一键填入对话输入框',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '检索最近 1 小时 error 日志',
              variant: 'default',
              action: {
                type: 'insert_text',
                text: '请调用 Datadog 插件的 search_logs 查询最近 1 小时（query="status:error"）的报错日志，汇总高频异常原因。',
              },
            },
            {
              type: 'button',
              label: '查看活跃告警 Monitors',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 Datadog 插件的 list_monitors（groupStates="alert,warn"）检查当前异常监控指标并给出排查建议。',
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
  async validate_auth() {
    const data = await datadogRequest('GET', '/api/v1/validate', { apiKeyOnly: true });
    return {
      valid: Boolean(data.valid),
      site: getDatadogCreds().site,
    };
  },

  async list_monitors(args = {}) {
    const limit = Math.min(Math.max(Number(args.limit) || 25, 1), 100);
    const list = await datadogRequest('GET', '/api/v1/monitor', {
      query: {
        name: args.name || undefined,
        group_states: args.groupStates || undefined,
        tags: args.tags || undefined,
      },
    });
    const arr = Array.isArray(list) ? list : [];
    const sliced = arr.slice(0, limit);
    return {
      totalFetched: arr.length,
      count: sliced.length,
      monitors: sliced.map((m) => ({
        id: m.id,
        name: m.name || '',
        type: m.type || '',
        overallState: m.overall_state || '',
        query: m.query || '',
        tags: Array.isArray(m.tags) ? m.tags : [],
      })),
    };
  },

  async search_logs(args = {}) {
    const query = String(args.query || '').trim();
    if (!query) throw new Error('query 不能为空');
    const limit = Math.min(Math.max(Number(args.limit) || 25, 1), 100);
    const res = await datadogRequest('POST', '/api/v2/logs/events/search', {
      body: {
        filter: {
          query,
          from: String(args.from || 'now-1h').trim() || 'now-1h',
          to: String(args.to || 'now').trim() || 'now',
        },
        sort: '-timestamp',
        page: { limit },
      },
    });
    const logs = Array.isArray(res?.data) ? res.data : [];
    return {
      query,
      count: logs.length,
      logs: logs.map((l) => ({
        id: l.id,
        timestamp: l.attributes?.timestamp || null,
        service: l.attributes?.service || null,
        status: l.attributes?.status || null,
        host: l.attributes?.host || null,
        message: l.attributes?.message || '',
      })),
    };
  },

  async query_metrics(args = {}) {
    const query = String(args.query || '').trim();
    if (!query) throw new Error('query 不能为空');
    const nowSec = Math.floor(Date.now() / 1000);
    const toSec = typeof args.toSec === 'number' && args.toSec > 0 ? Math.trunc(args.toSec) : nowSec;
    const fromSec = typeof args.fromSec === 'number' && args.fromSec >= 0 ? Math.trunc(args.fromSec) : toSec - 3600;
    const data = await datadogRequest('GET', '/api/v1/query', {
      query: { from: fromSec, to: toSec, query },
    });
    const series = Array.isArray(data?.series) ? data.series : [];
    return {
      query,
      status: data.status || 'ok',
      seriesCount: series.length,
      series: series.map((s) => ({
        metric: s.metric || '',
        scope: s.scope || '',
        pointCount: Array.isArray(s.pointlist) ? s.pointlist.length : 0,
        latestPoint: Array.isArray(s.pointlist) && s.pointlist.length > 0 ? s.pointlist[s.pointlist.length - 1] : null,
      })),
    };
  },

  async list_incidents(args = {}) {
    const pageSize = Math.min(Math.max(Number(args.pageSize) || 20, 1), 50);
    const res = await datadogRequest('GET', '/api/v2/incidents', {
      query: { 'page[size]': pageSize },
    });
    const list = Array.isArray(res?.data) ? res.data : [];
    return {
      count: list.length,
      incidents: list.map((inc) => ({
        id: inc.id,
        title: inc.attributes?.title || '',
        state: inc.attributes?.state || '',
        severity: inc.attributes?.severity || null,
        created: inc.attributes?.created || null,
      })),
    };
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      return buildDatadogPanelResult(state);
    },

    async action(handler, _payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        return buildDatadogPanelResult(prevState);
      }

      const checkedAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
      try {
        await tools.validate_auth();
        const mons = await tools.list_monitors({ limit: 50 });
        const alerting = (mons.monitors || []).filter((m) =>
          ['alert', 'warn'].includes(String(m.overallState || '').toLowerCase()),
        );
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            checkedAt,
            totalMonitors: mons.count,
            alertCount: alerting.length,
            alerts: alerting.slice(0, 5),
          },
        };
        const rendered = buildDatadogPanelResult(nextState);
        return {
          ...rendered,
          toast: `Datadog 连通成功，共 ${mons.count} 项监控（异常 ${alerting.length} 项）`,
        };
      } catch (err) {
        const safeErr = sanitizeDatadogMessage(err?.message || err);
        const nextState = {
          ...prevState,
          lastProbe: { ok: false, checkedAt, error: safeErr },
        };
        const rendered = buildDatadogPanelResult(nextState);
        return {
          ...rendered,
          toast: `Datadog 诊断未通过：${safeErr}`,
        };
      }
    },
  },
};
