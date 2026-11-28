import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { activate, assertReadOnlyHogQL, deactivate, slots, tools } from './index.mjs';

const servers = [];

function startMockPostHog() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      res.setHeader('Content-Type', 'application/json');
      if (req.headers.authorization !== 'Bearer phx_secret_posthog') {
        res.writeHead(401).end(JSON.stringify({ detail: 'Invalid token' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/projects/42/feature_flags/') {
        res.end(
          JSON.stringify({
            results: [{ id: 7, key: 'new-plugin-slots', name: 'Plugin Slots UI', active: true }],
          }),
        );
        return;
      }
      if (req.method === 'PATCH' && url.pathname === '/api/projects/42/feature_flags/7/') {
        const body = JSON.parse(rawBody);
        res.end(JSON.stringify({ id: 7, key: 'new-plugin-slots', active: body.active }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/projects/42/query/') {
        res.end(JSON.stringify({ columns: ['event', 'count'], results: [['$pageview', 1280]] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/projects/42/insights/') {
        res.end(JSON.stringify({ results: [{ id: 9, short_id: 'abc', name: 'Weekly Active Developers' }] }));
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
  delete process.env.POSTHOG_PERSONAL_API_KEY;
  delete process.env.POSTHOG_API_KEY;
  delete process.env.POSTHOG_PROJECT_ID;
  delete process.env.POSTHOG_HOST;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve PostHog 产品分析与特性开关连接器', () => {
  it('清单声明、图标与插槽和导出一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('posthog');
    expect(manifest.slots[0].order).toBe(46);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|foreignObject|on[a-z]+\s*=/i);
  });

  it('HogQL 只读门禁拦截写语句与多语句注入，并放行 SELECT/WITH', () => {
    expect(assertReadOnlyHogQL('SELECT event, count() FROM events GROUP BY event;')).toContain('SELECT');
    expect(assertReadOnlyHogQL('WITH cte AS (SELECT 1) SELECT * FROM cte')).toContain('WITH');
    expect(() => assertReadOnlyHogQL('DELETE FROM events WHERE 1=1')).toThrow('仅支持 SELECT 或 WITH');
    expect(() => assertReadOnlyHogQL('SELECT 1; DROP TABLE events')).toThrow('多条语句');
    expect(() => assertReadOnlyHogQL("SELECT 'escaped \\'; DROP TABLE events'")).not.toThrow();
    expect(() => assertReadOnlyHogQL("SELECT 'escaped\\\\'; DROP TABLE events")).toThrow('多条语句');
    expect(() => assertReadOnlyHogQL('SELECT 1 INTO OUTFILE "/tmp/x"')).toThrow('写');
    expect(() => assertReadOnlyHogQL(`SELECT '${'x'.repeat(9000)}'`)).toThrow('字符上限');
  });

  it('Feature Flags、HogQL 查询与 Insights 查询均正常', async () => {
    const host = await startMockPostHog();
    process.env.POSTHOG_PERSONAL_API_KEY = 'phx_secret_posthog';
    process.env.POSTHOG_PROJECT_ID = '42';
    process.env.POSTHOG_HOST = host;
    await activate({});

    const flags = await tools.list_feature_flags({});
    expect(flags.flags[0].key).toBe('new-plugin-slots');

    const toggled = await tools.toggle_feature_flag({ flagId: '7', active: false });
    expect(toggled.active).toBe(false);

    const hql = await tools.run_hogql({ query: 'SELECT event, count() FROM events GROUP BY event' });
    expect(hql.results[0][1]).toBe(1280);

    const insights = await tools.list_insights({});
    expect(insights.insights[0].name).toBe('Weekly Active Developers');
  });

  it('右侧栏插槽脱敏 API Key 并展示 Feature Flags 快照', async () => {
    const empty = await slots.panel.render({ state: {} });
    expect(empty.badgeText).toBe('待配置');

    const host = await startMockPostHog();
    process.env.POSTHOG_PERSONAL_API_KEY = 'phx_secret_posthog';
    process.env.POSTHOG_PROJECT_ID = '42';
    process.env.POSTHOG_HOST = host;

    const okProbe = await slots.panel.action('probe', {}, { state: {} });
    expect(okProbe.badgeText).toBe('已连通');
    expect(okProbe.state.lastProbe.flags[0].key).toBe('new-plugin-slots');
    expect(JSON.stringify(okProbe)).not.toContain('phx_secret_posthog');
  });
});
