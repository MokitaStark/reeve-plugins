import { afterEach, describe, expect, test } from 'bun:test';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  activate,
  deactivate,
  maskLicenseKey,
  sanitizeEndpointUrl,
  sanitizeLemonSqueezyMessage,
  slots,
  tools,
} from './index.mjs';

const PLUGIN_DIR = import.meta.dir;
const manifest = JSON.parse(readFileSync(resolve(PLUGIN_DIR, 'reeve.plugin.json'), 'utf8'));
const iconSvg = readFileSync(resolve(PLUGIN_DIR, 'icon.svg'), 'utf8');

const ENV_KEYS = ['LEMONSQUEEZY_API_KEY', 'LEMON_SQUEEZY_API_KEY', 'LEMONSQUEEZY_API_BASE_URL'];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

function restoreEnv() {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
}

async function withMockServer(handler, fn) {
  const server = createServer((req, res) => {
    handler(req, res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

afterEach(() => {
  restoreEnv();
});

describe('lemonsqueezy 清单、图标与基础契约', () => {
  test('manifest 与代码导出保持一致且全只读', async () => {
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.id).toBe('lemonsqueezy');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.kind).toBe('worker');
    expect(manifest.engines.reeve).toBe('>=0.1.020');
    expect(manifest.slots[0].slot).toBe('right_panel');
    expect(manifest.slots[0].icon).toBe('icon.svg');
    expect(manifest.slots[0].order).toBe(59);

    const manifestTools = manifest.tools.map((t) => t.name).sort();
    const exportedTools = Object.keys(tools).sort();
    expect(exportedTools).toEqual(manifestTools);
    for (const t of manifest.tools) {
      expect(t.readOnly).toBe(true);
      expect(t.inputSchema.additionalProperties).toBe(false);
    }

    expect(await activate()).toEqual({ ok: true });
    expect(await deactivate()).toEqual({ ok: true });
  });

  test('icon.svg 符合安全白名单要求', () => {
    expect(Buffer.byteLength(iconSvg, 'utf8')).toBeLessThan(4096);
    expect(iconSvg).toContain('viewBox="0 0 24 24"');
    expect(iconSvg).not.toMatch(/<script|<style|foreignObject|\bon[a-z]+=/i);
  });

  test('脱敏辅助函数可剥离 License Key、Webhook 凭据与 JWT', () => {
    expect(maskLicenseKey('38b1460a-5104-4067-a91d-77b872934d51')).toBe('38b1****4d51');
    expect(maskLicenseKey('SHORT12')).toBe('***');

    const safeUrl = sanitizeEndpointUrl('https://user:pass@hooks.example.com/ls?secret=whsec_123&env=prod');
    expect(safeUrl).not.toContain('user:pass');
    expect(safeUrl).not.toContain('whsec_123');
    expect(safeUrl).toContain('env=prod');

    process.env.LEMONSQUEEZY_API_KEY = 'ls_secret_token_9999';
    const msg = sanitizeLemonSqueezyMessage(
      'Bearer ls_secret_token_9999 eyJhbGciOiJIUzI1NiJ9.payload.sig ?signature=abc123',
    );
    expect(msg).not.toContain('ls_secret_token_9999');
    expect(msg).not.toContain('payload.sig');
    expect(msg).not.toContain('abc123');
  });
});

describe('lemonsqueezy 工具闭环与安全防护', () => {
  test('6 个只读工具完整走通 JSON:API 解析、变体展开与脱敏', async () => {
    await withMockServer(
      (req, res) => {
        expect(req.headers.authorization).toBe('Bearer ls_test_key_123456');
        expect(req.headers.accept).toBe('application/vnd.api+json');
        const url = new URL(req.url, 'http://127.0.0.1');

        res.setHeader('Content-Type', 'application/vnd.api+json');
        if (url.pathname === '/v1/stores') {
          res.end(
            JSON.stringify({
              meta: { page: { currentPage: 1, lastPage: 1, perPage: 20, total: 1 } },
              data: [
                {
                  id: '101',
                  type: 'stores',
                  attributes: {
                    name: 'Reeve SaaS Store',
                    slug: 'reeve-saas',
                    domain: 'reeve-saas.lemonsqueezy.com',
                    currency: 'USD',
                    country: 'US',
                    total_sales: 42,
                    total_revenue_formatted: '$1,260.00',
                    test_mode: false,
                    created_at: '2026-01-01T00:00:00Z',
                  },
                },
              ],
            }),
          );
          return;
        }
        if (url.pathname === '/v1/products') {
          expect(url.searchParams.get('filter[store_id]')).toBe('101');
          expect(url.searchParams.get('include')).toBe('variants');
          res.end(
            JSON.stringify({
              data: [
                {
                  id: '201',
                  type: 'products',
                  attributes: {
                    store_id: 101,
                    name: 'Reeve Pro',
                    slug: 'reeve-pro',
                    status: 'published',
                    price: 1900,
                    price_formatted: '$19.00',
                    test_mode: false,
                  },
                },
              ],
              included: [
                {
                  id: '301',
                  type: 'variants',
                  attributes: {
                    product_id: 201,
                    name: 'Monthly Plan',
                    price: 1900,
                    is_subscription: true,
                    interval: 'month',
                    interval_count: 1,
                    status: 'published',
                  },
                },
              ],
            }),
          );
          return;
        }
        if (url.pathname === '/v1/orders') {
          expect(url.searchParams.get('filter[user_email]')).toBe('alice@example.com');
          res.end(
            JSON.stringify({
              data: [
                {
                  id: '401',
                  type: 'orders',
                  attributes: {
                    store_id: 101,
                    order_number: 1001,
                    user_email: 'alice@example.com',
                    currency: 'USD',
                    status: 'paid',
                    total: 1900,
                    total_formatted: '$19.00',
                    refunded: false,
                    first_order_item: { product_id: 201, product_name: 'Reeve Pro', variant_id: 301, variant_name: 'Monthly Plan' },
                  },
                },
              ],
            }),
          );
          return;
        }
        if (url.pathname === '/v1/subscriptions') {
          expect(url.searchParams.get('filter[status]')).toBe('past_due');
          res.end(
            JSON.stringify({
              data: [
                {
                  id: '501',
                  type: 'subscriptions',
                  attributes: {
                    store_id: 101,
                    order_id: 401,
                    product_name: 'Reeve Pro',
                    variant_name: 'Monthly Plan',
                    user_email: 'alice@example.com',
                    status: 'past_due',
                    card_brand: 'visa',
                    card_last_four: '4242',
                    renews_at: '2026-12-01T00:00:00Z',
                  },
                },
              ],
            }),
          );
          return;
        }
        if (url.pathname === '/v1/license-keys') {
          res.end(
            JSON.stringify({
              data: [
                {
                  id: '601',
                  type: 'license-keys',
                  attributes: {
                    store_id: 101,
                    order_id: 401,
                    product_id: 201,
                    user_email: 'alice@example.com',
                    key: 'LSKY-9988-7766-5544-ABCD',
                    status: 'active',
                    activation_limit: 3,
                    instances_count: 2,
                    expires_at: null,
                  },
                },
              ],
            }),
          );
          return;
        }
        if (url.pathname === '/v1/webhooks') {
          res.end(
            JSON.stringify({
              data: [
                {
                  id: '701',
                  type: 'webhooks',
                  attributes: {
                    store_id: 101,
                    url: 'https://bot:superpass@api.example.com/webhooks/ls?token=secret_tok_888&v=2',
                    secret: 'whsec_should_never_leak',
                    events: ['order_created', 'subscription_payment_failed'],
                    last_sent_at: '2026-11-30T10:00:00Z',
                    test_mode: false,
                  },
                },
              ],
            }),
          );
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ errors: [{ detail: 'Not found' }] }));
      },
      async (baseUrl) => {
        process.env.LEMONSQUEEZY_API_KEY = 'ls_test_key_123456';
        process.env.LEMONSQUEEZY_API_BASE_URL = baseUrl;

        const storesRes = await tools.list_stores();
        expect(storesRes.count).toBe(1);
        expect(storesRes.stores[0].name).toBe('Reeve SaaS Store');

        const productsRes = await tools.list_products({ storeId: '101' });
        expect(productsRes.products[0].variants).toHaveLength(1);
        expect(productsRes.products[0].variants[0].interval).toBe('month');

        const ordersRes = await tools.list_orders({ userEmail: 'alice@example.com' });
        expect(ordersRes.orders[0].totalFormatted).toBe('$19.00');

        const subsRes = await tools.list_subscriptions({ status: 'past_due' });
        expect(subsRes.subscriptions[0].status).toBe('past_due');

        const keysRes = await tools.list_license_keys({ storeId: '101' });
        const serializedKeys = JSON.stringify(keysRes);
        expect(serializedKeys).not.toContain('9988-7766');
        expect(keysRes.licenseKeys[0].keyMasked).toBe('LSKY****ABCD');

        const whRes = await tools.list_webhooks({ storeId: '101' });
        const serializedWh = JSON.stringify(whRes);
        expect(serializedWh).not.toContain('whsec_should_never_leak');
        expect(serializedWh).not.toContain('superpass');
        expect(serializedWh).not.toContain('secret_tok_888');
        expect(whRes.webhooks[0].events).toContain('subscription_payment_failed');

        // 侧栏渲染与 probe 闭环
        const initial = await slots.panel.render({});
        expect(initial.badge.text).toBe('凭据就绪');
        const probed = await slots.panel.action({ action: 'probe', state: {} });
        expect(probed.state.lastProbe.ok).toBe(true);
        expect(probed.state.lastProbe.storeCount).toBe(1);
        expect(probed.state.lastProbe.webhookCount).toBe(1);
      },
    );
  });

  test('SSRF 拦截云厂商元数据与所有保留地址，不误伤普通域名', async () => {
    process.env.LEMONSQUEEZY_API_KEY = 'ls_test_key_123456';
    const blockedUrls = [
      'https://169.254.169.254/v1',
      'https://100.100.100.200/v1',
      'https://metadata.google.internal/v1',
      'https://metadata.goog/v1',
      'https://0.0.0.0/v1',
      'https://[::]/v1',
      'https://[fe80::1]/v1',
      'https://[::ffff:169.254.169.254]/v1',
    ];
    for (const bad of blockedUrls) {
      process.env.LEMONSQUEEZY_API_BASE_URL = bad;
      await expect(tools.list_stores()).rejects.toThrow('元数据地址');
    }

    process.env.LEMONSQUEEZY_API_BASE_URL = 'http://api.lemonsqueezy.com/v1';
    await expect(tools.list_stores()).rejects.toThrow('仅支持 HTTPS');

    process.env.LEMONSQUEEZY_API_BASE_URL = 'https://user:pass@api.lemonsqueezy.com/v1';
    await expect(tools.list_stores()).rejects.toThrow('URL 凭据');
  });

  test('HTTP 200 非 JSON 响应报错，204 空响应兼容，错误脱敏', async () => {
    await withMockServer(
      (req, res) => {
        if (req.url.startsWith('/v1/stores')) {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/html');
          res.end('<html>Bad Gateway Proxy</html>');
          return;
        }
        if (req.url.startsWith('/v1/orders')) {
          res.statusCode = 204;
          res.end();
          return;
        }
        res.statusCode = 401;
        res.setHeader('Content-Type', 'application/vnd.api+json');
        res.end(JSON.stringify({ errors: [{ detail: 'Invalid Bearer ls_secret_err_777' }] }));
      },
      async (baseUrl) => {
        process.env.LEMONSQUEEZY_API_KEY = 'ls_secret_err_777';
        process.env.LEMONSQUEEZY_API_BASE_URL = baseUrl;

        await expect(tools.list_stores()).rejects.toThrow('返回了非 JSON 响应 (HTTP 200)');

        const emptyOrders = await tools.list_orders();
        expect(emptyOrders.count).toBe(0);

        let errMsg = '';
        try {
          await tools.list_webhooks();
        } catch (err) {
          errMsg = err.message;
        }
        expect(errMsg).toContain('401');
        expect(errMsg).not.toContain('ls_secret_err_777');
      },
    );
  });

  test('非法枚举状态与非法 ID 被拦截', async () => {
    process.env.LEMONSQUEEZY_API_KEY = 'ls_test_key_123456';
    await expect(tools.list_subscriptions({ status: 'bogus' })).rejects.toThrow('不支持的订阅状态');
    await expect(tools.list_license_keys({ status: 'bogus' })).rejects.toThrow('不支持的 License 状态');
    await expect(tools.list_products({ storeId: '../admin' })).rejects.toThrow('storeId 格式无效');
  });
});
