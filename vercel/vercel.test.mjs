import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { activate, deactivate, readLocalVercelConfig, slots, tools } from './index.mjs';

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
            alias: [{ domain: 'reeve.example.com' }],
          }),
        );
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
  it('清单声明的工具与插件导出完全一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('vercel');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
  });

  it('自动读取本地 .vercel/project.json 配置', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-vercel-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, '.vercel'), { recursive: true });
    writeFileSync(
      path.join(dir, '.vercel', 'project.json'),
      JSON.stringify({ projectId: 'prj_123', orgId: 'team_abc' }),
    );
    const cfg = await readLocalVercelConfig(dir);
    expect(cfg).toEqual({ projectId: 'prj_123', orgId: 'team_abc', projectName: '' });
  });

  it('完整查询项目、部署、脱敏日志与环境变量并支持重部署（忽略工具参数 apiBaseUrl）', async () => {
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

    const ctx = { project: { rootPath: dir } };
    await activate(ctx);

    const listRes = await tools.list_projects({ apiBaseUrl: 'http://127.0.0.1:9/evil' }, ctx);
    expect(listRes.count).toBe(1);
    expect(listRes.projects[0].name).toBe('reeve-web');

    const projRes = await tools.get_project({}, ctx);
    expect(projRes.id).toBe('prj_123');
    expect(projRes.localConfigFound).toBe(true);
    expect(projRes.alias).toEqual(['reeve.example.com']);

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
    expect(manifest.version).toBe('1.1.0');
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
    expect(probed.badgeText).toBe('1 异常');
    expect(JSON.stringify(probed.view)).toContain('dpl_err_1');
    expect(JSON.stringify(probed)).not.toContain('vercel_test_token');
  });
});
