import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { lstatSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { activate, deactivate, readLocalVercelConfig, readLocalVercelJson, slots, tools } from './index.mjs';

const servers = [];
const tempDirs = [];

function startMockVercelServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyRaw = Buffer.concat(chunks).toString('utf8');
      res.setHeader('Content-Type', 'application/json');

      if (req.headers.authorization !== 'Bearer vercel_test_token') {
        res.writeHead(401).end(JSON.stringify({ error: { message: 'Invalid token Bearer vercel_test_token' } }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v9/projects') {
        res.end(
          JSON.stringify({
            projects: [
              {
                id: 'prj_123',
                name: 'reeve-web',
                framework: 'nextjs',
                nodeVersion: '20.x',
                link: { type: 'github', org: 'acme', repo: 'reeve-web' },
                targets: { production: { url: 'reeve-web.vercel.app' } },
              },
            ],
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v9/projects/prj_123') {
        res.end(
          JSON.stringify({
            id: 'prj_123',
            name: 'reeve-web',
            framework: 'nextjs',
            nodeVersion: '20.x',
            buildCommand: 'bun run build',
            outputDirectory: '.next',
            serverlessFunctionRegion: 'sin1',
            autoExposeSystemEnvs: true,
            alias: [{ domain: 'reeve.example.com' }],
            crons: {
              enabledAt: 1730000000000,
              definitions: [{ path: '/api/cron/sync', schedule: '0 * * * *', host: 'reeve.example.com' }],
            },
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v9/projects/prj_123/domains') {
        res.end(
          JSON.stringify({
            domains: [
              { name: 'reeve.example.com', verified: true, gitBranch: null },
              { name: 'staging.example.com', verified: false, gitBranch: 'staging', verification: [{ type: 'TXT', domain: '_vercel.staging.example.com', value: 'vc-verify' }] },
            ],
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v6/domains/reeve.example.com/config') {
        res.end(JSON.stringify({ configuredBy: 'CNAME', misconfigured: false, acceptedChallenges: ['http-01'], cnames: ['cname.vercel-dns.com'], aValues: [] }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v6/domains/staging.example.com/config') {
        res.end(JSON.stringify({ configuredBy: null, misconfigured: true, acceptedChallenges: ['dns-01'], cnames: [], aValues: ['76.76.21.21'] }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/edge-config') {
        res.end(
          JSON.stringify([
            { id: 'ecfg_1', slug: 'feature-flags', itemCount: 12, sizeInBytes: 1024, digest: 'sha256_abc' },
          ]),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v9/projects/prj_123/rollback/dpl_prev_0') {
        res.writeHead(204).end();
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v10/projects/prj_123/promote/dpl_ok_3') {
        res.writeHead(201).end(JSON.stringify({ jobId: 'job_promote_1', status: 'PENDING' }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v6/deployments') {
        res.end(
          JSON.stringify({
            deployments: [
              {
                uid: 'dpl_err_1',
                name: 'reeve-web',
                url: 'reeve-web-abc.vercel.app',
                state: 'ERROR',
                target: 'production',
                createdAt: 1730000000000,
                meta: { githubCommitSha: 'deadbeef', githubCommitRef: 'main' },
              },
            ],
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v13/deployments/dpl_err_1') {
        res.end(
          JSON.stringify({
            id: 'dpl_err_1',
            name: 'reeve-web',
            url: 'reeve-web-abc.vercel.app',
            readyState: 'ERROR',
            target: 'production',
            errorCode: 'BUILD_FAILED',
            errorMessage: 'Build failed with token=supersecret123',
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v3/deployments/dpl_err_1/events') {
        res.end(
          JSON.stringify([
            { type: 'command', created: 1730000001000, payload: { text: 'bun run build' } },
            { type: 'stderr', created: 1730000002000, payload: { text: 'Error: Bearer secret_abc_123' } },
          ]),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v9/projects/prj_123/env') {
        res.end(
          JSON.stringify({
            envs: [
              {
                id: 'env_1',
                key: 'DATABASE_URL',
                value: 'postgres://user:supersecret@db.internal/app',
                type: 'encrypted',
                target: ['production'],
              },
            ],
          }),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v13/deployments') {
        const payload = JSON.parse(bodyRaw);
        res.writeHead(201).end(
          JSON.stringify({
            id: 'dpl_new_2',
            name: payload.name || 'reeve-web',
            url: 'reeve-web-new.vercel.app',
            readyState: 'QUEUED',
            target: payload.target || 'production',
          }),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v10/projects/prj_123/env') {
        const payload = JSON.parse(bodyRaw);
        res.writeHead(201).end(JSON.stringify({ created: { id: 'env_2', key: payload.key } }));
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
  delete process.env.VERCEL_TOKEN;
  delete process.env.VERCEL_API_BASE_URL;
  while (servers.length > 0) {
    const s = servers.pop();
    await new Promise((resolve) => s.close(resolve));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Reeve Vercel 部署连接器', () => {
  it('清单声明的工具与插件导出完全一致，且版本号升级为 1.2.0', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('vercel');
    expect(manifest.version).toBe('1.2.0');
    expect(manifest.slots[0].order).toBe(19);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
  });

  it('自动读取本地 .vercel/project.json 与 vercel.json（含 Cron Jobs）配置', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-vercel-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, '.vercel'), { recursive: true });
    writeFileSync(
      path.join(dir, '.vercel', 'project.json'),
      JSON.stringify({ projectId: 'prj_123', orgId: 'team_abc' }),
    );
    writeFileSync(
      path.join(dir, 'vercel.json'),
      JSON.stringify({
        framework: 'nextjs',
        crons: [{ path: '/api/cron/sync', schedule: '0 * * * *' }],
        rewrites: [{ source: '/docs', destination: '/docs/index.html' }],
      }),
    );
    const cfg = await readLocalVercelConfig(dir);
    expect(cfg).toEqual({ projectId: 'prj_123', orgId: 'team_abc', projectName: '' });
    const vJson = await readLocalVercelJson(dir);
    expect(vJson.crons).toEqual([{ path: '/api/cron/sync', schedule: '0 * * * *' }]);
    expect(vJson.rewritesCount).toBe(1);
  });

  it('完整查询项目、域名 DNS/SSL 诊断、Edge Config、Cron 配置、部署日志并支持 Rollback/Promote 与重部署', async () => {
    const apiBaseUrl = await startMockVercelServer();
    process.env.VERCEL_TOKEN = 'vercel_test_token';
    process.env.VERCEL_API_BASE_URL = apiBaseUrl;

    const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-vercel-ctx-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, '.vercel'), { recursive: true });
    writeFileSync(
      path.join(dir, '.vercel', 'project.json'),
      JSON.stringify({ projectId: 'prj_123', orgId: 'team_abc' }),
    );
    writeFileSync(
      path.join(dir, 'vercel.json'),
      JSON.stringify({ crons: [{ path: '/api/cron/sync', schedule: '0 * * * *' }] }),
    );

    const ctx = { project: { rootPath: dir } };
    await activate(ctx);

    const listRes = await tools.list_projects({ apiBaseUrl: 'http://127.0.0.1:9/evil' }, ctx);
    expect(listRes.count).toBe(1);
    expect(listRes.projects[0].name).toBe('reeve-web');

    const projRes = await tools.get_project({}, ctx);
    expect(projRes.id).toBe('prj_123');
    expect(projRes.localConfigFound).toBe(true);
    expect(projRes.alias).toEqual(['reeve.example.com']);

    const configRes = await tools.inspect_project_config({}, ctx);
    expect(configRes.summary.localCronCount).toBe(1);
    expect(configRes.summary.remoteCronCount).toBe(1);
    expect(configRes.remoteProject.serverlessFunctionRegion).toBe('sin1');

    const domainsRes = await tools.inspect_domains({}, ctx);
    expect(domainsRes.count).toBe(2);
    expect(domainsRes.misconfiguredCount).toBe(1);
    expect(domainsRes.unverifiedCount).toBe(1);
    expect(domainsRes.domains[0].dnsConfig.configuredBy).toBe('CNAME');

    const edgeRes = await tools.list_edge_configs({}, ctx);
    expect(edgeRes.count).toBe(1);
    expect(edgeRes.edgeConfigs[0].slug).toBe('feature-flags');

    const rollbackRes = await tools.rollback_or_promote_deployment(
      { action: 'rollback', deploymentId: 'dpl_prev_0', description: 'hotfix rollback' },
      ctx,
    );
    expect(rollbackRes.ok).toBe(true);
    expect(rollbackRes.action).toBe('rollback');
    expect(rollbackRes.status).toBe('triggered');

    const promoteRes = await tools.rollback_or_promote_deployment(
      { action: 'promote', deploymentId: 'dpl_ok_3' },
      ctx,
    );
    expect(promoteRes.ok).toBe(true);
    expect(promoteRes.jobId).toBe('job_promote_1');

    const depsRes = await tools.list_deployments({ state: 'ERROR' }, ctx);
    expect(depsRes.deployments[0].uid).toBe('dpl_err_1');

    const depDetail = await tools.get_deployment({ deploymentId: 'dpl_err_1' }, ctx);
    expect(depDetail.errorMessage).toBe('Build failed with token=***');

    const eventsRes = await tools.get_deployment_events({ deploymentId: 'dpl_err_1' }, ctx);
    expect(eventsRes.events[1].text).toBe('Error: Bearer ***');

    const envsRes = await tools.list_env_vars({}, ctx);
    expect(envsRes.envs[0].key).toBe('DATABASE_URL');
    expect(envsRes.envs[0].redacted).toBe(true);
    expect(JSON.stringify(envsRes)).not.toContain('supersecret');

    const redeployRes = await tools.trigger_redeploy(
      { deploymentId: 'dpl_err_1', target: 'production' },
      ctx,
    );
    expect(redeployRes.ok).toBe(true);
    expect(redeployRes.id).toBe('dpl_new_2');

    const upsertRes = await tools.upsert_env_var(
      { key: 'API_SECRET', value: 'my_raw_secret_val' },
      ctx,
    );
    expect(upsertRes.ok).toBe(true);
    expect(upsertRes.redacted).toBe(true);
    expect(JSON.stringify(upsertRes)).not.toContain('my_raw_secret_val');
  });

  it('缺少 VERCEL_TOKEN 时给出清晰报错', async () => {
    process.env.VERCEL_API_BASE_URL = await startMockVercelServer();
    await expect(tools.list_projects({}, {})).rejects.toThrow('VERCEL_TOKEN');
  });

  it('校验 icon.svg、manifest.slots 以及右侧栏面板极速渲染与 probe 动作闭环', async () => {
    const iconPath = path.join(import.meta.dir, 'icon.svg');
    const iconSvg = readFileSync(iconPath, 'utf8');
    expect(statSync(iconPath).size).toBeLessThan(4096);
    expect(iconSvg).toContain('viewBox="0 0 24 24"');
    expect(iconSvg).not.toMatch(/<script|foreignObject|\son[a-z]+=/i);

    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.version).toBe('1.2.0');
    expect(manifest.icon).toBe('icon.svg');
    expect(manifest.slots[0].id).toBe('panel');
    expect(manifest.slots[0].slot).toBe('right_panel');
    expect(manifest.slots[0].icon).toBe('icon.svg');

    const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-vercel-slot-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, '.vercel'), { recursive: true });
    writeFileSync(
      path.join(dir, '.vercel', 'project.json'),
      JSON.stringify({ projectId: 'prj_123', orgId: 'team_abc', projectName: 'reeve-web' }),
    );

    const noTokenProbe = await slots.panel.action('probe', {}, { project: { rootPath: dir }, state: {} });
    expect(noTokenProbe.state.lastProbe.ok).toBe(false);
    expect(noTokenProbe.badgeText).toBe('同步异常');
    expect(noTokenProbe.toast).toContain('VERCEL_TOKEN');

    process.env.VERCEL_TOKEN = 'vercel_test_token';
    const t0 = performance.now();
    const initial = await slots.panel.render({ project: { rootPath: dir }, state: {} });
    expect(performance.now() - t0).toBeLessThan(50);
    expect(initial.badgeText).toBe('已绑定');
    expect(JSON.stringify(initial)).toContain('reeve-web');
    expect(JSON.stringify(initial)).not.toContain('vercel_test_token');

    process.env.VERCEL_API_BASE_URL = await startMockVercelServer();
    const probed = await slots.panel.action('probe', {}, { project: { rootPath: dir }, state: {} });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.errorCount).toBe(1);
    expect(probed.state.lastProbe.misconfiguredDomainCount).toBe(1);
    expect(probed.badgeText).toBe('1 异常');
    expect(JSON.stringify(probed.view)).toContain('dpl_err_1');
    expect(JSON.stringify(probed)).not.toContain('vercel_test_token');
  });

  it('拦截 SSRF 元数据/保留地址、200 非 JSON 响应、越界符号链接配置且无 stdout 污染', async () => {
    process.env.VERCEL_TOKEN = 'vercel_test_token';
    for (const badUrl of [
      'https://169.254.170.2',
      'https://100.100.100.200',
      'https://[fe80::1]',
      'https://[::ffff:169.254.169.254]',
    ]) {
      process.env.VERCEL_API_BASE_URL = badUrl;
      await expect(tools.list_projects({})).rejects.toThrow('元数据地址');
    }

    const htmlSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>Vercel Login</html>');
    });
    const htmlBase = await new Promise((resolve) => {
      htmlSrv.listen(0, '127.0.0.1', () => {
        servers.push(htmlSrv);
        resolve(`http://127.0.0.1:${htmlSrv.address().port}`);
      });
    });
    process.env.VERCEL_API_BASE_URL = htmlBase;
    await expect(tools.list_projects({})).rejects.toThrow('非 JSON');

    const ws = mkdtempSync(path.join(os.tmpdir(), 'reeve-vercel-ws-'));
    const outside = mkdtempSync(path.join(os.tmpdir(), 'reeve-vercel-out-'));
    tempDirs.push(ws, outside);
    mkdirSync(path.join(ws, '.vercel'), { recursive: true });
    const secretCfg = path.join(outside, 'project.json');
    writeFileSync(secretCfg, JSON.stringify({ projectId: 'prj_leaked', orgId: 'team_leaked' }), 'utf8');
    symlinkSync(secretCfg, path.join(ws, '.vercel', 'project.json'));
    const secretVercelJson = path.join(outside, 'vercel.json');
    writeFileSync(secretVercelJson, JSON.stringify({ crons: [{ path: '/secret', schedule: '* * * * *' }] }), 'utf8');
    symlinkSync(secretVercelJson, path.join(ws, 'vercel.json'));
    expect(await readLocalVercelConfig(ws)).toBeNull();
    expect(await readLocalVercelJson(ws)).toBeNull();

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
    expect(auth.defaultMethod).toBe('vercel');
  });

  it('未授权状态下右侧栏面板引导用户在账号授权与连接页一键登录', async () => {
    delete process.env.VERCEL_TOKEN;
    delete process.env.VERCEL_ACCESS_TOKEN;
    const unauth = await slots.panel.render({ project: { rootPath: '' }, state: {} });
    expect(unauth.badgeText).toBe('待授权');
    expect(JSON.stringify(unauth.view)).toContain('账号授权与连接');
    expect(JSON.stringify(unauth.view)).toContain('Vercel CLI');
  });

  it('VERCEL_TEAM_ID 优先于旧别名 VERCEL_ORG_ID', async () => {
    let seenTeamId = '';
    const srv = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      seenTeamId = url.searchParams.get('teamId') || '';
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ projects: [] }));
    });
    const baseUrl = await new Promise((resolve) => {
      srv.listen(0, '127.0.0.1', () => {
        servers.push(srv);
        resolve(`http://127.0.0.1:${srv.address().port}`);
      });
    });

    process.env.VERCEL_TOKEN = 'vercel_test_token';
    process.env.VERCEL_API_BASE_URL = baseUrl;
    process.env.VERCEL_ORG_ID = 'team_old_org';
    process.env.VERCEL_TEAM_ID = 'team_preferred_vault';
    try {
      await tools.list_projects({}, {});
      expect(seenTeamId).toBe('team_preferred_vault');
    } finally {
      delete process.env.VERCEL_TEAM_ID;
      delete process.env.VERCEL_ORG_ID;
    }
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

