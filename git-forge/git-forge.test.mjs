import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { activate, assertSafeHttpBaseUrl, deactivate, parseGitRemoteUrl, slots, tools } from './index.mjs';

const servers = [];
const tempDirs = [];

function startMockForgeServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyRaw = Buffer.concat(chunks).toString('utf8');
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'GET' && url.pathname === '/repos/acme/reeve') {
        res.end(JSON.stringify({ full_name: 'acme/reeve', default_branch: 'main', stargazers_count: 42, open_issues_count: 3, html_url: 'https://github.com/acme/reeve' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/repos/acme/reeve/pulls') {
        res.end(JSON.stringify([{ number: 12, title: 'feat: docker plugin', state: 'open', draft: false, user: { login: 'dev' }, head: { ref: 'feat/docker' }, base: { ref: 'main' }, updated_at: '2026-11-15T12:00:00Z', html_url: 'https://github.com/acme/reeve/pull/12' }]));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/repos/acme/reeve/pulls/12') {
        res.end(JSON.stringify({ number: 12, title: 'feat: docker plugin', state: 'open', merged: false, user: { login: 'dev' }, head: { ref: 'feat/docker' }, base: { ref: 'main' }, additions: 120, deletions: 5, changed_files: 3, body: '接入 Docker' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/repos/acme/reeve/issues/12/comments') {
        res.end(JSON.stringify([{ user: { login: 'reviewer' }, created_at: '2026-11-15T12:10:00Z', body: 'LGTM' }]));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/repos/acme/reeve/issues') {
        res.end(JSON.stringify([
          { number: 5, title: '支持多数据库', state: 'open', user: { login: 'pm' }, labels: [{ name: 'enhancement' }] },
          { number: 12, title: 'PR item should be filtered', state: 'open', pull_request: {} },
        ]));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/repos/acme/reeve/actions/runs') {
        res.end(JSON.stringify({ workflow_runs: [{ id: 1001, name: 'CI', status: 'completed', conclusion: 'success', head_branch: 'main', head_sha: 'abcdef123456', event: 'push' }] }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/repos/acme/reeve/pulls') {
        if (!req.headers.authorization) {
          res.writeHead(401).end(JSON.stringify({ message: 'Requires authentication' }));
          return;
        }
        const payload = JSON.parse(bodyRaw);
        res.writeHead(201).end(JSON.stringify({ number: 13, title: payload.title, state: 'open', html_url: 'https://github.com/acme/reeve/pull/13' }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/repos/acme/reeve/issues/13/comments') {
        res.writeHead(201).end(JSON.stringify({ id: 77, html_url: 'https://github.com/acme/reeve/pull/13#issuecomment-77' }));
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
  delete process.env.GITHUB_TOKEN;
  delete process.env.GH_TOKEN;
  delete process.env.GITLAB_TOKEN;
  delete process.env.GL_TOKEN;
  delete process.env.GITHUB_API_BASE_URL;
  delete process.env.GITLAB_API_BASE_URL;
  delete process.env.GIT_FORGE_API_BASE_URL;
  while (servers.length > 0) {
    const s = servers.pop();
    await new Promise((resolve) => s.close(resolve));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Reeve GitHub / GitLab 协同插件', () => {
  it('清单声明的工具与插件导出完全一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('git-forge');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
  });

  it('正确解析 GitHub 与 GitLab SSH/HTTPS remote URL', () => {
    expect(parseGitRemoteUrl('git@github.com:acme/reeve.git')).toEqual({
      platform: 'github',
      host: 'github.com',
      repo: 'acme/reeve',
      apiBaseUrl: 'https://api.github.com',
    });
    expect(parseGitRemoteUrl('https://gitlab.example.com/team/core/app.git')).toEqual({
      platform: 'gitlab',
      host: 'gitlab.example.com',
      repo: 'team/core/app',
      apiBaseUrl: 'https://gitlab.example.com/api/v4',
    });
  });

  it('完成仓库信息、PR、Issue、CI 状态查询与创建 PR/评论闭环（忽略工具参数 apiBaseUrl）', async () => {
    const apiBaseUrl = await startMockForgeServer();
    process.env.GITHUB_TOKEN = 'ghp_test_token_123';
    process.env.GITHUB_API_BASE_URL = apiBaseUrl;
    const ctx = { project: { id: 'p-forge', rootPath: process.cwd() } };
    await activate(ctx);

    const common = { repo: 'acme/reeve', platform: 'github', apiBaseUrl: 'http://127.0.0.1:9/evil' };
    const info = await tools.repo_info(common, ctx);
    expect(info.repo).toBe('acme/reeve');
    expect(info.authenticated).toBe(true);

    const prs = await tools.list_pull_requests(common, ctx);
    expect(prs.count).toBe(1);
    expect(prs.pullRequests[0].number).toBe(12);

    const pr = await tools.get_pull_request({ ...common, number: 12 }, ctx);
    expect(pr.comments[0].body).toBe('LGTM');

    const issues = await tools.list_issues(common, ctx);
    expect(issues.count).toBe(1);
    expect(issues.issues[0].number).toBe(5);

    const runs = await tools.list_ci_runs(common, ctx);
    expect(runs.runs[0].conclusion).toBe('success');

    const created = await tools.create_pull_request({ ...common, title: 'new pr', head: 'dev', base: 'main' }, ctx);
    expect(created.number).toBe(13);

    const comment = await tools.comment_issue_or_pr({ ...common, number: 13, body: '请复查' }, ctx);
    expect(comment.id).toBe(77);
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
    expect(Array.isArray(manifest.slots)).toBe(true);
    expect(manifest.slots[0].id).toBe('panel');
    expect(manifest.slots[0].slot).toBe('right_panel');
    expect(manifest.slots[0].icon).toBe('icon.svg');
    expect(manifest.slots[0].view.type).toBe('column');

    const repoDir = mkdtempSync(path.join(os.tmpdir(), 'reeve-forge-slot-'));
    tempDirs.push(repoDir);
    mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    writeFileSync(
      path.join(repoDir, '.git', 'config'),
      '[remote "origin"]\n\turl = git@github.com:acme/reeve.git\n',
      'utf8',
    );

    const secretToken = 'ghp_super_secret_token_never_leak_999';
    process.env.GITHUB_TOKEN = secretToken;

    const t0 = performance.now();
    const initial = await slots.panel.render({ project: { rootPath: repoDir }, state: {} });
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(50);
    expect(initial.badgeText).toBe('已就绪');
    expect(initial.view.type).toBe('column');
    expect(JSON.stringify(initial)).toContain('acme/reeve');
    expect(JSON.stringify(initial)).not.toContain(secretToken);

    const apiBaseUrl = await startMockForgeServer();
    process.env.GITHUB_API_BASE_URL = apiBaseUrl;
    const probed = await slots.panel.action('probe', {}, { project: { rootPath: repoDir }, state: {} });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.repo).toBe('acme/reeve');
    expect(probed.state.lastProbe.prCount).toBe(1);
    expect(probed.badgeText).toBe('1 PR');
    expect(probed.toast).toContain('acme/reeve');
    expect(JSON.stringify(probed.view)).toContain('feat: docker plugin');
    expect(JSON.stringify(probed)).not.toContain(secretToken);

    const emptyDir = mkdtempSync(path.join(os.tmpdir(), 'reeve-forge-empty-'));
    tempDirs.push(emptyDir);
    const failedProbe = await slots.panel.action('probe', {}, { project: { rootPath: emptyDir }, state: {} });
    expect(failedProbe.state.lastProbe.ok).toBe(false);
    expect(failedProbe.badgeText).toBe('同步异常');
    expect(failedProbe.toast).toContain('失败');
  });

  it('拦截纵深 SSRF、HTTP 200 非 JSON 响应、写入无令牌、非法参数与符号链接 .git/config 且无 stdout 污染', async () => {
    const code = readFileSync(path.join(import.meta.dir, 'index.mjs'), 'utf8');
    expect(code).not.toMatch(/\bconsole\.log\s*\(/);
    expect(code).not.toMatch(/process\.stdout\.write/);

    // 1. SSRF 纵深防护
    expect(() => assertSafeHttpBaseUrl('https://169.254.170.2/v2/credentials')).toThrow(/元数据|链路本地/);
    expect(() => assertSafeHttpBaseUrl('https://100.100.100.200/latest/meta-data/')).toThrow(/元数据|链路本地/);
    expect(() => assertSafeHttpBaseUrl('http://0.0.0.0:8080/api')).toThrow(/元数据|链路本地/);
    expect(() => assertSafeHttpBaseUrl('https://[fe80::1]/api')).toThrow(/元数据|链路本地/);
    expect(() => assertSafeHttpBaseUrl('https://[::ffff:169.254.169.254]/api')).toThrow(/元数据|链路本地/);
    expect(() => assertSafeHttpBaseUrl('http://api.github.com')).toThrow(/仅支持 HTTPS/);
    expect(() => assertSafeHttpBaseUrl('https://user:pass@api.github.com')).toThrow(/URL 凭据/);

    // 2. HTTP 200 返回 HTML SSO 登录页时必须抛出脱敏错误而非静默吞错
    const htmlSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body>SSO Login ghp_secret_leak_999</body></html>');
    });
    const htmlBase = await new Promise((resolve) => {
      htmlSrv.listen(0, '127.0.0.1', () => {
        servers.push(htmlSrv);
        resolve(`http://127.0.0.1:${htmlSrv.address().port}`);
      });
    });
    process.env.GITHUB_API_BASE_URL = htmlBase;
    process.env.GITHUB_TOKEN = 'ghp_secret_leak_999';
    await activate({ project: { id: 'p-sec', rootPath: process.cwd() } });

    await expect(tools.repo_info({ repo: 'acme/reeve', platform: 'github' })).rejects.toThrow(/非合法 JSON/);
    try {
      await tools.repo_info({ repo: 'acme/reeve', platform: 'github' });
    } catch (err) {
      expect(String(err.message)).not.toContain('ghp_secret_leak_999');
    }

    // 3. 写入无令牌与非法参数校验
    delete process.env.GITHUB_TOKEN;
    await expect(
      tools.create_pull_request({ repo: 'acme/reeve', platform: 'github', title: 't', head: 'a', base: 'b' }),
    ).rejects.toThrow(/需要设置环境变量/);
    await expect(tools.get_pull_request({ repo: 'acme/reeve', platform: 'github', number: 0 })).rejects.toThrow(/正整数/);
    await expect(tools.repo_info({ repo: '../escape', platform: 'github' })).rejects.toThrow(/坐标格式非法/);

    // 4. 符号链接 .git/config 应被安全忽略，不读取工作区外文件
    const wsDir = mkdtempSync(path.join(os.tmpdir(), 'reeve-forge-sym-ws-'));
    const outDir = mkdtempSync(path.join(os.tmpdir(), 'reeve-forge-sym-out-'));
    tempDirs.push(wsDir, outDir);
    const externalGitCfg = path.join(outDir, 'config');
    writeFileSync(externalGitCfg, '[remote "origin"]\n\turl = git@github.com:secret/leak.git\n', 'utf8');
    mkdirSync(path.join(wsDir, '.git'), { recursive: true });
    symlinkSync(externalGitCfg, path.join(wsDir, '.git', 'config'));
    const panelRes = await slots.panel.render({ project: { rootPath: wsDir }, state: {} });
    expect(JSON.stringify(panelRes)).not.toContain('secret/leak');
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
    const gh = auth.methods.find((m) => m.id === 'gh');
    expect(gh.cli.loginArgs).toEqual([
      'auth',
      'login',
      '--web',
      '--hostname',
      'github.com',
      '--git-protocol',
      'https',
      '--skip-ssh-key',
    ]);
    const oauth = auth.methods.find((m) => m.id === 'oauth2');
    expect(oauth.oauth2.redirectPort).toBe(43825);
    const tok = auth.methods.find((m) => m.id === 'api-token');
    expect(tok.fields.some((f) => f.env === 'GITLAB_API_BASE_URL')).toBe(true);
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

