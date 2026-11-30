import crypto from 'node:crypto';

const DEFAULT_API_BASE = 'https://api.dingtalk.com';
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

function assertSafeHttpBaseUrl(rawUrl, label = 'DINGTALK_API_BASE_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'DINGTALK_API_BASE_URL') {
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

/** 计算钉钉群机器人加签摘要（HMAC-SHA256 Base64：secret 为密钥，timestampMs + "\n" + secret 为签名串）。 */
export function signDingTalkWebhook(secret, timestampMs) {
  const stringToSign = `${timestampMs}\n${secret}`;
  return crypto.createHmac('sha256', secret).update(stringToSign).digest('base64');
}

function apiBase() {
  return assertSafeHttpBaseUrl(
    process.env.DINGTALK_API_BASE_URL || DEFAULT_API_BASE,
    'DINGTALK_API_BASE_URL',
  );
}

/** 脱敏钉钉错误信息中的密钥与 Webhook token，严禁暴露凭据明文。 */
function sanitizeDingTalkMessage(raw) {
  let msg = String(raw || '');
  const secrets = [
    process.env.DINGTALK_APP_KEY,
    process.env.DINGTALK_APP_SECRET,
    process.env.DINGTALK_WEBHOOK_URL,
    process.env.DINGTALK_WEBHOOK_SECRET,
  ]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/https?:\/\/[^\s"',)]+\/robot\/send[^\s"',)]*/gi, 'https://oapi.dingtalk.com/robot/send?access_token=***')
    .replace(/([?&](?:access_token|sign|appSecret)=)[^&\s"',)]+/gi, '$1***')
    .replace(/\bx-acs-dingtalk-access-token\s*[:=]\s*[^\s"',;)]+/gi, 'x-acs-dingtalk-access-token: ***');
}

function inspectDingTalkEnvStatus() {
  const hasAppKey = Boolean(String(process.env.DINGTALK_APP_KEY || '').trim());
  const hasAppSecret = Boolean(String(process.env.DINGTALK_APP_SECRET || '').trim());
  const appReady = hasAppKey && hasAppSecret;
  const hasUnionId = Boolean(String(process.env.DINGTALK_UNION_ID || '').trim());
  const webhookReady = Boolean(String(process.env.DINGTALK_WEBHOOK_URL || '').trim());
  const webhookSigned = Boolean(String(process.env.DINGTALK_WEBHOOK_SECRET || '').trim());
  return {
    appReady,
    hasUnionId,
    webhookReady,
    webhookSigned,
    anyReady: appReady || webhookReady,
  };
}

function assertSafeDingTalkWebhookUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('钉钉 Webhook URL 格式无效');
  }
  const host = u.hostname.toLowerCase();
  if (
    u.protocol !== 'https:' ||
    u.username ||
    u.password ||
    host !== 'oapi.dingtalk.com' ||
    u.pathname !== '/robot/send' ||
    !u.searchParams.get('access_token')
  ) {
    throw new Error('自定义 webhookUrl 仅允许官方钉钉群机器人地址（https://oapi.dingtalk.com/robot/send?access_token=...）');
  }
  return u.toString();
}

async function getDingTalkAccessToken() {
  const appKey = String(process.env.DINGTALK_APP_KEY || '').trim();
  const appSecret = String(process.env.DINGTALK_APP_SECRET || '').trim();
  if (!appKey || !appSecret) {
    throw new Error('缺少钉钉开放平台应用凭据，请配置 DINGTALK_APP_KEY 与 DINGTALK_APP_SECRET');
  }
  let res;
  try {
    res = await fetch(`${apiBase()}/v1.0/oauth2/accessToken`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ appKey, appSecret }),
      redirect: 'error',
      signal: AbortSignal.timeout(12_000),
    });
  } catch (err) {
    throw new Error(`获取钉钉 accessToken 网络失败：${sanitizeDingTalkMessage(err?.message || err)}`);
  }
  const parsed = await readBoundedJson(res);
  if (!res.ok || !parsed?.accessToken) {
    throw new Error(`获取钉钉 accessToken 失败：${sanitizeDingTalkMessage(parsed?.message || res.statusText)}`);
  }
  return parsed.accessToken;
}

async function dingTalkOpenApi(method, apiPath, body) {
  const accessToken = await getDingTalkAccessToken();
  const url = buildSafeHttpUrl(apiBase(), apiPath, 'DINGTALK_API_BASE_URL');
  let res;
  try {
    res = await fetch(url.toString(), {
      method,
      headers: {
        'x-acs-dingtalk-access-token': accessToken,
        'Content-Type': 'application/json; charset=utf-8',
        Accept: 'application/json',
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new Error(`钉钉 OpenAPI 网络请求失败：${sanitizeDingTalkMessage(err?.message || err)}`);
  }
  const parsed = await readBoundedJson(res);
  if (!res.ok) {
    throw new Error(`钉钉 OpenAPI 错误 (${res.status})：${sanitizeDingTalkMessage(parsed?.message || res.statusText || '请求失败')}`);
  }
  return parsed || {};
}

function buildDingTalkPanelResult(state = {}) {
  const envStatus = inspectDingTalkEnvStatus();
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
        ? '尚未验证钉钉开放平台连通性'
        : envStatus.webhookReady
          ? '已就绪加签群机器人模式'
          : '未检测到钉钉凭据',
      subtitle: envStatus.appReady
        ? '点击上方「立即诊断钉钉连通性」验证 oauth2/accessToken（已设 DINGTALK_UNION_ID 时顺带查询待办）。'
        : envStatus.webhookReady
          ? '可直接发送群消息；如需待办管理请补充 DINGTALK_APP_KEY 与 DINGTALK_APP_SECRET。'
          : '请配置 DINGTALK_WEBHOOK_URL（可选 SECRET）或开放平台应用凭据。',
    });
  } else if (!lastProbe.ok) {
    probeChildren.push({
      type: 'text',
      text: `诊断提示：${lastProbe.error || '未知错误'}`,
      size: 'sm',
      tone: envStatus.webhookReady ? 'warning' : 'danger',
    });
  } else if (Array.isArray(lastProbe.todos) && lastProbe.todos.length > 0) {
    for (const todo of lastProbe.todos) {
      probeChildren.push({
        type: 'list_item',
        title: todo.subject || '未命名待办',
        subtitle: todo.isDone ? '已完成' : '待处理',
        meta: todo.isDone ? '完成' : '待办',
        tone: todo.isDone ? 'success' : 'default',
      });
    }
  } else {
    probeChildren.push({
      type: 'list_item',
      title: '钉钉开放平台 v1.0 鉴权通过',
      subtitle: envStatus.hasUnionId ? '当前用户暂无组织内待办任务' : '如需查看待办概览可配置 DINGTALK_UNION_ID',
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
            { type: 'text', text: '加签群机器人 · 待办 Todo · 群机器人消息', size: 'xs', tone: 'muted', grow: 1 },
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
              label: '开放平台应用',
              value: envStatus.appReady ? '已就绪' : '未配置',
              meta: envStatus.appReady ? '支持待办查询与企业机器人' : '需设 APP_KEY/SECRET',
              tone: envStatus.appReady ? 'success' : 'neutral',
            },
            {
              type: 'stat',
              grow: 1,
              label: '群机器人 Webhook',
              value: envStatus.webhookReady ? '已配置' : '未配置',
              meta: envStatus.webhookReady
                ? envStatus.webhookSigned
                  ? '已启用 HMAC-SHA256 加签'
                  : '免加签通知模式'
                : '可选通知通道',
              tone: envStatus.webhookReady ? 'accent' : 'neutral',
            },
          ],
        },
        {
          type: 'button',
          label: '立即诊断钉钉连通性',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        {
          type: 'card',
          title: '最近诊断快照',
          subtitle: lastProbe?.checkedAt ? `检查时间：${lastProbe.checkedAt}` : '点击上方按钮验证钉钉开放平台连通性',
          gap: 6,
          children: probeChildren,
        },
        {
          type: 'card',
          title: '快捷钉钉指令',
          subtitle: '一键填入对话输入框',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '发送研发进度 Markdown 群通知',
              variant: 'default',
              action: {
                type: 'insert_text',
                text: '请总结当前进展为钉钉 Markdown 格式，经我确认后调用 send_webhook_message 发送通知。',
              },
            },
            {
              type: 'button',
              label: '查看并补充我的钉钉待办',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用钉钉插件的 list_todos 查看我当前的待办任务列表，并把这次讨论的后续事项整理后确认创建。',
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
      throw new Error('出于安全限制，已禁止通过工具参数覆盖 webhookUrl，请改用 DINGTALK_WEBHOOK_URL 环境变量配置');
    }
    const envUrl = String(process.env.DINGTALK_WEBHOOK_URL || '').trim();
    const baseWebhook = envUrl ? assertSafeHttpBaseUrl(envUrl, 'DINGTALK_WEBHOOK_URL') : '';
    if (!baseWebhook) {
      throw new Error('请先配置 DINGTALK_WEBHOOK_URL 环境变量');
    }

    const url = new URL(baseWebhook);
    const secret = String(process.env.DINGTALK_WEBHOOK_SECRET || '').trim();
    if (secret) {
      const ts = String(Date.now());
      url.searchParams.set('timestamp', ts);
      url.searchParams.set('sign', signDingTalkWebhook(secret, ts));
    }

    const msgType = args.msgType || (args.title ? 'markdown' : 'text');
    const at = {
      atMobiles: Array.isArray(args.atMobiles) ? args.atMobiles : undefined,
      isAtAll: Boolean(args.isAtAll),
    };
    const payload =
      msgType === 'markdown'
        ? {
            msgtype: 'markdown',
            markdown: {
              title: String(args.title || 'Reeve 通知').trim(),
              text: content,
            },
            at,
          }
        : {
            msgtype: 'text',
            text: { content },
            at,
          };

    let res;
    try {
      res = await fetch(url.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.timeout(12_000),
      });
    } catch (err) {
      throw new Error(`钉钉 Webhook 网络请求失败：${sanitizeDingTalkMessage(err?.message || err)}`);
    }
    const parsed = await readBoundedJson(res);
    if (!res.ok || (typeof parsed?.errcode === 'number' && parsed.errcode !== 0)) {
      throw new Error(
        `钉钉 Webhook 发送失败：${sanitizeDingTalkMessage(parsed?.errmsg || res.statusText || '请求失败')}`,
      );
    }
    return {
      ok: true,
      mode: 'webhook',
      msgType,
      signed: Boolean(secret),
    };
  },

  async list_todos(args = {}) {
    const unionId = String(args.unionId || process.env.DINGTALK_UNION_ID || '').trim();
    if (!unionId) {
      throw new Error('缺少目标用户 unionId，请传入参数或在环境变量设置 DINGTALK_UNION_ID');
    }
    const body = {};
    if (typeof args.isDone === 'boolean') body.isDone = args.isDone;
    if (args.nextToken) body.nextToken = String(args.nextToken).trim();

    const data = await dingTalkOpenApi('POST', `/v1.0/todo/users/${encodeURIComponent(unionId)}/org/tasks/query`, body);
    const cards = Array.isArray(data?.todoCards) ? data.todoCards : [];
    return {
      unionId,
      count: cards.length,
      totalCount: data?.totalCount ?? cards.length,
      nextToken: data?.nextToken || null,
      todos: cards.map((t) => ({
        taskId: t.taskId || null,
        subject: t.subject || '',
        isDone: Boolean(t.isDone),
        priority: t.priority ?? null,
        dueTime: t.dueTime ?? null,
      })),
    };
  },

  async create_todo(args = {}) {
    const subject = String(args.subject || '').trim();
    if (!subject) throw new Error('subject 不能为空');
    const unionId = String(args.unionId || process.env.DINGTALK_UNION_ID || '').trim();
    if (!unionId) {
      throw new Error('缺少目标用户 unionId，请传入参数或在环境变量设置 DINGTALK_UNION_ID');
    }
    const body = {
      subject,
      description: args.description ? String(args.description) : undefined,
      dueTime: typeof args.dueTimeMs === 'number' ? Math.trunc(args.dueTimeMs) : undefined,
      creatorId: unionId,
      executorIds: [unionId],
    };
    const res = await dingTalkOpenApi('POST', `/v1.0/todo/users/${encodeURIComponent(unionId)}/tasks`, body);
    return {
      ok: true,
      id: res.id || null,
      subject: res.subject || subject,
      unionId,
    };
  },

  async send_robot_group_message(args = {}) {
    const openConversationId = String(args.openConversationId || '').trim();
    const robotCode = String(args.robotCode || '').trim();
    if (!openConversationId || !robotCode) {
      throw new Error('openConversationId 与 robotCode 均为必填');
    }
    const msgParam =
      typeof args.msgParam === 'string' ? args.msgParam : JSON.stringify(args.msgParam ?? {});
    const res = await dingTalkOpenApi('POST', '/v1.0/robot/groupMessages/send', {
      openConversationId,
      robotCode,
      msgKey: String(args.msgKey || 'sampleText').trim() || 'sampleText',
      msgParam,
    });
    return {
      ok: true,
      processQueryKey: res.processQueryKey || null,
    };
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      return buildDingTalkPanelResult(state);
    },

    async action(handler, _payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        return buildDingTalkPanelResult(prevState);
      }

      const checkedAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
      try {
        await getDingTalkAccessToken();
        let todos = [];
        let todoCount = 0;
        if (String(process.env.DINGTALK_UNION_ID || '').trim()) {
          const res = await tools.list_todos({});
          todoCount = res.count;
          todos = (res.todos || []).slice(0, 5);
        }
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            checkedAt,
            todoCount,
            todos,
          },
        };
        const rendered = buildDingTalkPanelResult(nextState);
        return {
          ...rendered,
          toast: todos.length > 0 ? `钉钉连通成功，拉取到 ${todoCount} 条待办` : '钉钉开放平台连通成功',
        };
      } catch (err) {
        const safeErr = sanitizeDingTalkMessage(err?.message || err);
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: false,
            checkedAt,
            error: safeErr,
          },
        };
        const rendered = buildDingTalkPanelResult(nextState);
        return {
          ...rendered,
          toast: `钉钉诊断提示：${safeErr}`,
        };
      }
    },
  },
};
