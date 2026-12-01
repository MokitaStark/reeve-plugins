import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  activate,
  deactivate,
  readLocalExpoConfig,
  slots,
  tools,
} from './index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const servers = [];
const tempDirs = [];

const ENV_KEYS = [
  'EXPO_TOKEN',
  'EXPO_PROJECT_ID',
  'EAS_PROJECT_ID',
  'EXPO_API_BASE_URL',
  'EXPO_EAS_CLI_PATH',
];

function startMockExpoServer(expectedToken = 'expo_secret_token_abc') {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyRaw = Buffer.concat(chunks).toString('utf8');
      res.setHeader('Content-Type', 'application/json');

      if (req.headers.authorization !== `Bearer ${expectedToken}`) {
        res.writeHead(401).end(
          JSON.stringify({
            errors: [{ message: `Unauthorized Bearer ${expectedToken} EXPO_TOKEN=leak_me_not` }],
          }),
        );
        return;
      }

      const payload = JSON.parse(bodyRaw || '{}');
      const query = String(payload.query || '');

      if (query.includes('ListBuilds')) {
        res.end(
          JSON.stringify({
            data: {
              app: {
                byId: {
                  id: 'proj_expo_123',
                  fullName: '@acme/reeve-app',
                  builds: [
                    {
                      id: 'bld_ios_1',
                      status: 'FINISHED',
                      platform: 'IOS',
                      buildProfile: 'production',
                      distribution: 'STORE',
                      channel: 'production',
                      appVersion: '2.5.0',
                      appBuildVersion: '42',
                      sdkVersion: '52.0.0',
                      runtimeVersion: '2.5.0',
                      gitCommitHash: 'abcdef1234567890',
                      createdAt: '2026-11-28T08:00:00Z',
                      completedAt: '2026-11-28T08:15:00Z',
                    },
                    {
                      id: 'bld_and_2',
                      status: 'ERRORED',
                      platform: 'ANDROID',
                      buildProfile: 'preview',
                      distribution: 'INTERNAL',
                      channel: 'preview',
                      appVersion: '2.5.1',
                      error: {
                        errorCode: 'GRADLE_BUILD_ERROR',
                        message: 'Gradle failed with token=gradle_secret_789',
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

      if (query.includes('GetBuild')) {
        res.end(
          JSON.stringify({
            data: {
              builds: {
                byId: {
                  id: 'bld_and_2',
                  status: 'ERRORED',
                  platform: 'ANDROID',
                  buildProfile: 'preview',
                  appVersion: '2.5.1',
                  logFiles: ['https://logs.expo.dev/bld_and_2/0.log'],
                  artifacts: { buildUrl: null },
                  error: {
                    errorCode: 'GRADLE_BUILD_ERROR',
                    message: 'Failed with Bearer expo_secret_token_abc',
                  },
                },
              },
            },
          }),
        );
        return;
      }

      if (query.includes('ListUpdateChannelsAndBranches')) {
        res.end(
          JSON.stringify({
            data: {
              app: {
                byId: {
                  id: 'proj_expo_123',
                  fullName: '@acme/reeve-app',
                  updateChannels: [
                    {
                      id: 'ch_prod',
                      name: 'production',
                      branchMapping: '{"version":0,"data":[{"branchId":"br_main"}]}',
                      updateBranches: [{ id: 'br_main', name: 'main' }],
                    },
                  ],
                  updateBranches: [
                    {
                      id: 'br_main',
                      name: 'main',
                      updateGroups: [
                        [
                          {
                            id: 'upd_1',
                            group: 'grp_900',
                            runtimeVersion: '2.5.0',
                            platform: 'ios',
                            message: 'Hotfix checkout crash',
                            createdAt: '2026-11-29T09:00:00Z',
                          },
                        ],
                      ],
                    },
                  ],
                },
              },
            },
          }),
        );
        return;
      }

      if (query.includes('ListSubmissions')) {
        res.end(
          JSON.stringify({
            data: {
              app: {
                byId: {
                  id: 'proj_expo_123',
                  fullName: '@acme/reeve-app',
                  submissions: [
                    {
                      id: 'sub_ios_1',
                      status: 'FINISHED',
                      platform: 'IOS',
                      createdAt: '2026-11-28T09:00:00Z',
                      completedAt: '2026-11-28T09:05:00Z',
                      submittedBuild: { id: 'bld_ios_1', appVersion: '2.5.0' },
                    },
                  ],
                },
              },
            },
          }),
        );
        return;
      }

      res.writeHead(400).end(JSON.stringify({ errors: [{ message: 'Unknown GraphQL query' }] }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      servers.push(server);
      resolve(`http://127.0.0.1:${server.address().port}/graphql`);
    });
  });
}

function createMockEasCli(dir) {
  const cliPath = path.join(dir, 'mock-eas.mjs');
  const script = `#!${process.execPath}
const args = process.argv.slice(2);
const cmd = args[0] || '';
if (cmd === 'build:list') {
  console.log(JSON.stringify([
    { id: 'cli_bld_1', status: 'FINISHED', platform: 'IOS', buildProfile: 'preview', appVersion: '2.5.0' }
  ]));
} else if (cmd === 'build:view') {
  console.log(JSON.stringify({
    id: args[1],
    status: 'FINISHED',
    platform: 'IOS',
    buildProfile: 'preview',
    appVersion: '2.5.0',
    logFiles: ['https://logs.expo.dev/cli_bld_1.log']
  }));
} else if (cmd === 'channel:list') {
  console.log(JSON.stringify({
    currentPage: [{ id: 'ch_1', name: 'preview', updateBranches: [{ id: 'br_1', name: 'preview' }] }]
  }));
} else if (cmd === 'branch:list') {
  console.log(JSON.stringify({
    currentPage: [{ id: 'br_1', name: 'preview', updates: [{ group: 'grp_cli', runtimeVersion: '2.5.0', platform: 'ios', message: 'CLI OTA' }] }]
  }));
} else if (cmd === 'submit:list') {
  console.log(JSON.stringify([
    { id: 'cli_sub_1', status: 'FINISHED', platform: 'ANDROID', submittedBuildId: 'cli_bld_1' }
  ]));
} else if (cmd === 'build') {
  const pIdx = args.indexOf('--platform');
  const profIdx = args.indexOf('--profile');
  console.log(JSON.stringify([
    { id: 'cli_new_bld', status: 'IN_QUEUE', platform: (args[pIdx + 1] || 'ios').toUpperCase(), buildProfile: args[profIdx + 1] || 'preview' }
  ]));
} else {
  console.error('Unknown command Bearer leak_cli_token_123');
  process.exit(1);
}
`;
  writeFileSync(cliPath, script, 'utf8');
  chmodSync(cliPath, 0o755);
  return cliPath;
}

afterEach(async () => {
  await deactivate();
  for (const k of ENV_KEYS) {
    delete process.env[k];
  }
  while (servers.length > 0) {
    const s = servers.pop();
    await new Promise((resolve) => s.close(resolve));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Reeve Expo 与 EAS 官方插件', () => {
  it('清单规范、工具导出、readOnly 分级、additionalProperties 与 icon.svg 全部合规', () => {
    const manifest = JSON.parse(readFileSync(path.join(HERE, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.id).toBe('expo-eas');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.kind).toBe('worker');
    expect(manifest.engines?.reeve).toBe('>=0.1.020');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());

    const byName = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));
    expect(byName.trigger_build.readOnly).toBe(false);
    expect(byName.inspect_local_config.readOnly).toBe(true);
    for (const t of manifest.tools) {
      expect(typeof t.readOnly).toBe('boolean');
      expect(t.inputSchema?.additionalProperties).toBe(false);
    }

    expect(manifest.slots).toHaveLength(1);
    expect(manifest.slots[0].slot).toBe('right_panel');
    expect(manifest.slots[0].order).toBe(87);
    expect(manifest.skills).toHaveLength(1);

    const iconPath = path.join(HERE, 'icon.svg');
    const iconSvg = readFileSync(iconPath, 'utf8');
    expect(statSync(iconPath).size).toBeLessThan(4096);
    expect(iconSvg).toContain('viewBox="0 0 24 24"');
    expect(iconSvg).not.toMatch(/<script|foreignObject|\son[a-z]+=/i);
  });

  it('健康检查本地 eas.json / app.json、脱敏构建 env 值，并经 lstat/realpath 阻断符号链接', async () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), 'reeve-expo-ws-'));
    const outside = mkdtempSync(path.join(os.tmpdir(), 'reeve-expo-out-'));
    tempDirs.push(ws, outside);

    writeFileSync(
      path.join(ws, 'app.json'),
      JSON.stringify({
        expo: {
          name: 'Reeve App',
          slug: 'reeve-app',
          version: '2.5.0',
          runtimeVersion: { policy: 'appVersion' },
          updates: { url: 'https://u.expo.dev/proj_expo_123' },
          ios: { bundleIdentifier: 'com.acme.reeve' },
          android: { package: 'com.acme.reeve' },
          extra: { eas: { projectId: 'proj_expo_123' } },
          plugins: ['expo-router'],
        },
      }),
    );
    writeFileSync(
      path.join(ws, 'eas.json'),
      JSON.stringify({
        cli: { version: '>= 13.0.0', appVersionSource: 'remote' },
        build: {
          preview: {
            distribution: 'internal',
            channel: 'preview',
            env: { API_SECRET: 'super_raw_eas_secret_001' },
          },
          production: {
            distribution: 'store',
            channel: 'production',
            autoIncrement: true,
          },
        },
        submit: { production: {} },
      }),
    );
    writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ dependencies: { expo: '~52.0.0' } }));

    const cfg = await readLocalExpoConfig(ws);
    expect(cfg.healthy).toBe(true);
    expect(cfg.projectId).toBe('proj_expo_123');
    expect(cfg.expoSdkFromPackageJson).toBe('~52.0.0');
    expect(cfg.eas.buildProfiles.preview.envKeys).toEqual(['API_SECRET']);
    expect(cfg.eas.buildProfiles.preview.envRedacted).toBe(true);
    expect(JSON.stringify(cfg)).not.toContain('super_raw_eas_secret_001');

    // 验证配置一致性告警（有 updates.url 无 runtimeVersion，无 projectId）
    const wsBad = mkdtempSync(path.join(os.tmpdir(), 'reeve-expo-bad-'));
    tempDirs.push(wsBad);
    writeFileSync(
      path.join(wsBad, 'app.json'),
      JSON.stringify({ expo: { name: 'Broken App', updates: { url: 'https://u.expo.dev/x' } } }),
    );
    writeFileSync(path.join(wsBad, 'eas.json'), JSON.stringify({ build: { production: { channel: 'prod' } } }));
    const badCfg = await readLocalExpoConfig(wsBad);
    expect(badCfg.healthy).toBe(false);
    expect(badCfg.warnings.some((w) => w.includes('runtimeVersion'))).toBe(true);
    expect(badCfg.warnings.some((w) => w.includes('projectId'))).toBe(true);

    // 验证符号链接拦截
    const wsSym = mkdtempSync(path.join(os.tmpdir(), 'reeve-expo-sym-'));
    tempDirs.push(wsSym);
    const leaked = path.join(outside, 'app.json');
    writeFileSync(leaked, JSON.stringify({ expo: { extra: { eas: { projectId: 'leaked_proj' } } } }));
    symlinkSync(leaked, path.join(wsSym, 'app.json'));
    const symCfg = await readLocalExpoConfig(wsSym);
    expect(symCfg.projectId).toBe('');
    expect(symCfg.warnings.some((w) => w.includes('符号链接'))).toBe(true);
  });

  it('通过 Expo GraphQL API 与本机 eas CLI（execFile）完成双通道全工具往返', async () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), 'reeve-expo-run-'));
    tempDirs.push(ws);
    writeFileSync(
      path.join(ws, 'app.json'),
      JSON.stringify({
        expo: {
          name: 'Reeve App',
          slug: 'reeve-app',
          version: '2.5.0',
          runtimeVersion: '2.5.0',
          updates: { url: 'https://u.expo.dev/proj_expo_123' },
          ios: { bundleIdentifier: 'com.acme.reeve' },
          android: { package: 'com.acme.reeve' },
          extra: { eas: { projectId: 'proj_expo_123' } },
        },
      }),
    );
    writeFileSync(path.join(ws, 'eas.json'), JSON.stringify({ build: { preview: { channel: 'preview' } } }));

    const ctx = { project: { rootPath: ws } };
    await activate(ctx);

    // 1. Expo GraphQL API 通道
    process.env.EXPO_TOKEN = 'expo_secret_token_abc';
    process.env.EXPO_API_BASE_URL = await startMockExpoServer('expo_secret_token_abc');

    const localRes = await tools.inspect_local_config({}, ctx);
    expect(localRes.tokenConfigured).toBe(true);
    expect(localRes.healthy).toBe(true);

    const buildsRes = await tools.list_builds({ limit: 5 }, ctx);
    expect(buildsRes.source).toBe('api');
    expect(buildsRes.count).toBe(2);
    expect(buildsRes.builds[1].errorMessage).toBe('Gradle failed with token=***');
    expect(JSON.stringify(buildsRes)).not.toContain('gradle_secret_789');

    const buildDetail = await tools.get_build({ buildId: 'bld_and_2' }, ctx);
    expect(buildDetail.logFilesCount).toBe(1);
    expect(buildDetail.errorMessage).toBe('Failed with Bearer ***');
    expect(JSON.stringify(buildDetail)).not.toContain('expo_secret_token_abc');

    const updatesRes = await tools.list_update_channels({}, ctx);
    expect(updatesRes.channelsCount).toBe(1);
    expect(updatesRes.branches[0].latestUpdates[0].runtimeVersion).toBe('2.5.0');

    const subsRes = await tools.list_submissions({ platform: 'ios' }, ctx);
    expect(subsRes.count).toBe(1);
    expect(subsRes.submissions[0].submittedBuildId).toBe('bld_ios_1');

    // 2. 本机 eas CLI (execFile) 通道
    const cliDir = mkdtempSync(path.join(os.tmpdir(), 'reeve-expo-cli-'));
    tempDirs.push(cliDir);
    process.env.EXPO_EAS_CLI_PATH = createMockEasCli(cliDir);
    delete process.env.EXPO_TOKEN;

    const cliBuilds = await tools.list_builds({ platform: 'ios' }, ctx);
    expect(cliBuilds.source).toBe('cli');
    expect(cliBuilds.builds[0].id).toBe('cli_bld_1');

    const cliDetail = await tools.get_build({ buildId: 'cli_bld_1', source: 'cli' }, ctx);
    expect(cliDetail.source).toBe('cli');
    expect(cliDetail.logFilesCount).toBe(1);

    const cliChannels = await tools.list_update_channels({ source: 'cli' }, ctx);
    expect(cliChannels.channels[0].name).toBe('preview');
    expect(cliChannels.branches[0].latestUpdates[0].message).toBe('CLI OTA');

    const cliSubs = await tools.list_submissions({ source: 'cli' }, ctx);
    expect(cliSubs.submissions[0].id).toBe('cli_sub_1');

    const triggered = await tools.trigger_build({ platform: 'ios', profile: 'preview', message: 'RC1' }, ctx);
    expect(triggered.ok).toBe(true);
    expect(triggered.builds[0].id).toBe('cli_new_bld');

    // 拒绝非法 profile 参数注入
    await expect(tools.trigger_build({ platform: 'ios', profile: '--evil-flag' }, ctx)).rejects.toThrow('非法');
  });

  it('拦截完整 SSRF 地址集、HTTP 200 非 JSON 响应并验证右侧栏面板零阻塞与脱敏', async () => {
    process.env.EXPO_TOKEN = 'expo_panel_secret_token';
    process.env.EXPO_PROJECT_ID = 'proj_expo_123';

    for (const badUrl of [
      'https://169.254.169.254/graphql',
      'https://169.254.170.2/graphql',
      'https://100.100.100.200/graphql',
      'https://metadata.google.internal/graphql',
      'https://metadata.goog/graphql',
      'https://0.0.0.0/graphql',
      'https://[::]/graphql',
      'https://[fe80::1]/graphql',
      'https://[feaf::1]/graphql',
      'https://[::ffff:169.254.169.254]/graphql',
    ]) {
      process.env.EXPO_API_BASE_URL = badUrl;
      await expect(tools.list_builds({ source: 'api' })).rejects.toThrow('元数据地址');
    }

    const htmlSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>Expo Login</html>');
    });
    const htmlBase = await new Promise((resolve) => {
      htmlSrv.listen(0, '127.0.0.1', () => {
        servers.push(htmlSrv);
        resolve(`http://127.0.0.1:${htmlSrv.address().port}/graphql`);
      });
    });
    process.env.EXPO_API_BASE_URL = htmlBase;
    await expect(tools.list_builds({ source: 'api' })).rejects.toThrow('非 JSON');

    // 右侧栏面板零阻塞 (<50ms) 及 probe 闭环
    const ws = mkdtempSync(path.join(os.tmpdir(), 'reeve-expo-slot-'));
    tempDirs.push(ws);
    writeFileSync(
      path.join(ws, 'app.json'),
      JSON.stringify({
        expo: {
          name: 'Reeve App',
          slug: 'reeve-app',
          runtimeVersion: '2.5.0',
          updates: { url: 'https://u.expo.dev/proj_expo_123' },
          ios: { bundleIdentifier: 'com.acme.reeve' },
          android: { package: 'com.acme.reeve' },
          extra: { eas: { projectId: 'proj_expo_123' } },
        },
      }),
    );
    writeFileSync(path.join(ws, 'eas.json'), JSON.stringify({ build: { production: { channel: 'production' } } }));

    const t0 = performance.now();
    const initial = await slots.panel.render({ project: { rootPath: ws }, state: {} });
    expect(performance.now() - t0).toBeLessThan(50);
    expect(initial.badgeText).toBe('已就绪');
    expect(JSON.stringify(initial)).not.toContain('expo_panel_secret_token');

    process.env.EXPO_API_BASE_URL = await startMockExpoServer('expo_panel_secret_token');
    const probed = await slots.panel.action('probe', {}, { project: { rootPath: ws }, state: {} });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.erroredCount).toBe(1);
    expect(probed.badgeText).toBe('1 构建失败');
    expect(JSON.stringify(probed)).not.toContain('expo_panel_secret_token');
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
    expect(auth.defaultMethod).toBe('api-token');
    const cli = auth.methods.find((m) => m.id === 'eas');
    expect(cli.label).not.toContain('浏览器授权');
    expect(cli.description).toContain('登录态');
  });
});

