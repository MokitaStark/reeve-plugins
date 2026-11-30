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

function assertSafeHttpBaseUrl(rawUrl, label = 'Grafana URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'GRAFANA_URL') {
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

function getGrafanaConfig() {
  const grafanaUrlRaw = String(process.env.GRAFANA_URL || '').trim();
  const grafanaToken = String(process.env.GRAFANA_TOKEN || process.env.GRAFANA_API_KEY || '').trim();
  const prometheusUrlRaw = String(process.env.PROMETHEUS_URL || '').trim();
  const lokiUrlRaw = String(process.env.LOKI_URL || '').trim();
  const grafanaUrl = grafanaUrlRaw ? assertSafeHttpBaseUrl(grafanaUrlRaw, 'GRAFANA_URL') : '';
  const prometheusUrl = prometheusUrlRaw ? assertSafeHttpBaseUrl(prometheusUrlRaw, 'PROMETHEUS_URL') : '';
  const lokiUrl = lokiUrlRaw ? assertSafeHttpBaseUrl(lokiUrlRaw, 'LOKI_URL') : '';
  return {
    grafanaUrl,
    grafanaToken,
    prometheusUrl,
    lokiUrl,
    grafanaReady: Boolean(grafanaUrl && grafanaToken),
    promDirectReady: Boolean(prometheusUrl),
    lokiDirectReady: Boolean(lokiUrl),
    anyReady: Boolean((grafanaUrl && grafanaToken) || prometheusUrl || lokiUrl),
  };
}

/** 脱敏 Grafana / Prometheus / Loki 错误信息中的服务账号令牌。 */
function sanitizeGrafanaMessage(raw) {
  let msg = String(raw || '');
  const secrets = [process.env.GRAFANA_TOKEN, process.env.GRAFANA_API_KEY]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/\bglsa_[A-Za-z0-9_]+/g, 'glsa_***')
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***');
}

async function httpJsonRequest(fullUrl, { headers = {}, query } = {}) {
  const validated = assertSafeHttpBaseUrl(fullUrl, '目标服务 URL');
  const url = new URL(validated);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }
  }
  let res;
  try {
    res = await fetch(url.toString(), {
      method: 'GET',
      headers: { Accept: 'application/json', ...headers },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new Error(`HTTP 网络请求失败：${sanitizeGrafanaMessage(err?.message || err)}`);
  }
  const parsed = await readBoundedJson(res);
  if (!res.ok) {
    const detail = parsed?.message || parsed?.error || res.statusText || '请求失败';
    throw new Error(`HTTP 错误 (${res.status})：${sanitizeGrafanaMessage(detail)}`);
  }
  return parsed || {};
}

async function grafanaApiGet(apiPath, query) {
  const cfg = getGrafanaConfig();
  if (!cfg.grafanaReady) {
    throw new Error('缺少 Grafana 配置，请设置环境变量 GRAFANA_URL 与 GRAFANA_TOKEN');
  }
  const safeUrl = buildSafeHttpUrl(cfg.grafanaUrl, apiPath, 'GRAFANA_URL');
  return httpJsonRequest(safeUrl.toString(), {
    headers: {
      Authorization: `Bearer ${cfg.grafanaToken}`,
      'User-Agent': 'Reeve-Grafana-Plugin/1.1',
    },
    query,
  });
}

async function findDatasourceUidByType(typeKeyword) {
  const list = await grafanaApiGet('/api/datasources');
  const arr = Array.isArray(list) ? list : [];
  const matched = arr.find((d) => String(d.type || '').toLowerCase().includes(typeKeyword));
  if (!matched?.uid) {
    throw new Error(`未在 Grafana 中找到类型为 ${typeKeyword} 的数据源，请显式传入 datasourceUid`);
  }
  return matched.uid;
}

function buildGrafanaPanelResult(state = {}) {
  const cfg = getGrafanaConfig();
  const lastProbe = state?.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

  let badgeText = cfg.grafanaReady
    ? 'Grafana 就绪'
    : cfg.promDirectReady || cfg.lokiDirectReady
      ? '直连模式就绪'
      : '待配置';
  let badgeTone = cfg.anyReady ? 'accent' : 'warning';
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
      title: cfg.anyReady ? '尚未执行监控连通性诊断' : '未检测到 Grafana / Prometheus 配置',
      subtitle: cfg.anyReady
        ? '点击上方「立即诊断监控连通性」核验服务健康状态与活跃告警。'
        : '请配置 GRAFANA_URL + GRAFANA_TOKEN，或单独配置 PROMETHEUS_URL / LOKI_URL。',
    });
  } else if (!lastProbe.ok) {
    probeChildren.push({
      type: 'text',
      text: `诊断未通过：${lastProbe.error || '未知错误'}`,
      size: 'sm',
      tone: 'danger',
    });
  } else if (Array.isArray(lastProbe.alerts) && lastProbe.alerts.length > 0) {
    for (const al of lastProbe.alerts) {
      probeChildren.push({
        type: 'list_item',
        title: al.name || '未命名告警',
        subtitle: al.summary || al.state || 'Grafana Alert',
        meta: al.state || 'firing',
        tone: 'danger',
      });
    }
  } else {
    probeChildren.push({
      type: 'list_item',
      title: lastProbe.healthLabel || '监控服务健康',
      subtitle: '当前无处于触发状态的活跃告警',
      meta: '正常',
      tone: 'success',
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
            { type: 'text', text: 'Dashboards · Alerts · PromQL & Loki', size: 'xs', tone: 'muted', grow: 1 },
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
              label: 'Grafana 实例',
              value: cfg.grafanaReady ? '已就绪' : '未配置',
              meta: cfg.grafanaReady ? '支持看板/告警/数据源代理' : '可选直连 Prom/Loki',
              tone: cfg.grafanaReady ? 'success' : 'neutral',
            },
            {
              type: 'stat',
              grow: 1,
              label: '直连 PromQL / Loki',
              value: cfg.promDirectReady || cfg.lokiDirectReady ? '已配置' : '走 Grafana 代理',
              meta: lastProbe?.ok ? `活跃告警 ${lastProbe.alertCount ?? 0} 条` : '全部工具只读诊断',
              tone: lastProbe ? (lastProbe.alertCount > 0 ? 'danger' : 'accent') : 'neutral',
            },
          ],
        },
        {
          type: 'button',
          label: '立即诊断监控连通性',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        {
          type: 'card',
          title: '最近诊断快照',
          subtitle: lastProbe?.checkedAt ? `检查时间：${lastProbe.checkedAt}` : '点击上方按钮测试监控健康度与告警',
          gap: 6,
          children: probeChildren,
        },
        {
          type: 'card',
          title: '快捷监控排障指令',
          subtitle: '一键填入对话输入框',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '排查当前活跃 Grafana 告警',
              variant: 'default',
              action: {
                type: 'insert_text',
                text: '请调用 Grafana 插件的 list_alerts 查看当前触发告警，并执行相关的 query_promql / query_loki 检查服务状况。',
              },
            },
            {
              type: 'button',
              label: '列举数据源与关键监控看板',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 Grafana 插件的 list_datasources 与 list_dashboards 梳理当前项目的监控数据源与看板清单。',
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
  async list_dashboards(args = {}) {
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
    const list = await grafanaApiGet('/api/search', {
      type: 'dash-db',
      query: args.query || undefined,
      limit,
    });
    const arr = Array.isArray(list) ? list : [];
    return {
      count: arr.length,
      dashboards: arr.map((d) => ({
        uid: d.uid || null,
        title: d.title || '',
        folderTitle: d.folderTitle || null,
        url: d.url || null,
        tags: Array.isArray(d.tags) ? d.tags : [],
      })),
    };
  },

  async list_datasources() {
    const list = await grafanaApiGet('/api/datasources');
    const arr = Array.isArray(list) ? list : [];
    return {
      count: arr.length,
      datasources: arr.map((ds) => ({
        id: ds.id,
        uid: ds.uid || '',
        name: ds.name || '',
        type: ds.type || '',
        isDefault: Boolean(ds.isDefault),
      })),
    };
  },

  async list_alerts(args = {}) {
    const activeOnly = args.activeOnly !== false;
    const list = await grafanaApiGet('/api/alertmanager/grafana/api/v2/alerts', {
      active: activeOnly ? 'true' : undefined,
    });
    const arr = Array.isArray(list) ? list : [];
    return {
      count: arr.length,
      alerts: arr.map((a) => ({
        name: a.labels?.alertname || 'Alert',
        state: a.status?.state || 'active',
        severity: a.labels?.severity || null,
        summary: a.annotations?.summary || a.annotations?.description || '',
        startsAt: a.startsAt || null,
      })),
    };
  },

  async query_promql(args = {}) {
    const query = String(args.query || '').trim();
    if (!query) throw new Error('query 不能为空');
    const cfg = getGrafanaConfig();

    let payload;
    if (cfg.grafanaReady) {
      const uid = String(args.datasourceUid || '').trim() || (await findDatasourceUidByType('prometheus'));
      payload = await grafanaApiGet(
        `/api/datasources/proxy/uid/${encodeURIComponent(uid)}/api/v1/query`,
        { query },
      );
    } else if (cfg.promDirectReady) {
      payload = await httpJsonRequest(`${cfg.prometheusUrl}/api/v1/query`, {
        query: { query },
      });
    } else {
      throw new Error('请配置 GRAFANA_URL + GRAFANA_TOKEN，或直接配置 PROMETHEUS_URL');
    }

    const result = Array.isArray(payload?.data?.result) ? payload.data.result : [];
    return {
      status: payload.status || 'success',
      resultType: payload?.data?.resultType || 'vector',
      count: result.length,
      result: result.slice(0, 50),
    };
  },

  async query_loki(args = {}) {
    const query = String(args.query || '').trim();
    if (!query) throw new Error('query 不能为空');
    const cfg = getGrafanaConfig();
    const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 200);

    let payload;
    if (cfg.grafanaReady) {
      const uid = String(args.datasourceUid || '').trim() || (await findDatasourceUidByType('loki'));
      payload = await grafanaApiGet(
        `/api/datasources/proxy/uid/${encodeURIComponent(uid)}/loki/api/v1/query_range`,
        { query, limit },
      );
    } else if (cfg.lokiDirectReady) {
      payload = await httpJsonRequest(`${cfg.lokiUrl}/loki/api/v1/query_range`, {
        query: { query, limit },
      });
    } else {
      throw new Error('请配置 GRAFANA_URL + GRAFANA_TOKEN，或直接配置 LOKI_URL');
    }

    const streams = Array.isArray(payload?.data?.result) ? payload.data.result : [];
    const lines = [];
    for (const st of streams) {
      const values = Array.isArray(st?.values) ? st.values : [];
      for (const [ts, line] of values) {
        lines.push({ ts, labels: st.stream || {}, line });
        if (lines.length >= limit) break;
      }
      if (lines.length >= limit) break;
    }
    return {
      status: payload.status || 'success',
      count: lines.length,
      lines,
    };
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      return buildGrafanaPanelResult(state);
    },

    async action(handler, _payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        return buildGrafanaPanelResult(prevState);
      }

      const checkedAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
      const cfg = getGrafanaConfig();
      try {
        if (cfg.grafanaReady) {
          const health = await grafanaApiGet('/api/health');
          const alertsRes = await tools.list_alerts({ activeOnly: true }).catch(() => ({ count: 0, alerts: [] }));
          const nextState = {
            ...prevState,
            lastProbe: {
              ok: true,
              checkedAt,
              healthLabel: `Grafana ${health.version || 'OK'}`,
              alertCount: alertsRes.count,
              alerts: (alertsRes.alerts || []).slice(0, 5),
            },
          };
          const rendered = buildGrafanaPanelResult(nextState);
          return {
            ...rendered,
            toast: `Grafana 连通成功，活跃告警 ${alertsRes.count} 条`,
          };
        }

        if (cfg.promDirectReady) {
          const info = await httpJsonRequest(`${cfg.prometheusUrl}/api/v1/status/buildinfo`);
          const nextState = {
            ...prevState,
            lastProbe: {
              ok: true,
              checkedAt,
              healthLabel: `Prometheus ${info?.data?.version || 'OK'}`,
              alertCount: 0,
              alerts: [],
            },
          };
          const rendered = buildGrafanaPanelResult(nextState);
          return {
            ...rendered,
            toast: 'Prometheus 直连探测成功',
          };
        }

        throw new Error('请配置 GRAFANA_URL + GRAFANA_TOKEN 或 PROMETHEUS_URL / LOKI_URL');
      } catch (err) {
        const safeErr = sanitizeGrafanaMessage(err?.message || err);
        const nextState = {
          ...prevState,
          lastProbe: { ok: false, checkedAt, error: safeErr },
        };
        const rendered = buildGrafanaPanelResult(nextState);
        return {
          ...rendered,
          toast: `监控诊断未通过：${safeErr}`,
        };
      }
    },
  },
};
