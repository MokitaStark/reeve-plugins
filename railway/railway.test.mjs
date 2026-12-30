import { afterEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  activate,
  assertSafeRailwayUrl,
  deactivate,
  readLocalRailwayConfig,
  redactSecretText,
  slots,
  tools,
} from './index.mjs';

const servers = [];
const tempDirs = [];

function startMockRailwayServer(customHandler = null) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyRaw = Buffer.concat(chunks).toString('utf8');
      if (customHandler) {
        customHandler(req, res, bodyRaw);
        return;
      }

      res.setHeader('Content-Type', 'application/json');
      if (req.headers.authorization !== 'Bearer rw_test_secret_token') {
        res.writeHead(401).end(
          JSON.stringify({ errors: [{ message: 'Unauthorized Bearer rw_test_secret_token' }] }),
        );
        return;
      }

      const payload = JSON.parse(bodyRaw || '{}');
      const query = String(payload.query || '');
      const vars = payload.variables || {};

      if (query.includes('ListProjects')) {
        res.end(
          JSON.stringify({
            data: {
              projects: {
                edges: [
                  {
                    node: {
                      id: 'prj_rw_1',
                      name: 'reeve-api',
                      description: '核心后端服务',
                      createdAt: '2026-11-01T00:00:00Z',
                      updatedAt: '2026-11-29T10:00:00Z',
                      environments: { edges: [{ node: { id: 'env_prod', name: 'production' } }] },
                      services: { edges: [{ node: { id: 'svc_api', name: 'api-server' } }] },
                    },
                  },
                ],
              },
            },
          }),
        );
        return;
      }

      if (query.includes('ListServices')) {
        res.end(
          JSON.stringify({
            data: {
              project: {
                id: vars.projectId,
                name: 'reeve-api',
                environments: { edges: [{ node: { id: 'env_prod', name: 'production' } }] },
                services: {
                  edges: [
                    {
                      node: {
                        id: 'svc_api',
                        name: 'api-server',
                        updatedAt: '2026-11-29T10:00:00Z',
                        serviceInstances: {
                          edges: [
                            {
                              node: {
                                environmentId: 'env_prod',
                                latestDeployment: {
                                  id: 'dep_fail_1',
                                  status: 'FAILED',
                                  createdAt: '2026-11-29T09:50:00Z',
                                  staticUrl: 'api.up.railway.app',
                                },
                              },
                            },
                          ],
                        },
                        deployments: { edges: [] },
                      },
                    },
                  ],
                },
              },
            },
          }),
        );
        return;
      }

      if (query.includes('ListDeployments')) {
        res.end(
          JSON.stringify({
            data: {
              deployments: {
                edges: [
                  {
                    node: {
                      id: 'dep_fail_1',
                      status: 'FAILED',
                      createdAt: '2026-11-29T09:50:00Z',
                      updatedAt: '2026-11-29T09:51:00Z',
                      staticUrl: 'api.up.railway.app',
                      environmentId: 'env_prod',
                      serviceId: 'svc_api',
                      meta: { commitMessage: 'fix auth token=leaked_commit_secret' },
                    },
                  },
                ],
              },
            },
          }),
        );
        return;
      }

      if (query.includes('BuildLogs')) {
        res.end(
          JSON.stringify({
            data: {
              buildLogs: [
                { timestamp: '2026-11-29T09:50:01Z', severity: 'info', message: 'Step 1: npm ci' },
                {
                  timestamp: '2026-11-29T09:50:09Z',
                  severity: 'error',
                  message: 'Auth error: Bearer rw_test_secret_token api_key=my_api_key_999',
                },
              ],
            },
          }),
        );
        return;
      }

      if (query.includes('DeploymentLogs')) {
        res.end(
          JSON.stringify({
            data: {
              deploymentLogs: [
                {
                  timestamp: '2026-11-29T09:50:20Z',
                  severity: 'error',
                  message: 'DB connect failed postgres://admin:db_secret_pw@pg.internal/app',
                },
              ],
            },
          }),
        );
        return;
      }

      if (query.includes('ListVariables')) {
        res.end(
          JSON.stringify({
            data: {
              variables: {
                DATABASE_URL: 'postgres://admin:supersecret@pg.internal/app',
                JWT_SECRET: 'ultra_sensitive_jwt_value',
                NODE_ENV: 'production',
              },
            },
          }),
        );
        return;
      }

      if (query.includes('DeploymentRedeploy')) {
        res.end(
          JSON.stringify({
            data: {
              deploymentRedeploy: {
                id: 'dep_redeploy_2',
                status: 'BUILDING',
                createdAt: '2026-11-30T08:00:00Z',
                staticUrl: 'api.up.railway.app',
                environmentId: 'env_prod',
                serviceId: 'svc_api',
              },
            },
          }),
        );
        return;
      }

      if (query.includes('ServiceInstanceRedeploy')) {
        res.end(
          JSON.stringify({
            data: {
              serviceInstanceRedeploy: true,
            },
          }),
        );
        return;
      }

      res.writeHead(400).end(JSON.stringify({ errors: [{ message: 'Unknown operation' }] }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      servers.push(server);
      resolve(`http://127.0.0.1:${server.address().port}/graphql/v2`);
    });
  });
}

afterEach(async () => {
  await deactivate();
  delete process.env.RAILWAY_TOKEN;
  delete process.env.RAILWAY_API_TOKEN;
  delete process.env.RAILWAY_API_URL;
  delete process.env.RAILWAY_PROJECT_ID;
  delete process.env.RAILWAY_ENVIRONMENT_ID;
  delete process.env.RAILWAY_SERVICE_ID;
  while (servers.length > 0) {
    const s = servers.pop();
    await new Promise((resolve) => s.close(resolve));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Reeve Railway 云托管插件', () => {
  it('清单声明的工具、插槽、权限与导出严格对齐且满足规范', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.id).toBe('railway');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.kind).toBe('worker');
    expect(manifest.engines.reeve).toBe('>=0.1.020');
    expect(manifest.entry).toBe('index.mjs');
    expect(manifest.icon).toBe('icon.svg');
    expect(manifest.permissions).toEqual(['network:backboard.railway.com', 'fs:project-read']);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    for (const tool of manifest.tools) {
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(typeof tool.readOnly).toBe('boolean');
    }
    const readOnlyMap = Object.fromEntries(manifest.tools.map((t) => [t.name, t.readOnly]));
    expect(readOnlyMap.list_projects).toBe(true);
    expect(readOnlyMap.list_services).toBe(true);
    expect(readOnlyMap.list_deployments).toBe(true);
    expect(readOnlyMap.get_deployment_logs).toBe(true);
    expect(readOnlyMap.list_variables).toBe(true);
    expect(readOnlyMap.trigger_redeploy).toBe(false);
    expect(manifest.slots[0].slot).toBe('right_panel');
    expect(manifest.slots[0].order).toBe(52);
    expect(manifest.slots.map((s) => s.id)).toEqual(Object.keys(slots));
    expect(manifest.skills.length).toBe(1);
  });

  it('校验静态 icon.svg 合规性与零 stdout 污染（支持纯 Node 导入）', () => {
    const iconPath = path.join(import.meta.dir, 'icon.svg');
    const iconSvg = readFileSync(iconPath, 'utf8');
    expect(statSync(iconPath).size).toBeLessThan(4096);
    expect(iconSvg).toContain('viewBox="0 0 24 24"');
    const withoutXmlns = iconSvg.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '');
    expect(withoutXmlns).not.toMatch(/<script|foreignObject|\son[a-z]+=|xlink:href|href=|https?:\/\//i);

    const src = readFileSync(path.join(import.meta.dir, 'index.mjs'), 'utf8');
    expect(src).not.toMatch(/\bconsole\.log\s*\(|process\.stdout\.write\s*\(/);
    expect(src).not.toMatch(/\bBun\./);

    const out = execFileSync(
      'node',
      [
        '--input-type=module',
        '-e',
        `import * as mod from ${JSON.stringify(path.join(import.meta.dir, 'index.mjs'))}; if (!mod.tools || !mod.slots) process.exit(2);`,
      ],
      { encoding: 'utf8' },
    );
    expect(out).toBe('');
  });

  it('只读解析本地 railway.json / railway.toml 并阻断越界与悬空符号链接', async () => {
    const jsonDir = mkdtempSync(path.join(os.tmpdir(), 'reeve-rw-json-'));
    const tomlDir = mkdtempSync(path.join(os.tmpdir(), 'reeve-rw-toml-'));
    const wsSym = mkdtempSync(path.join(os.tmpdir(), 'reeve-rw-sym-'));
    const outside = mkdtempSync(path.join(os.tmpdir(), 'reeve-rw-out-'));
    tempDirs.push(jsonDir, tomlDir, wsSym, outside);

    writeFileSync(
      path.join(jsonDir, 'railway.json'),
      JSON.stringify({
        projectId: 'prj_rw_1',
        build: { builder: 'NIXPACKS', buildCommand: 'bun run build' },
        deploy: { startCommand: 'bun start', healthcheckPath: '/health' },
      }),
    );
    const jsonCfg = await readLocalRailwayConfig(jsonDir);
    expect(jsonCfg).toMatchObject({
      source: 'railway.json',
      projectId: 'prj_rw_1',
      builder: 'NIXPACKS',
      healthcheckPath: '/health',
    });

    writeFileSync(
      path.join(tomlDir, 'railway.toml'),
      '[build]\nbuilder = "DOCKERFILE" # comment\n[deploy]\nstartCommand = "node server.js"\nhealthcheckPath = "/ready"\n',
    );
    const tomlCfg = await readLocalRailwayConfig(tomlDir);
    expect(tomlCfg).toMatchObject({
      source: 'railway.toml',
      builder: 'DOCKERFILE',
      startCommand: 'node server.js',
      healthcheckPath: '/ready',
    });

    const outsideFile = path.join(outside, 'railway.json');
    writeFileSync(outsideFile, JSON.stringify({ projectId: 'prj_leaked' }));
    symlinkSync(outsideFile, path.join(wsSym, 'railway.json'));
    symlinkSync(path.join(outside, 'missing.toml'), path.join(wsSym, 'railway.toml'));
    expect(await readLocalRailwayConfig(wsSym)).toBeNull();
  });

  it('覆盖全部 6 个工具闭环、环境变量严格脱敏、日志脱敏与重部署', async () => {
    process.env.RAILWAY_API_URL = await startMockRailwayServer();
    process.env.RAILWAY_TOKEN = 'rw_test_secret_token';

    const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-rw-ctx-'));
    tempDirs.push(dir);
    writeFileSync(
      path.join(dir, 'railway.json'),
      JSON.stringify({ projectId: 'prj_rw_1', environmentId: 'env_prod' }),
    );
    const ctx = { project: { rootPath: dir } };
    await activate(ctx);

    const projects = await tools.list_projects({ search: 'reeve' }, ctx);
    expect(projects.count).toBe(1);
    expect(projects.projects[0].environments[0].name).toBe('production');
    expect(projects.projects[0].services[0].id).toBe('svc_api');

    const services = await tools.list_services({}, ctx);
    expect(services.projectId).toBe('prj_rw_1');
    expect(services.services[0].latestDeployment.id).toBe('dep_fail_1');

    const deps = await tools.list_deployments({ status: 'FAILED' }, ctx);
    expect(deps.count).toBe(1);
    expect(deps.deployments[0].meta.commitMessage).toBe('fix auth token=***');

    const buildLogs = await tools.get_deployment_logs({ deploymentId: 'dep_fail_1', type: 'build' }, ctx);
    expect(buildLogs.logType).toBe('build');
    expect(buildLogs.logs[1].message).not.toContain('rw_test_secret_token');
    expect(buildLogs.logs[1].message).not.toContain('my_api_key_999');
    expect(buildLogs.logs[1].message).toContain('Bearer ***');

    const deployLogs = await tools.get_deployment_logs({ deploymentId: 'dep_fail_1', type: 'deploy' }, ctx);
    expect(deployLogs.logType).toBe('deploy');
    expect(deployLogs.logs[0].message).not.toContain('db_secret_pw');
    expect(deployLogs.logs[0].message).toContain('postgres://admin:***@pg.internal/app');

    const varsRes = await tools.list_variables({ serviceId: 'svc_api' }, ctx);
    expect(varsRes.redacted).toBe(true);
    expect(varsRes.variables).toEqual([
      { key: 'DATABASE_URL', redacted: true },
      { key: 'JWT_SECRET', redacted: true },
      { key: 'NODE_ENV', redacted: true },
    ]);
    expect(JSON.stringify(varsRes)).not.toContain('supersecret');
    expect(JSON.stringify(varsRes)).not.toContain('ultra_sensitive_jwt_value');

    const redeployDep = await tools.trigger_redeploy({ deploymentId: 'dep_fail_1', usePreviousImageTag: true }, ctx);
    expect(redeployDep.ok).toBe(true);
    expect(redeployDep.mode).toBe('deployment');
    expect(redeployDep.deploymentId).toBe('dep_redeploy_2');

    const redeploySvc = await tools.trigger_redeploy({ serviceId: 'svc_api' }, ctx);
    expect(redeploySvc.ok).toBe(true);
    expect(redeploySvc.mode).toBe('service');
    expect(redeploySvc.status).toBe('QUEUED');
  });

  it('右侧栏面板首屏零网络阻塞渲染与 probe 动作闭环（不泄露令牌）', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-rw-slot-'));
    tempDirs.push(dir);
    writeFileSync(
      path.join(dir, 'railway.json'),
      JSON.stringify({ projectId: 'prj_rw_1', build: { builder: 'NIXPACKS' }, deploy: { healthcheckPath: '/health' } }),
    );

    const noTokenProbe = await slots.panel.action('probe', {}, { project: { rootPath: dir }, state: {} });
    expect(noTokenProbe.state.lastProbe.ok).toBe(false);
    expect(noTokenProbe.badgeText).toBe('同步异常');
    expect(noTokenProbe.toast).toContain('RAILWAY_TOKEN');

    process.env.RAILWAY_API_TOKEN = 'rw_test_secret_token';
    const t0 = performance.now();
    const initial = await slots.panel.render({ project: { rootPath: dir }, state: {} });
    expect(performance.now() - t0).toBeLessThan(50);
    expect(initial.badgeText).toBe('已识别配置');
    expect(JSON.stringify(initial)).toContain('NIXPACKS');
    expect(JSON.stringify(initial)).not.toContain('rw_test_secret_token');

    process.env.RAILWAY_API_URL = await startMockRailwayServer();
    const probed = await slots.panel.action('probe', {}, { project: { rootPath: dir }, state: {} });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.errorCount).toBe(1);
    expect(probed.badgeText).toBe('1 异常');
    expect(JSON.stringify(probed.view)).toContain('dep_fail_1');
    expect(JSON.stringify(probed)).not.toContain('rw_test_secret_token');
  });

  it('拦截 SSRF 地址、GraphQL errors 脱敏、200 非 JSON 报错与 204 空体契约', async () => {
    process.env.RAILWAY_TOKEN = 'rw_test_secret_token';
    for (const badUrl of [
      'https://169.254.169.254/graphql/v2',
      'https://169.254.170.2/graphql/v2',
      'https://100.100.100.200/graphql/v2',
      'https://metadata.google.internal/graphql/v2',
      'https://metadata.goog/graphql/v2',
      'https://0.0.0.0/graphql/v2',
      'https://0.1.2.3/graphql/v2',
      'https://[::]/graphql/v2',
      'https://[fe80::1]/graphql/v2',
      'https://[febf::1]/graphql/v2',
      'https://[::ffff:169.254.169.254]/graphql/v2',
    ]) {
      expect(() => assertSafeRailwayUrl(badUrl)).toThrow('元数据地址');
    }
    expect(() => assertSafeRailwayUrl('http://example.com/graphql/v2')).toThrow('仅支持 HTTPS');
    expect(() => assertSafeRailwayUrl('https://user:pass@backboard.railway.com/graphql/v2')).toThrow('URL 凭据');

    // GraphQL errors 非空应抛出脱敏错误
    process.env.RAILWAY_API_URL = await startMockRailwayServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          data: null,
          errors: [{ message: 'Invalid Bearer rw_test_secret_token for secret=xyz987' }],
        }),
      );
    });
    let gqlErrMsg = '';
    try {
      await tools.list_projects({});
    } catch (err) {
      gqlErrMsg = String(err.message);
    }
    expect(gqlErrMsg).toContain('Railway GraphQL 错误');
    expect(gqlErrMsg).not.toContain('rw_test_secret_token');
    expect(gqlErrMsg).not.toContain('xyz987');

    // HTTP 200 非空非 JSON 抛出脱敏错误
    process.env.RAILWAY_API_URL = await startMockRailwayServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>Railway Maintenance</html>');
    });
    await expect(tools.list_projects({})).rejects.toThrow('非 JSON');

    // HTTP 204 空体保留契约（不抛出非 JSON 错）
    process.env.RAILWAY_API_URL = await startMockRailwayServer((_req, res) => {
      res.writeHead(204).end();
    });
    const emptyRes = await tools.list_projects({});
    expect(emptyRes).toEqual({ count: 0, projects: [] });

    // HTTP 302 重定向被 redirect: 'error' 拦截
    process.env.RAILWAY_API_URL = await startMockRailwayServer((_req, res) => {
      res.writeHead(302, { Location: 'https://169.254.169.254/latest/meta-data/' }).end();
    });
    await expect(tools.list_projects({})).rejects.toThrow('Railway 网络请求失败');

    // 脱敏函数直接检查
    expect(redactSecretText('Bearer abc12345 token=xyz')).toBe('Bearer *** token=***');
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
    const cli = auth.methods.find((m) => m.id === 'railway');
    expect(cli.cli.loginArgs).toEqual(['login', '--browserless']);
  });
});

