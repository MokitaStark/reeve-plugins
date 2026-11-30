import { afterEach, describe, expect, test } from 'bun:test';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  activate,
  deactivate,
  resolvePaddleConfig,
  sanitizePaddleMessage,
  slots,
  tools,
} from './index.mjs';

const PLUGIN_DIR = import.meta.dir;
const manifest = JSON.parse(readFileSync(resolve(PLUGIN_DIR, 'reeve.plugin.json'), 'utf8'));
const iconSvg = readFileSync(resolve(PLUGIN_DIR, 'icon.svg'), 'utf8');

const ENV_KEYS = [
  'PADDLE_API_KEY',
  'PADDLE_API_TOKEN',
  'PADDLE_ENV',
  'PADDLE_SANDBOX',
  'PADDLE_API_BASE_URL',
];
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
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

afterEach(() => {
  restoreEnv();
});

describe('paddle 清单、图标、环境切换与脱敏', () => {
  test('manifest 与代码导出保持一致且全只读', async () => {
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.id).toBe('paddle');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.kind).toBe('worker');
    expect(manifest.engines.reeve).toBe('>=0.1.020');
    expect(manifest.slots[0].slot).toBe('right_panel');
    expect(manifest.slots[0].icon).toBe('icon.svg');
    expect(manifest.slots[0].order).toBe(60);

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

  test('Sandbox 与 Live 环境自动识别和显式覆盖正确', () => {
    delete process.env.PADDLE_ENV;
    delete process.env.PADDLE_SANDBOX;
    delete process.env.PADDLE_API_BASE_URL;

    process.env.PADDLE_API_KEY = 'pdl_sdbx_apikey_abc123';
    expect(resolvePaddleConfig().environment).toBe('sandbox');
    expect(resolvePaddleConfig().rawBaseUrl).toBe('https://sandbox-api.paddle.com');

    process.env.PADDLE_API_KEY = 'pdl_live_apikey_xyz789';
    expect(resolvePaddleConfig().environment).toBe('live');
    expect(resolvePaddleConfig().rawBaseUrl).toBe('https://api.paddle.com');

    process.env.PADDLE_ENV = 'sandbox';
    expect(resolvePaddleConfig().environment).toBe('sandbox');
    expect(resolvePaddleConfig().rawBaseUrl).toBe('https://sandbox-api.paddle.com');

    delete process.env.PADDLE_ENV;
    process.env.PADDLE_SANDBOX = 'true';
    expect(resolvePaddleConfig().environment).toBe('sandbox');
  });

  test('sanitizePaddleMessage 脱敏 pdl_* 密钥、Bearer 与查询参数', () => {
    process.env.PADDLE_API_KEY = 'pdl_live_apikey_supersecret_999';
    const cleaned = sanitizePaddleMessage(
      'Bearer pdl_live_apikey_supersecret_999 pdl_sdbx_apikey_other pdl_ntfset_secret123 ?token=tok_abc',
    );
    expect(cleaned).not.toContain('supersecret_999');
    expect(cleaned).not.toContain('apikey_other');
    expect(cleaned).not.toContain('secret123');
    expect(cleaned).not.toContain('tok_abc');
  });
});

describe('paddle 工具闭环与安全防护', () => {
  test('6 个只读工具与侧栏 probe 完整闭环', async () => {
    await withMockServer(
      (req, res) => {
        expect(req.headers.authorization).toBe('Bearer pdl_sdbx_apikey_test001');
        const url = new URL(req.url, 'http://127.0.0.1');
        res.setHeader('Content-Type', 'application/json');

        if (url.pathname === '/products') {
          res.end(
            JSON.stringify({
              data: [
                {
                  id: 'pro_01',
                  name: 'Reeve Cloud',
                  type: 'standard',
                  tax_category: 'saas',
                  status: 'active',
                  prices: [
                    {
                      id: 'pri_01',
                      product_id: 'pro_01',
                      description: 'Monthly seat',
                      status: 'active',
                      unit_price: { amount: '2900', currency_code: 'USD' },
                      billing_cycle: { interval: 'month', frequency: 1 },
                    },
                  ],
                },
              ],
              meta: {
                pagination: {
                  per_page: 20,
                  has_more: true,
                  estimated_total: 2,
                  next: 'https://sandbox-api.paddle.com/products?after=pro_01',
                },
              },
            }),
          );
          return;
        }
        if (url.pathname === '/prices') {
          expect(url.searchParams.get('product_id')).toBe('pro_01');
          res.end(
            JSON.stringify({
              data: [
                {
                  id: 'pri_01',
                  product_id: 'pro_01',
                  name: 'Pro Monthly',
                  status: 'active',
                  unit_price: { amount: '2900', currency_code: 'USD' },
                  billing_cycle: { interval: 'month', frequency: 1 },
                },
              ],
              meta: { pagination: { per_page: 20, has_more: false, estimated_total: 1 } },
            }),
          );
          return;
        }
        if (url.pathname === '/customers') {
          expect(url.searchParams.get('email')).toBe('bob@example.com');
          res.end(
            JSON.stringify({
              data: [
                {
                  id: 'ctm_01',
                  name: 'Bob',
                  email: 'bob@example.com',
                  status: 'active',
                  locale: 'en',
                },
              ],
              meta: { pagination: { per_page: 20, has_more: false, estimated_total: 1 } },
            }),
          );
          return;
        }
        if (url.pathname === '/subscriptions') {
          expect(url.searchParams.get('status')).toBe('past_due');
          res.end(
            JSON.stringify({
              data: [
                {
                  id: 'sub_01',
                  status: 'past_due',
                  customer_id: 'ctm_01',
                  currency_code: 'USD',
                  billing_cycle: { interval: 'month', frequency: 1 },
                  next_billed_at: '2026-12-05T00:00:00Z',
                  items: [{ price: { id: 'pri_01' } }],
                },
              ],
              meta: { pagination: { per_page: 20, has_more: false, estimated_total: 1 } },
            }),
          );
          return;
        }
        if (url.pathname === '/transactions') {
          expect(url.searchParams.get('subscription_id')).toBe('sub_01');
          res.end(
            JSON.stringify({
              data: [
                {
                  id: 'txn_01',
                  status: 'past_due',
                  customer_id: 'ctm_01',
                  subscription_id: 'sub_01',
                  invoice_number: 'INV-2026-001',
                  currency_code: 'USD',
                  details: {
                    totals: { subtotal: '2900', tax: '0', total: '2900', grand_total: '2900', currency_code: 'USD' },
                  },
                },
              ],
              meta: { pagination: { per_page: 20, has_more: false, estimated_total: 1 } },
            }),
          );
          return;
        }
        if (url.pathname === '/notifications') {
          const st = url.searchParams.get('status');
          if (st === 'failed') {
            res.end(
              JSON.stringify({
                data: [
                  {
                    id: 'ntf_01',
                    type: 'transaction.payment_failed',
                    status: 'failed',
                    origin: 'event',
                    times_attempted: 5,
                    notification_setting_id: 'ntfset_01',
                    payload: {
                      event_id: 'evt_01',
                      event_type: 'transaction.payment_failed',
                      data: { secret_customer_note: 'do_not_expose_raw_payload' },
                    },
                    occurred_at: '2026-11-30T08:00:00Z',
                  },
                ],
                meta: { pagination: { per_page: 10, has_more: false, estimated_total: 1 } },
              }),
            );
            return;
          }
          res.end(
            JSON.stringify({
              data: [],
              meta: { pagination: { per_page: 10, has_more: false, estimated_total: 0 } },
            }),
          );
          return;
        }

        res.statusCode = 404;
        res.end(JSON.stringify({ error: { code: 'not_found', detail: 'Resource not found' } }));
      },
      async (baseUrl) => {
        process.env.PADDLE_API_KEY = 'pdl_sdbx_apikey_test001';
        process.env.PADDLE_API_BASE_URL = baseUrl;

        const prodRes = await tools.list_products({ status: 'active' });
        expect(prodRes.environment).toBe('sandbox');
        expect(prodRes.products[0].prices).toHaveLength(1);
        expect(prodRes.pagination.nextAfter).toBe('pro_01');

        const pricesRes = await tools.list_prices({ productId: 'pro_01' });
        expect(pricesRes.prices[0].unitPrice.amount).toBe('2900');

        const custRes = await tools.list_customers({ email: 'bob@example.com' });
        expect(custRes.customers[0].id).toBe('ctm_01');

        const subRes = await tools.list_subscriptions({ customerId: 'ctm_01', status: 'past_due' });
        expect(subRes.subscriptions[0].itemCount).toBe(1);

        const txnRes = await tools.list_transactions({ subscriptionId: 'sub_01', status: 'past_due' });
        expect(txnRes.transactions[0].totals.grandTotal).toBe('2900');

        const ntfRes = await tools.list_notifications({ status: 'failed' });
        expect(ntfRes.notifications[0].timesAttempted).toBe(5);
        expect(ntfRes.notifications[0].payloadEventId).toBe('evt_01');
        expect(JSON.stringify(ntfRes)).not.toContain('do_not_expose_raw_payload');

        const initial = await slots.panel.render({});
        expect(initial.badge.text).toBe('Sandbox 就绪');
        const probed = await slots.panel.action({ action: 'probe', state: {} });
        expect(probed.state.lastProbe.ok).toBe(true);
        expect(probed.state.lastProbe.failedNotifications).toBe(1);
        expect(probed.badge.text).toBe('1 条回调异常');
      },
    );
  });

  test('SSRF 拦截云厂商元数据与所有保留地址', async () => {
    process.env.PADDLE_API_KEY = 'pdl_sdbx_apikey_test001';
    const blockedUrls = [
      'https://169.254.169.254',
      'https://100.100.100.200',
      'https://metadata.google.internal',
      'https://metadata.goog',
      'https://0.0.0.0',
      'https://[::]',
      'https://[fe80::1]',
      'https://[::ffff:169.254.169.254]',
    ];
    for (const bad of blockedUrls) {
      process.env.PADDLE_API_BASE_URL = bad;
      await expect(tools.list_products()).rejects.toThrow('元数据地址');
    }

    process.env.PADDLE_API_BASE_URL = 'http://api.paddle.com';
    await expect(tools.list_products()).rejects.toThrow('仅支持 HTTPS');

    process.env.PADDLE_API_BASE_URL = 'https://user:pass@api.paddle.com';
    await expect(tools.list_products()).rejects.toThrow('URL 凭据');
  });

  test('HTTP 200 非 JSON 报错、204 空响应兼容、错误脱敏与参数校验', async () => {
    await withMockServer(
      (req, res) => {
        if (req.url.startsWith('/products')) {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/html');
          res.end('<html>Maintenance</html>');
          return;
        }
        if (req.url.startsWith('/prices')) {
          res.statusCode = 204;
          res.end();
          return;
        }
        res.statusCode = 403;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            error: {
              code: 'forbidden',
              detail: 'Key pdl_live_apikey_leak999 is not authorized',
            },
          }),
        );
      },
      async (baseUrl) => {
        process.env.PADDLE_API_KEY = 'pdl_live_apikey_leak999';
        process.env.PADDLE_API_BASE_URL = baseUrl;

        await expect(tools.list_products()).rejects.toThrow('返回了非 JSON 响应 (HTTP 200)');

        const emptyPrices = await tools.list_prices();
        expect(emptyPrices.count).toBe(0);

        let errMsg = '';
        try {
          await tools.list_customers();
        } catch (err) {
          errMsg = err.message;
        }
        expect(errMsg).toContain('403');
        expect(errMsg).not.toContain('pdl_live_apikey_leak999');

        await expect(tools.list_subscriptions({ status: 'unknown' })).rejects.toThrow('不支持的订阅状态');
        await expect(tools.list_transactions({ customerId: '../evil' })).rejects.toThrow('customerId 格式无效');
      },
    );
  });
});
