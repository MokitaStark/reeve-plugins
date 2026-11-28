import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { activate, deactivate, slots, tools } from './index.mjs';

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
      if (req.method === 'GET' && url.pathname === '/organizations/acme/projects/') {
        res.end(JSON.stringify([{ id: '1', slug: 'web', name: 'Web App', platform: 'javascript' }]));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/projects/acme/web/issues/') {
        res.end(
          JSON.stringify([
            { id: '9001', shortId: 'WEB-1', title: 'TypeError: undefined', level: 'error', status: 'unresolved', count: '12', userCount: 4 },
          ]),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/issues/9001/') {
        res.end(JSON.stringify({ id: '9001', shortId: 'WEB-1', title: 'TypeError: undefined', status: 'unresolved', level: 'error' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/issues/9001/events/latest/') {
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
      if (req.method === 'GET' && url.pathname === '/organizations/acme/releases/') {
        res.end(JSON.stringify([{ version: '1.2.0', newGroups: 1 }]));
        return;
      }
      if (req.method === 'PUT' && url.pathname === '/issues/9001/') {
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
});
