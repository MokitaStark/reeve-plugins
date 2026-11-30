const DEFAULT_BASE_URL = 'https://discord.com/api/v10';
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'DISCORD_API_BASE_URL') {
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
    process.env.DISCORD_API_BASE_URL || DEFAULT_BASE_URL,
    'DISCORD_API_BASE_URL',
  );
}

/** 脱敏 Discord 错误信息中的 Bot Token 与 Webhook URL 凭据。 */
function sanitizeDiscordMessage(raw) {
  let msg = String(raw || '');
  const secrets = [process.env.DISCORD_BOT_TOKEN, process.env.DISCORD_WEBHOOK_URL]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/https?:\/\/[^\s"',)]+\/api\/webhooks\/[^\s"',)]+/gi, 'https://discord.com/api/webhooks/***')
    .replace(/\bBot\s+\S+/gi, 'Bot ***');
}

function inspectDiscordEnvStatus() {
  const botReady = Boolean(String(process.env.DISCORD_BOT_TOKEN || '').trim());
  const webhookReady = Boolean(String(process.env.DISCORD_WEBHOOK_URL || '').trim());
  return {
    botReady,
    webhookReady,
    anyReady: botReady || webhookReady,
  };
}

function assertSafeDiscordWebhookUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('Discord Webhook URL 格式无效');
  }
  const host = u.hostname.toLowerCase();
  if (
    u.protocol !== 'https:' ||
    u.username ||
    u.password ||
    (host !== 'discord.com' && host !== 'discordapp.com' && host !== 'ptb.discord.com' && host !== 'canary.discord.com') ||
    !u.pathname.startsWith('/api/webhooks/') ||
    u.pathname.includes('..')
  ) {
    throw new Error('自定义 webhookUrl 仅允许官方 Discord Webhook 地址（https://discord.com/api/webhooks/...）');
  }
  return u.toString();
}

function buildMessageBody(args) {
  const content = args.content !== undefined ? String(args.content) : '';
  const hasEmbed = Boolean(args.embedTitle || args.embedDescription);
  if (!content.trim() && !hasEmbed) {
    throw new Error('content 与 embedTitle/embedDescription 至少需提供一项');
  }
  const payload = {};
  if (content.trim()) payload.content = content;
  if (args.username) payload.username = String(args.username).trim();
  if (hasEmbed) {
    payload.embeds = [
      {
        title: args.embedTitle ? String(args.embedTitle) : undefined,
        description: args.embedDescription ? String(args.embedDescription) : undefined,
        color: typeof args.embedColor === 'number' ? Math.trunc(args.embedColor) : 0x5865f2,
      },
    ];
  }
  return payload;
}

async function discordBotRequest(method, apiPath, options = {}) {
  const token = String(process.env.DISCORD_BOT_TOKEN || '').trim();
  if (!token) {
    throw new Error('缺少 Discord Bot 令牌，请配置环境变量 DISCORD_BOT_TOKEN');
  }
  const url = buildSafeHttpUrl(apiBase(), apiPath, 'DISCORD_API_BASE_URL');
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }
  }
  const headers = {
    Authorization: `Bot ${token}`,
    Accept: 'application/json',
    'User-Agent': 'Reeve-Discord-Plugin/1.1',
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
    throw new Error(`Discord 网络请求失败：${sanitizeDiscordMessage(err?.message || err)}`);
  }
  if (res.status === 204) return {};
  const parsed = await readBoundedJson(res);
  if (!res.ok) {
    throw new Error(`Discord API 错误 (${res.status})：${sanitizeDiscordMessage(parsed?.message || res.statusText || '请求失败')}`);
  }
  return parsed ?? {};
}

function buildDiscordPanelResult(state = {}) {
  const envStatus = inspectDiscordEnvStatus();
  const lastProbe = state?.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

  let badgeText = envStatus.botReady
    ? 'Bot 就绪'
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
      title: envStatus.botReady
        ? '尚未验证 Discord Bot 连通性'
        : envStatus.webhookReady
          ? '已就绪 Discord Webhook 模式'
          : '未检测到 Discord 凭据',
      subtitle: envStatus.botReady
        ? '点击上方「立即诊断 Discord 连通性」列举 Bot 所在服务器。'
        : envStatus.webhookReady
          ? '当前可直接通过 Webhook 发送通知；读取频道历史需配置 DISCORD_BOT_TOKEN。'
          : '请设置 DISCORD_BOT_TOKEN 或 DISCORD_WEBHOOK_URL。',
    });
  } else if (!lastProbe.ok) {
    probeChildren.push({
      type: 'text',
      text: `探测提示：${lastProbe.error || '未知错误'}`,
      size: 'sm',
      tone: envStatus.webhookReady ? 'warning' : 'danger',
    });
  } else if (Array.isArray(lastProbe.guilds) && lastProbe.guilds.length > 0) {
    for (const g of lastProbe.guilds) {
      probeChildren.push({
        type: 'list_item',
        title: g.name || '未命名服务器',
        subtitle: g.owner ? 'Bot 为服务器创建者' : 'Discord Guild',
        meta: '服务器',
        tone: 'default',
      });
    }
  } else {
    probeChildren.push({
      type: 'empty',
      title: 'Bot 鉴权通过，暂未加入任何服务器',
      subtitle: '请使用 OAuth2 邀请链接将 Bot 添加至目标 Discord 服务器。',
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
            { type: 'text', text: 'Bot v10 · 频道读取 · Embed Webhook', size: 'xs', tone: 'muted', grow: 1 },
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
              label: 'Discord Bot',
              value: envStatus.botReady ? '已就绪' : '未配置',
              meta: lastProbe?.ok ? `可见服务器 ${lastProbe.count ?? 0} 个` : '支持频道读写',
              tone: envStatus.botReady ? 'success' : 'neutral',
            },
            {
              type: 'stat',
              grow: 1,
              label: '群组 Webhook',
              value: envStatus.webhookReady ? '已配置' : '未配置',
              meta: envStatus.webhookReady ? '支持 Text / Embed 通知' : '可选通知通道',
              tone: envStatus.webhookReady ? 'accent' : 'neutral',
            },
          ],
        },
        {
          type: 'button',
          label: '立即诊断 Discord 连通性',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        {
          type: 'card',
          title: '最近诊断快照',
          subtitle: lastProbe?.checkedAt ? `检查时间：${lastProbe.checkedAt}` : '点击上方按钮测试 Bot 服务器连通性',
          gap: 6,
          children: probeChildren,
        },
        {
          type: 'card',
          title: '快捷 Discord 指令',
          subtitle: '一键填入对话输入框',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '阅读研发/社区频道最新消息',
              variant: 'default',
              action: {
                type: 'insert_text',
                text: '请调用 Discord 插件的 list_guilds、list_channels 与 read_messages 汇总近期社区反馈与 Bug 报告。',
              },
            },
            {
              type: 'button',
              label: '发送 Embed 版本发布通知',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请整理本次构建结果或上线变更，起草 Discord Embed 卡片内容并经我确认后调用 send_webhook_message 推送。',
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
  async list_guilds(args = {}) {
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 200);
    const list = await discordBotRequest('GET', '/users/@me/guilds', { query: { limit } });
    const arr = Array.isArray(list) ? list : [];
    return {
      count: arr.length,
      guilds: arr.map((g) => ({
        id: g.id,
        name: g.name || '',
        owner: Boolean(g.owner),
      })),
    };
  },

  async list_channels(args = {}) {
    const guildId = String(args.guildId || '').trim();
    if (!guildId) throw new Error('guildId 不能为空');
    const list = await discordBotRequest('GET', `/guilds/${encodeURIComponent(guildId)}/channels`);
    const arr = Array.isArray(list) ? list : [];
    return {
      guildId,
      count: arr.length,
      channels: arr.map((c) => ({
        id: c.id,
        name: c.name || '',
        type: c.type,
        parentId: c.parent_id || null,
      })),
    };
  },

  async read_messages(args = {}) {
    const channelId = String(args.channelId || '').trim();
    if (!channelId) throw new Error('channelId 不能为空');
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
    const list = await discordBotRequest('GET', `/channels/${encodeURIComponent(channelId)}/messages`, {
      query: { limit },
    });
    const arr = Array.isArray(list) ? list : [];
    return {
      channelId,
      count: arr.length,
      messages: arr.map((m) => ({
        id: m.id,
        author: m.author?.username || null,
        content: m.content || '',
        timestamp: m.timestamp || null,
      })),
    };
  },

  async send_channel_message(args = {}) {
    const channelId = String(args.channelId || '').trim();
    if (!channelId) throw new Error('channelId 不能为空');
    const body = buildMessageBody(args);
    const res = await discordBotRequest('POST', `/channels/${encodeURIComponent(channelId)}/messages`, {
      body,
    });
    return {
      ok: true,
      mode: 'bot',
      channelId,
      messageId: res.id || null,
    };
  },

  async send_webhook_message(args = {}) {
    if (String(args.webhookUrl || '').trim()) {
      throw new Error('出于安全限制，已禁止通过工具参数覆盖 webhookUrl，请改用 DISCORD_WEBHOOK_URL 环境变量配置');
    }
    const webhookUrlRaw = String(process.env.DISCORD_WEBHOOK_URL || '').trim();
    if (!webhookUrlRaw) {
      throw new Error('请先配置 DISCORD_WEBHOOK_URL 环境变量');
    }
    const webhookUrl = assertSafeHttpBaseUrl(webhookUrlRaw, 'DISCORD_WEBHOOK_URL');
    const payload = buildMessageBody(args);
    let res;
    try {
      res = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.timeout(12_000),
      });
    } catch (err) {
      throw new Error(`Discord Webhook 网络请求失败：${sanitizeDiscordMessage(err?.message || err)}`);
    }
    if (!res.ok) {
      const parsed = await readBoundedJson(res).catch(() => null);
      throw new Error(`Discord Webhook 发送失败 (${res.status})：${sanitizeDiscordMessage(parsed?.message || res.statusText)}`);
    }
    return { ok: true, mode: 'webhook' };
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      return buildDiscordPanelResult(state);
    },

    async action(handler, _payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        return buildDiscordPanelResult(prevState);
      }

      const checkedAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
      try {
        const res = await tools.list_guilds({ limit: 20 });
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            checkedAt,
            count: res.count,
            guilds: (res.guilds || []).slice(0, 5),
          },
        };
        const rendered = buildDiscordPanelResult(nextState);
        return {
          ...rendered,
          toast: `Discord Bot 连通成功，共发现 ${res.count} 个服务器`,
        };
      } catch (err) {
        const safeErr = sanitizeDiscordMessage(err?.message || err);
        const nextState = {
          ...prevState,
          lastProbe: { ok: false, checkedAt, error: safeErr },
        };
        const rendered = buildDiscordPanelResult(nextState);
        return {
          ...rendered,
          toast: `Discord 诊断提示：${safeErr}`,
        };
      }
    },
  },
};
