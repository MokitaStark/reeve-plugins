import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { lstatSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  activate,
  assertReadonlySql,
  deactivate,
  maskEmail,
  readLocalSupabaseHints,
  scanLocalSupabaseMigrations,
  slots,
  tools,
} from './index.mjs';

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
      if (req.method === 'GET' && url.pathname === '/v1/projects/projref123/branches') {
        res.end(
          JSON.stringify([
            {
              id: 'br_main',
              name: 'main',
              git_branch: 'main',
              project_ref: 'projref123',
              is_default: true,
              persistent: true,
              status: 'ACTIVE_HEALTHY',
            },
            {
              id: 'br_feat',
              name: 'feat-rls',
              git_branch: 'feat/rls',
              project_ref: 'projref_branch1',
              is_default: false,
              persistent: false,
              status: 'FUNCTIONS_DEPLOYED',
            },
          ]),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/projects/projref123/analytics/endpoints/logs.all') {
        res.end(
          JSON.stringify({
            result: [
              {
                id: 'log_1',
                timestamp: '2026-11-30T08:00:00Z',
                severity: 'WARNING',
                event_message: 'slow query detected Bearer sbp_test_token',
              },
            ],
          }),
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
        if (query.includes('pg_class')) {
          res.end(
            JSON.stringify([
              { table_name: 'tasks', rls_enabled: true, rls_forced: false },
              { table_name: 'public_notes', rls_enabled: false, rls_forced: false },
              { table_name: 'locked_audit', rls_enabled: true, rls_forced: true },
            ]),
          );
          return;
        }
        if (query.includes('pg_policies')) {
          res.end(
            JSON.stringify([
              {
                table_name: 'tasks',
                policy_name: 'tasks_owner_select',
                permissive: 'PERMISSIVE',
                roles: '{authenticated}',
                cmd: 'SELECT',
                qual: '(auth.uid() = user_id)',
                with_check: null,
              },
            ]),
          );
          return;
        }
        if (query.includes('supabase_migrations.schema_migrations')) {
          res.end(
            JSON.stringify([
              { version: '20261101000000', name: 'init_tasks' },
              { version: '20261105000000', name: 'remote_hotfix' },
            ]),
          );
          return;
        }
        if (query.includes('pg_stat_statements')) {
          res.end(
            JSON.stringify([
              {
                query: 'SELECT * FROM tasks WHERE token = sbp_secret_999',
                calls: 42,
                mean_exec_time_ms: 128.5,
                total_exec_time_ms: 5397,
                rows: 420,
              },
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
  it('清单声明的工具与插件导出完全一致，且版本号升级为 1.2.0', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('supabase');
    expect(manifest.version).toBe('1.2.0');
    expect(manifest.slots[0].order).toBe(17);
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

  it('完成项目探测、RLS 安全审计、迁移对比、慢查询与日志诊断、Branching 及面板零阻塞闭环', async () => {
    const [managementApiBaseUrl, supabaseUrl] = await startMockSupabaseServers();
    process.env.SUPABASE_ACCESS_TOKEN = 'sbp_test_token';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service_role_test';
    process.env.SUPABASE_MANAGEMENT_API_URL = managementApiBaseUrl;
    process.env.SUPABASE_URL = supabaseUrl;

    const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-supabase-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'supabase', 'migrations'), { recursive: true });
    writeFileSync(path.join(dir, 'supabase', 'config.toml'), 'project_id = "projref123"\n');
    writeFileSync(path.join(dir, 'supabase', 'migrations', '20261101000000_init_tasks.sql'), 'CREATE TABLE tasks(id uuid);');
    writeFileSync(path.join(dir, 'supabase', 'migrations', '20261120000000_add_rls.sql'), 'ALTER TABLE tasks ENABLE ROW LEVEL SECURITY;');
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

    const rls = await tools.audit_rls_policies({}, ctx);
    expect(rls.summary.totalTables).toBe(3);
    expect(rls.rlsDisabledTables).toEqual(['public_notes']);
    expect(rls.rlsEnabledWithoutPoliciesTables).toEqual(['locked_audit']);
    expect(rls.tables.find((t) => t.table === 'tasks').policyCount).toBe(1);

    const migs = await tools.inspect_migrations({}, ctx);
    expect(migs.remoteAvailable).toBe(true);
    expect(migs.summary.inSync).toBe(false);
    expect(migs.pendingLocal.map((m) => m.version)).toEqual(['20261120000000']);
    expect(migs.remoteOnly.map((m) => m.version)).toEqual(['20261105000000']);

    const diag = await tools.diagnose_postgres_logs({ mode: 'all', limit: 10 }, ctx);
    expect(diag.slowQueryCount).toBe(1);
    expect(diag.slowQueries[0].query).not.toContain('sbp_secret_999');
    expect(diag.logCount).toBe(1);
    expect(diag.logs[0].message).not.toContain('sbp_test_token');

    const branches = await tools.list_branches({}, ctx);
    expect(branches.count).toBe(2);
    expect(branches.branches[1].gitBranch).toBe('feat/rls');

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
    const t0 = performance.now();
    const rendered = await slots.panel.render({ ...ctx, state: {} });
    expect(performance.now() - t0).toBeLessThan(80);
    expect(rendered.view.type).toBe('column');
    const probed = await slots.panel.action('probe', {}, { ...ctx, state: rendered.state });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.rlsDisabledCount).toBe(1);
    expect(probed.state.lastProbe.pendingMigrationCount).toBe(1);
  });

  it('拦截 SSRF 元数据/保留地址、Management 200 非 JSON 响应、越界符号链接配置/迁移且无 stdout 污染', async () => {
    process.env.SUPABASE_ACCESS_TOKEN = 'sbp_test_token';
    for (const badUrl of [
      'https://169.254.170.2',
      'https://100.100.100.200',
      'https://[fe80::1]',
      'https://[::ffff:169.254.169.254]',
    ]) {
      process.env.SUPABASE_MANAGEMENT_API_URL = badUrl;
      await expect(tools.list_edge_functions({ projectRef: 'abcdefghijklmnopqrst' })).rejects.toThrow('元数据地址');
    }

    const htmlSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>SSO</html>');
    });
    const htmlBase = await new Promise((resolve) => {
      htmlSrv.listen(0, '127.0.0.1', () => {
        servers.push(htmlSrv);
        resolve(`http://127.0.0.1:${htmlSrv.address().port}`);
      });
    });
    process.env.SUPABASE_MANAGEMENT_API_URL = htmlBase;
    await expect(tools.list_edge_functions({ projectRef: 'abcdefghijklmnopqrst' })).rejects.toThrow('非 JSON');

    const ws = mkdtempSync(path.join(os.tmpdir(), 'reeve-sb-ws-'));
    const outside = mkdtempSync(path.join(os.tmpdir(), 'reeve-sb-out-'));
    tempDirs.push(ws, outside);
    mkdirSync(path.join(ws, 'supabase', 'migrations'), { recursive: true });
    const secretToml = path.join(outside, 'config.toml');
    writeFileSync(secretToml, 'project_id = "abcdefghijklmnopqrst"\n', 'utf8');
    symlinkSync(secretToml, path.join(ws, 'supabase', 'config.toml'));
    const secretEnv = path.join(outside, 'secret.env');
    writeFileSync(secretEnv, 'SUPABASE_URL=https://zyxwvutsrqponmlkjihg.supabase.co\n', 'utf8');
    symlinkSync(secretEnv, path.join(ws, '.env'));
    const outsideSql = path.join(outside, '20261199000000_leak.sql');
    writeFileSync(outsideSql, 'SELECT 1;', 'utf8');
    symlinkSync(outsideSql, path.join(ws, 'supabase', 'migrations', '20261199000000_leak.sql'));

    const hints = await readLocalSupabaseHints(ws);
    expect(hints.projectRef).toBe('');
    expect(hints.sources).toEqual([]);
    expect(await scanLocalSupabaseMigrations(ws)).toEqual([]);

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
    expect(auth.defaultMethod).toBe('supabase');
    expect(Buffer.byteLength(auth.summary, 'utf8')).toBeLessThanOrEqual(300);
    for (const m of auth.methods) {
      expect(Buffer.byteLength(m.label, 'utf8')).toBeLessThanOrEqual(80);
    }
  });

  it('未授权状态下右侧栏面板引导用户在账号授权与连接页一键登录', async () => {
    delete process.env.SUPABASE_ACCESS_TOKEN;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    const unauth = await slots.panel.render({ project: { rootPath: '' }, state: {} });
    expect(unauth.badgeText).toBe('待授权');
    expect(JSON.stringify(unauth.view)).toContain('账号授权与连接');
    expect(JSON.stringify(unauth.view)).toContain('Supabase CLI');
  });

  it('双语 locale/{zh,en}.json 元数据文件结构与字节上限合规', () => {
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
  });
});

