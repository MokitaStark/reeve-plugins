import {
  isLoopbackHost,
  isBlockedMetadataOrLinkLocalHost,
  assertSafeHttpBaseUrl as _sharedAssertSafeHttpBaseUrl,
  buildSafeHttpUrl as _sharedBuildSafeHttpUrl,
  readBoundedText,
  readBoundedJson,
} from '../_shared/http.mjs';
function assertSafeHttpBaseUrl(rawUrl, label = 'STRIPE_API_BASE_URL') {
  return _sharedAssertSafeHttpBaseUrl(rawUrl, label);
}
function buildSafeHttpUrl(baseUrl, apiPath, label = 'STRIPE_API_BASE_URL') {
  return _sharedBuildSafeHttpUrl(baseUrl, apiPath, label);
}

function sanitizeStripeMessage(raw) {
  let msg = String(raw || '');
  const secrets = [process.env.STRIPE_API_KEY, process.env.STRIPE_SECRET_KEY]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]+/g, '***')
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***');
}

async function stripeRequest(_args, method, apiPath, options = {}) {
  const apiKey = String(process.env.STRIPE_API_KEY || process.env.STRIPE_SECRET_KEY || '').trim();
  if (!apiKey) {
    throw new Error('缺少 Stripe API 密钥，请配置环境变量 STRIPE_API_KEY');
  }
  const url = buildSafeHttpUrl(
    process.env.STRIPE_API_BASE_URL || 'https://api.stripe.com/v1',
    apiPath,
    'STRIPE_API_BASE_URL',
  );
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
  }
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    Accept: 'application/json',
    'User-Agent': 'Reeve-Stripe-Plugin/1.0',
  };
  let body;
  if (options.form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(options.form)) {
      if (v !== undefined && v !== null && v !== '') params.set(k, String(v));
    }
    body = params.toString();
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
    throw new Error(`Stripe 网络请求失败：${sanitizeStripeMessage(err?.message || err)}`);
  }
  const parsed = await readBoundedJson(res);
  if (!res.ok) {
    throw new Error(`Stripe API 错误 (${res.status})：${sanitizeStripeMessage(parsed?.error?.message || res.statusText || '请求失败')}`);
  }
  return { data: parsed, livemode: !apiKey.includes('_test_') };
}

export async function activate() {}
export async function deactivate() {}

export const tools = {
  async list_events(args = {}) {
    const { data, livemode } = await stripeRequest(args, 'GET', '/events', {
      query: { type: args.type, limit: Math.min(Math.max(Number(args.limit) || 20, 1), 100) },
    });
    const list = Array.isArray(data?.data) ? data.data : [];
    return {
      livemode,
      count: list.length,
      events: list.map((e) => ({
        id: e.id,
        type: e.type,
        created: e.created,
        pendingWebhooks: e.pending_webhooks ?? 0,
        objectId: e.data?.object?.id || null,
      })),
    };
  },

  async list_payment_intents(args = {}) {
    const { data, livemode } = await stripeRequest(args, 'GET', '/payment_intents', {
      query: { customer: args.customer, limit: Math.min(Math.max(Number(args.limit) || 20, 1), 100) },
    });
    const list = Array.isArray(data?.data) ? data.data : [];
    return {
      livemode,
      count: list.length,
      paymentIntents: list.map((p) => ({
        id: p.id,
        amount: p.amount,
        currency: p.currency,
        status: p.status,
        customer: p.customer || null,
        created: p.created,
      })),
    };
  },

  async list_subscriptions(args = {}) {
    const { data, livemode } = await stripeRequest(args, 'GET', '/subscriptions', {
      query: {
        status: args.status || 'all',
        customer: args.customer,
        limit: Math.min(Math.max(Number(args.limit) || 20, 1), 100),
      },
    });
    const list = Array.isArray(data?.data) ? data.data : [];
    return {
      livemode,
      count: list.length,
      subscriptions: list.map((s) => ({
        id: s.id,
        customer: s.customer,
        status: s.status,
        currentPeriodEnd: s.current_period_end || null,
        cancelAtPeriodEnd: Boolean(s.cancel_at_period_end),
      })),
    };
  },

  async list_webhook_endpoints(args = {}) {
    const { data, livemode } = await stripeRequest(args, 'GET', '/webhook_endpoints');
    const list = Array.isArray(data?.data) ? data.data : [];
    return {
      livemode,
      count: list.length,
      endpoints: list.map((w) => ({
        id: w.id,
        url: w.url,
        status: w.status,
        enabledEvents: Array.isArray(w.enabled_events) ? w.enabled_events : [],
      })),
    };
  },

  async create_refund(args = {}) {
    const pi = String(args.paymentIntent || '').trim();
    if (!pi) throw new Error('paymentIntent 不能为空');
    const { data, livemode } = await stripeRequest(args, 'POST', '/refunds', {
      form: {
        payment_intent: pi,
        amount: args.amount,
        reason: args.reason,
      },
    });
    return {
      ok: true,
      livemode,
      id: data.id,
      amount: data.amount,
      currency: data.currency,
      status: data.status,
    };
  },
};

function renderStripePanel(ctx = {}) {
  const state = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
  const rawKey = String(process.env.STRIPE_API_KEY || process.env.STRIPE_SECRET_KEY || '').trim();
  const hasKey = Boolean(rawKey);
  const keyMode = !hasKey ? '未配置' : rawKey.includes('_test_') ? '测试环境' : '生产环境';
  const probe = state.lastProbe || null;

  const eventNodes = [];
  if (probe) {
    if (probe.ok) {
      if ((probe.events || []).length === 0) {
        eventNodes.push({ type: 'empty', title: '暂无最近事件', subtitle: 'Stripe 返回的事件列表为空' });
      } else {
        for (const ev of probe.events.slice(0, 6)) {
          eventNodes.push({
            type: 'list_item',
            title: ev.type,
            subtitle: ev.id,
            meta: ev.pendingWebhooks > 0 ? `待投递 ${ev.pendingWebhooks}` : '已投递',
            tone: ev.pendingWebhooks > 0 ? 'warning' : 'default',
          });
        }
      }
    } else {
      eventNodes.push({ type: 'text', text: `连接失败：${probe.error}`, size: 'sm', tone: 'danger' });
    }
  } else {
    eventNodes.push({
      type: 'empty',
      title: hasKey ? '点击上方按钮拉取最近事件' : '请先配置 STRIPE_API_KEY',
      subtitle: '仅展示事件类型与投递状态，绝不暴露 API 密钥',
    });
  }

  return {
    badgeText: probe?.ok ? `${probe.count}` : hasKey ? keyMode : '未配置',
    state,
    view: {
      type: 'column',
      gap: 10,
      children: [
        {
          type: 'row',
          justify: 'between',
          align: 'center',
          children: [
            {
              type: 'row',
              gap: 8,
              align: 'center',
              children: [
                { type: 'text', text: '事件流 · 支付单 · 订阅与回调排查', size: 'xs', tone: 'muted' },
              ],
            },
            {
              type: 'badge',
              text: keyMode,
              tone: !hasKey ? 'warning' : keyMode === '测试环境' ? 'accent' : 'danger',
            },
          ],
        },
        {
          type: 'row',
          gap: 8,
          children: [
            {
              type: 'stat',
              grow: 1,
              label: '密钥状态',
              value: hasKey ? '已就绪' : '缺失',
              meta: keyMode,
            },
            {
              type: 'stat',
              label: '最近事件数',
              value: probe?.ok ? `${probe.count}` : '—',
              meta: probe?.updatedAt || '按需拉取',
            },
          ],
        },
        {
          type: 'button',
          label: '拉取最近支付事件',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        ...eventNodes,
        { type: 'divider' },
        {
          type: 'card',
          title: '支付排障快捷指令',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '检查失败订单与待投递回调',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请使用 stripe 插件查询最近的 PaymentIntents、事件流与 Webhook 端点，排查失败支付及回调异常。',
              },
            },
            {
              type: 'button',
              label: '核对活跃与逾期订阅',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请使用 stripe 插件列出当前 past_due 与 active 订阅状态并汇总异常账期。',
              },
            },
          ],
        },
      ],
    },
  };
}

export const slots = {
  panel: {
    async render(ctx = {}) {
      return renderStripePanel(ctx);
    },
    async action(handler, _payload = {}, ctx = {}) {
      const nextState = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler === 'probe') {
        try {
          const res = await tools.list_events({ limit: 8 });
          nextState.lastProbe = {
            ok: true,
            livemode: res.livemode,
            count: res.count,
            events: res.events || [],
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderStripePanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `已拉取 ${res.count} 条最近事件` };
        } catch (err) {
          nextState.lastProbe = {
            ok: false,
            error: err?.message || String(err),
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderStripePanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `拉取失败：${nextState.lastProbe.error}` };
        }
      }
      return renderStripePanel({ ...ctx, state: nextState });
    },
  },
};
