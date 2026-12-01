import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  activate,
  assertD1ReadonlySql,
  deactivate,
  readLocalWranglerConfig,
  resolvePluginConfig,
  slots,
  tools,
} from './index.mjs';

const servers = [];
const tempDirs = [];

function startMockCloudflareServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyRaw = Buffer.concat(chunks).toString('utf8');
      if (req.headers.authorization !== 'Bearer cf_test_token') {
        res.setHeader('Content-Type', 'application/json');
        res.writeHead(401).end(JSON.stringify({ success: false, errors: [{ message: 'Invalid token' }] }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/accounts/acc_1/storage/kv/namespaces/kv_1/values/feature_flag') {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end('enabled=true token=leak_should_redact');
        return;
      }
      if (req.method === 'GET' && url.pathname === '/accounts/acc_1/storage/kv/namespaces/kv_1/values/api_secret_key') {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end('super_raw_secret_value');
        return;
      }

      res.setHeader('Content-Type', 'application/json');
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
      if (req.method === 'GET' && url.pathname === '/accounts/acc_1/workers/scripts/reeve-docs/deployments') {
        res.end(
          JSON.stringify({
            success: true,
            result: {
              deployments: [
                {
                  id: 'wdep_1',
                  source: 'wrangler',
                  strategy: 'percentage',
                  author_email: 'alice@example.com',
                  created_on: '2026-11-30T08:00:00Z',
                  versions: [{ version_id: 'ver_a', percentage: 100 }],
                },
              ],
            },
          }),
        );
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
      if (req.method === 'GET' && url.pathname === '/accounts/acc_1/d1/database') {
        res.end(
          JSON.stringify({
            success: true,
            result: [
              {
                uuid: 'd1_uuid_1',
                name: 'reeve-prod-db',
                version: 'production',
                num_tables: 6,
                file_size: 40960,
                created_at: '2026-10-01T00:00:00Z',
              },
            ],
          }),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/accounts/acc_1/d1/database/d1_uuid_1/query') {
        res.end(
          JSON.stringify({
            success: true,
            result: [
              {
                results: [
                  { id: 1, name: 'alice', password_hash: 'hash_secret_123' },
                  { id: 2, name: 'bob', password_hash: 'hash_secret_456' },
                ],
                meta: { duration: 1.4, rows_read: 2, rows_written: 0 },
              },
            ],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/accounts/acc_1/r2/buckets') {
        res.end(
          JSON.stringify({
            success: true,
            result: {
              buckets: [
                {
                  name: 'reeve-assets',
                  location: 'APAC',
                  storage_class: 'Standard',
                  creation_date: '2026-09-01T00:00:00Z',
                },
              ],
            },
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/accounts/acc_1/queues') {
        res.end(
          JSON.stringify({
            success: true,
            result: [
              {
                queue_id: 'q_1',
                queue_name: 'webhook-jobs',
                producers_total_count: 1,
                consumers_total_count: 2,
                created_on: '2026-09-10T00:00:00Z',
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
            result: [
              { id: 'dns_1', type: 'CNAME', name: 'docs.example.com', content: 'reeve-docs.pages.dev', proxied: true, ttl: 1 },
            ],
          }),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/zones/zone_1/dns_records') {
        const payload = JSON.parse(bodyRaw);
        res.end(JSON.stringify({ success: true, result: { id: 'dns_new_2', ...payload } }));
        return;
      }
      if (req.method === 'PUT' && url.pathname === '/zones/zone_1/dns_records/dns_1') {
        const payload = JSON.parse(bodyRaw);
        res.end(JSON.stringify({ success: true, result: { id: 'dns_1', ...payload } }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/accounts/acc_1/storage/kv/namespaces') {
        res.end(JSON.stringify({ success: true, result: [{ id: 'kv_1', title: 'SESSION_STORE' }] }));
        return;
      }
      if (req.method === 'PUT' && url.pathname === '/accounts/acc_1/storage/kv/namespaces/kv_1/values/feature_flag') {
        res.end(JSON.stringify({ success: true, result: {} }));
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
  it('清单声明的工具与插件导出完全一致，且版本号升级为 1.2.0', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('cloudflare');
    expect(manifest.version).toBe('1.2.0');
    expect(manifest.slots[0].order).toBe(20);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
  });

  it('严格校验 D1 只读 SQL 门禁，阻断写入、多语句、块注释与非法 PRAGMA', () => {
    expect(assertD1ReadonlySql('SELECT id, name FROM users;')).toBe('SELECT id, name FROM users');
    expect(assertD1ReadonlySql('PRAGMA table_info("users")')).toBe('PRAGMA table_info("users")');
    expect(() => assertD1ReadonlySql('DELETE FROM users')).toThrow(/拒绝 DELETE/);
    expect(() => assertD1ReadonlySql('SELECT 1; DROP TABLE users')).toThrow(/单条/);
    expect(() => assertD1ReadonlySql('SELECT /* block */ 1')).toThrow(/块注释/);
    expect(() => assertD1ReadonlySql('PRAGMA journal_mode = WAL')).toThrow(/PRAGMA/);
    expect(() => assertD1ReadonlySql('EXPLAIN ANALYZE SELECT 1')).toThrow(/EXPLAIN ANALYZE/);
  });

  it('自动解析本地 wrangler.toml 配置与 D1/R2/KV/Queues 绑定数量', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-cf-'));
    tempDirs.push(dir);
    writeFileSync(
      path.join(dir, 'wrangler.toml'),
      [
        'name = "reeve-docs"',
        'account_id = "acc_1"',
        'compatibility_date = "2026-11-01"',
        '[[d1_databases]]',
        'binding = "DB"',
        '[[r2_buckets]]',
        'binding = "ASSETS"',
        '[[kv_namespaces]]',
        'binding = "CACHE"',
        '[[queues.producers]]',
        'queue = "jobs"',
      ].join('\n'),
    );
    const cfg = await readLocalWranglerConfig(dir);
    expect(cfg).toEqual({
      source: 'wrangler.toml',
      name: 'reeve-docs',
      accountId: 'acc_1',
      compatibilityDate: '2026-11-01',
      bindings: { d1: 1, r2: 1, kv: 1, queues: 1 },
    });
  });

  it('完整查询 Workers/版本/Pages/D1/R2/Queues/DNS/KV 并执行受控 KV 写入、DNS 变更与清缓存', async () => {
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

    const wDeps = await tools.list_worker_deployments({}, ctx);
    expect(wDeps.scriptName).toBe('reeve-docs');
    expect(wDeps.deployments[0].versions[0].versionId).toBe('ver_a');
    expect(wDeps.deployments[0].authorEmail).toBe('a***@example.com');

    const pages = await tools.list_pages_projects({}, ctx);
    expect(pages.projects[0].name).toBe('reeve-docs');

    const deployments = await tools.list_pages_deployments({}, ctx);
    expect(deployments.deployments[0].status).toBe('success');

    const d1s = await tools.list_d1_databases({}, ctx);
    expect(d1s.databases[0].uuid).toBe('d1_uuid_1');

    const d1Query = await tools.query_d1_readonly(
      { databaseId: 'd1_uuid_1', sql: 'SELECT id, name, password_hash FROM users', limit: 1 },
      ctx,
    );
    expect(d1Query.readOnly).toBe(true);
    expect(d1Query.rowCount).toBe(1);
    expect(d1Query.truncated).toBe(true);
    expect(d1Query.rows[0].password_hash).toBe('***');
    expect(d1Query.redactedColumns).toEqual(['password_hash']);

    const r2 = await tools.list_r2_buckets({}, ctx);
    expect(r2.buckets[0].name).toBe('reeve-assets');

    const queues = await tools.list_queues({}, ctx);
    expect(queues.queues[0].queueName).toBe('webhook-jobs');
    expect(queues.queues[0].consumersTotalCount).toBe(2);

    const dns = await tools.list_dns_records({ zoneId: 'zone_1' }, ctx);
    expect(dns.records[0].name).toBe('docs.example.com');

    const dnsCreated = await tools.upsert_dns_record(
      { zoneId: 'zone_1', type: 'A', name: 'api.example.com', content: '203.0.113.10', proxied: true },
      ctx,
    );
    expect(dnsCreated.ok).toBe(true);
    expect(dnsCreated.action).toBe('created');
    expect(dnsCreated.record.id).toBe('dns_new_2');

    const dnsUpdated = await tools.upsert_dns_record(
      { zoneId: 'zone_1', recordId: 'dns_1', type: 'CNAME', name: 'docs.example.com', content: 'v2.pages.dev' },
      ctx,
    );
    expect(dnsUpdated.action).toBe('updated');
    expect(dnsUpdated.record.content).toBe('v2.pages.dev');

    const kv = await tools.list_kv_namespaces({}, ctx);
    expect(kv.namespaces[0].title).toBe('SESSION_STORE');

    const kvVal = await tools.get_kv_value({ namespaceId: 'kv_1', key: 'feature_flag' }, ctx);
    expect(kvVal.value).toBe('enabled=true token=***');

    const kvSecret = await tools.get_kv_value({ namespaceId: 'kv_1', key: 'api_secret_key' }, ctx);
    expect(kvSecret.redacted).toBe(true);
    expect(JSON.stringify(kvSecret)).not.toContain('super_raw_secret_value');

    const kvPut = await tools.put_kv_value(
      { namespaceId: 'kv_1', key: 'feature_flag', value: 'raw_secret_val', expirationTtl: 120 },
      ctx,
    );
    expect(kvPut.ok).toBe(true);
    expect(kvPut.redacted).toBe(true);
    expect(JSON.stringify(kvPut)).not.toContain('raw_secret_val');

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
    expect(probed.state.lastProbe.d1Count).toBe(1);
    expect(probed.state.lastProbe.r2Count).toBe(1);
    expect(probed.state.lastProbe.queueCount).toBe(1);
  });

  it('拦截 SSRF 元数据/保留地址、200 非 JSON 响应、越界 wrangler 符号链接且无 stdout 污染', async () => {
    process.env.CLOUDFLARE_API_TOKEN = 'cf_test_token';
    for (const badUrl of [
      'https://169.254.170.2/client/v4',
      'https://100.100.100.200/client/v4',
      'https://0.0.0.0/client/v4',
      'https://[fe80::1]/client/v4',
      'https://[::ffff:169.254.169.254]/client/v4',
    ]) {
      process.env.CLOUDFLARE_API_BASE_URL = badUrl;
      await expect(tools.account_overview({})).rejects.toThrow('元数据地址');
    }

    const htmlSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>Blocked</html>');
    });
    const htmlBase = await new Promise((resolve) => {
      htmlSrv.listen(0, '127.0.0.1', () => {
        servers.push(htmlSrv);
        resolve(`http://127.0.0.1:${htmlSrv.address().port}`);
      });
    });
    process.env.CLOUDFLARE_API_BASE_URL = htmlBase;
    await expect(tools.account_overview({})).rejects.toThrow('非 JSON');

    const ws = mkdtempSync(path.join(os.tmpdir(), 'reeve-cf-ws-'));
    const outside = mkdtempSync(path.join(os.tmpdir(), 'reeve-cf-out-'));
    tempDirs.push(ws, outside);
    const outsideToml = path.join(outside, 'wrangler.toml');
    writeFileSync(outsideToml, 'name = "secret-worker"\naccount_id = "acc_leaked"\n', 'utf8');
    symlinkSync(outsideToml, path.join(ws, 'wrangler.toml'));
    expect(await readLocalWranglerConfig(ws)).toBeNull();

    const src = readFileSync(path.join(import.meta.dir, 'index.mjs'), 'utf8');
    expect(src).not.toContain('console.log(');
    expect(src).not.toContain('process.stdout.write');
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
    expect(auth.defaultMethod).toBe('wrangler');
  });

  it('未授权状态下右侧栏面板引导用户在账号授权与连接页一键登录', async () => {
    delete process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.CF_API_TOKEN;
    const unauth = await slots.panel.render({ project: { rootPath: '' }, state: {} });
    expect(unauth.badgeText).toBe('待授权');
    expect(JSON.stringify(unauth.view)).toContain('账号授权与连接');
    expect(JSON.stringify(unauth.view)).toContain('Wrangler');
  });

  it('兼容 Wrangler OAuth 令牌在 /user/tokens/verify 失败时降级，且面板 probe 优先使用 CLOUDFLARE_ACCOUNT_ID', async () => {
    const queriedAccountIds = [];
    const srv = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      res.setHeader('Content-Type', 'application/json');
      if (url.pathname === '/user/tokens/verify') {
        res.writeHead(403).end(JSON.stringify({ success: false, errors: [{ message: 'OAuth token cannot verify' }] }));
        return;
      }
      if (url.pathname === '/accounts') {
        res.end(
          JSON.stringify({
            success: true,
            result: [
              { id: 'acc_first', name: 'First Account' },
              { id: 'acc_env_target', name: 'Target Account' },
            ],
          }),
        );
        return;
      }
      const m = url.pathname.match(/^\/accounts\/([^/]+)\//);
      if (m) queriedAccountIds.push(m[1]);
      res.end(JSON.stringify({ success: true, result: [] }));
    });
    const baseUrl = await new Promise((resolve) => {
      srv.listen(0, '127.0.0.1', () => {
        servers.push(srv);
        resolve(`http://127.0.0.1:${srv.address().port}`);
      });
    });

    process.env.CLOUDFLARE_API_TOKEN = 'wrangler_oauth_token_demo';
    process.env.CLOUDFLARE_API_BASE_URL = baseUrl;
    process.env.CLOUDFLARE_ACCOUNT_ID = 'acc_env_target';
    try {
      const overview = await tools.account_overview({}, {});
      expect(overview.tokenVerified).toBe(false);
      expect(overview.accounts.length).toBe(2);

      const probed = await slots.panel.action('probe', {}, { project: { rootPath: '' }, state: {} });
      expect(probed.state.lastProbe.ok).toBe(true);
      expect(queriedAccountIds.length).toBeGreaterThan(0);
      expect(queriedAccountIds.every((id) => id === 'acc_env_target')).toBe(true);
    } finally {
      delete process.env.CLOUDFLARE_ACCOUNT_ID;
    }
  });

  it('校验 contractVersion/configSchema 契约并验证 ctx.config 覆盖与单次入参优先级', async () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.contractVersion).toBe(1);
    expect(manifest.configSchema.fields.map((f) => f.key)).toEqual([
      'defaultTimeoutMs',
      'd1MaxRows',
      'autoDetectWrangler',
    ]);
    expect(Buffer.byteLength(manifest.configSchema.summary, 'utf8')).toBeLessThanOrEqual(300);
    for (const f of manifest.configSchema.fields) {
      expect(f.key).toMatch(/^[a-z][a-zA-Z0-9_-]{0,47}$/);
      expect(Buffer.byteLength(f.label, 'utf8')).toBeLessThanOrEqual(80);
    }

    expect(resolvePluginConfig({ config: { defaultTimeoutMs: 500, d1MaxRows: 9999 } })).toEqual({
      defaultTimeoutMs: 3000,
      d1MaxRows: 500,
      autoDetectWrangler: true,
    });
    for (const dirty of [null, undefined, '', '  ', false, true, [], {}]) {
      expect(resolvePluginConfig({ config: { defaultTimeoutMs: dirty, d1MaxRows: dirty } })).toEqual({
        defaultTimeoutMs: 15000,
        d1MaxRows: 100,
        autoDetectWrangler: true,
      });
    }
    await activate({ config: { defaultTimeoutMs: 9000, autoDetectWrangler: false } });
    expect(resolvePluginConfig({ config: { d1MaxRows: 42 } })).toEqual({
      defaultTimeoutMs: 9000,
      d1MaxRows: 42,
      autoDetectWrangler: false,
    });
    expect(resolvePluginConfig({ config: [] })).toEqual({
      defaultTimeoutMs: 9000,
      d1MaxRows: 100,
      autoDetectWrangler: false,
    });

    const rows15 = Array.from({ length: 15 }, (_, idx) => ({ id: idx + 1, name: `u${idx + 1}` }));
    const srv = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      res.setHeader('Content-Type', 'application/json');
      if (url.pathname === '/accounts') {
        res.end(JSON.stringify({ success: true, result: [{ id: 'acc_cfg', name: 'Cfg' }] }));
        return;
      }
      if (url.pathname === '/user/tokens/verify') {
        res.end(JSON.stringify({ success: true, result: { status: 'active' } }));
        return;
      }
      if (url.pathname === '/accounts/acc_cfg/d1/database/d1_cfg/query') {
        res.end(JSON.stringify({ success: true, result: [{ results: rows15, meta: { duration: 1 } }] }));
        return;
      }
      res.writeHead(404).end(JSON.stringify({ success: false }));
    });
    const baseUrl = await new Promise((resolve) => {
      srv.listen(0, '127.0.0.1', () => {
        servers.push(srv);
        resolve(`http://127.0.0.1:${srv.address().port}`);
      });
    });

    const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-cf-cfg-'));
    tempDirs.push(dir);
    writeFileSync(path.join(dir, 'wrangler.toml'), 'name = "should-ignore"\naccount_id = "acc_wrangler"\n');

    process.env.CLOUDFLARE_API_TOKEN = 'cf_test_token';
    process.env.CLOUDFLARE_API_BASE_URL = baseUrl;
    const ctx = {
      project: { rootPath: dir },
      config: { defaultTimeoutMs: 8000, d1MaxRows: 12, autoDetectWrangler: false },
    };
    await activate(ctx);

    const overview = await tools.account_overview({}, ctx);
    expect(overview.localConfig).toBeNull();

    const qFromCfg = await tools.query_d1_readonly({ databaseId: 'd1_cfg', sql: 'SELECT id FROM users' }, ctx);
    expect(qFromCfg.rowCount).toBe(12);
    expect(qFromCfg.truncated).toBe(true);

    const qExplicit = await tools.query_d1_readonly(
      { databaseId: 'd1_cfg', sql: 'SELECT id FROM users', limit: 3 },
      ctx,
    );
    expect(qExplicit.rowCount).toBe(3);
  });

  it('双语 locale/{zh,en}.json 与静态矢量预览图 previews/panel.svg 严格合规', () => {
    const manifest = JSON.parse(readFileSync(new URL('./reeve.plugin.json', import.meta.url), 'utf8'));
    const allowedKeys = new Set(['title', 'description', 'detail']);

    for (const lang of ['zh', 'en']) {
      const localeUrl = new URL(`./locale/${lang}.json`, import.meta.url);
      const st = lstatSync(localeUrl);
      expect(st.isFile()).toBe(true);
      expect(st.isSymbolicLink()).toBe(false);
      const raw = readFileSync(localeUrl, 'utf8');
      expect(Buffer.byteLength(raw, 'utf8')).toBeLessThan(8192);
      const data = JSON.parse(raw);
      for (const k of Object.keys(data)) {
        expect(allowedKeys.has(k)).toBe(true);
      }
      expect(typeof data.title).toBe('string');
      expect(typeof data.description).toBe('string');
      expect(typeof data.detail).toBe('string');
      expect(Buffer.byteLength(data.title, 'utf8')).toBeGreaterThan(0);
      expect(Buffer.byteLength(data.title, 'utf8')).toBeLessThanOrEqual(120);
      expect(Buffer.byteLength(data.description, 'utf8')).toBeGreaterThan(0);
      expect(Buffer.byteLength(data.description, 'utf8')).toBeLessThanOrEqual(1000);
      expect(Buffer.byteLength(data.detail, 'utf8')).toBeGreaterThan(0);
      expect(Buffer.byteLength(data.detail, 'utf8')).toBeLessThanOrEqual(16384);
      if (lang === 'zh') {
        expect(data.title).toBe(manifest.name);
      } else {
        expect(data.title).not.toMatch(/[\u4e00-\u9fff]/);
      }
    }

    expect(manifest.previews).toEqual(['previews/panel.svg']);
    const svgUrl = new URL('./previews/panel.svg', import.meta.url);
    const svgStat = lstatSync(svgUrl);
    expect(svgStat.isFile()).toBe(true);
    expect(svgStat.isSymbolicLink()).toBe(false);
    const svg = readFileSync(svgUrl, 'utf8');
    expect(Buffer.byteLength(svg, 'utf8')).toBeLessThan(16384);
    expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svg).toContain('width="480"');
    expect(svg).toContain('height="280"');
    expect(svg).toContain('viewBox="0 0 480 280"');
    expect(svg).not.toMatch(/<(script|style|filter|image|foreignObject|pattern|text|tspan)\b/i);
    expect(svg).not.toMatch(/\b(style|on[a-z]+|fx|fy)\s*=/i);
    expect(svg).not.toMatch(/javascript:/i);
  });
});

