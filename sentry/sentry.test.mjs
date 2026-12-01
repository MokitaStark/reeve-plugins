import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { activate, deactivate, resolveSentryBaseUrl, slots, tools } from './index.mjs';

const servers = [];

function startMockSentry() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyRaw = Buffer.concat(chunks).toString('utf8');
      res.setHeader('Content-Type', 'application/json');
      if (req.headers.authorization !== 'Bearer sentry_tok') {
        res.writeHead(401).end(JSON.stringify({ detail: 'Invalid token' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/0/organizations/acme/projects/') {
        res.end(JSON.stringify([{ id: '1', slug: 'web', name: 'Web App', platform: 'javascript' }]));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/0/projects/acme/web/issues/') {
        res.end(
          JSON.stringify([
            { id: '9001', shortId: 'WEB-1', title: 'TypeError: undefined', level: 'error', status: 'unresolved', count: '12', userCount: 4 },
          ]),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/0/issues/9001/') {
        res.end(JSON.stringify({ id: '9001', shortId: 'WEB-1', title: 'TypeError: undefined', status: 'unresolved', level: 'error' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/0/issues/9001/events/latest/') {
        res.end(
          JSON.stringify({
            eventID: 'evt_1',
            entries: [
              {
                type: 'exception',
                data: {
                  values: [
                    {
                      type: 'TypeError',
                      stacktrace: {
                        frames: [{ filename: 'src/app.tsx', function: 'render', lineNo: 42, colNo: 10, inApp: true }],
                      },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/0/organizations/acme/releases/') {
        res.end(JSON.stringify([{ version: '1.2.0', newGroups: 1 }]));
        return;
      }
      if (req.method === 'PUT' && url.pathname === '/api/0/issues/9001/') {
        const payload = JSON.parse(bodyRaw);
        res.end(JSON.stringify({ id: '9001', status: payload.status }));
        return;
      }
      res.writeHead(404).end(JSON.stringify({ detail: 'not found' }));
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
  delete process.env.SENTRY_AUTH_TOKEN;
  delete process.env.SENTRY_BASE_URL;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve Sentry 错误监控插件', () => {
  it('清单声明的工具与插件导出完全一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('sentry');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
  });

  it('完整查询项目、Issue、堆栈帧与更新状态（忽略工具参数 baseUrl）', async () => {
    const baseUrl = await startMockSentry();
    process.env.SENTRY_AUTH_TOKEN = 'sentry_tok';
    process.env.SENTRY_BASE_URL = baseUrl;
    await activate({});

    const projs = await tools.list_projects({ baseUrl: 'http://127.0.0.1:9/evil', org: 'acme' });
    expect(projs.projects[0].slug).toBe('web');

    const issues = await tools.list_issues({ org: 'acme', project: 'web' });
    expect(issues.issues[0].shortId).toBe('WEB-1');

    const detail = await tools.get_issue_details({ issueId: '9001' });
    expect(detail.stackFrames[0].filename).toBe('src/app.tsx');
    expect(detail.stackFrames[0].lineNo).toBe(42);

    const releases = await tools.list_releases({ org: 'acme' });
    expect(releases.releases[0].version).toBe('1.2.0');

    const updated = await tools.update_issue_status({ issueId: '9001', status: 'resolved' });
    expect(updated.ok).toBe(true);
    expect(updated.status).toBe('resolved');

    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(readFileSync(path.join(import.meta.dir, manifest.icon), 'utf8')).toContain('<svg');
    expect(manifest.slots.map((s) => s.id)).toEqual(Object.keys(slots));
    process.env.SENTRY_ORG = 'acme';
    try {
      const rendered = await slots.panel.render({ state: {} });
      expect(rendered.view.type).toBe('column');
      const probed = await slots.panel.action('probe', {}, { state: rendered.state });
      expect(probed.state.lastProbe.ok).toBe(true);
    } finally {
      delete process.env.SENTRY_ORG;
    }
  });

  it('拦截 SSRF 保留地址、200 非 JSON 响应并忽略越界符号链接配置', async () => {
    process.env.SENTRY_AUTH_TOKEN = 'sentry_tok';
    for (const badUrl of [
      'https://169.254.170.2/api/0',
      'https://100.100.100.200/api/0',
      'https://[fe80::1]/api/0',
      'https://[::ffff:169.254.169.254]/api/0',
    ]) {
      process.env.SENTRY_BASE_URL = badUrl;
      await expect(tools.list_projects({})).rejects.toThrow('元数据地址');
    }

    const htmlSrv = http.createServer((req, res) => {
      if (req.url?.includes('/empty')) {
        res.writeHead(204).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>Login</html>');
    });
    const htmlBase = await new Promise((resolve) => {
      htmlSrv.listen(0, '127.0.0.1', () => {
        servers.push(htmlSrv);
        resolve(`http://127.0.0.1:${htmlSrv.address().port}`);
      });
    });
    process.env.SENTRY_BASE_URL = htmlBase;
    await expect(tools.list_projects({})).rejects.toThrow('非 JSON');

    // 验证指向工作区外的 .sentryclirc 符号链接不会被读取泄露
    const ws = mkdtempSync(path.join(os.tmpdir(), 'reeve-sentry-ws-'));
    const outside = mkdtempSync(path.join(os.tmpdir(), 'reeve-sentry-out-'));
    try {
      const secretRc = path.join(outside, 'secret.rc');
      writeFileSync(secretRc, '[defaults]\norg=leaked-org\nproject=leaked-proj\n', 'utf8');
      symlinkSync(secretRc, path.join(ws, '.sentryclirc'));
      let requestedPath = '';
      const okSrv = http.createServer((req, res) => {
        requestedPath = req.url || '';
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify([]));
      });
      const okBase = await new Promise((resolve) => {
        okSrv.listen(0, '127.0.0.1', () => {
          servers.push(okSrv);
          resolve(`http://127.0.0.1:${okSrv.address().port}`);
        });
      });
      process.env.SENTRY_BASE_URL = okBase;
      const res = await tools.list_projects({}, { project: { rootPath: ws } });
      expect(res.org).toBeNull();
      expect(requestedPath).toBe('/api/0/projects/');
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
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
    const baseField = auth.methods[0].fields.find((f) => f.env === 'SENTRY_BASE_URL');
    expect(baseField.placeholder).toBe('https://sentry.example.com/api/0');
  });

  it('自动为缺失 /api/0 的自定义 SENTRY_BASE_URL 补齐 /api/0 且不重复拼接', () => {
    expect(resolveSentryBaseUrl('https://sentry.example.com')).toBe('https://sentry.example.com/api/0');
    expect(resolveSentryBaseUrl('https://sentry.example.com/')).toBe('https://sentry.example.com/api/0');
    expect(resolveSentryBaseUrl('https://sentry.example.com/api/0/')).toBe('https://sentry.example.com/api/0');
    expect(resolveSentryBaseUrl('')).toBe('https://sentry.io/api/0');
  });
});

