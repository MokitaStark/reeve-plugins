const DEFAULT_BASE_URL = 'https://api.lemonsqueezy.com/v1';
const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const ALLOWED_SUBSCRIPTION_STATUSES = new Set([
  'on_trial',
  'active',
  'paused',
  'past_due',
  'unpaid',
  'cancelled',
  'expired',
]);
const ALLOWED_LICENSE_STATUSES = new Set(['inactive', 'active', 'expired', 'disabled']);
const SENSITIVE_QUERY_KEYS = /^(?:token|secret|signature|sig|key|api_key|apikey|access_token|auth|password|pass|expires)$/i;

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

function assertSafeHttpBaseUrl(rawUrl, label = 'LEMONSQUEEZY_API_BASE_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'LEMONSQUEEZY_API_BASE_URL') {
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
      throw new Error(`Lemon Squeezy API 返回了非 JSON 响应 (HTTP ${res.status})`);
    }
    return null;
  }
}

function resolveApiKey() {
  return String(process.env.LEMONSQUEEZY_API_KEY || process.env.LEMON_SQUEEZY_API_KEY || '').trim();
}

/** 脱敏 Lemon Squeezy 报错、JWT/Bearer 令牌与环境变量密钥。 */
export function sanitizeLemonSqueezyMessage(raw) {
  let msg = String(raw || '');
  const secrets = [process.env.LEMONSQUEEZY_API_KEY, process.env.LEMON_SQUEEZY_API_KEY]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, 'eyJ***')
    .replace(/([?&](?:token|secret|signature|sig|key|api_key|access_token)=)[^&\s"'<>)]+/gi, '$1***');
}

/** 对 License Key 明文进行脱敏，仅保留前后极短标识位。 */
export function maskLicenseKey(rawKey) {
  const key = String(rawKey || '').trim();
  if (!key) return null;
  if (key.length <= 8) return '***';
  const prefix = key.slice(0, 4);
  const suffix = key.slice(-4);
  return `${prefix}****${suffix}`;
}

/** 剥离 URL 内的 Basic Auth 凭据并对敏感查询参数脱敏。 */
export function sanitizeEndpointUrl(rawUrl) {
  const raw = String(rawUrl || '').trim();
  if (!raw) return null;
  try {
    const u = new URL(raw);
    u.username = '';
    u.password = '';
    for (const [k] of [...u.searchParams.entries()]) {
      if (SENSITIVE_QUERY_KEYS.test(k)) {
        u.searchParams.set(k, '***');
      }
    }
    return u.toString();
  } catch {
    return sanitizeLemonSqueezyMessage(raw);
  }
}

function parseOptionalId(raw, label) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const val = String(raw).trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(val)) {
    throw new Error(`${label} 格式无效`);
  }
  return val;
}

function parsePagination(args) {
  const page = Number.isInteger(args?.page) ? Math.min(1000, Math.max(1, args.page)) : 1;
  const pageSize = Number.isInteger(args?.pageSize) ? Math.min(100, Math.max(1, args.pageSize)) : 20;
  return { page, pageSize };
}

function extractPageMeta(payload) {
  const metaPage = payload?.meta?.page;
  if (!metaPage || typeof metaPage !== 'object') return null;
  return {
    currentPage: metaPage.currentPage ?? null,
    lastPage: metaPage.lastPage ?? null,
    perPage: metaPage.perPage ?? null,
    total: metaPage.total ?? null,
  };
}

async function lemonSqueezyRequest(apiPath, query = {}) {
  const apiKey = resolveApiKey();
  if (!apiKey) {
    throw new Error('缺少 Lemon Squeezy API Key，请配置环境变量 LEMONSQUEEZY_API_KEY');
  }
  const base = assertSafeHttpBaseUrl(
    process.env.LEMONSQUEEZY_API_BASE_URL || DEFAULT_BASE_URL,
    'LEMONSQUEEZY_API_BASE_URL',
  );
  const url = buildSafeHttpUrl(base, apiPath, 'LEMONSQUEEZY_API_BASE_URL');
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
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/vnd.api+json',
        'User-Agent': 'Reeve-LemonSqueezy-Plugin/1.0',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new Error(`Lemon Squeezy 网络请求失败：${sanitizeLemonSqueezyMessage(err?.message || err)}`);
  }

  const parsed = await readBoundedJson(res);
  if (!res.ok) {
    const firstErr = Array.isArray(parsed?.errors) ? parsed.errors[0] : null;
    const detail = firstErr?.detail || firstErr?.title || parsed?.message || res.statusText || '请求失败';
    throw new Error(`Lemon Squeezy API 错误 (${res.status})：${sanitizeLemonSqueezyMessage(detail)}`);
  }
  return parsed || {};
}

function mapStore(item) {
  const a = item?.attributes || {};
  return {
    id: String(item?.id ?? ''),
    name: a.name ?? null,
    slug: a.slug ?? null,
    domain: a.domain ?? null,
    currency: a.currency ?? null,
    country: a.country ?? null,
    plan: a.plan ?? null,
    totalSales: a.total_sales ?? null,
    totalRevenueFormatted: a.total_revenue_formatted ?? null,
    testMode: Boolean(a.test_mode),
    createdAt: a.created_at ?? null,
  };
}

function mapVariant(item) {
  const a = item?.attributes || {};
  return {
    id: String(item?.id ?? ''),
    productId: a.product_id != null ? String(a.product_id) : null,
    name: a.name ?? null,
    slug: a.slug ?? null,
    price: a.price ?? null,
    isSubscription: Boolean(a.is_subscription),
    interval: a.interval ?? null,
    intervalCount: a.interval_count ?? null,
    hasFreeTrial: Boolean(a.has_free_trial),
    trialInterval: a.trial_interval ?? null,
    trialIntervalCount: a.trial_interval_count ?? null,
    status: a.status ?? null,
    testMode: Boolean(a.test_mode),
  };
}

function mapProduct(item, variantsByProductId) {
  const a = item?.attributes || {};
  const id = String(item?.id ?? '');
  return {
    id,
    storeId: a.store_id != null ? String(a.store_id) : null,
    name: a.name ?? null,
    slug: a.slug ?? null,
    status: a.status ?? null,
    statusFormatted: a.status_formatted ?? null,
    price: a.price ?? null,
    priceFormatted: a.price_formatted ?? null,
    fromPrice: a.from_price ?? null,
    toPrice: a.to_price ?? null,
    payWhatYouWant: Boolean(a.pay_what_you_want),
    testMode: Boolean(a.test_mode),
    variants: variantsByProductId.get(id) || [],
    createdAt: a.created_at ?? null,
    updatedAt: a.updated_at ?? null,
  };
}

function mapOrder(item) {
  const a = item?.attributes || {};
  return {
    id: String(item?.id ?? ''),
    storeId: a.store_id != null ? String(a.store_id) : null,
    orderNumber: a.order_number ?? null,
    identifier: a.identifier ?? null,
    userName: a.user_name ?? null,
    userEmail: a.user_email ?? null,
    currency: a.currency ?? null,
    status: a.status ?? null,
    statusFormatted: a.status_formatted ?? null,
    refunded: Boolean(a.refunded),
    refundedAt: a.refunded_at ?? null,
    subtotal: a.subtotal ?? null,
    discountTotal: a.discount_total ?? null,
    tax: a.tax ?? null,
    total: a.total ?? null,
    totalFormatted: a.total_formatted ?? null,
    firstOrderItem: a.first_order_item
      ? {
          productId: a.first_order_item.product_id != null ? String(a.first_order_item.product_id) : null,
          productName: a.first_order_item.product_name ?? null,
          variantId: a.first_order_item.variant_id != null ? String(a.first_order_item.variant_id) : null,
          variantName: a.first_order_item.variant_name ?? null,
        }
      : null,
    testMode: Boolean(a.test_mode),
    createdAt: a.created_at ?? null,
  };
}

function mapSubscription(item) {
  const a = item?.attributes || {};
  return {
    id: String(item?.id ?? ''),
    storeId: a.store_id != null ? String(a.store_id) : null,
    orderId: a.order_id != null ? String(a.order_id) : null,
    productId: a.product_id != null ? String(a.product_id) : null,
    productName: a.product_name ?? null,
    variantId: a.variant_id != null ? String(a.variant_id) : null,
    variantName: a.variant_name ?? null,
    userName: a.user_name ?? null,
    userEmail: a.user_email ?? null,
    status: a.status ?? null,
    statusFormatted: a.status_formatted ?? null,
    cardBrand: a.card_brand ?? null,
    cardLastFour: a.card_last_four ?? null,
    cancelled: Boolean(a.cancelled),
    trialEndsAt: a.trial_ends_at ?? null,
    renewsAt: a.renews_at ?? null,
    endsAt: a.ends_at ?? null,
    testMode: Boolean(a.test_mode),
    createdAt: a.created_at ?? null,
    updatedAt: a.updated_at ?? null,
  };
}

function mapLicenseKey(item) {
  const a = item?.attributes || {};
  return {
    id: String(item?.id ?? ''),
    storeId: a.store_id != null ? String(a.store_id) : null,
    customerId: a.customer_id != null ? String(a.customer_id) : null,
    orderId: a.order_id != null ? String(a.order_id) : null,
    productId: a.product_id != null ? String(a.product_id) : null,
    userName: a.user_name ?? null,
    userEmail: a.user_email ?? null,
    keyMasked: maskLicenseKey(a.key || a.key_short),
    status: a.status ?? null,
    statusFormatted: a.status_formatted ?? null,
    disabled: Boolean(a.disabled),
    activationLimit: a.activation_limit ?? null,
    instancesCount: a.instances_count ?? null,
    expiresAt: a.expires_at ?? null,
    testMode: Boolean(a.test_mode),
    createdAt: a.created_at ?? null,
  };
}

function mapWebhook(item) {
  const a = item?.attributes || {};
  return {
    id: String(item?.id ?? ''),
    storeId: a.store_id != null ? String(a.store_id) : null,
    url: sanitizeEndpointUrl(a.url),
    events: Array.isArray(a.events) ? a.events : [],
    lastSentAt: a.last_sent_at ?? null,
    testMode: Boolean(a.test_mode),
    createdAt: a.created_at ?? null,
    updatedAt: a.updated_at ?? null,
  };
}

function buildPanelResult(state = {}) {
  const ready = Boolean(resolveApiKey());
  const lastProbe = state?.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

  let badgeText = ready ? '凭据就绪' : '待配置';
  let badgeTone = ready ? 'accent' : 'warning';
  if (lastProbe) {
    if (lastProbe.ok) {
      badgeText = lastProbe.storeCount > 0 ? `${lastProbe.storeCount} 个店铺` : '已连通';
      badgeTone = 'success';
    } else {
      badgeText = '探测异常';
      badgeTone = 'danger';
    }
  }

  const bodyChildren = [];
  if (!lastProbe) {
    bodyChildren.push({
      type: 'empty',
      title: ready ? '尚未探测 Lemon Squeezy 店铺与 Webhook' : '未检测到 LEMONSQUEEZY_API_KEY',
      subtitle: ready
        ? '点击上方「探测店铺与 Webhook 状态」拉取店铺列表与回调端点概览。'
        : '请在运行环境中设置 LEMONSQUEEZY_API_KEY 后再试。',
    });
  } else if (!lastProbe.ok) {
    bodyChildren.push({
      type: 'text',
      text: `探测失败：${lastProbe.error || '未知错误'}`,
      tone: 'danger',
      size: 'sm',
    });
  } else {
    bodyChildren.push({
      type: 'row',
      gap: 8,
      children: [
        { type: 'stat', label: '店铺数', value: String(lastProbe.storeCount ?? 0), tone: 'accent' },
        { type: 'stat', label: 'Webhook 端点', value: String(lastProbe.webhookCount ?? 0), tone: 'default' },
      ],
    });
    if (Array.isArray(lastProbe.stores) && lastProbe.stores.length > 0) {
      for (const s of lastProbe.stores.slice(0, 5)) {
        bodyChildren.push({
          type: 'list_item',
          title: s.name || s.id,
          subtitle: `ID: ${s.id} · 货币: ${s.currency || '-'}${s.domain ? ` · ${s.domain}` : ''}`,
          badge: s.testMode
            ? { text: 'Test', tone: 'warning' }
            : { text: 'Live', tone: 'success' },
        });
      }
    }
  }

  return {
    title: 'Lemon Squeezy',
    subtitle: '店铺、订单、订阅与 Webhook 排查',
    badge: { text: badgeText, tone: badgeTone },
    root: {
      type: 'column',
      gap: 12,
      children: [
        {
          type: 'card',
          title: '连接状态',
          subtitle: 'JSON:API v1（全只读模式）',
          children: [
            {
              type: 'row',
              gap: 8,
              children: [
                {
                  type: 'stat',
                  label: 'API Key',
                  value: ready ? '已配置' : '缺失',
                  tone: ready ? 'success' : 'warning',
                },
                {
                  type: 'stat',
                  label: '权限策略',
                  value: '仅只读',
                  tone: 'accent',
                },
              ],
            },
            {
              type: 'button',
              label: '探测店铺与 Webhook 状态',
              variant: 'primary',
              action: { type: 'dispatch', action: 'probe' },
            },
          ],
        },
        {
          type: 'card',
          title: '店铺与回调概览',
          children: bodyChildren,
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
                    text: '请使用 Lemon Squeezy 插件查询状态为 past_due 和 unpaid 的异常订阅，并汇总客户邮箱与续费时间。',
                  },
                },
                {
                  type: 'button',
                  label: '核查 Webhook',
                  variant: 'quiet',
                  action: {
                    type: 'insert_text',
                    text: '请使用 Lemon Squeezy 插件列出所有 Webhook 端点及其订阅事件与最近推送时间，排查回调遗漏问题。',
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
  async list_stores(args = {}) {
    const { page, pageSize } = parsePagination(args);
    const data = await lemonSqueezyRequest('/stores', {
      'page[number]': page,
      'page[size]': pageSize,
    });
    const list = Array.isArray(data?.data) ? data.data : [];
    return {
      count: list.length,
      pagination: extractPageMeta(data),
      stores: list.map(mapStore),
    };
  },

  async list_products(args = {}) {
    const { page, pageSize } = parsePagination(args);
    const storeId = parseOptionalId(args?.storeId, 'storeId');
    const includeVariants = args?.includeVariants !== false;
    const data = await lemonSqueezyRequest('/products', {
      'filter[store_id]': storeId,
      include: includeVariants ? 'variants' : undefined,
      'page[number]': page,
      'page[size]': pageSize,
    });
    const variantsByProductId = new Map();
    if (Array.isArray(data?.included)) {
      for (const inc of data.included) {
        if (inc?.type !== 'variants') continue;
        const mapped = mapVariant(inc);
        if (!mapped.productId) continue;
        if (!variantsByProductId.has(mapped.productId)) {
          variantsByProductId.set(mapped.productId, []);
        }
        variantsByProductId.get(mapped.productId).push(mapped);
      }
    }
    const list = Array.isArray(data?.data) ? data.data : [];
    return {
      count: list.length,
      pagination: extractPageMeta(data),
      products: list.map((item) => mapProduct(item, variantsByProductId)),
    };
  },

  async list_orders(args = {}) {
    const { page, pageSize } = parsePagination(args);
    const storeId = parseOptionalId(args?.storeId, 'storeId');
    const userEmail = args?.userEmail ? String(args.userEmail).trim() : undefined;
    const data = await lemonSqueezyRequest('/orders', {
      'filter[store_id]': storeId,
      'filter[user_email]': userEmail,
      'page[number]': page,
      'page[size]': pageSize,
    });
    const list = Array.isArray(data?.data) ? data.data : [];
    return {
      count: list.length,
      pagination: extractPageMeta(data),
      orders: list.map(mapOrder),
    };
  },

  async list_subscriptions(args = {}) {
    const { page, pageSize } = parsePagination(args);
    const storeId = parseOptionalId(args?.storeId, 'storeId');
    const orderId = parseOptionalId(args?.orderId, 'orderId');
    const userEmail = args?.userEmail ? String(args.userEmail).trim() : undefined;
    let status;
    if (args?.status !== undefined && args?.status !== '') {
      status = String(args.status).trim();
      if (!ALLOWED_SUBSCRIPTION_STATUSES.has(status)) {
        throw new Error(`不支持的订阅状态：${status}`);
      }
    }
    const data = await lemonSqueezyRequest('/subscriptions', {
      'filter[store_id]': storeId,
      'filter[order_id]': orderId,
      'filter[status]': status,
      'filter[user_email]': userEmail,
      'page[number]': page,
      'page[size]': pageSize,
    });
    const list = Array.isArray(data?.data) ? data.data : [];
    return {
      count: list.length,
      pagination: extractPageMeta(data),
      subscriptions: list.map(mapSubscription),
    };
  },

  async list_license_keys(args = {}) {
    const { page, pageSize } = parsePagination(args);
    const storeId = parseOptionalId(args?.storeId, 'storeId');
    const orderId = parseOptionalId(args?.orderId, 'orderId');
    const productId = parseOptionalId(args?.productId, 'productId');
    let status;
    if (args?.status !== undefined && args?.status !== '') {
      status = String(args.status).trim();
      if (!ALLOWED_LICENSE_STATUSES.has(status)) {
        throw new Error(`不支持的 License 状态：${status}`);
      }
    }
    const data = await lemonSqueezyRequest('/license-keys', {
      'filter[store_id]': storeId,
      'filter[order_id]': orderId,
      'filter[product_id]': productId,
      'filter[status]': status,
      'page[number]': page,
      'page[size]': pageSize,
    });
    const list = Array.isArray(data?.data) ? data.data : [];
    return {
      count: list.length,
      pagination: extractPageMeta(data),
      licenseKeys: list.map(mapLicenseKey),
    };
  },

  async list_webhooks(args = {}) {
    const { page, pageSize } = parsePagination(args);
    const storeId = parseOptionalId(args?.storeId, 'storeId');
    const data = await lemonSqueezyRequest('/webhooks', {
      'filter[store_id]': storeId,
      'page[number]': page,
      'page[size]': pageSize,
    });
    const list = Array.isArray(data?.data) ? data.data : [];
    return {
      count: list.length,
      pagination: extractPageMeta(data),
      webhooks: list.map(mapWebhook),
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
          const [storesRes, webhooksRes] = await Promise.all([
            tools.list_stores({ pageSize: 10 }),
            tools.list_webhooks({ pageSize: 20 }),
          ]);
          nextState.lastProbe = {
            ok: true,
            storeCount: storesRes.pagination?.total ?? storesRes.count,
            webhookCount: webhooksRes.pagination?.total ?? webhooksRes.count,
            stores: storesRes.stores.slice(0, 5),
            checkedAt: new Date().toISOString(),
          };
        } catch (err) {
          nextState.lastProbe = {
            ok: false,
            error: sanitizeLemonSqueezyMessage(err?.message || err),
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
