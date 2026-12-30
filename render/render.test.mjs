import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  activate,
  deactivate,
  parseRenderBlueprintYaml,
  readLocalRenderBlueprint,
  redactSecretText,
  slots,
  tools,
} from './index.mjs';

const servers = [];
const tempDirs = [];

function startMockRenderServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyRaw = Buffer.concat(chunks).toString('utf8');
      res.setHeader('Content-Type', 'application/json');

      if (req.headers.authorization !== 'Bearer rnd_render_test_secret_888') {
        res.writeHead(401).end(
          JSON.stringify({
            message: 'Unauthorized token rnd_render_test_secret_888 and Bearer rnd_render_test_secret_888',
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/services') {
        res.end(
          JSON.stringify([
            {
              cursor: 'cur_1',
              service: {
                id: 'srv-api-001',
                name: 'reeve-api',
                type: 'web_service',
                slug: 'reeve-api',
                branch: 'main',
                suspended: 'not_suspended',
                updatedAt: '2026-11-30T08:00:00Z',
                serviceDetails: {
                  runtime: 'node',
                  region: 'oregon',
                  url: 'https://reeve-api.onrender.com',
                },
              },
            },
            {
              cursor: 'cur_2',
              service: {
                id: 'srv-wrk-002',
                name: 'reeve-worker',
                type: 'background_worker',
                slug: 'reeve-worker',
                branch: 'release',
                suspended: 'suspended',
                updatedAt: '2026-11-29T08:00:00Z',
                serviceDetails: {
                  env: 'python',
                  region: 'frankfurt',
                },
              },
            },
          ]),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/services/srv-api-001/deploys') {
        res.end(
          JSON.stringify([
            {
              cursor: 'dep_cur_1',
              deploy: {
                id: 'dep-rnd-1',
                status: 'build_failed',
                trigger: 'new_commit',
                commit: {
                  id: '998877665544',
                  message: 'fix: auth with api_key=raw_commit_secret_77',
                },
                createdAt: '2026-11-30T08:10:00Z',
                updatedAt: '2026-11-30T08:12:00Z',
                finishedAt: '2026-11-30T08:12:00Z',
              },
            },
          ]),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/services/srv-api-001/env-vars') {
        res.end(
          JSON.stringify([
            {
              cursor: 'ev_1',
              envVar: {
                key: 'DATABASE_URL',
                value: 'postgres://render:top_secret_db_pw@pg.internal/prod',
              },
            },
            {
              cursor: 'ev_2',
              envVar: {
                key: 'JWT_SECRET',
                value: 'super_jwt_signing_key_do_not_leak',
              },
            },
          ]),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/services/srv-api-001/deploys') {
        const payload = bodyRaw ? JSON.parse(bodyRaw) : {};
        res.writeHead(201).end(
          JSON.stringify({
            id: 'dep-rnd-new-2',
            status: 'created',
            trigger: 'api',
            clearCache: payload.clearCache || 'do_not_clear',
            createdAt: '2026-11-30T08:30:00Z',
          }),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/services/srv-204/deploys') {
        res.writeHead(204).end();
        return;
      }

      res.writeHead(404).end(JSON.stringify({ message: 'not found' }));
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
  delete process.env.RENDER_API_KEY;
  delete process.env.RENDER_TOKEN;
  delete process.env.RENDER_API_BASE_URL;
  while (servers.length > 0) {
    const s = servers.pop();
    await new Promise((resolve) => s.close(resolve));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Reeve Render 云服务连接器', () => {
  it('清单声明的工具、权限、版本与导出完全一致且零 stdout 污染', () => {
    const manifestPath = path.join(import.meta.dir, 'reeve.plugin.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.id).toBe('render');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.kind).toBe('worker');
    expect(manifest.engines.reeve).toBe('>=0.1.020');
    expect(manifest.permissions).toEqual(['network:api.render.com', 'fs:project-read']);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());

    const readOnlyMap = Object.fromEntries(manifest.tools.map((t) => [t.name, t.readOnly]));
    expect(readOnlyMap).toEqual({
      inspect_blueprint: true,
      list_services: true,
      list_deploys: true,
      list_env_vars: true,
      trigger_deploy: false,
    });
    for (const toolDef of manifest.tools) {
      expect(toolDef.inputSchema.additionalProperties).toBe(false);
    }

    const src = readFileSync(path.join(import.meta.dir, 'index.mjs'), 'utf8');
    expect(src).not.toMatch(/console\.log|process\.stdout\.write|\bBun\./);
  });

  it('轻量解析项目根目录 render.yaml 并拦截越界与悬空符号链接', async () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), 'reeve-render-bp-'));
    tempDirs.push(ws);
    writeFileSync(
      path.join(ws, 'render.yaml'),
      [
        'services:',
        '  - type: web',
        '    name: reeve-api # 主接口服务',
        '    runtime: node',
        '    region: oregon',
        '    branch: main',
        '    envVars:',
        '      - key: DATABASE_URL',
        '        name: nested-must-be-ignored',
        '  - type: worker',
        "    name: 'reeve-worker'",
        '    env: python',
        '    region: frankfurt',
        '    branch: "release#1"',
        'databases:',
        '  - name: reeve-db',
        '    region: oregon',
      ].join('\n'),
      'utf8',
    );

    const bp = await readLocalRenderBlueprint(ws);
    expect(bp).toEqual({
      source: 'render.yaml',
      serviceCount: 2,
      services: [
        {
          name: 'reeve-api',
          type: 'web',
          env: '',
          runtime: 'node',
          region: 'oregon',
          branch: 'main',
        },
        {
          name: 'reeve-worker',
          type: 'worker',
          env: 'python',
          runtime: '',
          region: 'frankfurt',
          branch: 'release#1',
        },
      ],
    });

    // 支持 0 缩进列表项写法
    const zeroIndent = parseRenderBlueprintYaml('services:\n- type: static\n  name: docs\n  branch: main\n');
    expect(zeroIndent).toHaveLength(1);
    expect(zeroIndent[0].name).toBe('docs');

    // 越界符号链接与悬空符号链接必须拦截
    const wsSec = mkdtempSync(path.join(os.tmpdir(), 'reeve-render-sec-'));
    const outside = mkdtempSync(path.join(os.tmpdir(), 'reeve-render-out-'));
    tempDirs.push(wsSec, outside);
    const outsideYaml = path.join(outside, 'render.yaml');
    writeFileSync(outsideYaml, 'services:\n  - name: leaked-service\n    type: web\n', 'utf8');
    symlinkSync(outsideYaml, path.join(wsSec, 'render.yaml'));
    expect(await readLocalRenderBlueprint(wsSec)).toBeNull();

    const wsDangling = mkdtempSync(path.join(os.tmpdir(), 'reeve-render-dangling-'));
    tempDirs.push(wsDangling);
    symlinkSync(path.join(wsDangling, 'missing.yaml'), path.join(wsDangling, 'render.yaml'));
    expect(await readLocalRenderBlueprint(wsDangling)).toBeNull();
  });

  it('完整跑通 5 个工具闭环、环境变量脱敏、参数校验与 204 空体契约', async () => {
    const apiBaseUrl = await startMockRenderServer();
    process.env.RENDER_API_KEY = 'rnd_render_test_secret_888';
    process.env.RENDER_API_BASE_URL = apiBaseUrl;

    const ws = mkdtempSync(path.join(os.tmpdir(), 'reeve-render-ctx-'));
    tempDirs.push(ws);
    writeFileSync(
      path.join(ws, 'render.yaml'),
      'services:\n  - type: web\n    name: reeve-api\n    runtime: node\n    region: oregon\n    branch: main\n',
      'utf8',
    );

    const ctx = { project: { rootPath: ws } };
    await activate(ctx);

    const bpRes = await tools.inspect_blueprint({}, ctx);
    expect(bpRes.blueprintFound).toBe(true);
    expect(bpRes.serviceCount).toBe(1);
    expect(bpRes.tokenConfigured).toBe(true);
    expect(bpRes.tokenSource).toBe('RENDER_API_KEY');
    expect(JSON.stringify(bpRes)).not.toContain('rnd_render_test_secret_888');

    // 忽略工具参数中的 apiBaseUrl
    const servicesRes = await tools.list_services({ apiBaseUrl: 'http://127.0.0.1:9/evil' }, ctx);
    expect(servicesRes.count).toBe(2);
    expect(servicesRes.services[0].id).toBe('srv-api-001');
    expect(servicesRes.services[0].runtime).toBe('node');
    expect(servicesRes.services[1].runtime).toBe('python');

    const deploysRes = await tools.list_deploys({ serviceId: 'srv-api-001' }, ctx);
    expect(deploysRes.count).toBe(1);
    expect(deploysRes.deploys[0].status).toBe('build_failed');
    expect(deploysRes.deploys[0].commitMessage).toBe('fix: auth with api_key=***');
    expect(JSON.stringify(deploysRes)).not.toContain('raw_commit_secret_77');

    const envRes = await tools.list_env_vars({ serviceId: 'srv-api-001' }, ctx);
    expect(envRes.count).toBe(2);
    expect(envRes.envVars).toEqual([
      { key: 'DATABASE_URL', redacted: true },
      { key: 'JWT_SECRET', redacted: true },
    ]);
    expect(JSON.stringify(envRes)).not.toContain('top_secret_db_pw');
    expect(JSON.stringify(envRes)).not.toContain('super_jwt_signing_key_do_not_leak');

    const deployTriggered = await tools.trigger_deploy(
      { serviceId: 'srv-api-001', clearCache: 'clear' },
      ctx,
    );
    expect(deployTriggered.ok).toBe(true);
    expect(deployTriggered.deployId).toBe('dep-rnd-new-2');
    expect(deployTriggered.clearCache).toBe('clear');

    // 非法 clearCache 枚举拦截
    await expect(
      tools.trigger_deploy({ serviceId: 'srv-api-001', clearCache: 'invalid_mode' }, ctx),
    ).rejects.toThrow('clearCache');

    // HTTP 204 空体保留契约
    const deploy204 = await tools.trigger_deploy({ serviceId: 'srv-204' }, ctx);
    expect(deploy204.ok).toBe(true);
    expect(deploy204.serviceId).toBe('srv-204');
    expect(deploy204.status).toBe('created');

    // RENDER_TOKEN 回退鉴权
    delete process.env.RENDER_API_KEY;
    process.env.RENDER_TOKEN = 'rnd_render_test_secret_888';
    const fallbackServices = await tools.list_services({}, ctx);
    expect(fallbackServices.count).toBe(2);
  });

  it('校验 icon.svg 合规性以及右侧栏面板首屏极速渲染与 probe 闭环', async () => {
    const iconPath = path.join(import.meta.dir, 'icon.svg');
    const iconSvg = readFileSync(iconPath, 'utf8');
    expect(statSync(iconPath).size).toBeLessThan(4096);
    expect(iconSvg).toContain('viewBox="0 0 24 24"');
    expect(iconSvg).not.toMatch(/<script|foreignObject|\son[a-z]+=/i);
    const svgWithoutXmlns = iconSvg.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '');
    expect(svgWithoutXmlns).not.toMatch(/https?:\/\/|xlink:href|\bhref=/i);

    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.icon).toBe('icon.svg');
    expect(manifest.slots[0].id).toBe('panel');
    expect(manifest.slots[0].slot).toBe('right_panel');
    expect(manifest.slots[0].order).toBe(55);
    expect(manifest.slots[0].icon).toBe('icon.svg');

    const ws = mkdtempSync(path.join(os.tmpdir(), 'reeve-render-slot-'));
    tempDirs.push(ws);
    writeFileSync(
      path.join(ws, 'render.yaml'),
      'services:\n  - type: web\n    name: reeve-api\n    runtime: node\n    region: oregon\n    branch: main\n',
      'utf8',
    );

    const noTokenProbe = await slots.panel.action('probe', {}, { project: { rootPath: ws }, state: {} });
    expect(noTokenProbe.state.lastProbe.ok).toBe(false);
    expect(noTokenProbe.badgeText).toBe('同步异常');
    expect(noTokenProbe.toast).toContain('RENDER_API_KEY');

    process.env.RENDER_API_KEY = 'rnd_render_test_secret_888';
    const t0 = performance.now();
    const initial = await slots.panel.render({ project: { rootPath: ws }, state: {} });
    expect(performance.now() - t0).toBeLessThan(50);
    expect(initial.badgeText).toBe('蓝图就绪');
    expect(JSON.stringify(initial)).toContain('reeve-api');
    expect(JSON.stringify(initial)).not.toContain('rnd_render_test_secret_888');

    process.env.RENDER_API_BASE_URL = await startMockRenderServer();
    const probed = await slots.panel.action('probe', {}, { project: { rootPath: ws }, state: {} });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.count).toBe(2);
    expect(probed.state.lastProbe.suspendedCount).toBe(1);
    expect(probed.badgeText).toBe('2 服务');
    expect(JSON.stringify(probed.view)).toContain('srv-api-001');
    expect(JSON.stringify(probed)).not.toContain('rnd_render_test_secret_888');
  });

  it('拦截 SSRF 元数据/保留地址、重定向、HTTP 200 非 JSON 响应并脱敏错误凭据', async () => {
    process.env.RENDER_API_KEY = 'rnd_render_test_secret_888';
    for (const badUrl of [
      'https://169.254.169.254/v1',
      'https://169.254.170.2/v1',
      'https://100.100.100.200/v1',
      'https://metadata.google.internal/v1',
      'https://metadata.google.internal./v1',
      'https://metadata.goog/v1',
      'https://0.0.0.0/v1',
      'https://0.1.2.3/v1',
      'https://[::]/v1',
      'https://[fe80::1]/v1',
      'https://[febf::1]/v1',
      'https://[::ffff:169.254.169.254]/v1',
    ]) {
      process.env.RENDER_API_BASE_URL = badUrl;
      await expect(tools.list_services({})).rejects.toThrow('元数据地址');
    }

    process.env.RENDER_API_BASE_URL = 'http://api.render.com/v1';
    await expect(tools.list_services({})).rejects.toThrow('仅支持 HTTPS');
    process.env.RENDER_API_BASE_URL = 'https://user:pass@api.render.com/v1';
    await expect(tools.list_services({})).rejects.toThrow('URL 凭据');

    // 302 重定向必须被 redirect: 'error' 阻断
    const redirectSrv = http.createServer((_req, res) => {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' }).end();
    });
    const redirectBase = await new Promise((resolve) => {
      redirectSrv.listen(0, '127.0.0.1', () => {
        servers.push(redirectSrv);
        resolve(`http://127.0.0.1:${redirectSrv.address().port}`);
      });
    });
    process.env.RENDER_API_BASE_URL = redirectBase;
    await expect(tools.list_services({})).rejects.toThrow('Render 网络请求失败');

    // HTTP 200 非 JSON 明确抛错
    const htmlSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>Render Maintenance</html>');
    });
    const htmlBase = await new Promise((resolve) => {
      htmlSrv.listen(0, '127.0.0.1', () => {
        servers.push(htmlSrv);
        resolve(`http://127.0.0.1:${htmlSrv.address().port}`);
      });
    });
    process.env.RENDER_API_BASE_URL = htmlBase;
    await expect(tools.list_services({})).rejects.toThrow('非 JSON');

    // 401 响应中回显的凭据必须被脱敏
    process.env.RENDER_API_BASE_URL = await startMockRenderServer();
    process.env.RENDER_API_KEY = 'wrong_render_key';
    try {
      await tools.list_services({});
      throw new Error('预期应当失败');
    } catch (err) {
      expect(String(err.message)).not.toContain('rnd_render_test_secret_888');
      expect(String(err.message)).toContain('***');
    }

    expect(redactSecretText('Bearer abc123 rnd_secret_token_99')).toBe('Bearer *** rnd_***');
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

