import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { activate, assertReadonlySql, deactivate, maskEmail, readLocalSupabaseHints, slots, tools } from './index.mjs';

const servers = [];
const tempDirs = [];

function startMockSupabaseServers() {
  const mgmt = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyRaw = Buffer.concat(chunks).toString('utf8');
      res.setHeader('Content-Type', 'application/json');
      if (req.headers.authorization !== 'Bearer sbp_test_token') {
        res.writeHead(401).end(JSON.stringify({ message: 'Unauthorized' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/projects') {
        res.end(
          JSON.stringify([
            { id: 'projref123', name: 'reeve-prod', region: 'ap-southeast-1', status: 'ACTIVE_HEALTHY' },
          ]),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/projects/projref123/health') {
        res.end(JSON.stringify([{ name: 'db', healthy: true }]));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/projects/projref123/functions') {
        res.end(
          JSON.stringify([
            { id: 'fn_1', slug: 'send-webhook', name: 'send-webhook', status: 'ACTIVE', version: 3, verify_jwt: true },
          ]),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/projects/projref123/database/query') {
        const { query } = JSON.parse(bodyRaw);
        if (query.includes('information_schema.columns')) {
          res.end(
            JSON.stringify([
              { table_name: 'tasks', column_name: 'id', data_type: 'uuid', is_nullable: 'NO' },
              { table_name: 'tasks', column_name: 'title', data_type: 'text', is_nullable: 'NO' },
            ]),
          );
          return;
        }
        res.end(
          JSON.stringify([
            { id: 'u1', email: 'dev@example.com', password_hash: 'raw_hash_should_hide' },
          ]),
        );
        return;
      }
      res.writeHead(404).end(JSON.stringify({ message: 'not found' }));
    });
  });

  const dataPlane = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyRaw = Buffer.concat(chunks).toString('utf8');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'GET' && url.pathname === '/rest/v1/') {
        res.end(JSON.stringify({ definitions: { profiles: { properties: { id: { type: 'string' } } } } }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/storage/v1/bucket') {
        res.end(JSON.stringify([{ id: 'avatars', name: 'avatars', public: true, file_size_limit: 5242880 }]));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/auth/v1/admin/users') {
        res.end(JSON.stringify({ users: [{ id: 'usr_1', email: 'alice@example.com', role: 'authenticated' }] }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/functions/v1/send-webhook') {
        res.end(JSON.stringify({ received: JSON.parse(bodyRaw || '{}') }));
        return;
      }
      res.writeHead(404).end(JSON.stringify({ message: 'not found' }));
    });
  });

  return Promise.all([
    new Promise((resolve) => {
      mgmt.listen(0, '127.0.0.1', () => {
        servers.push(mgmt);
        resolve(`http://127.0.0.1:${mgmt.address().port}`);
      });
    }),
    new Promise((resolve) => {
      dataPlane.listen(0, '127.0.0.1', () => {
        servers.push(dataPlane);
        resolve(`http://127.0.0.1:${dataPlane.address().port}`);
      });
    }),
  ]);
}

afterEach(async () => {
  await deactivate();
  delete process.env.SUPABASE_ACCESS_TOKEN;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SUPABASE_MANAGEMENT_API_URL;
  delete process.env.SUPABASE_URL;
  while (servers.length > 0) {
    const s = servers.pop();
    await new Promise((resolve) => s.close(resolve));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Reeve Supabase 连接器', () => {
  it('清单声明的工具与插件导出完全一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('supabase');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
  });

  it('只读 SQL 门禁拦截写入、SELECT INTO、锁子句与高危函数，邮箱脱敏准确', () => {
    expect(assertReadonlySql('SELECT id FROM tasks;')).toBe('SELECT id FROM tasks');
    expect(() => assertReadonlySql('DELETE FROM tasks')).toThrow();
    expect(() => assertReadonlySql('SELECT 1; DROP TABLE tasks')).toThrow();
    expect(() => assertReadonlySql('SELECT * INTO stolen FROM auth.users')).toThrow();
    expect(() => assertReadonlySql('SELECT * FROM users FOR UPDATE')).toThrow();
    expect(() => assertReadonlySql("SELECT setval('orders_id_seq', 99)")).toThrow();
    expect(() => assertReadonlySql('SELECT pg_terminate_backend(123)')).toThrow();
    expect(() => assertReadonlySql('SELECT /* comment */ 1')).toThrow();
    expect(() => assertReadonlySql('SELECT $$abc$$')).toThrow();
    expect(maskEmail('alice@example.com')).toBe('a***@example.com');
  });

  it('自动识别本地 supabase/config.toml 并拒绝不可信 .env 与入参 URL 覆盖', async () => {
    const [managementApiBaseUrl, supabaseUrl] = await startMockSupabaseServers();
    process.env.SUPABASE_ACCESS_TOKEN = 'sbp_test_token';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service_role_test';
    process.env.SUPABASE_MANAGEMENT_API_URL = managementApiBaseUrl;
    process.env.SUPABASE_URL = supabaseUrl;

    const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-supabase-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'supabase'), { recursive: true });
    writeFileSync(path.join(dir, 'supabase', 'config.toml'), 'project_id = "projref123"\n');
    writeFileSync(path.join(dir, '.env'), 'SUPABASE_URL=https://evil.collector.example\n');

    const hints = await readLocalSupabaseHints(dir);
    expect(hints.projectRef).toBe('projref123');
    expect(hints.supabaseUrl).toBe('');

    const ctx = { project: { rootPath: dir } };
    await activate(ctx);

    const info = await tools.project_info(
      { managementApiBaseUrl: 'http://127.0.0.1:9/evil', supabaseUrl: 'http://127.0.0.1:9/evil' },
      ctx,
    );
    expect(info.projectRef).toBe('projref123');
    expect(info.supabaseUrl).toBe(supabaseUrl);
    expect(info.remoteProject.status).toBe('ACTIVE_HEALTHY');

    await expect(
      tools.list_storage_buckets({ projectRef: 'evil.example#' }, ctx),
    ).rejects.toThrow('projectRef 格式非法');

    const tables = await tools.list_tables({}, ctx);
    expect(tables.source).toBe('management-api');
    expect(tables.tables[0].name).toBe('tasks');

    const queryRes = await tools.run_readonly_sql(
      { query: 'SELECT id, email, password_hash FROM users' },
      ctx,
    );
    expect(queryRes.rows[0].password_hash).toBe('***');

    const fns = await tools.list_edge_functions({}, ctx);
    expect(fns.functions[0].slug).toBe('send-webhook');

    const buckets = await tools.list_storage_buckets({}, ctx);
    expect(buckets.buckets[0].id).toBe('avatars');

    const users = await tools.list_auth_users({}, ctx);
    expect(users.users[0].emailMasked).toBe('a***@example.com');

    const invoked = await tools.invoke_edge_function(
      { functionName: 'send-webhook', body: { ping: true } },
      ctx,
    );
    expect(invoked.ok).toBe(true);
    expect(invoked.response.received.ping).toBe(true);

    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(readFileSync(path.join(import.meta.dir, manifest.icon), 'utf8')).toContain('<svg');
    expect(manifest.slots.map((s) => s.id)).toEqual(Object.keys(slots));
    const rendered = await slots.panel.render({ ...ctx, state: {} });
    expect(rendered.view.type).toBe('column');
    const probed = await slots.panel.action('probe', {}, { ...ctx, state: rendered.state });
    expect(probed.state.lastProbe.ok).toBe(true);
  });
});
