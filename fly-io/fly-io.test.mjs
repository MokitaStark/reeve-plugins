import { afterEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  activate,
  assertSafeHttpBaseUrl,
  deactivate,
  readLocalFlyConfig,
  redactSecretText,
  slots,
  tools,
} from './index.mjs';

const servers = [];
const tempDirs = [];

function startMockFlyServer(customHandler = null) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyRaw = Buffer.concat(chunks).toString('utf8');
      if (customHandler) {
        customHandler(req, res, url, bodyRaw);
        return;
      }

      res.setHeader('Content-Type', 'application/json');
      if (req.headers.authorization !== 'Bearer fm2_fly_secret_token_123') {
        res.writeHead(401).end(
          JSON.stringify({ error: 'Invalid auth FlyV1 secret_abc token=fm2_fly_secret_token_123' }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/apps') {
        expect(url.searchParams.get('org_slug')).toBe('acme-org');
        res.end(
          JSON.stringify({
            total_apps: 1,
            apps: [
              {
                id: 'app_1',
                name: 'reeve-edge',
                status: 'deployed',
                machine_count: 2,
                network: 'default',
                organization: { slug: 'acme-org' },
              },
            ],
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/apps/reeve-edge/machines') {
        res.end(
          JSON.stringify([
            {
              id: 'mach_nrt_1',
              name: 'reeve-edge-nrt',
              state: 'started',
              region: 'nrt',
              instance_id: 'inst_1',
              private_ip: 'fdaa::1',
              created_at: '2026-11-28T00:00:00Z',
              updated_at: '2026-11-29T00:00:00Z',
              config: {
                image: 'registry.fly.io/reeve-edge:v1',
                guest: { cpus: 2, memory_mb: 1024, cpu_kind: 'shared' },
              },
              checks: [{ name: 'http', status: 'passing', output: 'HTTP 200 OK' }],
            },
            {
              id: 'mach_sin_2',
              name: 'reeve-edge-sin',
              state: 'failed',
              region: 'sin',
              instance_id: 'inst_2',
              private_ip: 'fdaa::2',
              config: {
                image: 'registry.fly.io/reeve-edge:v1',
                guest: { cpus: 1, memory_mb: 512, cpu_kind: 'shared' },
              },
              checks: [{ name: 'http', status: 'critical', output: 'fail Bearer fm2_fly_secret_token_123' }],
            },
          ]),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/apps/reeve-edge/machines/mach_sin_2') {
        res.end(
          JSON.stringify({
            id: 'mach_sin_2',
            name: 'reeve-edge-sin',
            state: 'failed',
            region: 'sin',
            instance_id: 'inst_2',
            private_ip: 'fdaa::2',
            config: {
              image: 'registry.fly.io/reeve-edge:v1',
              guest: { cpus: 1, memory_mb: 512, cpu_kind: 'shared' },
              env: {
                DATABASE_URL: 'postgres://user:super_secret_pw@db.internal/prod',
                NODE_ENV: 'production',
              },
            },
            checks: [
              { name: 'http', status: 'critical', output: 'Connection refused api_key=my_secret_999' },
            ],
            events: [
              {
                id: 'evt_1',
                type: 'exit',
                status: 'stopped',
                source: 'flyd',
                timestamp: 1732900000000,
                request: { exit_event: { exit_code: 137, oom_killed: true } },
              },
            ],
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/apps/reeve-edge/secrets') {
        res.end(
          JSON.stringify([
            {
              name: 'DATABASE_URL',
              type: 'env',
              digest: 'sha256:abcd1234',
              created_at: '2026-11-20T00:00:00Z',
              value: 'should_never_leak_plaintext',
            },
            {
              label: 'JWT_SECRET',
              type: 'env',
              digest: 'sha256:ef567890',
              created_at: '2026-11-21T00:00:00Z',
            },
          ]),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/apps/reeve-edge/machines/mach_sin_2/restart') {
        res.writeHead(200).end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/apps/reeve-edge/machines/mach_sin_2/stop') {
        // 模拟 Fly API 返回 204 No Content 空体
        res.writeHead(204).end();
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/apps/reeve-edge/machines/mach_sin_2/start') {
        res.writeHead(200).end();
        return;
      }

      res.writeHead(404).end(JSON.stringify({ error: 'not found' }));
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
  delete process.env.FLY_API_TOKEN;
  delete process.env.FLY_API_BASE_URL;
  delete process.env.FLY_ORG;
  while (servers.length > 0) {
    const s = servers.pop();
    await new Promise((resolve) => s.close(resolve));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Reeve Fly.io 边缘机器插件', () => {
  it('清单声明的工具、插槽、权限与导出完全对齐并满足规范', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.id).toBe('fly-io');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.kind).toBe('worker');
    expect(manifest.engines.reeve).toBe('>=0.1.020');
    expect(manifest.entry).toBe('index.mjs');
    expect(manifest.icon).toBe('icon.svg');
    expect(manifest.permissions).toEqual(['network:api.machines.dev', 'fs:project-read']);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    for (const tool of manifest.tools) {
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(typeof tool.readOnly).toBe('boolean');
    }
    const readOnlyMap = Object.fromEntries(manifest.tools.map((t) => [t.name, t.readOnly]));
    expect(readOnlyMap.inspect_local_config).toBe(true);
    expect(readOnlyMap.list_apps).toBe(true);
    expect(readOnlyMap.list_machines).toBe(true);
    expect(readOnlyMap.get_machine).toBe(true);
    expect(readOnlyMap.list_secrets).toBe(true);
    expect(readOnlyMap.control_machine).toBe(false);
    expect(manifest.slots[0].slot).toBe('right_panel');
    expect(manifest.slots[0].order).toBe(53);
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

  it('解析本地 fly.toml 配置并阻断越界及悬空符号链接', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-fly-toml-'));
    const wsSym = mkdtempSync(path.join(os.tmpdir(), 'reeve-fly-sym-'));
    const wsDangling = mkdtempSync(path.join(os.tmpdir(), 'reeve-fly-dangling-'));
    const outside = mkdtempSync(path.join(os.tmpdir(), 'reeve-fly-out-'));
    tempDirs.push(dir, wsSym, wsDangling, outside);

    writeFileSync(
      path.join(dir, 'fly.toml'),
      [
        'app = "reeve-edge" # app comment',
        'primary_region = "nrt"',
        'kill_signal = "SIGINT"',
        '',
        '[http_service]',
        '  internal_port = 8080',
        '  force_https = true',
        '  auto_stop_machines = "stop"',
        '  auto_start_machines = true',
        '  min_machines_running = 1',
        '',
        '[build]',
        '  dockerfile = "Dockerfile.prod"',
      ].join('\n'),
    );

    const cfg = await readLocalFlyConfig(dir);
    expect(cfg).toMatchObject({
      source: 'fly.toml',
      app: 'reeve-edge',
      primaryRegion: 'nrt',
      killSignal: 'SIGINT',
      internalPort: 8080,
      httpService: {
        internalPort: 8080,
        forceHttps: true,
        autoStopMachines: 'stop',
        autoStartMachines: true,
        minMachinesRunning: 1,
      },
      build: {
        dockerfile: 'Dockerfile.prod',
      },
    });

    const outsideToml = path.join(outside, 'fly.toml');
    writeFileSync(outsideToml, 'app = "leaked-app"\nprimary_region = "iad"\n');
    symlinkSync(outsideToml, path.join(wsSym, 'fly.toml'));
    expect(await readLocalFlyConfig(wsSym)).toBeNull();

    symlinkSync(path.join(outside, 'not-exists.toml'), path.join(wsDangling, 'fly.toml'));
    expect(await readLocalFlyConfig(wsDangling)).toBeNull();
  });

  it('覆盖全部 6 个工具闭环、Secrets 脱敏、环境变量脱敏与 204 启停契约', async () => {
    process.env.FLY_API_BASE_URL = await startMockFlyServer();
    process.env.FLY_API_TOKEN = 'fm2_fly_secret_token_123';
    process.env.FLY_ORG = 'acme-org';

    const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-fly-ctx-'));
    tempDirs.push(dir);
    writeFileSync(
      path.join(dir, 'fly.toml'),
      'app = "reeve-edge"\nprimary_region = "nrt"\n[http_service]\ninternal_port = 3000\n',
    );
    const ctx = { project: { rootPath: dir } };
    await activate(ctx);

    const localInfo = await tools.inspect_local_config({}, ctx);
    expect(localInfo.localConfigFound).toBe(true);
    expect(localInfo.tokenConfigured).toBe(true);
    expect(localInfo.config.app).toBe('reeve-edge');
    expect(localInfo.config.httpService.internalPort).toBe(3000);
    expect(JSON.stringify(localInfo)).not.toContain('fm2_fly_secret_token_123');

    const appsRes = await tools.list_apps({}, ctx);
    expect(appsRes.count).toBe(1);
    expect(appsRes.apps[0].name).toBe('reeve-edge');

    const machinesRes = await tools.list_machines({}, ctx);
    expect(machinesRes.appName).toBe('reeve-edge');
    expect(machinesRes.localConfigUsed).toBe(true);
    expect(machinesRes.count).toBe(2);
    expect(machinesRes.regions).toEqual(['nrt', 'sin']);
    expect(machinesRes.machines[1].checks[0].output).not.toContain('fm2_fly_secret_token_123');

    const detail = await tools.get_machine({ machineId: 'mach_sin_2' }, ctx);
    expect(detail.id).toBe('mach_sin_2');
    expect(detail.envRedacted).toBe(true);
    expect(detail.envKeys).toEqual(['DATABASE_URL', 'NODE_ENV']);
    expect(detail.events[0].message).toBe('OOMKilled');
    expect(detail.checks[0].output).toContain('api_key=***');
    expect(JSON.stringify(detail)).not.toContain('super_secret_pw');
    expect(JSON.stringify(detail)).not.toContain('my_secret_999');

    const secretsRes = await tools.list_secrets({}, ctx);
    expect(secretsRes.redacted).toBe(true);
    expect(secretsRes.count).toBe(2);
    expect(secretsRes.secrets[0]).toMatchObject({
      name: 'DATABASE_URL',
      digest: 'sha256:abcd1234',
      redacted: true,
    });
    expect(JSON.stringify(secretsRes)).not.toContain('should_never_leak_plaintext');

    const restartRes = await tools.control_machine(
      { machineId: 'mach_sin_2', action: 'restart', timeout: '10s', forceStop: true },
      ctx,
    );
    expect(restartRes).toEqual({
      ok: true,
      appName: 'reeve-edge',
      machineId: 'mach_sin_2',
      action: 'restart',
      status: 'accepted',
    });

    // 204 No Content 与 200 空体契约
    const stopRes = await tools.control_machine({ machineId: 'mach_sin_2', action: 'stop' }, ctx);
    expect(stopRes.ok).toBe(true);
    expect(stopRes.status).toBe('accepted');

    const startRes = await tools.control_machine({ machineId: 'mach_sin_2', action: 'start' }, ctx);
    expect(startRes.ok).toBe(true);
  });

  it('右侧栏面板首屏零网络阻塞渲染与 probe 动作闭环（不泄露令牌）', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-fly-slot-'));
    tempDirs.push(dir);
    writeFileSync(
      path.join(dir, 'fly.toml'),
      'app = "reeve-edge"\nprimary_region = "nrt"\n[http_service]\ninternal_port = 8080\n',
    );

    const noTokenProbe = await slots.panel.action('probe', {}, { project: { rootPath: dir }, state: {} });
    expect(noTokenProbe.state.lastProbe.ok).toBe(false);
    expect(noTokenProbe.badgeText).toBe('同步异常');
    expect(noTokenProbe.toast).toContain('FLY_API_TOKEN');

    process.env.FLY_API_TOKEN = 'fm2_fly_secret_token_123';
    const t0 = performance.now();
    const initial = await slots.panel.render({ project: { rootPath: dir }, state: {} });
    expect(performance.now() - t0).toBeLessThan(50);
    expect(initial.badgeText).toBe('已绑定');
    expect(JSON.stringify(initial)).toContain('reeve-edge');
    expect(JSON.stringify(initial)).not.toContain('fm2_fly_secret_token_123');

    process.env.FLY_API_BASE_URL = await startMockFlyServer();
    const probed = await slots.panel.action('probe', {}, { project: { rootPath: dir }, state: {} });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.unhealthyCount).toBe(1);
    expect(probed.badgeText).toBe('1 异常');
    expect(JSON.stringify(probed.view)).toContain('mach_sin_2');
    expect(JSON.stringify(probed)).not.toContain('fm2_fly_secret_token_123');
  });

  it('拦截 SSRF 地址、HTTP 200 非 JSON 报错、204 空体与凭据脱敏', async () => {
    process.env.FLY_API_TOKEN = 'fm2_fly_secret_token_123';
    process.env.FLY_ORG = 'acme-org';

    for (const badUrl of [
      'https://169.254.169.254',
      'https://169.254.170.2',
      'https://100.100.100.200',
      'https://metadata.google.internal',
      'https://metadata.goog',
      'https://0.0.0.0',
      'https://0.10.0.1',
      'https://[::]',
      'https://[fe80::1]',
      'https://[febf::1234]',
      'https://[::ffff:169.254.169.254]',
    ]) {
      expect(() => assertSafeHttpBaseUrl(badUrl)).toThrow('元数据地址');
    }
    expect(() => assertSafeHttpBaseUrl('http://api.machines.dev')).toThrow('仅支持 HTTPS');
    expect(() => assertSafeHttpBaseUrl('https://user:pw@api.machines.dev')).toThrow('URL 凭据');

    // HTTP 200 非空非 JSON 明确抛出脱敏错误
    process.env.FLY_API_BASE_URL = await startMockFlyServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>Fly Gateway Error</html>');
    });
    await expect(tools.list_apps({})).rejects.toThrow('非 JSON');

    // HTTP 401 响应体包含敏感令牌时必须脱敏
    process.env.FLY_API_BASE_URL = await startMockFlyServer((_req, res) => {
      res
        .writeHead(401, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ error: 'Rejected FlyV1 secret_raw_999 and fm2_fly_secret_token_123' }));
    });
    let errMsg = '';
    try {
      await tools.list_apps({});
    } catch (err) {
      errMsg = String(err.message);
    }
    expect(errMsg).toContain('Fly.io API 错误 (401)');
    expect(errMsg).not.toContain('secret_raw_999');
    expect(errMsg).not.toContain('fm2_fly_secret_token_123');

    // HTTP 302 重定向被 redirect: 'error' 拦截
    process.env.FLY_API_BASE_URL = await startMockFlyServer((_req, res) => {
      res.writeHead(302, { Location: 'https://169.254.169.254/latest/meta-data/' }).end();
    });
    await expect(tools.list_apps({})).rejects.toThrow('Fly.io 网络请求失败');

    // 脱敏函数检查
    expect(redactSecretText('FlyV1 abcdef123 fo1_secret_xyz')).toBe('FlyV1 *** ***');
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

