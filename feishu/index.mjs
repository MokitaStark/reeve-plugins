import crypto from 'node:crypto';

/** 计算飞书自定义机器人 Webhook 签名（timestamp + "\n" + secret 作为密钥做 HmacSHA256）。 */
export function signFeishuWebhook(secret, timestampSec) {
  const stringToSign = `${timestampSec}\n${secret}`;
  return crypto.createHmac('sha256', stringToSign).digest('base64');
}

/**
 * 解析飞书云文档 / 知识库 / 多维表格链接或裸 Token。
 * 支持 *.feishu.cn 與 *.larksuite.com 域名。
 */
export function parseFeishuUrl(raw) {
  const input = String(raw || '').trim();
  if (!input) {
    throw new Error('飞书文档标识或链接不能为空');
  }

  if (/^https?:\/\//i.test(input)) {
    let parsed;
    try {
      parsed = new URL(input);
    } catch {
      throw new Error('飞书链接格式无效');
    }
    const host = parsed.hostname.toLowerCase();
    const isOfficial =
      host === 'feishu.cn' ||
      host.endsWith('.feishu.cn') ||
      host === 'larksuite.com' ||
      host.endsWith('.larksuite.com');
    if (!isOfficial) {
      throw new Error('仅支持官方飞书/Lark 文档链接（*.feishu.cn / *.larksuite.com）');
    }
    const segs = parsed.pathname.split('/').filter(Boolean);
    const knownKinds = new Set(['docx', 'wiki', 'base', 'sheets', 'docs']);
    let kind = 'raw';
    let token = '';
    for (let i = 0; i < segs.length - 1; i++) {
      const seg = segs[i].toLowerCase();
      if (knownKinds.has(seg)) {
        kind = seg === 'docs' ? 'docx' : seg;
        token = decodeURIComponent(segs[i + 1]);
        break;
      }
    }
    if (!token) {
      throw new Error('无法从该飞书链接中提取文档或知识库 Token');
    }
    const tableId = parsed.searchParams.get('table') || null;
    const viewId = parsed.searchParams.get('view') || null;
    return { kind, token, tableId, viewId };
  }

  return {
    kind: 'raw',
    token: input,
    tableId: null,
    viewId: null,
  };
}

/** 脱敏飞书错误信息中的凭据与 Webhook 地址，严禁暴露任何密钥明文。 */
function sanitizeFeishuMessage(raw) {
  let msg = String(raw || '');
  const sensitiveValues = [
    process.env.FEISHU_APP_ID,
    process.env.FEISHU_APP_SECRET,
    process.env.FEISHU_WEBHOOK_URL,
    process.env.FEISHU_WEBHOOK_SECRET,
  ]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length > 0);
  for (const val of sensitiveValues) {
    msg = msg.split(val).join('***');
  }
  return msg
    .replace(/https?:\/\/[^\s"',)]+\/open-apis\/bot\/v2\/hook\/[^\s"',)]+/gi, 'https://***/hook/***')
    .replace(/(\b(?:Bearer|t-)\S+)/gi, '***');
}

/** 仅做布尔环境变量就绪检查，绝不返回 AppID/Secret/Webhook 明文。 */
function inspectFeishuEnvStatus() {
  const hasAppId = Boolean(String(process.env.FEISHU_APP_ID || '').trim());
  const hasAppSecret = Boolean(String(process.env.FEISHU_APP_SECRET || '').trim());
  const appReady = hasAppId && hasAppSecret;
  const webhookReady = Boolean(String(process.env.FEISHU_WEBHOOK_URL || '').trim());
  const webhookSigned = Boolean(String(process.env.FEISHU_WEBHOOK_SECRET || '').trim());
  return {
    appReady,
    webhookReady,
    webhookSigned,
    anyReady: appReady || webhookReady,
  };
}

/** 构建飞书右侧栏声明式视图节点树。 */
function buildFeishuPanelResult(state = {}) {
  const envStatus = inspectFeishuEnvStatus();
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
        ? '尚未执行开放平台群聊诊断'
        : envStatus.webhookReady
          ? '已就绪群机器人 Webhook 模式'
          : '未检测到飞书凭据',
      subtitle: envStatus.appReady
        ? '点击上方「立即诊断」查询应用机器人所在的飞书群聊（同时支持云文档与多维表格）。'
        : envStatus.webhookReady
          ? '当前可直接发送群通知；如需读取群聊、云文档或 Bitable 请补充 FEISHU_APP_ID 与 FEISHU_APP_SECRET。'
          : '请配置 FEISHU_APP_ID + FEISHU_APP_SECRET 或 FEISHU_WEBHOOK_URL。',
    });
  } else if (!lastProbe.ok) {
    probeChildren.push({
      type: 'text',
      text: `群聊探测提示：${lastProbe.error || '未知错误'}`,
      size: 'sm',
      tone: envStatus.webhookReady ? 'warning' : 'danger',
    });
  } else if (Array.isArray(lastProbe.chats) && lastProbe.chats.length > 0) {
    for (const chat of lastProbe.chats) {
      probeChildren.push({
        type: 'list_item',
        title: chat.name || '未命名群聊',
        subtitle: chat.description || '飞书内部协同群',
        meta: '群聊',
        tone: 'default',
      });
    }
  } else {
    probeChildren.push({
      type: 'empty',
      title: '开放平台鉴权通过，暂无已加入群聊',
      subtitle: '请将飞书应用机器人添加至目标研发群，或直接传入飞书 Docx/Wiki/Bitable 链接读取数据。',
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
            { type: 'text', text: '群聊消息 · 云文档 Docx/Wiki · 多维表格', size: 'xs', tone: 'muted', grow: 1 },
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
              meta: lastProbe?.ok ? `可见群聊 ${lastProbe.count ?? 0} 个` : '群聊 · 云文档 · 多维表格',
              tone: envStatus.appReady ? 'success' : 'neutral',
            },
            {
              type: 'stat',
              grow: 1,
              label: '群机器人 Webhook',
              value: envStatus.webhookReady ? '已配置' : '未配置',
              meta: envStatus.webhookReady
                ? envStatus.webhookSigned
                  ? '已启用签名校验'
                  : '免签名通知模式'
                : '可选通知通道',
              tone: envStatus.webhookReady ? 'accent' : 'neutral',
            },
          ],
        },
        {
          type: 'button',
          label: '立即诊断飞书群聊连通性',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        {
          type: 'card',
          title: '群聊诊断快照',
          subtitle: lastProbe?.checkedAt ? `检查时间：${lastProbe.checkedAt}` : '点击上方按钮验证开放平台应用连通性',
          gap: 6,
          children: probeChildren,
        },
        {
          type: 'card',
          title: '快捷飞书指令',
          subtitle: '一键填入对话输入框',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '读取并汇总研发群讨论',
              variant: 'default',
              action: {
                type: 'insert_text',
                text: '请调用飞书插件的 list_chats 与 read_messages 查看目标研发群最近消息，并梳理关键进展与待办。',
              },
            },
            {
              type: 'button',
              label: '读取飞书云文档 / Wiki 正文',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用飞书插件的 read_doc 解析这份飞书文档或知识库链接的内容并提炼技术要点：',
              },
            },
            {
              type: 'button',
              label: '查询飞书多维表格（Bitable）排期',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用飞书插件的 query_bitable_records 查询这个飞书多维表格中的任务记录：',
              },
            },
            {
              type: 'button',
              label: '生成富文本构建/上线通知',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请整理本次版本变更与测试结果，起草带标题的飞书通知内容，经我确认后调用 send_message 发送到飞书群。',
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

function assertSafeHttpBaseUrl(rawUrl, label = 'FEISHU_API_BASE_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'FEISHU_API_BASE_URL') {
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
    process.env.FEISHU_API_BASE_URL || 'https://open.feishu.cn/open-apis',
    'FEISHU_API_BASE_URL',
  );
}

function assertSafeFeishuWebhookUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('飞书 Webhook URL 格式无效');
  }
  const host = u.hostname.toLowerCase();
  if (
    u.protocol !== 'https:' ||
    u.username ||
    u.password ||
    (host !== 'open.feishu.cn' && host !== 'open.larksuite.com') ||
    !u.pathname.startsWith('/open-apis/bot/v2/hook/') ||
    u.pathname.includes('..')
  ) {
    throw new Error('自定义 webhookUrl 仅允许官方飞书/Lark 机器人地址（https://open.feishu.cn/open-apis/bot/v2/hook/...）');
  }
  return u.toString();
}

async function getTenantToken() {
  const appId = String(process.env.FEISHU_APP_ID || '').trim();
  const appSecret = String(process.env.FEISHU_APP_SECRET || '').trim();
  if (!appId || !appSecret) {
    throw new Error('缺少飞书应用凭据，请配置 FEISHU_APP_ID 与 FEISHU_APP_SECRET');
  }
  let res;
  try {
    res = await fetch(`${apiBase()}/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
      redirect: 'error',
      signal: AbortSignal.timeout(12_000),
    });
  } catch (err) {
    throw new Error(`获取飞书 tenant_access_token 网络失败：${sanitizeFeishuMessage(err?.message || err)}`);
  }
  const parsed = await readBoundedJson(res);
  if (!res.ok || parsed?.code !== 0 || !parsed?.tenant_access_token) {
    throw new Error(`获取飞书 tenant_access_token 失败：${sanitizeFeishuMessage(parsed?.msg || res.statusText)}`);
  }
  return parsed.tenant_access_token;
}

async function feishuOpenApi(_args, method, apiPath, options = {}) {
  const token = await getTenantToken();
  const url = buildSafeHttpUrl(apiBase(), apiPath, 'FEISHU_API_BASE_URL');
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
  }
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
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
    throw new Error(`飞书 API 网络请求失败：${sanitizeFeishuMessage(err?.message || err)}`);
  }
  const parsed = await readBoundedJson(res);
  if (!res.ok || (parsed && parsed.code !== 0)) {
    throw new Error(`飞书 API 错误 (${res.status})：${sanitizeFeishuMessage(parsed?.msg || res.statusText || '请求失败')}`);
  }
  return parsed?.data || {};
}

async function resolveWikiObjectIfNeeded(args, ref) {
  if (ref.kind !== 'wiki') {
    return { objToken: ref.token, objType: ref.kind, title: null };
  }
  const nodeData = await feishuOpenApi(args, 'GET', '/wiki/v2/spaces/get_node', {
    query: { token: ref.token },
  });
  const node = nodeData?.node || nodeData;
  const objToken = String(node?.obj_token || '').trim();
  if (!objToken) {
    throw new Error(`未能解析知识库节点 ${ref.token} 对应的底层文档 obj_token`);
  }
  return {
    objToken,
    objType: node?.obj_type || 'docx',
    title: node?.title || null,
  };
}

async function resolveBitableTarget(args, appTokenOrUrl, explicitTableId) {
  const ref = parseFeishuUrl(appTokenOrUrl);
  const resolved = await resolveWikiObjectIfNeeded(args, ref);
  const appToken = resolved.objToken;
  let tableId = String(explicitTableId || ref.tableId || '').trim();
  let tableName = null;
  if (!tableId) {
    const tablesRes = await feishuOpenApi(args, 'GET', `/bitable/v1/apps/${encodeURIComponent(appToken)}/tables`, {
      query: { page_size: 20 },
    });
    const items = Array.isArray(tablesRes?.items) ? tablesRes.items : [];
    if (items.length === 0 || !items[0]?.table_id) {
      throw new Error(`多维表格 ${appToken} 下未找到任何数据表，请检查权限或显式传入 tableId`);
    }
    tableId = String(items[0].table_id).trim();
    tableName = items[0].name || null;
  }
  return { appToken, tableId, tableName };
}

export async function activate() {}
export async function deactivate() {}

export const tools = {
  async list_chats(args = {}) {
    const data = await feishuOpenApi(args, 'GET', '/im/v1/chats', {
      query: { page_size: Math.min(Math.max(Number(args.limit) || 20, 1), 100) },
    });
    const items = Array.isArray(data.items) ? data.items : [];
    return {
      count: items.length,
      chats: items.map((c) => ({
        chatId: c.chat_id,
        name: c.name || '',
        description: c.description || '',
        ownerId: c.owner_id || null,
      })),
    };
  },

  async read_messages(args = {}) {
    const chatId = String(args.chatId || '').trim();
    if (!chatId) throw new Error('chatId 不能为空');
    const data = await feishuOpenApi(args, 'GET', '/im/v1/messages', {
      query: {
        container_id_type: 'chat',
        container_id: chatId,
        page_size: Math.min(Math.max(Number(args.limit) || 20, 1), 50),
      },
    });
    const items = Array.isArray(data.items) ? data.items : [];
    return {
      chatId,
      count: items.length,
      messages: items.map((m) => ({
        messageId: m.message_id,
        msgType: m.msg_type,
        createTime: m.create_time || null,
        senderId: m.sender?.id || null,
        content: m.body?.content || '',
      })),
    };
  },

  async send_message(args = {}) {
    const text = String(args.text || '').trim();
    if (!text) throw new Error('text 不能为空');

    if (args.chatId) {
      const content = args.title
        ? JSON.stringify({ zh_cn: { title: args.title, content: [[{ tag: 'text', text }]] } })
        : JSON.stringify({ text });
      const msgType = args.title ? 'post' : 'text';
      const data = await feishuOpenApi(args, 'POST', '/im/v1/messages', {
        query: { receive_id_type: 'chat_id' },
        body: {
          receive_id: String(args.chatId).trim(),
          msg_type: msgType,
          content,
        },
      });
      return {
        ok: true,
        mode: 'open-api',
        messageId: data.message_id || null,
      };
    }

    if (String(args.webhookUrl || '').trim()) {
      throw new Error('出于安全限制，已禁止通过工具参数覆盖 webhookUrl，请改用 FEISHU_WEBHOOK_URL 环境变量配置');
    }
    const webhookUrlRaw = String(process.env.FEISHU_WEBHOOK_URL || '').trim();
    if (!webhookUrlRaw) {
      throw new Error('请传入 chatId，或先配置 FEISHU_WEBHOOK_URL 环境变量');
    }
    const webhookUrl = assertSafeHttpBaseUrl(webhookUrlRaw, 'FEISHU_WEBHOOK_URL');
    const payload = args.title
      ? { msg_type: 'post', content: { post: { zh_cn: { title: args.title, content: [[{ tag: 'text', text }]] } } } }
      : { msg_type: 'text', content: { text } };
    const secret = String(process.env.FEISHU_WEBHOOK_SECRET || '').trim();
    if (secret) {
      const ts = Math.floor(Date.now() / 1000);
      payload.timestamp = String(ts);
      payload.sign = signFeishuWebhook(secret, ts);
    }

    let res;
    try {
      res = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.timeout(12_000),
      });
    } catch (err) {
      throw new Error(`飞书 Webhook 网络请求失败：${sanitizeFeishuMessage(err?.message || err)}`);
    }
    const parsed = await readBoundedJson(res);
    if (!res.ok || (parsed && parsed.code !== 0 && parsed.StatusCode !== 0)) {
      throw new Error(`飞书 Webhook 发送失败：${sanitizeFeishuMessage(parsed?.msg || parsed?.StatusMessage || res.statusText)}`);
    }
    return { ok: true, mode: 'webhook' };
  },

  async resolve_wiki_node(args = {}) {
    const ref = parseFeishuUrl(args.tokenOrUrl);
    const data = await feishuOpenApi(args, 'GET', '/wiki/v2/spaces/get_node', {
      query: { token: ref.token },
    });
    const node = data?.node || data;
    return {
      spaceId: node?.space_id || null,
      nodeToken: node?.node_token || ref.token,
      objToken: node?.obj_token || null,
      objType: node?.obj_type || null,
      title: node?.title || '',
      parentNodeToken: node?.parent_node_token || null,
    };
  },

  async read_doc(args = {}) {
    const ref = parseFeishuUrl(args.documentIdOrUrl);
    const resolved = await resolveWikiObjectIfNeeded(args, ref);
    if (resolved.objType && resolved.objType !== 'raw' && resolved.objType !== 'docx') {
      throw new Error(`该知识库节点类型为 ${resolved.objType}，若为多维表格请调用 query_bitable_records`);
    }
    const documentId = resolved.objToken;
    const [metaRes, rawRes] = await Promise.all([
      feishuOpenApi(args, 'GET', `/docx/v1/documents/${encodeURIComponent(documentId)}`),
      feishuOpenApi(args, 'GET', `/docx/v1/documents/${encodeURIComponent(documentId)}/raw_content`),
    ]);
    const doc = metaRes?.document || metaRes;
    return {
      documentId,
      title: doc?.title || resolved.title || '未命名文档',
      revisionId: doc?.revision_id ?? null,
      content: rawRes?.content || '',
    };
  },

  async append_doc_text(args = {}) {
    const text = String(args.text || '');
    if (!text.trim()) {
      throw new Error('text 不能为空');
    }
    const ref = parseFeishuUrl(args.documentIdOrUrl);
    const resolved = await resolveWikiObjectIfNeeded(args, ref);
    const documentId = resolved.objToken;
    const targetBlockId = String(args.blockId || documentId).trim();
    const lines = text
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .slice(0, 50);

    const children = lines.map((line) => ({
      block_type: 2,
      text: {
        elements: [{ text_run: { content: line.slice(0, 2000) } }],
      },
    }));

    const data = await feishuOpenApi(
      args,
      'POST',
      `/docx/v1/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(targetBlockId)}/children`,
      {
        body: { children },
      },
    );
    return {
      ok: true,
      documentId,
      blockId: targetBlockId,
      appendedCount: Array.isArray(data?.children) ? data.children.length : children.length,
      revisionId: data?.document_revision_id ?? null,
    };
  },

  async query_bitable_records(args = {}) {
    const { appToken, tableId, tableName } = await resolveBitableTarget(args, args.appTokenOrUrl, args.tableId);
    const limit = Math.min(Math.max(Number(args.limit) || 25, 1), 100);
    const data = await feishuOpenApi(
      args,
      'GET',
      `/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records`,
      {
        query: {
          page_size: limit,
          filter: args.filter ? String(args.filter).trim() : undefined,
        },
      },
    );
    const items = Array.isArray(data?.items) ? data.items : [];
    return {
      appToken,
      tableId,
      tableName,
      total: data?.total ?? items.length,
      count: items.length,
      records: items.map((r) => ({
        recordId: r.record_id || r.id || null,
        fields: r.fields || {},
      })),
    };
  },

  async create_bitable_record(args = {}) {
    if (!args.fields || typeof args.fields !== 'object' || Array.isArray(args.fields)) {
      throw new Error('fields 必须为包含列值的 JSON 对象');
    }
    const { appToken, tableId, tableName } = await resolveBitableTarget(args, args.appTokenOrUrl, args.tableId);
    const data = await feishuOpenApi(
      args,
      'POST',
      `/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records`,
      {
        body: { fields: args.fields },
      },
    );
    const record = data?.record || data;
    return {
      ok: true,
      appToken,
      tableId,
      tableName,
      recordId: record?.record_id || record?.id || null,
      fields: record?.fields || args.fields,
    };
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      return buildFeishuPanelResult(state);
    },

    async action(handler, _payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        return buildFeishuPanelResult(prevState);
      }

      const checkedAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
      try {
        const res = await tools.list_chats({ limit: 20 });
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            checkedAt,
            count: res.count,
            chats: (res.chats || []).slice(0, 5).map((c) => ({
              chatId: c.chatId,
              name: c.name,
              description: c.description,
            })),
          },
        };
        const rendered = buildFeishuPanelResult(nextState);
        return {
          ...rendered,
          toast: `飞书开放平台连通成功，共发现 ${res.count} 个群聊`,
        };
      } catch (err) {
        const safeErr = sanitizeFeishuMessage(err?.message || err);
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: false,
            checkedAt,
            error: safeErr,
          },
        };
        const rendered = buildFeishuPanelResult(nextState);
        return {
          ...rendered,
          toast: `飞书群聊诊断提示：${safeErr}`,
        };
      }
    },
  },
};
