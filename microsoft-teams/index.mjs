const DEFAULT_GRAPH_BASE = 'https://graph.microsoft.com/v1.0';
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

function assertSafeHttpBaseUrl(rawUrl, label = 'TEAMS_GRAPH_BASE_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'TEAMS_GRAPH_BASE_URL') {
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

function getGraphToken() {
  return String(process.env.TEAMS_GRAPH_TOKEN || process.env.MICROSOFT_GRAPH_TOKEN || '').trim();
}

function getGraphBase() {
  return assertSafeHttpBaseUrl(
    process.env.TEAMS_GRAPH_BASE_URL || DEFAULT_GRAPH_BASE,
    'TEAMS_GRAPH_BASE_URL',
  );
}

/** 脱敏错误信息中的 Graph Bearer Token 与 Webhook URL 密钥片段。 */
function sanitizeTeamsMessage(raw) {
  let msg = String(raw || '');
  const secrets = [
    process.env.TEAMS_GRAPH_TOKEN,
    process.env.MICROSOFT_GRAPH_TOKEN,
    process.env.TEAMS_WEBHOOK_URL,
  ]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/https?:\/\/[^\s"',)]+(?:webhook\.office\.com|logic\.azure\.com|api\.powerplatform\.com)\/[^\s"',)]+/gi, 'https://***/teams-webhook/***')
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***');
}

function inspectTeamsEnvStatus() {
  const graphReady = Boolean(getGraphToken());
  const webhookReady = Boolean(String(process.env.TEAMS_WEBHOOK_URL || '').trim());
  return {
    graphReady,
    webhookReady,
    anyReady: graphReady || webhookReady,
  };
}

function assertSafeTeamsWebhookUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('Microsoft Teams Webhook URL 格式无效');
  }
  const host = u.hostname.toLowerCase();
  const isOfficial =
    host.endsWith('.webhook.office.com') ||
    host.endsWith('.logic.azure.com') ||
    host.endsWith('.api.powerplatform.com');
  if (u.protocol !== 'https:' || u.username || u.password || !isOfficial) {
    throw new Error('自定义 webhookUrl 仅允许官方 Teams Webhook 或 Azure Logic Apps Workflow HTTPS 地址');
  }
  return u.toString();
}

function stripHtmlTags(raw) {
  return String(raw || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function graphRequest(method, apiPath, options = {}) {
  const token = getGraphToken();
  if (!token) {
    throw new Error('缺少 Microsoft Graph 令牌，请配置环境变量 TEAMS_GRAPH_TOKEN 或 MICROSOFT_GRAPH_TOKEN');
  }
  const url = buildSafeHttpUrl(getGraphBase(), apiPath, 'TEAMS_GRAPH_BASE_URL');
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
    'User-Agent': 'Reeve-Teams-Plugin/1.1',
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
    throw new Error(`Microsoft Graph 网络请求失败：${sanitizeTeamsMessage(err?.message || err)}`);
  }
  const parsed = await readBoundedJson(res);
  if (!res.ok) {
    const detail = parsed?.error?.message || res.statusText || '请求失败';
    throw new Error(`Microsoft Graph 错误 (${res.status})：${sanitizeTeamsMessage(detail)}`);
  }
  return parsed || {};
}

function buildTeamsPanelResult(state = {}) {
  const envStatus = inspectTeamsEnvStatus();
  const lastProbe = state?.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

  let badgeText = envStatus.graphReady
    ? 'Graph 就绪'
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
      title: envStatus.graphReady
        ? '尚未验证 Microsoft Graph 连通性'
        : envStatus.webhookReady
          ? '已就绪 Teams Webhook 通知模式'
          : '未检测到 Microsoft Teams 凭据',
      subtitle: envStatus.graphReady
        ? '点击上方「立即诊断 Teams 连通性」列举已加入团队。'
        : envStatus.webhookReady
          ? '可直接发送 Adaptive Card；读取团队频道请配置 TEAMS_GRAPH_TOKEN。'
          : '请配置 TEAMS_GRAPH_TOKEN 或 TEAMS_WEBHOOK_URL。',
    });
  } else if (!lastProbe.ok) {
    probeChildren.push({
      type: 'text',
      text: `诊断提示：${lastProbe.error || '未知错误'}`,
      size: 'sm',
      tone: envStatus.webhookReady ? 'warning' : 'danger',
    });
  } else if (Array.isArray(lastProbe.teams) && lastProbe.teams.length > 0) {
    for (const tm of lastProbe.teams) {
      probeChildren.push({
        type: 'list_item',
        title: tm.displayName || '未命名团队',
        subtitle: tm.description || 'Microsoft Teams 团队',
        meta: '团队',
        tone: 'default',
      });
    }
  } else {
    probeChildren.push({
      type: 'empty',
      title: 'Graph 鉴权通过，暂无已加入团队',
      subtitle: '请在 Microsoft Teams 中加入目标团队后再查询频道消息。',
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
            { type: 'text', text: 'Graph API · 频道消息 · Adaptive Card', size: 'xs', tone: 'muted', grow: 1 },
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
              label: 'Graph API 令牌',
              value: envStatus.graphReady ? '已就绪' : '未配置',
              meta: lastProbe?.ok ? `可见团队 ${lastProbe.count ?? 0} 个` : '支持团队频道读写',
              tone: envStatus.graphReady ? 'success' : 'neutral',
            },
            {
              type: 'stat',
              grow: 1,
              label: 'Webhook 卡片',
              value: envStatus.webhookReady ? '已配置' : '未配置',
              meta: envStatus.webhookReady ? '支持 Adaptive Card 推送' : '可选通知通道',
              tone: envStatus.webhookReady ? 'accent' : 'neutral',
            },
          ],
        },
        {
          type: 'button',
          label: '立即诊断 Teams 连通性',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        {
          type: 'card',
          title: '最近诊断快照',
          subtitle: lastProbe?.checkedAt ? `检查时间：${lastProbe.checkedAt}` : '点击上方按钮测试 Microsoft Graph 连通性',
          gap: 6,
          children: probeChildren,
        },
        {
          type: 'card',
          title: '快捷 Teams 指令',
          subtitle: '一键填入对话输入框',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '阅读频道近期消息并总结待办',
              variant: 'default',
              action: {
                type: 'insert_text',
                text: '请调用 Microsoft Teams 插件的 list_teams、list_channels 与 read_channel_messages 提炼近期讨论结论。',
              },
            },
            {
              type: 'button',
              label: '推送 Adaptive Card 状态通知',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请起草一份 Adaptive Card 通知标题与正文，经我确认后调用 send_webhook_card 发送到 Teams。',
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
  async list_teams() {
    const data = await graphRequest('GET', '/me/joinedTeams');
    const items = Array.isArray(data?.value) ? data.value : [];
    return {
      count: items.length,
      teams: items.map((t) => ({
        id: t.id,
        displayName: t.displayName || '',
        description: t.description || '',
      })),
    };
  },

  async list_channels(args = {}) {
    const teamId = String(args.teamId || '').trim();
    if (!teamId) throw new Error('teamId 不能为空');
    const data = await graphRequest('GET', `/teams/${encodeURIComponent(teamId)}/channels`);
    const items = Array.isArray(data?.value) ? data.value : [];
    return {
      teamId,
      count: items.length,
      channels: items.map((c) => ({
        id: c.id,
        displayName: c.displayName || '',
        description: c.description || '',
        membershipType: c.membershipType || null,
      })),
    };
  },

  async read_channel_messages(args = {}) {
    const teamId = String(args.teamId || '').trim();
    const channelId = String(args.channelId || '').trim();
    if (!teamId || !channelId) throw new Error('teamId 与 channelId 均为必填');
    const top = Math.min(Math.max(Number(args.limit) || 20, 1), 50);
    const data = await graphRequest(
      'GET',
      `/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}/messages`,
      { query: { $top: top } },
    );
    const items = Array.isArray(data?.value) ? data.value : [];
    return {
      teamId,
      channelId,
      count: items.length,
      messages: items.map((m) => ({
        id: m.id,
        subject: m.subject || null,
        author: m.from?.user?.displayName || null,
        createdAt: m.createdDateTime || null,
        content: stripHtmlTags(m.body?.content || ''),
      })),
    };
  },

  async send_channel_message(args = {}) {
    const teamId = String(args.teamId || '').trim();
    const channelId = String(args.channelId || '').trim();
    const content = String(args.content || '').trim();
    if (!teamId || !channelId || !content) throw new Error('teamId、channelId 与 content 均为必填');

    const body = {
      body: { contentType: 'text', content },
    };
    if (args.subject) body.subject = String(args.subject).trim();

    const res = await graphRequest(
      'POST',
      `/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}/messages`,
      { body },
    );
    return {
      ok: true,
      mode: 'graph',
      messageId: res.id || null,
    };
  },

  async send_webhook_card(args = {}) {
    const title = String(args.title || '').trim();
    const text = String(args.text || '').trim();
    if (!title || !text) throw new Error('title 与 text 均为必填');

    if (String(args.webhookUrl || '').trim()) {
      throw new Error('出于安全限制，已禁止通过工具参数覆盖 webhookUrl，请改用 TEAMS_WEBHOOK_URL 环境变量配置');
    }
    const webhookUrl = String(process.env.TEAMS_WEBHOOK_URL || '').trim();
    if (!webhookUrl) {
      throw new Error('请先配置 TEAMS_WEBHOOK_URL 环境变量');
    }

    const cardBody = [
      { type: 'TextBlock', size: 'Medium', weight: 'Bolder', text: title, wrap: true },
    ];
    if (args.subtitle) {
      cardBody.push({ type: 'TextBlock', isSubtle: true, spacing: 'None', text: String(args.subtitle), wrap: true });
    }
    cardBody.push({ type: 'TextBlock', text, wrap: true });

    const payload = {
      type: 'message',
      attachments: [
        {
          contentType: 'application/vnd.microsoft.card.adaptive',
          contentUrl: null,
          content: {
            $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
            type: 'AdaptiveCard',
            version: '1.4',
            body: cardBody,
          },
        },
      ],
    };

    const safeWebhookUrl = assertSafeHttpBaseUrl(webhookUrl, 'TEAMS_WEBHOOK_URL');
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
      throw new Error(`Teams Webhook 网络请求失败：${sanitizeTeamsMessage(err?.message || err)}`);
    }
    if (!res.ok) {
      const txt = await readBoundedText(res).catch(() => '');
      throw new Error(`Teams Webhook 发送失败 (${res.status})：${sanitizeTeamsMessage(txt || res.statusText)}`);
    }
    return { ok: true, mode: 'webhook' };
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      return buildTeamsPanelResult(state);
    },

    async action(handler, _payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        return buildTeamsPanelResult(prevState);
      }

      const checkedAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
      try {
        const res = await tools.list_teams();
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            checkedAt,
            count: res.count,
            teams: (res.teams || []).slice(0, 5),
          },
        };
        const rendered = buildTeamsPanelResult(nextState);
        return {
          ...rendered,
          toast: `Microsoft Teams 连通成功，共发现 ${res.count} 个团队`,
        };
      } catch (err) {
        const safeErr = sanitizeTeamsMessage(err?.message || err);
        const nextState = {
          ...prevState,
          lastProbe: { ok: false, checkedAt, error: safeErr },
        };
        const rendered = buildTeamsPanelResult(nextState);
        return {
          ...rendered,
          toast: `Microsoft Teams 诊断提示：${safeErr}`,
        };
      }
    },
  },
};
