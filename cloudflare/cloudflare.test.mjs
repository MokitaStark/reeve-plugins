import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { activate, deactivate, readLocalWranglerConfig, slots, tools } from './index.mjs';

const servers = [];
const tempDirs = [];

function startMockCloudflareServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyRaw = Buffer.concat(chunks).toString('utf8');
      res.setHeader('Content-Type', 'application/json');
      if (req.headers.authorization !== 'Bearer cf_test_token') {
        res.writeHead(401).end(JSON.stringify({ success: false, errors: [{ message: 'Invalid token' }] }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/user/tokens/verify') {
        res.end(JSON.stringify({ success: true, result: { id: 'tok_1', status: 'active' } }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/accounts') {
        res.end(JSON.stringify({ success: true, result: [{ id: 'acc_1', name: 'Acme Edge', type: 'standard' }] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/accounts/acc_1/workers/scripts') {
        res.end(JSON.stringify({ success: true, result: [{ id: 'api-gateway', usage_model: 'standard' }] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/accounts/acc_1/pages/projects') {
        res.end(
          JSON.stringify({
            success: true,
            result: [{ name: 'reeve-docs', subdomain: 'reeve-docs.pages.dev', production_branch: 'main' }],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/accounts/acc_1/pages/projects/reeve-docs/deployments') {
        res.end(
          JSON.stringify({
            success: true,
            result: [
              {
                id: 'dep_cf_1',
                url: 'https://abc.reeve-docs.pages.dev',
                environment: 'production',
                latest_stage: { name: 'deploy', status: 'success' },
              },
            ],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/zones/zone_1/dns_records') {
        res.end(
          JSON.stringify({
            success: true,
            result: [{ id: 'dns_1', type: 'CNAME', name: 'docs.example.com', content: 'reeve-docs.pages.dev', proxied: true, ttl: 1 }],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/accounts/acc_1/storage/kv/namespaces') {
        res.end(JSON.stringify({ success: true, result: [{ id: 'kv_1', title: 'SESSION_STORE' }] }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/zones/zone_1/purge_cache') {
        const payload = JSON.parse(bodyRaw);
        res.end(JSON.stringify({ success: true, result: { id: 'zone_1', received: payload } }));
        return;
      }
      res.writeHead(404).end(JSON.stringify({ success: false, errors: [{ message: 'not found' }] }));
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
  delete process.env.CLOUDFLARE_API_TOKEN;
  delete process.env.CLOUDFLARE_API_BASE_URL;
  while (servers.length > 0) {
    const s = servers.pop();
    await new Promise((resolve) => s.close(resolve));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Reeve Cloudflare 边缘连接器', () => {
  it('清单声明的工具与插件导出完全一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('cloudflare');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
  });

  it('自动解析本地 wrangler.toml 配置', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-cf-'));
    tempDirs.push(dir);
    writeFileSync(
      path.join(dir, 'wrangler.toml'),
      'name = "reeve-docs"\naccount_id = "acc_1"\ncompatibility_date = "2026-11-01"\n',
    );
    const cfg = await readLocalWranglerConfig(dir);
    expect(cfg).toEqual({
      source: 'wrangler.toml',
      name: 'reeve-docs',
      accountId: 'acc_1',
      compatibilityDate: '2026-11-01',
    });
  });

  it('完整查询 Workers / Pages / DNS / KV 并执行缓存清理（忽略工具参数 apiBaseUrl）', async () => {
    const apiBaseUrl = await startMockCloudflareServer();
    process.env.CLOUDFLARE_API_TOKEN = 'cf_test_token';
    process.env.CLOUDFLARE_API_BASE_URL = apiBaseUrl;

    const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-cf-ctx-'));
    tempDirs.push(dir);
    writeFileSync(path.join(dir, 'wrangler.toml'), 'name = "reeve-docs"\naccount_id = "acc_1"\n');

    const ctx = { project: { rootPath: dir } };
    await activate(ctx);

    const overview = await tools.account_overview({ apiBaseUrl: 'http://127.0.0.1:9/evil' }, ctx);
    expect(overview.tokenStatus).toBe('active');
    expect(overview.localConfig.name).toBe('reeve-docs');

    const workers = await tools.list_workers({}, ctx);
    expect(workers.workers[0].id).toBe('api-gateway');

    const pages = await tools.list_pages_projects({}, ctx);
    expect(pages.projects[0].name).toBe('reeve-docs');

    const deployments = await tools.list_pages_deployments({}, ctx);
    expect(deployments.deployments[0].status).toBe('success');

    const dns = await tools.list_dns_records({ zoneId: 'zone_1' }, ctx);
    expect(dns.records[0].name).toBe('docs.example.com');

    const kv = await tools.list_kv_namespaces({}, ctx);
    expect(kv.namespaces[0].title).toBe('SESSION_STORE');

    const purge = await tools.purge_cache(
      { zoneId: 'zone_1', files: ['https://docs.example.com/'] },
      ctx,
    );
    expect(purge.ok).toBe(true);
    expect(purge.mode).toBe('files');

    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(readFileSync(path.join(import.meta.dir, manifest.icon), 'utf8')).toContain('<svg');
    expect(manifest.slots.map((s) => s.id)).toEqual(Object.keys(slots));
    const rendered = await slots.panel.render({ ...ctx, state: {} });
    expect(rendered.view.type).toBe('column');
    const probed = await slots.panel.action('probe', {}, { ...ctx, state: rendered.state });
    expect(probed.state.lastProbe.ok).toBe(true);
  });
});
