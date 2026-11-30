const DEFAULT_BASE_URL = 'https://api.pagerduty.com';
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

function assertSafeHttpBaseUrl(rawUrl, label = 'PAGERDUTY_API_BASE_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'PAGERDUTY_API_BASE_URL') {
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

function getPagerDutyToken() {
  return String(process.env.PAGERDUTY_API_KEY || process.env.PAGERDUTY_TOKEN || '').trim();
}

function getPagerDutyBaseUrl() {
  return assertSafeHttpBaseUrl(
    process.env.PAGERDUTY_API_BASE_URL || DEFAULT_BASE_URL,
    'PAGERDUTY_API_BASE_URL',
  );
}

/** 脱敏 PagerDuty 错误信息中的 Token 明文。 */
function sanitizePagerDutyMessage(raw) {
  let msg = String(raw || '');
  const secrets = [process.env.PAGERDUTY_API_KEY, process.env.PAGERDUTY_TOKEN]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg.replace(/\bToken\s+token=\S+/gi, 'Token token=***');
}

function inspectPagerDutyEnvStatus() {
  const hasKey = Boolean(getPagerDutyToken());
  const hasFrom = Boolean(String(process.env.PAGERDUTY_FROM_EMAIL || '').trim());
  const hasCustomBase = Boolean(String(process.env.PAGERDUTY_API_BASE_URL || '').trim());
  return { ready: hasKey, hasFrom, hasCustomBase };
}

function resolveFromEmail(explicitEmail) {
  const email = String(explicitEmail || process.env.PAGERDUTY_FROM_EMAIL || '').trim();
  if (!email) {
    throw new Error('写操作需提供请求头 From 邮箱，请传入 fromEmail 参数或配置环境变量 PAGERDUTY_FROM_EMAIL');
  }
  return email;
}

async function pagerDutyRequest(method, apiPath, options = {}) {
  const token = getPagerDutyToken();
  if (!token) {
    throw new Error('缺少 PagerDuty API 凭据，请配置环境变量 PAGERDUTY_API_KEY');
  }
  const url = buildSafeHttpUrl(getPagerDutyBaseUrl(), apiPath, 'PAGERDUTY_API_BASE_URL');
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (Array.isArray(v)) {
        for (const item of v) {
          url.searchParams.append(k, String(item));
        }
      } else if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }
  }

  const headers = {
    Authorization: `Token token=${token}`,
    Accept: 'application/vnd.pagerduty+json;version=2',
    'User-Agent': 'Reeve-PagerDuty-Plugin/1.1',
  };
  if (options.fromEmail) {
    headers.From = options.fromEmail;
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
    throw new Error(`PagerDuty 网络请求失败：${sanitizePagerDutyMessage(err?.message || err)}`);
  }
  const parsed = await readBoundedJson(res);
  if (!res.ok) {
    const errs = Array.isArray(parsed?.error?.errors) ? parsed.error.errors.join('; ') : '';
    const detail = errs || parsed?.error?.message || res.statusText || '请求失败';
    throw new Error(`PagerDuty API 错误 (${res.status})：${sanitizePagerDutyMessage(detail)}`);
  }
  return parsed || {};
}

function buildPagerDutyPanelResult(state = {}) {
  const envStatus = inspectPagerDutyEnvStatus();
  const lastProbe = state?.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

  let badgeText = envStatus.ready ? '凭据就绪' : '待配置';
  let badgeTone = envStatus.ready ? 'accent' : 'warning';
  if (lastProbe) {
    if (lastProbe.ok) {
      badgeText = lastProbe.count > 0 ? `${lastProbe.count} 起告警` : '已连通';
      badgeTone = lastProbe.count > 0 ? 'danger' : 'success';
    } else {
      badgeText = '诊断异常';
      badgeTone = 'danger';
    }
  }

  const probeChildren = [];
  if (!lastProbe) {
    probeChildren.push({
      type: 'empty',
      title: envStatus.ready ? '尚未执行告警单诊断' : '未检测到 PagerDuty API Key',
      subtitle: envStatus.ready
        ? '点击上方「立即诊断 PagerDuty 告警」拉取当前 triggered/acknowledged 事故单。'
        : '请设置环境变量 PAGERDUTY_API_KEY（写操作另需 PAGERDUTY_FROM_EMAIL）。',
    });
  } else if (!lastProbe.ok) {
    probeChildren.push({
      type: 'text',
      text: `诊断未通过：${lastProbe.error || '未知错误'}`,
      size: 'sm',
      tone: 'danger',
    });
  } else if (Array.isArray(lastProbe.incidents) && lastProbe.incidents.length > 0) {
    for (const inc of lastProbe.incidents) {
      probeChildren.push({
        type: 'list_item',
        title: `#${inc.incidentNumber || inc.id} ${inc.title}`,
        subtitle: inc.service || 'PagerDuty Service',
        meta: inc.status || 'triggered',
        tone: inc.status === 'triggered' ? 'danger' : 'warning',
      });
    }
  } else {
    probeChildren.push({
      type: 'empty',
      title: '一切正常，当前无未处理告警单',
      subtitle: '可使用 list_oncalls 查看当前值班人员排班。',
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
            { type: 'text', text: 'Incidents v2 · On-Call · Notes', size: 'xs', tone: 'muted', grow: 1 },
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
              label: 'API Key 状态',
              value: envStatus.ready ? '已就绪' : '未配置',
              meta: envStatus.hasFrom ? '支持状态更新与笔记写回' : '仅设 API Key 时为只读',
              tone: envStatus.ready ? 'success' : 'warning',
            },
            {
              type: 'stat',
              grow: 1,
              label: '活跃告警单',
              value: lastProbe?.ok ? String(lastProbe.count ?? 0) : '—',
              meta: envStatus.hasCustomBase ? '自定义 API 端点' : '官方 REST v2',
              tone: lastProbe ? (lastProbe.count > 0 ? 'danger' : 'accent') : 'neutral',
            },
          ],
        },
        {
          type: 'button',
          label: '立即诊断 PagerDuty 告警',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        {
          type: 'card',
          title: '活跃告警快照',
          subtitle: lastProbe?.checkedAt ? `检查时间：${lastProbe.checkedAt}` : '点击上方按钮拉取 triggered/acknowledged 事故单',
          gap: 6,
          children: probeChildren,
        },
        {
          type: 'card',
          title: '快捷应急响应指令',
          subtitle: '一键填入对话输入框',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '排查触发中 Incident 与关联代码',
              variant: 'default',
              action: {
                type: 'insert_text',
                text: '请调用 PagerDuty 插件的 list_incidents 与 get_incident 查看当前触发中的告警单详情与备注，并到当前仓库排查对应根因。',
              },
            },
            {
              type: 'button',
              label: '确认接手或回写根因笔记',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请整理本次排障根因与修复验证记录，经我确认 Incident ID 后调用 add_incident_note 并更新状态。',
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
  async list_incidents(args = {}) {
    const statuses =
      Array.isArray(args.statuses) && args.statuses.length > 0
        ? args.statuses
        : ['triggered', 'acknowledged'];
    const limit = Math.min(Math.max(Number(args.limit) || 25, 1), 100);
    const data = await pagerDutyRequest('GET', '/incidents', {
      query: {
        'statuses[]': statuses,
        limit,
      },
    });
    const list = Array.isArray(data?.incidents) ? data.incidents : [];
    return {
      count: list.length,
      incidents: list.map((inc) => ({
        id: inc.id,
        incidentNumber: inc.incident_number ?? null,
        title: inc.title || '',
        status: inc.status || '',
        urgency: inc.urgency || null,
        service: inc.service?.summary || null,
        createdAt: inc.created_at || null,
        htmlUrl: inc.html_url || null,
      })),
    };
  },

  async get_incident(args = {}) {
    const incidentId = String(args.incidentId || '').trim();
    if (!incidentId) throw new Error('incidentId 不能为空');
    const [incRes, notesRes] = await Promise.all([
      pagerDutyRequest('GET', `/incidents/${encodeURIComponent(incidentId)}`),
      pagerDutyRequest('GET', `/incidents/${encodeURIComponent(incidentId)}/notes`).catch(() => ({ notes: [] })),
    ]);
    const inc = incRes.incident || incRes;
    const notes = Array.isArray(notesRes?.notes) ? notesRes.notes : [];
    return {
      id: inc.id || incidentId,
      incidentNumber: inc.incident_number ?? null,
      title: inc.title || '',
      status: inc.status || '',
      urgency: inc.urgency || null,
      service: inc.service?.summary || null,
      assignees: Array.isArray(inc.assignments) ? inc.assignments.map((a) => a.assignee?.summary).filter(Boolean) : [],
      notes: notes.map((n) => ({
        id: n.id,
        author: n.user?.summary || null,
        createdAt: n.created_at || null,
        content: n.content || '',
      })),
    };
  },

  async list_oncalls(args = {}) {
    const limit = Math.min(Math.max(Number(args.limit) || 25, 1), 100);
    const data = await pagerDutyRequest('GET', '/oncalls', { query: { limit } });
    const list = Array.isArray(data?.oncalls) ? data.oncalls : [];
    return {
      count: list.length,
      oncalls: list.map((o) => ({
        user: o.user?.summary || '',
        schedule: o.schedule?.summary || null,
        escalationPolicy: o.escalation_policy?.summary || null,
        escalationLevel: o.escalation_level ?? null,
        start: o.start || null,
        end: o.end || null,
      })),
    };
  },

  async update_incident_status(args = {}) {
    const incidentId = String(args.incidentId || '').trim();
    const status = String(args.status || '').trim();
    if (!incidentId || (status !== 'acknowledged' && status !== 'resolved')) {
      throw new Error('incidentId 为必填，且 status 必须为 acknowledged 或 resolved');
    }
    const fromEmail = resolveFromEmail(args.fromEmail);
    const res = await pagerDutyRequest('PUT', `/incidents/${encodeURIComponent(incidentId)}`, {
      fromEmail,
      body: {
        incident: {
          type: 'incident_reference',
          status,
        },
      },
    });
    const inc = res.incident || {};
    return {
      ok: true,
      id: inc.id || incidentId,
      status: inc.status || status,
    };
  },

  async add_incident_note(args = {}) {
    const incidentId = String(args.incidentId || '').trim();
    const content = String(args.content || '').trim();
    if (!incidentId || !content) throw new Error('incidentId 与 content 均为必填');
    const fromEmail = resolveFromEmail(args.fromEmail);
    const res = await pagerDutyRequest('POST', `/incidents/${encodeURIComponent(incidentId)}/notes`, {
      fromEmail,
      body: { note: { content } },
    });
    const note = res.note || {};
    return {
      ok: true,
      incidentId,
      noteId: note.id || null,
    };
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      return buildPagerDutyPanelResult(state);
    },

    async action(handler, _payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        return buildPagerDutyPanelResult(prevState);
      }

      const checkedAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
      try {
        const res = await tools.list_incidents({ limit: 20 });
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            checkedAt,
            count: res.count,
            incidents: (res.incidents || []).slice(0, 5),
          },
        };
        const rendered = buildPagerDutyPanelResult(nextState);
        return {
          ...rendered,
          toast: `PagerDuty 连通成功，当前活跃告警 ${res.count} 起`,
        };
      } catch (err) {
        const safeErr = sanitizePagerDutyMessage(err?.message || err);
        const nextState = {
          ...prevState,
          lastProbe: { ok: false, checkedAt, error: safeErr },
        };
        const rendered = buildPagerDutyPanelResult(nextState);
        return {
          ...rendered,
          toast: `PagerDuty 诊断未通过：${safeErr}`,
        };
      }
    },
  },
};
