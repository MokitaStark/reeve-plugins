const DEFAULT_BASE_URL = 'https://qyapi.weixin.qq.com';
const DOC_TYPE_MAP = {
  doc: 3,
  sheet: 4,
  smartsheet: 10,
};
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

function assertSafeHttpBaseUrl(rawUrl, label = 'WECOM_API_BASE_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'WECOM_API_BASE_URL') {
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

function apiBase() {
  return assertSafeHttpBaseUrl(
    process.env.WECOM_API_BASE_URL || DEFAULT_BASE_URL,
    'WECOM_API_BASE_URL',
  );
}

/** 脱敏企业微信错误信息中的密钥与 Webhook key，严禁暴露任何凭据明文。 */
function sanitizeWeComMessage(raw) {
  let msg = String(raw || '');
  const secrets = [
    process.env.WECOM_CORP_ID,
    process.env.WECOM_CORP_SECRET,
    process.env.WECOM_WEBHOOK_URL,
    process.env.WECOM_WEBHOOK_KEY,
  ]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/https?:\/\/[^\s"',)]+\/cgi-bin\/webhook\/send[^\s"',)]*/gi, 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=***')
    .replace(/([?&](?:key|corpsecret|access_token)=)[^&\s"',)]+/gi, '$1***');
}

function inspectWeComEnvStatus() {
  const hasCorpId = Boolean(String(process.env.WECOM_CORP_ID || '').trim());
  const hasCorpSecret = Boolean(String(process.env.WECOM_CORP_SECRET || '').trim());
  const appReady = hasCorpId && hasCorpSecret;
  const hasAgentId = Boolean(String(process.env.WECOM_AGENT_ID || '').trim());
  const hasWebhookUrl = Boolean(String(process.env.WECOM_WEBHOOK_URL || '').trim());
  const hasWebhookKey = Boolean(String(process.env.WECOM_WEBHOOK_KEY || '').trim());
  const webhookReady = hasWebhookUrl || hasWebhookKey;
  return {
    appReady,
    hasAgentId,
    webhookReady,
    anyReady: appReady || webhookReady,
  };
}

function assertSafeWeComWebhookUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('企业微信 Webhook URL 格式无效');
  }
  const host = u.hostname.toLowerCase();
  if (
    u.protocol !== 'https:' ||
    u.username ||
    u.password ||
    host !== 'qyapi.weixin.qq.com' ||
    u.pathname !== '/cgi-bin/webhook/send' ||
    !u.searchParams.get('key')
  ) {
    throw new Error('自定义 webhookUrl 仅允许官方企业微信机器人地址（https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...）');
  }
  return u.toString();
}

function extractWeDocText(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) extractWeDocText(item, out);
    return out;
  }
  if (typeof node.content === 'string' && node.content.trim()) {
    out.push(node.content);
  } else if (typeof node.text === 'string' && node.text.trim()) {
    out.push(node.text);
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === 'content' || k === 'text') continue;
    if (v && typeof v === 'object') {
      extractWeDocText(v, out);
    }
  }
  return out;
}

async function getWeComAccessToken() {
  const corpId = String(process.env.WECOM_CORP_ID || '').trim();
  const corpSecret = String(process.env.WECOM_CORP_SECRET || '').trim();
  if (!corpId || !corpSecret) {
    throw new Error('缺少企业微信自建应用凭据，请配置 WECOM_CORP_ID 与 WECOM_CORP_SECRET');
  }
  const url = buildSafeHttpUrl(apiBase(), '/cgi-bin/gettoken', 'WECOM_API_BASE_URL');
  url.searchParams.set('corpid', corpId);
  url.searchParams.set('corpsecret', corpSecret);

  let res;
  try {
    res = await fetch(url.toString(), {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(12_000),
    });
  } catch (err) {
    throw new Error(`获取企业微信 access_token 网络失败：${sanitizeWeComMessage(err?.message || err)}`);
  }
  const parsed = await readBoundedJson(res);
  if (!res.ok || (typeof parsed?.errcode === 'number' && parsed.errcode !== 0) || !parsed?.access_token) {
    throw new Error(`获取企业微信 access_token 失败：${sanitizeWeComMessage(parsed?.errmsg || res.statusText)}`);
  }
  return parsed.access_token;
}

async function weComApiRequest(apiPath, body) {
  const token = await getWeComAccessToken();
  const url = buildSafeHttpUrl(apiBase(), apiPath, 'WECOM_API_BASE_URL');
  url.searchParams.set('access_token', token);
  let res;
  try {
    res = await fetch(url.toString(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        Accept: 'application/json',
      },
      body: JSON.stringify(body || {}),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new Error(`企业微信 API 网络请求失败：${sanitizeWeComMessage(err?.message || err)}`);
  }
  const parsed = await readBoundedJson(res);
  if (!res.ok || (typeof parsed?.errcode === 'number' && parsed.errcode !== 0)) {
    throw new Error(
      `企业微信 API 错误 (${parsed?.errcode ?? res.status})：${sanitizeWeComMessage(parsed?.errmsg || res.statusText || '请求失败')}`,
    );
  }
  return parsed || {};
}

function buildWeComPanelResult(state = {}) {
  const envStatus = inspectWeComEnvStatus();
  const lastProbe = state?.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

  let badgeText = envStatus.appReady
    ? '应用就绪'
    : envStatus.webhookReady
      ? 'Webhook 就绪'
      : '待配置';
  let badgeTone = envStatus.anyReady ? 'accent' : 'warning';
  if (lastProbe) {
    if (lastProbe.ok) {
      badgeText = '已连通';
      badgeTone = 'success';
    } else {
      badgeText = envStatus.webhookReady ? '仅 Webhook' : '诊断异常';
      badgeTone = envStatus.webhookReady ? 'warning' : 'danger';
    }
  }

  const probeChildren = [];
  if (!lastProbe) {
    probeChildren.push({
      type: 'empty',
      title: envStatus.appReady
        ? '尚未验证自建应用连通性'
        : envStatus.webhookReady
          ? '已就绪群机器人 Webhook 模式'
          : '未检测到企业微信凭据',
      subtitle: envStatus.appReady
        ? '点击上方「立即诊断企业微信连通性」测试 access_token 换取。'
        : envStatus.webhookReady
          ? '可直接发送群机器人通知；如需使用微文档或应用消息请补充 WECOM_CORP_ID 与 WECOM_CORP_SECRET。'
          : '请配置 WECOM_WEBHOOK_URL / WECOM_WEBHOOK_KEY 或自建应用凭据。',
    });
  } else if (!lastProbe.ok) {
    probeChildren.push({
      type: 'text',
      text: `诊断提示：${lastProbe.error || '未知错误'}`,
      size: 'sm',
      tone: envStatus.webhookReady ? 'warning' : 'danger',
    });
  } else {
    probeChildren.push({
      type: 'list_item',
      title: '自建应用鉴权通过',
      subtitle: envStatus.hasAgentId ? '已配置 WECOM_AGENT_ID（支持应用消息与 WeDoc）' : '支持 WeDoc 微文档协同（发应用消息需设 WECOM_AGENT_ID）',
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
            { type: 'text', text: '群机器人 · 自建应用 · WeDoc 微文档', size: 'xs', tone: 'muted', grow: 1 },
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
              label: '企业自建应用',
              value: envStatus.appReady ? '已就绪' : '未配置',
              meta: envStatus.appReady ? '支持应用消息与微文档' : '需设 CORP_ID/SECRET',
              tone: envStatus.appReady ? 'success' : 'neutral',
            },
            {
              type: 'stat',
              grow: 1,
              label: '群机器人 Webhook',
              value: envStatus.webhookReady ? '已配置' : '未配置',
              meta: envStatus.webhookReady ? '支持 Text / Markdown 通知' : '可选通知通道',
              tone: envStatus.webhookReady ? 'accent' : 'neutral',
            },
          ],
        },
        {
          type: 'button',
          label: '立即诊断企业微信连通性',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        {
          type: 'card',
          title: '最近诊断快照',
          subtitle: lastProbe?.checkedAt ? `检查时间：${lastProbe.checkedAt}` : '点击上方按钮测试自建应用令牌连通性',
          gap: 6,
          children: probeChildren,
        },
        {
          type: 'card',
          title: '快捷企业微信指令',
          subtitle: '一键填入对话输入框',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '发送研发进度 Markdown 通知',
              variant: 'default',
              action: {
                type: 'insert_text',
                text: '请总结本次提交或测试核心内容为企业微信 Markdown，经我确认后调用 send_webhook_message 发送。',
              },
            },
            {
              type: 'button',
              label: '读取企业微信微文档内容',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用企业微信插件的 get_doc_info 与 read_doc 读取以下 docid 的文档内容并提炼要点：',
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
  async send_webhook_message(args = {}) {
    const content = String(args.content || '').trim();
    if (!content) throw new Error('content 不能为空');

    if (String(args.webhookUrl || '').trim()) {
      throw new Error('出于安全限制，已禁止通过工具参数覆盖 webhookUrl，请改用 WECOM_WEBHOOK_URL / WECOM_WEBHOOK_KEY 环境变量配置');
    }
    const envWebhookUrl = String(process.env.WECOM_WEBHOOK_URL || '').trim();
    const envWebhookKey = String(process.env.WECOM_WEBHOOK_KEY || '').trim();
    const webhookUrl =
      envWebhookUrl ||
      (envWebhookKey ? `${apiBase()}/cgi-bin/webhook/send?key=${encodeURIComponent(envWebhookKey)}` : '');

    if (!webhookUrl) {
      throw new Error('请先配置 WECOM_WEBHOOK_URL 或 WECOM_WEBHOOK_KEY 环境变量');
    }

    const msgType = args.msgType === 'markdown' ? 'markdown' : 'text';
    const payload =
      msgType === 'markdown'
        ? { msgtype: 'markdown', markdown: { content } }
        : {
            msgtype: 'text',
            text: {
              content,
              mentioned_list: Array.isArray(args.mentionedList) ? args.mentionedList : undefined,
              mentioned_mobile_list: Array.isArray(args.mentionedMobileList) ? args.mentionedMobileList : undefined,
            },
          };

    const safeWebhookUrl = assertSafeHttpBaseUrl(webhookUrl, 'WECOM_WEBHOOK_URL');
    let res;
    try {
      res = await fetch(safeWebhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.timeout(12_000),
      });
    } catch (err) {
      throw new Error(`企业微信 Webhook 网络请求失败：${sanitizeWeComMessage(err?.message || err)}`);
    }
    const parsed = await readBoundedJson(res);
    if (!res.ok || (typeof parsed?.errcode === 'number' && parsed.errcode !== 0)) {
      throw new Error(
        `企业微信 Webhook 发送失败：${sanitizeWeComMessage(parsed?.errmsg || res.statusText || '请求失败')}`,
      );
    }
    return { ok: true, mode: 'webhook', msgType };
  },

  async send_app_message(args = {}) {
    const content = String(args.content || '').trim();
    if (!content) throw new Error('content 不能为空');
    const agentId = Number(args.agentId ?? process.env.WECOM_AGENT_ID);
    if (!Number.isInteger(agentId) || agentId <= 0) {
      throw new Error('缺少有效的应用 agentId，请传入参数或在环境变量设置 WECOM_AGENT_ID');
    }

    const msgType = args.msgType === 'markdown' ? 'markdown' : 'text';
    const body = {
      touser: args.toUser || (args.toParty ? undefined : '@all'),
      toparty: args.toParty || undefined,
      msgtype: msgType,
      agentid: agentId,
      ...(msgType === 'markdown' ? { markdown: { content } } : { text: { content } }),
    };

    const res = await weComApiRequest('/cgi-bin/message/send', body);
    return {
      ok: true,
      mode: 'app',
      msgId: res.msgid || null,
      invalidUser: res.invaliduser || null,
    };
  },

  async get_doc_info(args = {}) {
    const docId = String(args.docId || '').trim();
    if (!docId) throw new Error('docId 不能为空');
    const res = await weComApiRequest('/cgi-bin/wedoc/get_doc_base_info', { docid: docId });
    const info = res.doc_base_info || res;
    return {
      docId: info.docid || docId,
      docName: info.doc_name || '',
      docType: info.doc_type ?? null,
      createTime: info.create_time || null,
      modifyTime: info.modify_time || null,
    };
  },

  async read_doc(args = {}) {
    const docId = String(args.docId || '').trim();
    if (!docId) throw new Error('docId 不能为空');
    const res = await weComApiRequest('/cgi-bin/wedoc/document/get', { docid: docId });
    const lines = extractWeDocText(res.document || res, []);
    return {
      docId,
      version: res.version ?? null,
      content: lines.join('\n'),
    };
  },

  async create_doc(args = {}) {
    const docName = String(args.docName || '').trim();
    if (!docName) throw new Error('docName 不能为空');
    const docTypeNum = DOC_TYPE_MAP[String(args.docType || 'doc').toLowerCase()] || 3;
    const body = {
      doc_type: docTypeNum,
      doc_name: docName,
      spaceid: args.spaceId || undefined,
      fatherid: args.fatherId || undefined,
      admin_users: Array.isArray(args.adminUsers) ? args.adminUsers : undefined,
    };
    const res = await weComApiRequest('/cgi-bin/wedoc/create_doc', body);
    return {
      ok: true,
      docId: res.docid || null,
      url: res.url || null,
      docName,
      docType: args.docType || 'doc',
    };
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      return buildWeComPanelResult(state);
    },

    async action(handler, _payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        return buildWeComPanelResult(prevState);
      }
      const checkedAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
      try {
        await getWeComAccessToken();
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            checkedAt,
          },
        };
        const rendered = buildWeComPanelResult(nextState);
        return {
          ...rendered,
          toast: '企业微信自建应用鉴权连通成功',
        };
      } catch (err) {
        const safeErr = sanitizeWeComMessage(err?.message || err);
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: false,
            checkedAt,
            error: safeErr,
          },
        };
        const rendered = buildWeComPanelResult(nextState);
        return {
          ...rendered,
          toast: `企业微信诊断提示：${safeErr}`,
        };
      }
    },
  },
};
