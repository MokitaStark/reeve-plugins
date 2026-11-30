import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { activate, deactivate, slots, tools } from './index.mjs';

const servers = [];

function startMockPagerDuty() {
  let status = 'triggered';
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      res.setHeader('Content-Type', 'application/json');
      if (req.headers.authorization !== 'Token token=pd_secret_tok') {
        res.writeHead(401).end(JSON.stringify({ error: { message: 'Unauthorized' } }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/incidents') {
        res.end(
          JSON.stringify({
            incidents: [{ id: 'P100', incident_number: 100, title: 'DB Connection Exhausted', status, service: { summary: 'Orders' } }],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/incidents/P100') {
        res.end(JSON.stringify({ incident: { id: 'P100', incident_number: 100, title: 'DB Connection Exhausted', status } }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/incidents/P100/notes') {
        res.end(JSON.stringify({ notes: [{ id: 'n_1', content: 'Checking pool size' }] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/oncalls') {
        res.end(JSON.stringify({ oncalls: [{ user: { summary: 'OnCall Alice' }, escalation_level: 1 }] }));
        return;
      }
      if (req.method === 'PUT' && url.pathname === '/incidents/P100') {
        if (!req.headers.from) {
          res.writeHead(400).end(JSON.stringify({ error: { message: 'From header required' } }));
          return;
        }
        const body = JSON.parse(rawBody);
        status = body.incident.status;
        res.end(JSON.stringify({ incident: { id: 'P100', status } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/incidents/P100/notes') {
        res.end(JSON.stringify({ note: { id: 'n_2' } }));
        return;
      }
      res.writeHead(404).end(JSON.stringify({ error: { message: 'not found' } }));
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
  delete process.env.PAGERDUTY_API_KEY;
  delete process.env.PAGERDUTY_TOKEN;
  delete process.env.PAGERDUTY_FROM_EMAIL;
  delete process.env.PAGERDUTY_API_BASE_URL;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve PagerDuty 事故响应连接器', () => {
  it('清单声明、图标与插槽和导出一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('pagerduty');
    expect(manifest.slots[0].order).toBe(45);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|foreignObject|on[a-z]+\s*=/i);
  });

  it('告警单检索、详情、值班表、状态流转与笔记写入正常', async () => {
    const baseUrl = await startMockPagerDuty();
    process.env.PAGERDUTY_API_KEY = 'pd_secret_tok';
    process.env.PAGERDUTY_FROM_EMAIL = 'sre@example.com';
    process.env.PAGERDUTY_API_BASE_URL = baseUrl;
    await activate({});

    const incs = await tools.list_incidents({});
    expect(incs.incidents[0].id).toBe('P100');

    const detail = await tools.get_incident({ incidentId: 'P100' });
    expect(detail.notes[0].content).toBe('Checking pool size');

    const oncalls = await tools.list_oncalls({});
    expect(oncalls.oncalls[0].user).toBe('OnCall Alice');

    const updated = await tools.update_incident_status({ incidentId: 'P100', status: 'acknowledged' });
    expect(updated.status).toBe('acknowledged');

    const noted = await tools.add_incident_note({ incidentId: 'P100', content: 'Increased max_connections' });
    expect(noted.noteId).toBe('n_2');
  });

  it('右侧栏插槽脱敏 Token 并统计活跃告警', async () => {
    const empty = await slots.panel.render({ state: {} });
    expect(empty.badgeText).toBe('待配置');

    const baseUrl = await startMockPagerDuty();
    process.env.PAGERDUTY_API_KEY = 'pd_secret_tok';
    process.env.PAGERDUTY_API_BASE_URL = baseUrl;

    const okProbe = await slots.panel.action('probe', {}, { state: {} });
    expect(okProbe.badgeText).toBe('1 起告警');
    expect(JSON.stringify(okProbe)).not.toContain('pd_secret_tok');
  });

  it('拦截 SSRF 元数据/保留地址与 200 非 JSON 响应，并兼容 204 空响应', async () => {
    process.env.PAGERDUTY_API_KEY = 'pd_secret_tok';
    for (const badUrl of [
      'https://169.254.170.2',
      'https://100.100.100.200',
      'https://0.0.0.0',
      'https://[fe80::1]',
      'https://[::ffff:169.254.169.254]',
    ]) {
      process.env.PAGERDUTY_API_BASE_URL = badUrl;
      await expect(tools.list_incidents({})).rejects.toThrow('元数据地址');
    }

    let mode = 'html';
    const srv = http.createServer((_req, res) => {
      if (mode === '204') {
        res.writeHead(204).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>WAF</html>');
    });
    const baseUrl = await new Promise((resolve) => {
      srv.listen(0, '127.0.0.1', () => {
        servers.push(srv);
        resolve(`http://127.0.0.1:${srv.address().port}`);
      });
    });
    process.env.PAGERDUTY_API_BASE_URL = baseUrl;
    await expect(tools.list_incidents({})).rejects.toThrow('非 JSON');

    mode = '204';
    const empty = await tools.list_incidents({});
    expect(empty.incidents).toEqual([]);
  });
});
