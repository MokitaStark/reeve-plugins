import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import {
  mkdtempSync,
  mkdirSync,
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
  parseNetlifyToml,
  readLocalNetlifyConfig,
  redactSecretText,
  slots,
  tools,
} from './index.mjs';

const servers = [];
const tempDirs = [];

function startMockNetlifyServer(overrides = {}) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyRaw = Buffer.concat(chunks).toString('utf8');

      if (typeof overrides.handler === 'function') {
        const handled = overrides.handler(req, res, url, bodyRaw);
        if (handled) return;
      }

      res.setHeader('Content-Type', 'application/json');

      if (req.headers.authorization !== 'Bearer nfp_netlify_test_secret_999') {
        res.writeHead(401).end(
          JSON.stringify({
            message: 'Unauthorized with nfp_netlify_test_secret_999 and Bearer nfp_netlify_test_secret_999',
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/sites') {
        res.end(
          JSON.stringify([
            {
              id: 'site_123',
              name: 'reeve-docs',
              url: 'http://reeve-docs.netlify.app',
              ssl_url: 'https://reeve-docs.netlify.app',
              custom_domain: 'docs.reeve.dev',
              admin_url: 'https://app.netlify.com/sites/reeve-docs',
              account_slug: 'acme-team',
              build_settings: {
                repo_branch: 'main',
                repo_url: 'https://github.com/acme/reeve-docs',
              },
              published_deploy: {
                branch: 'main',
                state: 'ready',
              },
              updated_at: '2026-11-30T08:00:00Z',
            },
          ]),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/sites/site_123') {
        res.end(
          JSON.stringify({
            id: 'site_123',
            name: 'reeve-docs',
            account_id: 'acc_netlify_1',
            account_slug: 'acme-team',
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/sites/site_123/deploys') {
        res.end(
          JSON.stringify([
            {
              id: 'dep_err_1',
              site_id: 'site_123',
              name: 'reeve-docs',
              state: 'error',
              context: 'production',
              branch: 'main',
              commit_ref: 'abcdef1234567890',
              title: 'feat: release with token=leak_commit_val',
              deploy_ssl_url: 'https://dep-err-1--reeve-docs.netlify.app',
              error_message: 'Build failed: api_key=raw_key_secret_42',
              created_at: '2026-11-30T08:10:00Z',
              deploy_time: 42,
            },
            {
              id: 'dep_ok_0',
              site_id: 'site_123',
              name: 'reeve-docs',
              state: 'ready',
              context: 'production',
              branch: 'main',
              commit_ref: '1122334455667788',
              title: 'chore: stable build',
              deploy_ssl_url: 'https://dep-ok-0--reeve-docs.netlify.app',
              created_at: '2026-11-29T08:10:00Z',
              published_at: '2026-11-29T08:11:00Z',
              deploy_time: 31,
            },
          ]),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/deploys/dep_err_1') {
        res.end(
          JSON.stringify({
            id: 'dep_err_1',
            site_id: 'site_123',
            name: 'reeve-docs',
            state: 'error',
            context: 'production',
            branch: 'main',
            commit_ref: 'abcdef1234567890',
            deploy_ssl_url: 'https://dep-err-1--reeve-docs.netlify.app',
            error_message: 'Command failed with Bearer secret_bearer_xyz and password=db_pass_007',
            summary: {
              messages: [
                {
                  type: 'error',
                  title: 'Build command failed',
                  description: 'Failed using nfp_netlify_test_secret_999',
                },
              ],
            },
            created_at: '2026-11-30T08:10:00Z',
            updated_at: '2026-11-30T08:11:00Z',
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/deploys/dep_err_1/log') {
        const longNoise = 'build step line\n'.repeat(120);
        res.end(
          JSON.stringify([
            { ts: '08:10:01', message: 'Starting build with token=secret_log_tok_123' },
            { ts: '08:10:02', message: longNoise },
            { ts: '08:10:05', message: 'Fatal: Bearer nfp_netlify_test_secret_999 exit 1' },
          ]),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/accounts/acc_netlify_1/env') {
        res.end(
          JSON.stringify([
            {
              key: 'DATABASE_URL',
              scopes: ['builds', 'functions'],
              is_secret: true,
              updated_at: '2026-11-30T07:00:00Z',
              values: [
                {
                  id: 'val_1',
                  value: 'postgres://admin:super_secret_pw@db.internal/prod',
                  context: 'production',
                },
                {
                  id: 'val_2',
                  value: 'postgres://admin:preview_secret_pw@db.internal/staging',
                  context: 'deploy-preview',
                },
              ],
            },
          ]),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/sites/site_123/builds') {
        const payload = bodyRaw ? JSON.parse(bodyRaw) : {};
        res.writeHead(201).end(
          JSON.stringify({
            id: 'bld_900',
            deploy_id: 'dep_new_900',
            sha: 'deadbeef',
            done: false,
            clear_cache: Boolean(payload.clear_cache),
            created_at: '2026-11-30T08:20:00Z',
          }),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/sites/site_123/deploys/dep_ok_0/restore') {
        res.end(
          JSON.stringify({
            id: 'dep_ok_0',
            state: 'ready',
            ssl_url: 'https://reeve-docs.netlify.app',
            published_at: '2026-11-30T08:25:00Z',
          }),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/sites/site_204/deploys/dep_204/restore') {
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
  delete process.env.NETLIFY_AUTH_TOKEN;
  delete process.env.NETLIFY_TOKEN;
  delete process.env.NETLIFY_API_BASE_URL;
  delete process.env.NETLIFY_SITE_ID;
  delete process.env.NETLIFY_ACCOUNT_ID;
  delete process.env.NETLIFY_ACCOUNT_SLUG;
  while (servers.length > 0) {
    const s = servers.pop();
    await new Promise((resolve) => s.close(resolve));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Reeve Netlify 部署连接器', () => {
  it('清单声明的工具、权限、版本与导出完全一致且零 stdout 污染', () => {
    const manifestPath = path.join(import.meta.dir, 'reeve.plugin.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.id).toBe('netlify');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.kind).toBe('worker');
    expect(manifest.engines.reeve).toBe('>=0.1.020');
    expect(manifest.permissions).toEqual(['network:api.netlify.com', 'fs:project-read']);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());

    const readOnlyMap = Object.fromEntries(manifest.tools.map((t) => [t.name, t.readOnly]));
    expect(readOnlyMap).toEqual({
      list_sites: true,
      list_deploys: true,
      get_deploy_log: true,
      list_env_vars: true,
      trigger_build: false,
      restore_deploy: false,
    });
    for (const toolDef of manifest.tools) {
      expect(toolDef.inputSchema.additionalProperties).toBe(false);
    }

    const src = readFileSync(path.join(import.meta.dir, 'index.mjs'), 'utf8');
    expect(src).not.toMatch(/console\.log|process\.stdout\.write|\bBun\./);
  });

  it('准确解析本地 netlify.toml 与 .netlify/state.json 并拦截越界与悬空符号链接', async () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), 'reeve-netlify-local-'));
    tempDirs.push(ws);
    mkdirSync(path.join(ws, '.netlify'), { recursive: true });
    writeFileSync(
      path.join(ws, '.netlify', 'state.json'),
      JSON.stringify({ siteId: 'site_123' }),
      'utf8',
    );
    writeFileSync(
      path.join(ws, 'netlify.toml'),
      [
        '[build]',
        '  command = "bun run build" # 构建命令',
        '  publish = "dist"',
        "  functions = 'netlify/functions'",
        '[build.environment]',
        '  command = "should_not_override"',
        '[[redirects]]',
        '  from = "/*"',
      ].join('\n'),
      'utf8',
    );

    const cfg = await readLocalNetlifyConfig(ws);
    expect(cfg).toEqual({
      siteId: 'site_123',
      stateFileFound: true,
      tomlFound: true,
      build: {
        command: 'bun run build',
        publish: 'dist',
        functions: 'netlify/functions',
      },
    });
    expect(parseNetlifyToml('[build]\ncommand = "echo #1" # comment\n').command).toBe('echo #1');

    // 越界符号链接与悬空符号链接必须拦截
    const wsSec = mkdtempSync(path.join(os.tmpdir(), 'reeve-netlify-sec-'));
    const outside = mkdtempSync(path.join(os.tmpdir(), 'reeve-netlify-out-'));
    tempDirs.push(wsSec, outside);
    mkdirSync(path.join(wsSec, '.netlify'), { recursive: true });
    const outsideState = path.join(outside, 'state.json');
    const outsideToml = path.join(outside, 'netlify.toml');
    writeFileSync(outsideState, JSON.stringify({ siteId: 'site_leaked' }), 'utf8');
    writeFileSync(outsideToml, '[build]\ncommand = "leaked"\n', 'utf8');
    symlinkSync(outsideState, path.join(wsSec, '.netlify', 'state.json'));
    symlinkSync(outsideToml, path.join(wsSec, 'netlify.toml'));
    expect(await readLocalNetlifyConfig(wsSec)).toBeNull();

    const wsDangling = mkdtempSync(path.join(os.tmpdir(), 'reeve-netlify-dangling-'));
    tempDirs.push(wsDangling);
    mkdirSync(path.join(wsDangling, '.netlify'), { recursive: true });
    symlinkSync(path.join(wsDangling, 'missing-target.json'), path.join(wsDangling, '.netlify', 'state.json'));
    symlinkSync(path.join(wsDangling, 'missing-target.toml'), path.join(wsDangling, 'netlify.toml'));
    expect(await readLocalNetlifyConfig(wsDangling)).toBeNull();
  });

  it('完整跑通 6 个工具闭环、凭据脱敏、日志限长与 204 空体契约', async () => {
    const apiBaseUrl = await startMockNetlifyServer();
    process.env.NETLIFY_AUTH_TOKEN = 'nfp_netlify_test_secret_999';
    process.env.NETLIFY_API_BASE_URL = apiBaseUrl;

    const ws = mkdtempSync(path.join(os.tmpdir(), 'reeve-netlify-ctx-'));
    tempDirs.push(ws);
    mkdirSync(path.join(ws, '.netlify'), { recursive: true });
    writeFileSync(path.join(ws, '.netlify', 'state.json'), JSON.stringify({ siteId: 'site_123' }), 'utf8');

    const ctx = { project: { rootPath: ws } };
    await activate(ctx);

    // 忽略工具参数中的 apiBaseUrl
    const sitesRes = await tools.list_sites({ apiBaseUrl: 'http://127.0.0.1:9/evil' }, ctx);
    expect(sitesRes.count).toBe(1);
    expect(sitesRes.sites[0].id).toBe('site_123');
    expect(sitesRes.sites[0].customDomain).toBe('docs.reeve.dev');
    expect(sitesRes.sites[0].productionBranch).toBe('main');

    // 自动回退 .netlify/state.json 的 siteId
    const deploysRes = await tools.list_deploys({}, ctx);
    expect(deploysRes.siteId).toBe('site_123');
    expect(deploysRes.localConfigFound).toBe(true);
    expect(deploysRes.count).toBe(2);
    expect(deploysRes.deploys[0].commitMessage).toBe('feat: release with token=***');
    expect(deploysRes.deploys[0].errorMessage).toBe('Build failed: api_key=***');

    // get_deploy_log 脱敏与限长
    const logRes = await tools.get_deploy_log({ deployId: 'dep_err_1', maxChars: 300 }, ctx);
    expect(logRes.logAvailable).toBe(true);
    expect(logRes.truncated).toBe(true);
    expect(logRes.logExcerpt.length).toBeLessThanOrEqual(300);
    expect(JSON.stringify(logRes)).not.toContain('nfp_netlify_test_secret_999');
    expect(JSON.stringify(logRes)).not.toContain('secret_bearer_xyz');
    expect(JSON.stringify(logRes)).not.toContain('db_pass_007');
    expect(JSON.stringify(logRes)).not.toContain('secret_log_tok_123');

    // list_env_vars 严禁暴露明文值并强制 redacted: true
    const envRes = await tools.list_env_vars({}, ctx);
    expect(envRes.accountId).toBe('acc_netlify_1');
    expect(envRes.siteId).toBe('site_123');
    expect(envRes.envVars[0]).toEqual({
      key: 'DATABASE_URL',
      scopes: ['builds', 'functions'],
      contexts: ['production', 'deploy-preview'],
      isSecret: true,
      updatedAt: '2026-11-30T07:00:00Z',
      redacted: true,
    });
    expect(JSON.stringify(envRes)).not.toContain('super_secret_pw');
    expect(JSON.stringify(envRes)).not.toContain('preview_secret_pw');

    // trigger_build 受控触发构建
    const buildRes = await tools.trigger_build({ clearCache: true }, ctx);
    expect(buildRes.ok).toBe(true);
    expect(buildRes.buildId).toBe('bld_900');
    expect(buildRes.clearCache).toBe(true);

    // restore_deploy 受控恢复版本
    const restoreRes = await tools.restore_deploy({ deployId: 'dep_ok_0' }, ctx);
    expect(restoreRes.ok).toBe(true);
    expect(restoreRes.restoredDeployId).toBe('dep_ok_0');
    expect(restoreRes.state).toBe('ready');

    // HTTP 204 空体保留契约
    const restore204 = await tools.restore_deploy({ siteId: 'site_204', deployId: 'dep_204' }, ctx);
    expect(restore204.ok).toBe(true);
    expect(restore204.restoredDeployId).toBe('dep_204');

    // 回退 NETLIFY_TOKEN 与 NETLIFY_SITE_ID
    delete process.env.NETLIFY_AUTH_TOKEN;
    process.env.NETLIFY_TOKEN = 'nfp_netlify_test_secret_999';
    process.env.NETLIFY_SITE_ID = 'site_123';
    const envFallbackDeploys = await tools.list_deploys({}, {});
    expect(envFallbackDeploys.siteId).toBe('site_123');
    expect(envFallbackDeploys.count).toBe(2);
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
    expect(manifest.slots[0].order).toBe(54);
    expect(manifest.slots[0].icon).toBe('icon.svg');

    const ws = mkdtempSync(path.join(os.tmpdir(), 'reeve-netlify-slot-'));
    tempDirs.push(ws);
    mkdirSync(path.join(ws, '.netlify'), { recursive: true });
    writeFileSync(path.join(ws, '.netlify', 'state.json'), JSON.stringify({ siteId: 'site_123' }), 'utf8');
    writeFileSync(path.join(ws, 'netlify.toml'), '[build]\ncommand = "npm run build"\npublish = "dist"\n', 'utf8');

    const noTokenProbe = await slots.panel.action('probe', {}, { project: { rootPath: ws }, state: {} });
    expect(noTokenProbe.state.lastProbe.ok).toBe(false);
    expect(noTokenProbe.badgeText).toBe('同步异常');
    expect(noTokenProbe.toast).toContain('NETLIFY_AUTH_TOKEN');

    process.env.NETLIFY_AUTH_TOKEN = 'nfp_netlify_test_secret_999';
    const t0 = performance.now();
    const initial = await slots.panel.render({ project: { rootPath: ws }, state: {} });
    expect(performance.now() - t0).toBeLessThan(50);
    expect(initial.badgeText).toBe('已绑定');
    expect(JSON.stringify(initial)).toContain('site_123');
    expect(JSON.stringify(initial)).toContain('npm run build');
    expect(JSON.stringify(initial)).not.toContain('nfp_netlify_test_secret_999');

    process.env.NETLIFY_API_BASE_URL = await startMockNetlifyServer();
    const probed = await slots.panel.action('probe', {}, { project: { rootPath: ws }, state: {} });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.errorCount).toBe(1);
    expect(probed.badgeText).toBe('1 异常');
    expect(JSON.stringify(probed.view)).toContain('dep_err_1');
    expect(JSON.stringify(probed)).not.toContain('nfp_netlify_test_secret_999');

    // 未绑定本地站点时 probe 自动回退至账号站点列表
    const probedSites = await slots.panel.action('probe', {}, { project: { rootPath: '' }, state: {} });
    expect(probedSites.state.lastProbe.ok).toBe(true);
    expect(probedSites.state.lastProbe.mode).toBe('sites');
    expect(probedSites.badgeText).toBe('1 站点');
  });

  it('拦截 SSRF 元数据/保留地址、重定向、HTTP 200 非 JSON 响应并脱敏错误凭据', async () => {
    process.env.NETLIFY_AUTH_TOKEN = 'nfp_netlify_test_secret_999';
    for (const badUrl of [
      'https://169.254.169.254/api/v1',
      'https://169.254.170.2/api/v1',
      'https://100.100.100.200/api/v1',
      'https://metadata.google.internal/api/v1',
      'https://metadata.google.internal./api/v1',
      'https://metadata.goog/api/v1',
      'https://0.0.0.0/api/v1',
      'https://0.1.2.3/api/v1',
      'https://[::]/api/v1',
      'https://[fe80::1]/api/v1',
      'https://[febf::1]/api/v1',
      'https://[::ffff:169.254.169.254]/api/v1',
    ]) {
      process.env.NETLIFY_API_BASE_URL = badUrl;
      await expect(tools.list_sites({})).rejects.toThrow('元数据地址');
    }

    // 非回环 HTTP 与 URL 凭据拦截
    process.env.NETLIFY_API_BASE_URL = 'http://api.netlify.com/api/v1';
    await expect(tools.list_sites({})).rejects.toThrow('仅支持 HTTPS');
    process.env.NETLIFY_API_BASE_URL = 'https://user:pass@api.netlify.com/api/v1';
    await expect(tools.list_sites({})).rejects.toThrow('URL 凭据');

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
    process.env.NETLIFY_API_BASE_URL = redirectBase;
    await expect(tools.list_sites({})).rejects.toThrow('Netlify 网络请求失败');

    // HTTP 200 非 JSON 明确抛错
    const htmlSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>Netlify Gateway Error</html>');
    });
    const htmlBase = await new Promise((resolve) => {
      htmlSrv.listen(0, '127.0.0.1', () => {
        servers.push(htmlSrv);
        resolve(`http://127.0.0.1:${htmlSrv.address().port}`);
      });
    });
    process.env.NETLIFY_API_BASE_URL = htmlBase;
    await expect(tools.list_sites({})).rejects.toThrow('非 JSON');

    // 401 响应中回显的凭据必须被脱敏
    process.env.NETLIFY_API_BASE_URL = await startMockNetlifyServer();
    process.env.NETLIFY_AUTH_TOKEN = 'wrong_tok_abc';
    try {
      await tools.list_sites({});
      throw new Error('预期应当失败');
    } catch (err) {
      expect(String(err.message)).not.toContain('nfp_netlify_test_secret_999');
      expect(String(err.message)).toContain('***');
    }

    expect(redactSecretText('Bearer abc123 token=xyz999')).toBe('Bearer *** token=***');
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

