import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { activate, deactivate, slots, tools } from './index.mjs';

const servers = [];

function startMockStripe() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.headers.authorization !== 'Bearer sk_test_123') {
        res.writeHead(401).end(JSON.stringify({ error: { message: 'Invalid API Key' } }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/events') {
        res.end(JSON.stringify({ data: [{ id: 'evt_1', type: 'payment_intent.succeeded', pending_webhooks: 0 }] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/payment_intents') {
        res.end(JSON.stringify({ data: [{ id: 'pi_1', amount: 2000, currency: 'usd', status: 'succeeded' }] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/subscriptions') {
        res.end(JSON.stringify({ data: [{ id: 'sub_1', customer: 'cus_1', status: 'active' }] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/webhook_endpoints') {
        res.end(JSON.stringify({ data: [{ id: 'we_1', url: 'https://api.example.com/stripe/webhook', status: 'enabled', enabled_events: ['*'] }] }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/refunds') {
        res.end(JSON.stringify({ id: 're_1', amount: 2000, currency: 'usd', status: 'succeeded' }));
        return;
      }
      res.writeHead(404).end(JSON.stringify({ error: { message: 'not found' } }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      servers.push(server);
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

afterEach(async () => {
  await deactivate();
  delete process.env.STRIPE_API_KEY;
  delete process.env.STRIPE_API_BASE_URL;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve Stripe 支付调试连接器', () => {
  it('清单声明的工具与插件导出完全一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('stripe');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
  });

  it('完成事件、支付单、订阅、Webhook 查询与测试退款（忽略工具参数 apiBaseUrl）', async () => {
    const apiBaseUrl = await startMockStripe();
    process.env.STRIPE_API_KEY = 'sk_test_123';
    process.env.STRIPE_API_BASE_URL = apiBaseUrl;
    await activate({});

    const evs = await tools.list_events({ apiBaseUrl: 'http://127.0.0.1:9/evil' });
    expect(evs.livemode).toBe(false);
    expect(evs.events[0].id).toBe('evt_1');

    const pis = await tools.list_payment_intents({});
    expect(pis.paymentIntents[0].status).toBe('succeeded');

    const subs = await tools.list_subscriptions({});
    expect(subs.subscriptions[0].status).toBe('active');

    const wes = await tools.list_webhook_endpoints({});
    expect(wes.endpoints[0].id).toBe('we_1');

    const refund = await tools.create_refund({ paymentIntent: 'pi_1' });
    expect(refund.ok).toBe(true);
    expect(refund.status).toBe('succeeded');

    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(readFileSync(path.join(import.meta.dir, manifest.icon), 'utf8')).toContain('<svg');
    expect(manifest.slots.map((s) => s.id)).toEqual(Object.keys(slots));
    const rendered = await slots.panel.render({ state: {} });
    expect(rendered.badgeText).toBe('测试环境');
    const probed = await slots.panel.action('probe', {}, { state: rendered.state });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.count).toBe(1);
  });

  it('拦截 SSRF 元数据/保留地址与 200 非 JSON 响应，并兼容 204 空响应', async () => {
    process.env.STRIPE_API_KEY = 'sk_test_123';
    for (const badUrl of [
      'https://169.254.170.2/v1',
      'https://100.100.100.200/v1',
      'https://0.0.0.0/v1',
      'https://[fe80::1]/v1',
      'https://[::ffff:169.254.169.254]/v1',
    ]) {
      process.env.STRIPE_API_BASE_URL = badUrl;
      await expect(tools.list_events({})).rejects.toThrow('元数据地址');
    }

    let mode = 'html';
    const srv = http.createServer((_req, res) => {
      if (mode === '204') {
        res.writeHead(204).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>Gateway</html>');
    });
    const url = await new Promise((resolve) => {
      srv.listen(0, '127.0.0.1', () => {
        servers.push(srv);
        resolve(`http://127.0.0.1:${srv.address().port}`);
      });
    });
    process.env.STRIPE_API_BASE_URL = url;
    await expect(tools.list_events({})).rejects.toThrow('非 JSON');

    mode = '204';
    const emptyRes = await tools.list_events({});
    expect(emptyRes.count).toBe(0);
  });

  it('manifest.auth 声明式授权配置合规且环境变量名与源码一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    const src = readFileSync(path.join(import.meta.dir, 'index.mjs'), 'utf8');
    const auth = manifest.auth;
    expect(auth && typeof auth === 'object').toBe(true);
    expect(Array.isArray(auth.methods)).toBe(true);
    expect(auth.methods.length).toBeGreaterThanOrEqual(1);
    expect(auth.methods.length).toBeLessThanOrEqual(6);
    if (auth.docsUrl) {
      expect(new URL(auth.docsUrl).protocol).toBe('https:');
    }
    const ids = new Set();
    const providers = new Set(['wrangler', 'gh', 'vercel', 'supabase', 'gcloud', 'railway', 'flyctl', 'firebase', 'eas']);
    for (const m of auth.methods) {
      expect(m.id).toMatch(/^[a-z0-9][a-z0-9_-]{0,47}$/);
      expect(ids.has(m.id)).toBe(false);
      ids.add(m.id);
      expect(['cli_session', 'oauth2', 'token']).toContain(m.type);
      if (m.setupUrl) expect(new URL(m.setupUrl).protocol).toBe('https:');
      if (m.type === 'cli_session') {
        expect(providers.has(m.cli?.provider)).toBe(true);
        expect(m.cli?.targetEnv).toMatch(/^[A-Z][A-Z0-9_]{1,63}$/);
        expect(src).toContain(m.cli.targetEnv);
      }
      if (m.type === 'oauth2') {
        expect(new URL(m.oauth2?.authUrl).protocol).toBe('https:');
        expect(new URL(m.oauth2?.tokenUrl).protocol).toBe('https:');
        expect(m.oauth2?.accessTokenEnv).toMatch(/^[A-Z][A-Z0-9_]{1,63}$/);
        expect(src).toContain(m.oauth2.accessTokenEnv);
      }
      for (const f of m.fields || []) {
        expect(f.key).toMatch(/^[a-z0-9][a-z0-9_-]{0,47}$/);
        expect(f.env).toMatch(/^[A-Z][A-Z0-9_]{1,63}$/);
        expect(src).toContain(f.env);
      }
    }
    if (auth.defaultMethod) {
      expect(ids.has(auth.defaultMethod)).toBe(true);
    }
  });
});

