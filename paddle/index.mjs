const LIVE_BASE_URL = 'https://api.paddle.com';
const SANDBOX_BASE_URL = 'https://sandbox-api.paddle.com';
const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;

const ALLOWED_ACTIVE_STATUSES = new Set(['active', 'archived']);
const ALLOWED_SUBSCRIPTION_STATUSES = new Set(['active', 'canceled', 'past_due', 'paused', 'trialing']);
const ALLOWED_TRANSACTION_STATUSES = new Set([
  'draft',
  'ready',
  'billed',
  'paid',
  'completed',
  'canceled',
  'past_due',
]);
const ALLOWED_NOTIFICATION_STATUSES = new Set(['not_attempted', 'needs_retry', 'delivered', 'failed']);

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

function assertSafeHttpBaseUrl(rawUrl, label = 'PADDLE_API_BASE_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'PADDLE_API_BASE_URL') {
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
      throw new Error(`Paddle API 返回了非 JSON 响应 (HTTP ${res.status})`);
    }
    return null;
  }
}

function resolveApiKey() {
  return String(process.env.PADDLE_API_KEY || process.env.PADDLE_API_TOKEN || '').trim();
}

/** 推断当前 Paddle Billing 目标环境（sandbox 或 live）与默认基址。 */
export function resolvePaddleConfig() {
  const apiKey = resolveApiKey();
  const explicitEnv = String(process.env.PADDLE_ENV || '').trim().toLowerCase();
  const sandboxFlag = String(process.env.PADDLE_SANDBOX || '').trim().toLowerCase();

  let environment = 'live';
  if (explicitEnv === 'sandbox' || explicitEnv === 'sdbx') {
    environment = 'sandbox';
  } else if (explicitEnv === 'live' || explicitEnv === 'production' || explicitEnv === 'prod') {
    environment = 'live';
  } else if (sandboxFlag === 'true' || sandboxFlag === '1' || sandboxFlag === 'yes') {
    environment = 'sandbox';
  } else if (apiKey.includes('_sdbx_')) {
    environment = 'sandbox';
  }

  const rawBaseUrl =
    String(process.env.PADDLE_API_BASE_URL || '').trim() ||
    (environment === 'sandbox' ? SANDBOX_BASE_URL : LIVE_BASE_URL);

  return {
    apiKey,
    environment,
    rawBaseUrl,
  };
}

/** 脱敏 Paddle 报错、API Key（pdl_*）、Bearer 令牌与敏感查询参数。 */
export function sanitizePaddleMessage(raw) {
  let msg = String(raw || '');
  const secrets = [process.env.PADDLE_API_KEY, process.env.PADDLE_API_TOKEN]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***')
    .replace(/\bpdl_(?:live|sdbx)_[A-Za-z0-9_-]+/gi, 'pdl_***')
    .replace(/\bpdl_ntfset_[A-Za-z0-9_-]+/gi, 'pdl_ntfset_***')
    .replace(/([?&](?:token|secret|signature|sig|key|api_key|access_token)=)[^&\s"'<>)]+/gi, '$1***');
}

function parseOptionalId(raw, label) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const val = String(raw).trim();
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(val)) {
    throw new Error(`${label} 格式无效`);
  }
  return val;
}

function parsePerPage(raw) {
  if (Number.isInteger(raw)) {
    return Math.min(50, Math.max(1, raw));
  }
  return 20;
}

function parseOptionalEnum(raw, allowed, label) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const val = String(raw).trim();
  if (!allowed.has(val)) {
    throw new Error(`不支持的${label}：${val}`);
  }
  return val;
}

function extractPagination(payload) {
  const pag = payload?.meta?.pagination;
  if (!pag || typeof pag !== 'object') {
    return { perPage: null, hasMore: false, estimatedTotal: null, nextAfter: null };
  }
  let nextAfter = null;
  if (typeof pag.next === 'string' && pag.next) {
    try {
      nextAfter = new URL(pag.next).searchParams.get('after') || null;
    } catch {
      nextAfter = null;
    }
  }
  return {
    perPage: pag.per_page ?? null,
    hasMore: Boolean(pag.has_more),
    estimatedTotal: pag.estimated_total ?? null,
    nextAfter,
  };
}

async function paddleRequest(apiPath, query = {}) {
  const cfg = resolvePaddleConfig();
  if (!cfg.apiKey) {
    throw new Error('缺少 Paddle API Key，请配置环境变量 PADDLE_API_KEY');
  }
  const base = assertSafeHttpBaseUrl(cfg.rawBaseUrl, 'PADDLE_API_BASE_URL');
  const url = buildSafeHttpUrl(base, apiPath, 'PADDLE_API_BASE_URL');
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') {
      url.searchParams.set(k, String(v));
    }
  }

  let res;
  try {
    res = await fetch(url.toString(), {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        Accept: 'application/json',
        'User-Agent': 'Reeve-Paddle-Plugin/1.0',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new Error(`Paddle 网络请求失败：${sanitizePaddleMessage(err?.message || err)}`);
  }

  const parsed = await readBoundedJson(res);
  if (!res.ok) {
    const errObj = parsed?.error || {};
    const detail = errObj.detail || errObj.code || parsed?.message || res.statusText || '请求失败';
    throw new Error(`Paddle API 错误 (${res.status})：${sanitizePaddleMessage(detail)}`);
  }
  return {
    environment: cfg.environment,
    payload: parsed || {},
  };
}

function mapPrice(item) {
  return {
    id: item?.id ?? null,
    productId: item?.product_id ?? null,
    name: item?.name ?? null,
    description: item?.description ?? null,
    type: item?.type ?? null,
    status: item?.status ?? null,
    unitPrice: item?.unit_price
      ? {
          amount: item.unit_price.amount ?? null,
          currencyCode: item.unit_price.currency_code ?? null,
        }
      : null,
    billingCycle: item?.billing_cycle
      ? {
          interval: item.billing_cycle.interval ?? null,
          frequency: item.billing_cycle.frequency ?? null,
        }
      : null,
    trialPeriod: item?.trial_period
      ? {
          interval: item.trial_period.interval ?? null,
          frequency: item.trial_period.frequency ?? null,
        }
      : null,
    taxMode: item?.tax_mode ?? null,
    createdAt: item?.created_at ?? null,
  };
}

function mapProduct(item) {
  return {
    id: item?.id ?? null,
    name: item?.name ?? null,
    description: item?.description ?? null,
    type: item?.type ?? null,
    taxCategory: item?.tax_category ?? null,
    status: item?.status ?? null,
    prices: Array.isArray(item?.prices) ? item.prices.map(mapPrice) : [],
    createdAt: item?.created_at ?? null,
    updatedAt: item?.updated_at ?? null,
  };
}

function mapCustomer(item) {
  return {
    id: item?.id ?? null,
    name: item?.name ?? null,
    email: item?.email ?? null,
    status: item?.status ?? null,
    locale: item?.locale ?? null,
    marketingConsent: Boolean(item?.marketing_consent),
    createdAt: item?.created_at ?? null,
    updatedAt: item?.updated_at ?? null,
  };
}

function mapSubscription(item) {
  return {
    id: item?.id ?? null,
    status: item?.status ?? null,
    customerId: item?.customer_id ?? null,
    currencyCode: item?.currency_code ?? null,
    collectionMode: item?.collection_mode ?? null,
    billingCycle: item?.billing_cycle
      ? {
          interval: item.billing_cycle.interval ?? null,
          frequency: item.billing_cycle.frequency ?? null,
        }
      : null,
    currentBillingPeriod: item?.current_billing_period
      ? {
          startsAt: item.current_billing_period.starts_at ?? null,
          endsAt: item.current_billing_period.ends_at ?? null,
        }
      : null,
    nextBilledAt: item?.next_billed_at ?? null,
    pausedAt: item?.paused_at ?? null,
    canceledAt: item?.canceled_at ?? null,
    scheduledChange: item?.scheduled_change
      ? {
          action: item.scheduled_change.action ?? null,
          effectiveAt: item.scheduled_change.effective_at ?? null,
        }
      : null,
    itemCount: Array.isArray(item?.items) ? item.items.length : 0,
    createdAt: item?.created_at ?? null,
  };
}

function mapTransaction(item) {
  const totals = item?.details?.totals || null;
  return {
    id: item?.id ?? null,
    status: item?.status ?? null,
    customerId: item?.customer_id ?? null,
    subscriptionId: item?.subscription_id ?? null,
    invoiceNumber: item?.invoice_number ?? null,
    origin: item?.origin ?? null,
    currencyCode: item?.currency_code ?? null,
    collectionMode: item?.collection_mode ?? null,
    totals: totals
      ? {
          subtotal: totals.subtotal ?? null,
          discount: totals.discount ?? null,
          tax: totals.tax ?? null,
          total: totals.total ?? null,
          grandTotal: totals.grand_total ?? null,
          currencyCode: totals.currency_code ?? item?.currency_code ?? null,
        }
      : null,
    billedAt: item?.billed_at ?? null,
    createdAt: item?.created_at ?? null,
    updatedAt: item?.updated_at ?? null,
  };
}

function mapNotification(item) {
  return {
    id: item?.id ?? null,
    type: item?.type ?? null,
    status: item?.status ?? null,
    origin: item?.origin ?? null,
    timesAttempted: item?.times_attempted ?? 0,
    notificationSettingId: item?.notification_setting_id ?? null,
    payloadEventId: item?.payload?.event_id ?? null,
    payloadEventType: item?.payload?.event_type ?? null,
    occurredAt: item?.occurred_at ?? null,
    deliveredAt: item?.delivered_at ?? null,
    replayedAt: item?.replayed_at ?? null,
    lastAttemptedAt: item?.last_attempted_at ?? null,
  };
}

function buildPanelResult(state = {}) {
  const cfg = resolvePaddleConfig();
  const ready = Boolean(cfg.apiKey);
  const envLabel = cfg.environment === 'sandbox' ? 'Sandbox' : 'Live';
  const lastProbe = state?.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

  let badgeText = ready ? `${envLabel} 就绪` : '待配置';
  let badgeTone = ready ? (cfg.environment === 'sandbox' ? 'warning' : 'accent') : 'warning';
  if (lastProbe) {
    if (lastProbe.ok) {
      const alertCount = (lastProbe.failedNotifications || 0) + (lastProbe.retryNotifications || 0);
      if (alertCount > 0) {
        badgeText = `${alertCount} 条回调异常`;
        badgeTone = 'warning';
      } else {
        badgeText = `已连通 · ${envLabel}`;
        badgeTone = 'success';
      }
    } else {
      badgeText = '探测异常';
      badgeTone = 'danger';
    }
  }

  const probeChildren = [];
  if (!lastProbe) {
    probeChildren.push({
      type: 'empty',
      title: ready ? `尚未检查 Paddle (${envLabel}) 状态` : '未检测到 PADDLE_API_KEY',
      subtitle: ready
        ? '点击上方「探测产品与通知投递状态」获取活跃商品与 Webhook 投递异常摘要。'
        : '请配置环境变量 PADDLE_API_KEY（可选 PADDLE_ENV=sandbox|live）后再试。',
    });
  } else if (!lastProbe.ok) {
    probeChildren.push({
      type: 'text',
      text: `探测失败：${lastProbe.error || '未知错误'}`,
      tone: 'danger',
      size: 'sm',
    });
  } else {
    probeChildren.push({
      type: 'row',
      gap: 8,
      children: [
        { type: 'stat', label: '活跃商品', value: String(lastProbe.activeProducts ?? 0), tone: 'accent' },
        {
          type: 'stat',
          label: '失败通知',
          value: String(lastProbe.failedNotifications ?? 0),
          tone: lastProbe.failedNotifications > 0 ? 'danger' : 'success',
        },
        {
          type: 'stat',
          label: '待重试通知',
          value: String(lastProbe.retryNotifications ?? 0),
          tone: lastProbe.retryNotifications > 0 ? 'warning' : 'default',
        },
      ],
    });
    if (Array.isArray(lastProbe.recentFailed) && lastProbe.recentFailed.length > 0) {
      for (const n of lastProbe.recentFailed.slice(0, 4)) {
        probeChildren.push({
          type: 'list_item',
          title: n.type || n.id,
          subtitle: `尝试 ${n.timesAttempted} 次 · 配置 ${n.notificationSettingId || '-'}`,
          badge: { text: n.status || 'failed', tone: n.status === 'failed' ? 'danger' : 'warning' },
        });
      }
    }
  }

  return {
    title: 'Paddle Billing',
    subtitle: `Billing API v2 · ${envLabel} 环境`,
    badge: { text: badgeText, tone: badgeTone },
    root: {
      type: 'column',
      gap: 12,
      children: [
        {
          type: 'card',
          title: '环境与连接',
          subtitle: '支持 Sandbox / Live 自动识别（全只读）',
          children: [
            {
              type: 'row',
              gap: 8,
              children: [
                {
                  type: 'stat',
                  label: '运行环境',
                  value: envLabel,
                  tone: cfg.environment === 'sandbox' ? 'warning' : 'accent',
                },
                {
                  type: 'stat',
                  label: 'API Key',
                  value: ready ? '已配置' : '缺失',
                  tone: ready ? 'success' : 'warning',
                },
              ],
            },
            {
              type: 'button',
              label: '探测产品与通知投递状态',
              variant: 'primary',
              action: { type: 'dispatch', action: 'probe' },
            },
          ],
        },
        {
          type: 'card',
          title: '健康度与投递日志',
          children: probeChildren,
        },
        {
          type: 'card',
          title: '快捷排查指令',
          children: [
            {
              type: 'row',
              gap: 8,
              children: [
                {
                  type: 'button',
                  label: '查逾期订阅',
                  variant: 'quiet',
                  action: {
                    type: 'insert_text',
                    text: '请使用 Paddle 插件查询状态为 past_due 的订阅及其对应客户的近期交易账单。',
                  },
                },
                {
                  type: 'button',
                  label: '查失败通知',
                  variant: 'quiet',
                  action: {
                    type: 'insert_text',
                    text: '请使用 Paddle 插件拉取状态为 failed 和 needs_retry 的 Notification 投递日志，汇总事件类型与失败次数。',
                  },
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

export async function activate() {
  return { ok: true };
}

export async function deactivate() {
  return { ok: true };
}

export const tools = {
  async list_products(args = {}) {
    const status = parseOptionalEnum(args?.status, ALLOWED_ACTIVE_STATUSES, '商品状态');
    const includePrices = args?.includePrices !== false;
    const perPage = parsePerPage(args?.perPage);
    const after = parseOptionalId(args?.after, 'after');

    const { environment, payload } = await paddleRequest('/products', {
      status,
      include: includePrices ? 'prices' : undefined,
      per_page: perPage,
      after,
    });
    const list = Array.isArray(payload?.data) ? payload.data : [];
    return {
      environment,
      count: list.length,
      pagination: extractPagination(payload),
      products: list.map(mapProduct),
    };
  },

  async list_prices(args = {}) {
    const productId = parseOptionalId(args?.productId, 'productId');
    const status = parseOptionalEnum(args?.status, ALLOWED_ACTIVE_STATUSES, '价格状态');
    const perPage = parsePerPage(args?.perPage);
    const after = parseOptionalId(args?.after, 'after');

    const { environment, payload } = await paddleRequest('/prices', {
      product_id: productId,
      status,
      per_page: perPage,
      after,
    });
    const list = Array.isArray(payload?.data) ? payload.data : [];
    return {
      environment,
      count: list.length,
      pagination: extractPagination(payload),
      prices: list.map(mapPrice),
    };
  },

  async list_customers(args = {}) {
    const email = args?.email ? String(args.email).trim() : undefined;
    const search = args?.search ? String(args.search).trim() : undefined;
    const status = parseOptionalEnum(args?.status, ALLOWED_ACTIVE_STATUSES, '客户状态');
    const perPage = parsePerPage(args?.perPage);
    const after = parseOptionalId(args?.after, 'after');

    const { environment, payload } = await paddleRequest('/customers', {
      email,
      search,
      status,
      per_page: perPage,
      after,
    });
    const list = Array.isArray(payload?.data) ? payload.data : [];
    return {
      environment,
      count: list.length,
      pagination: extractPagination(payload),
      customers: list.map(mapCustomer),
    };
  },

  async list_subscriptions(args = {}) {
    const customerId = parseOptionalId(args?.customerId, 'customerId');
    const status = parseOptionalEnum(args?.status, ALLOWED_SUBSCRIPTION_STATUSES, '订阅状态');
    const perPage = parsePerPage(args?.perPage);
    const after = parseOptionalId(args?.after, 'after');

    const { environment, payload } = await paddleRequest('/subscriptions', {
      customer_id: customerId,
      status,
      per_page: perPage,
      after,
    });
    const list = Array.isArray(payload?.data) ? payload.data : [];
    return {
      environment,
      count: list.length,
      pagination: extractPagination(payload),
      subscriptions: list.map(mapSubscription),
    };
  },

  async list_transactions(args = {}) {
    const customerId = parseOptionalId(args?.customerId, 'customerId');
    const subscriptionId = parseOptionalId(args?.subscriptionId, 'subscriptionId');
    const status = parseOptionalEnum(args?.status, ALLOWED_TRANSACTION_STATUSES, '交易状态');
    const perPage = parsePerPage(args?.perPage);
    const after = parseOptionalId(args?.after, 'after');

    const { environment, payload } = await paddleRequest('/transactions', {
      customer_id: customerId,
      subscription_id: subscriptionId,
      status,
      per_page: perPage,
      after,
    });
    const list = Array.isArray(payload?.data) ? payload.data : [];
    return {
      environment,
      count: list.length,
      pagination: extractPagination(payload),
      transactions: list.map(mapTransaction),
    };
  },

  async list_notifications(args = {}) {
    const status = parseOptionalEnum(args?.status, ALLOWED_NOTIFICATION_STATUSES, '通知投递状态');
    const notificationSettingId = parseOptionalId(args?.notificationSettingId, 'notificationSettingId');
    const perPage = parsePerPage(args?.perPage);
    const after = parseOptionalId(args?.after, 'after');

    const { environment, payload } = await paddleRequest('/notifications', {
      status,
      notification_setting_id: notificationSettingId,
      per_page: perPage,
      after,
    });
    const list = Array.isArray(payload?.data) ? payload.data : [];
    return {
      environment,
      count: list.length,
      pagination: extractPagination(payload),
      notifications: list.map(mapNotification),
    };
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      return buildPanelResult(ctx.state || {});
    },
    async action(ctx = {}) {
      const nextState = { ...(ctx.state || {}) };
      if (ctx.action === 'probe') {
        try {
          const [prodRes, failedRes, retryRes] = await Promise.all([
            tools.list_products({ status: 'active', includePrices: false, perPage: 10 }),
            tools.list_notifications({ status: 'failed', perPage: 10 }),
            tools.list_notifications({ status: 'needs_retry', perPage: 10 }),
          ]);
          nextState.lastProbe = {
            ok: true,
            environment: prodRes.environment,
            activeProducts: prodRes.pagination?.estimatedTotal ?? prodRes.count,
            failedNotifications: failedRes.pagination?.estimatedTotal ?? failedRes.count,
            retryNotifications: retryRes.pagination?.estimatedTotal ?? retryRes.count,
            recentFailed: [...failedRes.notifications, ...retryRes.notifications].slice(0, 4),
            checkedAt: new Date().toISOString(),
          };
        } catch (err) {
          nextState.lastProbe = {
            ok: false,
            error: sanitizePaddleMessage(err?.message || err),
            checkedAt: new Date().toISOString(),
          };
        }
      }
      return {
        ...buildPanelResult(nextState),
        state: nextState,
      };
    },
  },
};
