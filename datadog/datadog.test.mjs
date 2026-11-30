import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { activate, deactivate, slots, tools } from './index.mjs';

const servers = [];

function startMockDatadog() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.headers['dd-api-key'] !== 'dd_api_secret') {
        res.writeHead(403).end(JSON.stringify({ errors: ['Forbidden'] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/validate') {
        res.end(JSON.stringify({ valid: true }));
        return;
      }
      if (req.headers['dd-application-key'] !== 'dd_app_secret') {
        res.writeHead(403).end(JSON.stringify({ errors: ['Missing app key'] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/monitor') {
        res.end(
          JSON.stringify([
            { id: 1, name: 'High 5xx Rate', type: 'metric alert', overall_state: 'Alert', query: 'sum:http.5xx' },
            { id: 2, name: 'DB CPU', type: 'metric alert', overall_state: 'OK', query: 'avg:db.cpu' },
          ]),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v2/logs/events/search') {
        res.end(
          JSON.stringify({
            data: [{ id: 'log_1', attributes: { service: 'api', status: 'error', message: 'panic: nil pointer' } }],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/query') {
        res.end(JSON.stringify({ status: 'ok', series: [{ metric: 'system.cpu.user', pointlist: [[1700000000000, 42.5]] }] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/v2/incidents') {
        res.end(JSON.stringify({ data: [{ id: 'inc_1', attributes: { title: 'Checkout latency spike', state: 'active' } }] }));
        return;
      }
      res.writeHead(404).end(JSON.stringify({ errors: ['not found'] }));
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
  delete process.env.DATADOG_API_KEY;
  delete process.env.DD_API_KEY;
  delete process.env.DATADOG_APP_KEY;
  delete process.env.DD_APP_KEY;
  delete process.env.DATADOG_SITE;
  delete process.env.DATADOG_API_BASE_URL;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve Datadog 可观测与日志连接器', () => {
  it('清单声明、图标与插槽和导出一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('datadog');
    expect(manifest.slots[0].order).toBe(43);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|foreignObject|on[a-z]+\s*=/i);
  });

  it('校验密钥、Monitors、Logs v2、Metrics 与 Incidents 只读排查均正常', async () => {
    const baseUrl = await startMockDatadog();
    process.env.DATADOG_API_KEY = 'dd_api_secret';
    process.env.DATADOG_APP_KEY = 'dd_app_secret';
    process.env.DATADOG_API_BASE_URL = baseUrl;
    await activate({});

    const val = await tools.validate_auth();
    expect(val.valid).toBe(true);

    const mons = await tools.list_monitors({});
    expect(mons.monitors[0].overallState).toBe('Alert');

    const logs = await tools.search_logs({ query: 'service:api status:error' });
    expect(logs.logs[0].message).toContain('nil pointer');

    const metrics = await tools.query_metrics({ query: 'avg:system.cpu.user{*}' });
    expect(metrics.series[0].latestPoint[1]).toBe(42.5);

    const incs = await tools.list_incidents({});
    expect(incs.incidents[0].title).toBe('Checkout latency spike');
  });

  it('右侧栏插槽脱敏双 Key 并统计异常 Monitor', async () => {
    const empty = await slots.panel.render({ state: {} });
    expect(empty.badgeText).toBe('待配置');

    const baseUrl = await startMockDatadog();
    process.env.DATADOG_API_KEY = 'dd_api_secret';
    process.env.DATADOG_APP_KEY = 'dd_app_secret';
    process.env.DATADOG_API_BASE_URL = baseUrl;

    const okProbe = await slots.panel.action('probe', {}, { state: {} });
    expect(okProbe.badgeText).toBe('1 条告警');
    expect(okProbe.state.lastProbe.alertCount).toBe(1);
    const serialized = JSON.stringify(okProbe);
    expect(serialized).not.toContain('dd_api_secret');
    expect(serialized).not.toContain('dd_app_secret');
  });

  it('拦截 SSRF 元数据/保留地址与 200 非 JSON 响应，并兼容 204 空响应', async () => {
    process.env.DATADOG_API_KEY = 'dd_api_secret';
    process.env.DATADOG_APP_KEY = 'dd_app_secret';
    for (const badUrl of [
      'https://169.254.170.2',
      'https://100.100.100.200',
      'https://0.0.0.0',
      'https://[fe80::1]',
      'https://[::ffff:169.254.169.254]',
    ]) {
      process.env.DATADOG_API_BASE_URL = badUrl;
      await expect(tools.validate_auth()).rejects.toThrow('元数据地址');
    }

    let mode = 'html';
    const srv = http.createServer((_req, res) => {
      if (mode === '204') {
        res.writeHead(204).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>SSO Login</html>');
    });
    const baseUrl = await new Promise((resolve) => {
      srv.listen(0, '127.0.0.1', () => {
        servers.push(srv);
        resolve(`http://127.0.0.1:${srv.address().port}`);
      });
    });
    process.env.DATADOG_API_BASE_URL = baseUrl;
    await expect(tools.validate_auth()).rejects.toThrow('非 JSON');

    mode = '204';
    const empty = await tools.validate_auth();
    expect(empty.valid).toBe(false);
  });
});
