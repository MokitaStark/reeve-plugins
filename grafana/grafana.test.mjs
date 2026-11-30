import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { activate, deactivate, slots, tools } from './index.mjs';

const servers = [];

function startMockGrafana() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.headers.authorization !== 'Bearer glsa_secret_grafana') {
        res.writeHead(401).end(JSON.stringify({ message: 'Unauthorized' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/health') {
        res.end(JSON.stringify({ database: 'ok', version: '11.2.0' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/search') {
        res.end(JSON.stringify([{ uid: 'dash_1', title: 'API Latency Overview', url: '/d/dash_1' }]));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/datasources') {
        res.end(
          JSON.stringify([
            { id: 1, uid: 'prom_1', name: 'Prometheus', type: 'prometheus', isDefault: true },
            { id: 2, uid: 'loki_1', name: 'Loki', type: 'loki', isDefault: false },
          ]),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/alertmanager/grafana/api/v2/alerts') {
        res.end(
          JSON.stringify([
            {
              labels: { alertname: 'HighErrorRate', severity: 'critical' },
              status: { state: 'active' },
              annotations: { summary: '5xx > 2%' },
            },
          ]),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/datasources/proxy/uid/prom_1/api/v1/query') {
        res.end(JSON.stringify({ status: 'success', data: { resultType: 'vector', result: [{ metric: { job: 'api' }, value: [1700000000, '0.99'] }] } }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/datasources/proxy/uid/loki_1/loki/api/v1/query_range') {
        res.end(JSON.stringify({ status: 'success', data: { result: [{ stream: { app: 'api' }, values: [['1700000000', 'ERROR timeout']] }] } }));
        return;
      }
      res.writeHead(404).end(JSON.stringify({ message: `not found: ${url.pathname}` }));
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
  delete process.env.GRAFANA_URL;
  delete process.env.GRAFANA_TOKEN;
  delete process.env.GRAFANA_API_KEY;
  delete process.env.PROMETHEUS_URL;
  delete process.env.LOKI_URL;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve Grafana 与 Prometheus 连接器', () => {
  it('清单声明、图标与插槽和导出一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('grafana');
    expect(manifest.slots[0].order).toBe(44);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|foreignObject|on[a-z]+\s*=/i);
  });

  it('看板/数据源/告警查询及自动匹配 PromQL 与 Loki 代理查询正常', async () => {
    const baseUrl = await startMockGrafana();
    process.env.GRAFANA_URL = baseUrl;
    process.env.GRAFANA_TOKEN = 'glsa_secret_grafana';
    await activate({});

    const dashes = await tools.list_dashboards({});
    expect(dashes.dashboards[0].title).toBe('API Latency Overview');

    const dss = await tools.list_datasources();
    expect(dss.count).toBe(2);

    const alerts = await tools.list_alerts({});
    expect(alerts.alerts[0].name).toBe('HighErrorRate');

    const prom = await tools.query_promql({ query: 'up' });
    expect(prom.result[0].value[1]).toBe('0.99');

    const loki = await tools.query_loki({ query: '{app="api"}' });
    expect(loki.lines[0].line).toContain('ERROR timeout');
  });

  it('右侧栏插槽脱敏 Token 并展示活跃告警统计', async () => {
    const empty = await slots.panel.render({ state: {} });
    expect(empty.badgeText).toBe('待配置');

    const baseUrl = await startMockGrafana();
    process.env.GRAFANA_URL = baseUrl;
    process.env.GRAFANA_TOKEN = 'glsa_secret_grafana';

    const okProbe = await slots.panel.action('probe', {}, { state: {} });
    expect(okProbe.badgeText).toBe('1 条告警');
    expect(okProbe.state.lastProbe.alerts[0].name).toBe('HighErrorRate');
    expect(JSON.stringify(okProbe)).not.toContain('glsa_secret_grafana');
  });

  it('拦截 SSRF 元数据/保留地址与 200 非 JSON 响应，并兼容 204 空响应', async () => {
    process.env.GRAFANA_TOKEN = 'glsa_secret_grafana';
    for (const badUrl of [
      'https://169.254.170.2',
      'https://100.100.100.200',
      'https://0.0.0.0',
      'https://[fe80::1]',
      'https://[::ffff:169.254.169.254]',
    ]) {
      process.env.GRAFANA_URL = badUrl;
      await expect(tools.list_dashboards({})).rejects.toThrow('元数据地址');
    }

    let mode = 'html';
    const srv = http.createServer((_req, res) => {
      if (mode === '204') {
        res.writeHead(204).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>Grafana Login</html>');
    });
    const baseUrl = await new Promise((resolve) => {
      srv.listen(0, '127.0.0.1', () => {
        servers.push(srv);
        resolve(`http://127.0.0.1:${srv.address().port}`);
      });
    });
    process.env.GRAFANA_URL = baseUrl;
    await expect(tools.list_dashboards({})).rejects.toThrow('非 JSON');

    mode = '204';
    const empty = await tools.list_dashboards({});
    expect(empty.dashboards).toEqual([]);
  });
});
