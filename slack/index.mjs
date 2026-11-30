/** 仅做布尔环境变量自检，严禁返回明文令牌。 */
function inspectSlackEnvStatus() {
  const ready = Boolean(String(process.env.SLACK_BOT_TOKEN || '').trim());
  const hasCustomBase = Boolean(String(process.env.SLACK_API_BASE_URL || '').trim());
  return { ready, hasCustomBase };
}

/** 构建 Slack 右侧栏声明式视图节点树。 */
function buildSlackPanelResult(state = {}) {
  const envStatus = inspectSlackEnvStatus();
  const lastProbe = state?.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

  let badgeText = envStatus.ready ? '令牌就绪' : '待配置';
  let badgeTone = envStatus.ready ? 'accent' : 'warning';
  if (lastProbe) {
    if (lastProbe.ok) {
      badgeText = '已连通';
      badgeTone = 'success';
    } else {
      badgeText = '诊断异常';
      badgeTone = 'danger';
    }
  }

  const probeChildren = [];
  if (!lastProbe) {
    probeChildren.push({
      type: 'empty',
      title: envStatus.ready ? '尚未执行频道连通性探测' : '未检测到 SLACK_BOT_TOKEN',
      subtitle: envStatus.ready
        ? '点击上方「立即诊断」获取机器人可访问的活跃频道。'
        : '请在运行环境中配置 SLACK_BOT_TOKEN 后重试。',
    });
  } else if (!lastProbe.ok) {
    probeChildren.push({
      type: 'text',
      text: `诊断未通过：${lastProbe.error || '未知错误'}`,
      size: 'sm',
      tone: 'danger',
    });
  } else if (Array.isArray(lastProbe.channels) && lastProbe.channels.length > 0) {
    for (const ch of lastProbe.channels) {
      probeChildren.push({
        type: 'list_item',
        title: `#${ch.name || ch.id}`,
        subtitle: ch.isPrivate ? '私有频道' : '公开频道',
        meta: `${ch.numMembers ?? 0} 人`,
        tone: 'default',
      });
    }
  } else {
    probeChildren.push({
      type: 'empty',
      title: '连接正常，暂无可见频道',
      subtitle: '请邀请 Slack 机器人加入目标频道后再读取消息。',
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
            { type: 'text', text: '频道巡检 · 历史讨论与线程通知', size: 'xs', tone: 'muted', grow: 1 },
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
              grow: 1,
              label: 'Bot 令牌状态',
              value: envStatus.ready ? '已就绪' : '未配置',
              meta: envStatus.ready ? 'SLACK_BOT_TOKEN' : '缺少环境变量',
              tone: envStatus.ready ? 'success' : 'warning',
            },
            {
              type: 'stat',
              grow: 1,
              label: '可访问频道',
              value: lastProbe?.ok ? String(lastProbe.count ?? 0) : '—',
              meta: lastProbe
                ? lastProbe.ok
                  ? '最近一次探测频道数'
                  : '上次探测失败'
                : envStatus.hasCustomBase
                  ? '自定义 API 端点'
                  : 'Slack Web API',
              tone: lastProbe ? (lastProbe.ok ? 'accent' : 'danger') : 'neutral',
            },
          ],
        },
        {
          type: 'button',
          label: '立即诊断 Slack 频道连通性',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        {
          type: 'card',
          title: '频道探测结果',
          subtitle: lastProbe?.checkedAt ? `检查时间：${lastProbe.checkedAt}` : '点击上方按钮拉取可见频道概览',
          gap: 6,
          children: probeChildren,
        },
        {
          type: 'card',
          title: '快捷消息指令',
          subtitle: '一键填入对话输入框',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '汇总研发频道最新讨论',
              variant: 'default',
              action: {
                type: 'insert_text',
                text: '请先调用 Slack 插件的 list_channels 查看可访问频道，再读取研发频道的最近 20 条消息并总结要点。',
              },
            },
            {
              type: 'button',
              label: '排查告警频道异常记录',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请在 Slack 频道列表中定位告警或运维频道，读取最近报错讨论并结合当前代码库定位根因。',
              },
            },
            {
              type: 'button',
              label: '起草发布/构建进度通知',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请根据当前任务改动与验证结果起草一段简洁的 Slack mrkdwn 进度通知，与我确认目标频道后再调用 post_message 发送。',
              },
            },
          ],
        },
      ],
    },
  };
}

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

function assertSafeHttpBaseUrl(rawUrl, label = 'SLACK_API_BASE_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'SLACK_API_BASE_URL') {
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

function sanitizeSlackMessage(raw) {
  let msg = String(raw || '');
  const token = String(process.env.SLACK_BOT_TOKEN || '').trim();
  if (token.length >= 4) {
    msg = msg.split(token).join('***');
  }
  return msg
    .replace(/\bxox[a-zA-Z]-[A-Za-z0-9-]+/g, 'xox*-***')
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***');
}

async function slackRequest(_args, method, apiPath, options = {}) {
  const token = String(process.env.SLACK_BOT_TOKEN || '').trim();
  if (!token) {
    throw new Error('缺少 Slack Bot 令牌，请配置环境变量 SLACK_BOT_TOKEN');
  }
  const url = buildSafeHttpUrl(
    process.env.SLACK_API_BASE_URL || 'https://slack.com/api',
    apiPath,
    'SLACK_API_BASE_URL',
  );
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
  }
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'User-Agent': 'Reeve-Slack-Plugin/1.1',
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
    throw new Error(`Slack 网络请求失败：${sanitizeSlackMessage(err?.message || err)}`);
  }
  const parsed = await readBoundedJson(res);
  if (!res.ok || !parsed?.ok) {
    throw new Error(`Slack API 错误 (${res.status})：${sanitizeSlackMessage(parsed?.error || res.statusText || '请求失败')}`);
  }
  return parsed;
}

export async function activate() {}
export async function deactivate() {}

export const tools = {
  async list_channels(args = {}) {
    const data = await slackRequest(args, 'GET', '/conversations.list', {
      query: {
        types: args.types || 'public_channel,private_channel',
        limit: Math.min(Math.max(Number(args.limit) || 50, 1), 200),
        exclude_archived: 'true',
      },
    });
    const channels = Array.isArray(data.channels) ? data.channels : [];
    return {
      count: channels.length,
      channels: channels.map((c) => ({
        id: c.id,
        name: c.name,
        isPrivate: Boolean(c.is_private),
        numMembers: c.num_members ?? 0,
        topic: c.topic?.value || '',
      })),
    };
  },

  async read_messages(args = {}) {
    const channel = String(args.channel || '').trim();
    if (!channel) throw new Error('channel 不能为空');
    const data = await slackRequest(args, 'GET', '/conversations.history', {
      query: {
        channel,
        limit: Math.min(Math.max(Number(args.limit) || 20, 1), 100),
      },
    });
    const messages = Array.isArray(data.messages) ? data.messages : [];
    return {
      channel,
      count: messages.length,
      messages: messages.map((m) => ({
        ts: m.ts,
        user: m.user || m.bot_id || null,
        text: m.text || '',
        threadTs: m.thread_ts || null,
        replyCount: m.reply_count ?? 0,
      })),
    };
  },

  async post_message(args = {}) {
    const channel = String(args.channel || '').trim();
    const text = String(args.text || '').trim();
    if (!channel || !text) throw new Error('channel 与 text 均为必填');
    const data = await slackRequest(args, 'POST', '/chat.postMessage', {
      body: {
        channel,
        text,
        thread_ts: args.threadTs || undefined,
      },
    });
    return {
      ok: true,
      channel: data.channel || channel,
      ts: data.ts || null,
    };
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      return buildSlackPanelResult(state);
    },

    async action(handler, _payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        return buildSlackPanelResult(prevState);
      }

      const checkedAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
      try {
        const res = await tools.list_channels({ limit: 20 });
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            checkedAt,
            count: res.count,
            channels: (res.channels || []).slice(0, 5).map((c) => ({
              id: c.id,
              name: c.name,
              isPrivate: c.isPrivate,
              numMembers: c.numMembers,
            })),
          },
        };
        const rendered = buildSlackPanelResult(nextState);
        return {
          ...rendered,
          toast: `Slack 连通成功，共发现 ${res.count} 个频道`,
        };
      } catch (err) {
        const safeErr = sanitizeSlackMessage(err?.message || err);
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: false,
            checkedAt,
            error: safeErr,
          },
        };
        const rendered = buildSlackPanelResult(nextState);
        return {
          ...rendered,
          toast: `Slack 诊断未通过：${safeErr}`,
        };
      }
    },
  },
};
