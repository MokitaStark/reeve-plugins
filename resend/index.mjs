const DEFAULT_BASE_URL = 'https://api.resend.com';
const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const EMAIL_ADDRESS_RE = /^(?:[^<>\r\n]+\s*<[^\s@<>\r\n]+@[^\s@<>\r\n]+\.[^\s@<>\r\n]+>|[^\s@<>\r\n]+@[^\s@<>\r\n]+\.[^\s@<>\r\n]+)$/;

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

function assertSafeHttpBaseUrl(rawUrl, label = 'RESEND_API_BASE_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'RESEND_API_BASE_URL') {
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
      throw new Error(`Resend API 返回了非 JSON 响应 (HTTP ${res.status})`);
    }
    return null;
  }
}

function resolveApiKey() {
  return String(process.env.RESEND_API_KEY || process.env.RESEND_TOKEN || '').trim();
}

/** 脱敏 Resend 报错、正文链接令牌与 API Key 明文。 */
export function sanitizeResendMessage(raw) {
  let msg = String(raw || '');
  const secrets = [process.env.RESEND_API_KEY, process.env.RESEND_TOKEN]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***')
    .replace(/\bre_[A-Za-z0-9_-]{8,}/g, 're_***')
    .replace(/([?&](?:token|code|secret|signature|access_token)=)[^&\s"'<>)]+/gi, '$1***');
}

function assertSafeIdentifier(raw, label) {
  const val = String(raw || '').trim();
  if (!val || /[\x00-\x1f\x7f/\\]/.test(val) || val.includes('..')) {
    throw new Error(`${label} 格式无效`);
  }
  return val;
}

function assertValidEmailHeader(raw, label) {
  const s = String(raw || '').trim();
  if (!s || /[\r\n\0]/.test(s) || !EMAIL_ADDRESS_RE.test(s)) {
    throw new Error(`${label} 邮箱地址格式无效`);
  }
  return s;
}

async function resendRequest(method, apiPath, options = {}) {
  const apiKey = resolveApiKey();
  if (!apiKey) {
    throw new Error('缺少 Resend API Key，请配置环境变量 RESEND_API_KEY');
  }
  const base = assertSafeHttpBaseUrl(process.env.RESEND_API_BASE_URL || DEFAULT_BASE_URL, 'RESEND_API_BASE_URL');
  const url = buildSafeHttpUrl(base, apiPath, 'RESEND_API_BASE_URL');
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }
  }

  const headers = {
    Authorization: `Bearer ${apiKey}`,
    Accept: 'application/json',
    'User-Agent': 'Reeve-Resend-Plugin/1.0',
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
    throw new Error(`Resend 网络请求失败：${sanitizeResendMessage(err?.message || err)}`);
  }

  const parsed = await readBoundedJson(res);
  if (!res.ok) {
    const detail = parsed?.message || parsed?.name || parsed?.error || res.statusText || '请求失败';
    throw new Error(`Resend API 错误 (${res.status})：${sanitizeResendMessage(detail)}`);
  }
  return parsed || {};
}

function diagnoseDomainRecords(records) {
  const list = Array.isArray(records) ? records : [];
  const summary = { dkim: 'missing', spf: 'missing', dmarc: 'missing', failedRecords: [] };
  for (const rec of list) {
    const label = `${rec?.record || ''} ${rec?.name || ''} ${rec?.type || ''}`.toUpperCase();
    const status = String(rec?.status || 'unknown').toLowerCase();
    if (label.includes('DKIM') || label.includes('_DOMAINKEY')) {
      summary.dkim = status === 'verified' ? 'verified' : status;
    } else if (label.includes('SPF') || rec?.type === 'MX') {
      if (summary.spf !== 'verified') summary.spf = status;
    } else if (label.includes('DMARC') || label.includes('_DMARC')) {
      summary.dmarc = status;
    }
    if (status !== 'verified') {
      summary.failedRecords.push({
        record: rec?.record || null,
        type: rec?.type || null,
        name: rec?.name || null,
        status,
      });
    }
  }
  return summary;
}

function buildResendPanelResult(state = {}) {
  const ready = Boolean(resolveApiKey());
  const defaultFrom = String(process.env.RESEND_FROM_EMAIL || '').trim();
  const lastProbe = state?.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

  let badgeText = ready ? '凭据就绪' : '待配置';
  let badgeTone = ready ? 'accent' : 'warning';
  if (lastProbe) {
    if (lastProbe.ok) {
      badgeText = lastProbe.unverifiedDomains > 0 ? `${lastProbe.unverifiedDomains} 域名待验证` : '已连通';
      badgeTone = lastProbe.unverifiedDomains > 0 ? 'warning' : 'success';
    } else {
      badgeText = '诊断异常';
      badgeTone = 'danger';
    }
  }

  const probeChildren = [];
  if (!lastProbe) {
    probeChildren.push({
      type: 'empty',
      title: ready ? '尚未检查 Resend 域名与发信状态' : '未检测到 RESEND_API_KEY',
      subtitle: ready
        ? '点击上方「诊断 Resend 域名与发信状态」拉取域名验证健康度与近期邮件事件。'
        : '请在运行环境中设置 RESEND_API_KEY（可选 RESEND_FROM_EMAIL）后再试。',
    });
  } else if (!lastProbe.ok) {
    probeChildren.push({
      type: 'text',
      text: `诊断未通过：${lastProbe.error || '未知错误'}`,
      size: 'sm',
      tone: 'danger',
    });
  } else {
    probeChildren.push({
      type: 'list_item',
      title: `域名 ${lastProbe.verifiedDomains}/${lastProbe.totalDomains} 已验证 · 近期邮件 ${lastProbe.recentEmails} 封`,
      subtitle:
        lastProbe.bouncedCount > 0
          ? `发现 ${lastProbe.bouncedCount} 封退信/投诉邮件，建议立即排查`
          : '近期发信投递状态正常',
      meta: lastProbe.bouncedCount > 0 ? '需排查' : '健康',
      tone: lastProbe.bouncedCount > 0 || lastProbe.unverifiedDomains > 0 ? 'warning' : 'success',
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
            { type: 'text', text: 'Domains · DKIM/SPF · Deliverability', size: 'xs', tone: 'muted', grow: 1 },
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
              label: '发信鉴权',
              value: ready ? '已就绪' : '未配置',
              meta: defaultFrom ? `默认发件人已配置` : '需设 RESEND_API_KEY',
              tone: ready ? 'success' : 'warning',
            },
            {
              type: 'stat',
              grow: 1,
              label: '已验证域名 / 退信',
              value: lastProbe?.ok ? `${lastProbe.verifiedDomains}/${lastProbe.totalDomains} · ${lastProbe.bouncedCount}` : '—',
              meta: 'Resend REST API',
              tone: lastProbe ? (lastProbe.ok ? 'accent' : 'danger') : 'neutral',
            },
          ],
        },
        {
          type: 'button',
          label: '诊断 Resend 域名与发信状态',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        {
          type: 'card',
          title: '最近诊断快照',
          subtitle: lastProbe?.checkedAt ? `检查时间：${lastProbe.checkedAt}` : '点击上方按钮发起只读域名与发信检查',
          gap: 6,
          children: probeChildren,
        },
        {
          type: 'card',
          title: '快捷邮件运维指令',
          subtitle: '一键填入对话输入框',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '检查域名 DKIM / SPF / DMARC 状态',
              variant: 'default',
              action: {
                type: 'insert_text',
                text: '请调用 Resend 插件的 list_domains 检查所有发信域名的验证状态及未通过的 DKIM/SPF/DMARC 记录：',
              },
            },
            {
              type: 'button',
              label: '排查近期退信与投递延迟邮件',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 Resend 插件的 list_emails 与 get_email 排查近期 bounced/complained/delivery_delayed 邮件原因：',
              },
            },
            {
              type: 'button',
              label: '发送受控测试通知邮件',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请先与我确认发件人、收件人与主题，然后调用 Resend 插件的 send_email 发送测试邮件：',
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
  async list_domains(args = {}) {
    const domainId = String(args.domainId || '').trim();
    if (domainId) {
      const safeId = assertSafeIdentifier(domainId, 'domainId');
      const d = await resendRequest('GET', `/domains/${encodeURIComponent(safeId)}`);
      const records = Array.isArray(d?.records) ? d.records : [];
      return {
        domain: {
          id: d.id || safeId,
          name: d.name || '',
          status: d.status || 'unknown',
          region: d.region || null,
          createdAt: d.created_at || null,
          records: records.map((r) => ({
            record: r.record || null,
            name: r.name || null,
            type: r.type || null,
            status: r.status || null,
            ttl: r.ttl || null,
            priority: r.priority ?? null,
          })),
          diagnosis: diagnoseDomainRecords(records),
        },
      };
    }

    const res = await resendRequest('GET', '/domains');
    const list = Array.isArray(res?.data) ? res.data : Array.isArray(res) ? res : [];
    return {
      count: list.length,
      domains: list.map((d) => ({
        id: d.id || null,
        name: d.name || '',
        status: d.status || 'unknown',
        region: d.region || null,
        createdAt: d.created_at || null,
      })),
    };
  },

  async list_emails(args = {}) {
    const limit = Math.min(Math.max(Math.floor(Number(args.limit) || 20), 1), 100);
    const res = await resendRequest('GET', '/emails', {
      query: {
        limit,
        after: String(args.after || '').trim() || undefined,
        before: String(args.before || '').trim() || undefined,
      },
    });
    const list = Array.isArray(res?.data) ? res.data : Array.isArray(res) ? res : [];
    return {
      count: list.length,
      hasMore: Boolean(res?.has_more),
      emails: list.map((m) => ({
        id: m.id || null,
        from: m.from || null,
        to: Array.isArray(m.to) ? m.to : [],
        subject: sanitizeResendMessage(m.subject || ''),
        lastEvent: m.last_event || null,
        createdAt: m.created_at || null,
      })),
    };
  },

  async get_email(args = {}) {
    const emailId = assertSafeIdentifier(args.emailId, 'emailId');
    const m = await resendRequest('GET', `/emails/${encodeURIComponent(emailId)}`);
    return {
      email: {
        id: m.id || emailId,
        from: m.from || null,
        to: Array.isArray(m.to) ? m.to : [],
        cc: Array.isArray(m.cc) ? m.cc : [],
        subject: sanitizeResendMessage(m.subject || ''),
        lastEvent: m.last_event || null,
        createdAt: m.created_at || null,
        scheduledAt: m.scheduled_at || null,
        textPreview: m.text ? sanitizeResendMessage(String(m.text)).slice(0, 600) : null,
      },
    };
  },

  async list_api_keys() {
    const res = await resendRequest('GET', '/api-keys');
    const list = Array.isArray(res?.data) ? res.data : Array.isArray(res) ? res : [];
    return {
      count: list.length,
      apiKeys: list.map((k) => ({
        id: k.id || null,
        name: k.name || '',
        createdAt: k.created_at || null,
      })),
    };
  },

  async send_email(args = {}) {
    const fromRaw = String(args.from || process.env.RESEND_FROM_EMAIL || '').trim();
    if (!fromRaw) {
      throw new Error('缺少发件人 from，请传入参数或配置环境变量 RESEND_FROM_EMAIL');
    }
    const from = assertValidEmailHeader(fromRaw, 'from');
    if (!Array.isArray(args.to) || args.to.length === 0 || args.to.length > 20) {
      throw new Error('to 必须为 1~20 个有效收件人邮箱数组');
    }
    const to = args.to.map((addr) => assertValidEmailHeader(addr, 'to'));
    const subject = String(args.subject || '').trim();
    if (!subject || /[\r\n\0]/.test(subject)) {
      throw new Error('subject 不能为空且禁止包含换行符');
    }
    const text = typeof args.text === 'string' && args.text.trim() ? args.text : undefined;
    const html = typeof args.html === 'string' && args.html.trim() ? args.html : undefined;
    if (!text && !html) {
      throw new Error('text 与 html 正文至少需要提供其一');
    }
    const body = { from, to, subject };
    if (text) body.text = text;
    if (html) body.html = html;
    if (Array.isArray(args.cc) && args.cc.length > 0) {
      body.cc = args.cc.slice(0, 10).map((addr) => assertValidEmailHeader(addr, 'cc'));
    }
    if (Array.isArray(args.bcc) && args.bcc.length > 0) {
      body.bcc = args.bcc.slice(0, 10).map((addr) => assertValidEmailHeader(addr, 'bcc'));
    }
    if (args.replyTo) {
      body.reply_to = assertValidEmailHeader(args.replyTo, 'replyTo');
    }

    const res = await resendRequest('POST', '/emails', { body });
    return {
      ok: true,
      id: res.id || null,
      from,
      toCount: to.length,
      subject,
    };
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      return buildResendPanelResult(state);
    },

    async action(handler, _payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        return buildResendPanelResult(prevState);
      }
      const checkedAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
      try {
        const [domainsRes, emailsRes] = await Promise.all([
          tools.list_domains({}),
          tools.list_emails({ limit: 10 }).catch(() => ({ count: 0, emails: [] })),
        ]);
        const verifiedDomains = domainsRes.domains.filter((d) => String(d.status).toLowerCase() === 'verified').length;
        const unverifiedDomains = domainsRes.count - verifiedDomains;
        const bouncedCount = emailsRes.emails.filter((m) =>
          ['bounced', 'complained', 'delivery_delayed'].includes(String(m.lastEvent || '').toLowerCase()),
        ).length;
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            checkedAt,
            totalDomains: domainsRes.count,
            verifiedDomains,
            unverifiedDomains,
            recentEmails: emailsRes.count,
            bouncedCount,
          },
        };
        const rendered = buildResendPanelResult(nextState);
        return {
          ...rendered,
          toast: `Resend 连通成功：${verifiedDomains}/${domainsRes.count} 域名已验证，近期异常邮件 ${bouncedCount} 封`,
        };
      } catch (err) {
        const safeErr = sanitizeResendMessage(err?.message || err);
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: false,
            checkedAt,
            error: safeErr,
          },
        };
        const rendered = buildResendPanelResult(nextState);
        return {
          ...rendered,
          toast: `Resend 诊断未通过：${safeErr}`,
        };
      }
    },
  },
};
