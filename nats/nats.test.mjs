import { afterEach, describe, expect, it } from 'bun:test';
import { readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { activate, deactivate, setExecRunner, slots, tools } from './index.mjs';

const servers = [];

function startMockNatsMonitor() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    res.setHeader('Content-Type', 'application/json');

    if (url.pathname === '/varz') {
      res.end(
        JSON.stringify({
          server_id: 'NA123',
          server_name: 'nats-prod-1',
          version: '2.10.22',
          uptime: '3d2h',
          connections: 18,
          total_connections: 1024,
          subscriptions: 45,
          routes: 2,
          slow_consumers: 1,
          cpu: 4.5,
          mem: 64 * 1024 * 1024,
          in_msgs: 9000,
          out_msgs: 9200,
          jetstream: { config: { max_memory: 1073741824 } },
        }),
      );
      return;
    }
    if (url.pathname === '/healthz') {
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    if (url.pathname === '/connz') {
      res.end(
        JSON.stringify({
          num_connections: 2,
          total: 2,
          connections: [
            { cid: 11, name: 'order-worker', ip: '10.0.1.2', port: 51000, subscriptions: 4, pending_bytes: 8192, in_msgs: 50, out_msgs: 120 },
            { cid: 12, name: 'metrics-agent', ip: '10.0.1.3', port: 51001, subscriptions: 2, pending_bytes: 0, in_msgs: 20, out_msgs: 20 },
          ],
        }),
      );
      return;
    }
    if (url.pathname === '/subsz') {
      res.end(
        JSON.stringify({
          num_subscriptions: 2,
          num_cache: 10,
          cache_hit_rate: 0.98,
          subscriptions_list: [
            { subject: 'orders.created', qgroup: 'order-workers', cid: 11, msgs: 500 },
            { subject: 'audit.logs', cid: 12, msgs: 100 },
          ],
        }),
      );
      return;
    }
    if (url.pathname === '/jsz') {
      res.end(
        JSON.stringify({
          memory: 4096,
          storage: 1048576,
          accounts: 1,
          streams: 1,
          consumers: 2,
          messages: 500,
          bytes: 512000,
          api: { total: 100, errors: 1 },
          account_details: [
            {
              name: '$G',
              stream_detail: [
                {
                  name: 'ORDERS',
                  config: { name: 'ORDERS', subjects: ['orders.>'], storage: 'file', retention: 'limits' },
                  state: { messages: 500, bytes: 512000, first_seq: 1, last_seq: 500, consumer_count: 2 },
                  consumer_detail: [
                    {
                      name: 'billing-consumer',
                      config: { durable_name: 'billing-consumer', deliver_policy: 'all', ack_policy: 'explicit' },
                      num_pending: 48,
                      num_ack_pending: 12,
                      num_redelivered: 3,
                      num_waiting: 0,
                    },
                    {
                      name: 'audit-consumer',
                      config: { durable_name: 'audit-consumer', deliver_policy: 'all', ack_policy: 'explicit' },
                      num_pending: 0,
                      num_ack_pending: 0,
                      num_redelivered: 0,
                      num_waiting: 1,
                    },
                  ],
                },
              ],
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(404).end(JSON.stringify({ error: `not found: ${url.pathname}` }));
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
  delete process.env.NATS_MONITOR_URL;
  delete process.env.NATS_MONITOR_TOKEN;
  delete process.env.NATS_URL;
  delete process.env.NATS_CONTEXT;
  delete process.env.NATS_TOKEN;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve NATS 与 JetStream 诊断插件', () => {
  it('清单声明、图标与插槽 order 和工具导出一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('nats');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.engines.reeve).toBe('>=0.1.020');
    expect(manifest.slots[0]).toMatchObject({ id: 'panel', slot: 'right_panel', order: 69, icon: 'icon.svg' });
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    for (const tool of manifest.tools) {
      expect(tool.readOnly).toBe(true);
      expect(tool.inputSchema.additionalProperties).toBe(false);
    }

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|<foreignObject|<image|\son[a-z]+\s*=|javascript:/i);
  });

  it('HTTP Monitoring 模式完整支持 /varz /connz /subsz /jsz 与慢消费者/滞后诊断', async () => {
    process.env.NATS_MONITOR_URL = await startMockNatsMonitor();
    await activate({});

    const health = await tools.server_health();
    expect(health.version).toBe('2.10.22');
    expect(health.hasSlowConsumerAlert).toBe(true);
    expect(health.jetstreamEnabled).toBe(true);

    const conns = await tools.list_connections({ onlyHighPending: true });
    expect(conns.connections.length).toBe(1);
    expect(conns.connections[0].name).toBe('order-worker');

    const subs = await tools.list_subscriptions({ filter: 'orders' });
    expect(subs.matchedCount).toBe(1);
    expect(subs.queueGroupCount).toBe(1);

    const js = await tools.jetstream_overview({});
    expect(js.streams).toBe(1);
    expect(js.apiErrors).toBe(1);

    const streams = await tools.list_streams({});
    expect(streams.streams[0].name).toBe('ORDERS');

    const cons = await tools.inspect_consumers({ onlyLagging: true });
    expect(cons.total).toBe(1);
    expect(cons.consumers[0].name).toBe('billing-consumer');
    expect(cons.totalPending).toBe(48);
    expect(cons.totalRedelivered).toBe(3);
  });

  it('本地 nats CLI 模式正常解析并拦截标志注入参数', async () => {
    await activate({});
    setExecRunner(async (_bin, args) => {
      if (args.includes('account')) {
        return JSON.stringify({ memory: 1024, storage: 2048, streams: 2, consumers: 4, api: { total: 10, errors: 0 } });
      }
      if (args.includes('stream')) {
        return JSON.stringify([{ config: { name: 'EVENTS', subjects: ['evt.>'], storage: 'file' }, state: { messages: 99, bytes: 4096, consumer_count: 1 } }]);
      }
      if (args.includes('consumer')) {
        return JSON.stringify([{ name: 'worker-a', config: { durable_name: 'worker-a' }, num_pending: 7, num_ack_pending: 1, num_redelivered: 0 }]);
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    });

    const js = await tools.jetstream_overview({ mode: 'cli', context: 'prod' });
    expect(js.mode).toBe('cli');
    expect(js.streams).toBe(2);

    const st = await tools.list_streams({ mode: 'cli' });
    expect(st.streams[0].name).toBe('EVENTS');

    const cs = await tools.inspect_consumers({ mode: 'cli', stream: 'EVENTS' });
    expect(cs.totalPending).toBe(7);

    await expect(tools.inspect_consumers({ mode: 'cli', stream: '--help' })).rejects.toThrow(/格式非法/);
  });

  it('拦截 SSRF 地址、HTTP 200 非 JSON 响应并兼容 204，且侧栏面板零阻塞', async () => {
    for (const badUrl of [
      'https://169.254.169.254',
      'https://100.100.100.200',
      'https://metadata.google.internal',
      'https://metadata.goog',
      'https://0.0.0.0',
      'https://[::]',
      'https://[fe80::1]',
      'https://[::ffff:169.254.169.254]',
    ]) {
      process.env.NATS_MONITOR_URL = badUrl;
      await expect(tools.server_health()).rejects.toThrow(/元数据地址|保留地址/);
    }

    let mode = 'html';
    const srv = http.createServer((_req, res) => {
      if (mode === '204') {
        res.writeHead(204).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end('not-json-body');
    });
    const baseUrl = await new Promise((resolve) => {
      srv.listen(0, '127.0.0.1', () => {
        servers.push(srv);
        resolve(`http://127.0.0.1:${srv.address().port}`);
      });
    });
    process.env.NATS_MONITOR_URL = baseUrl;
    await expect(tools.server_health()).rejects.toThrow(/非 JSON/);

    mode = '204';
    const emptyHealth = await tools.server_health();
    expect(emptyHealth.connections).toBe(0);

    process.env.NATS_MONITOR_URL = await startMockNatsMonitor();
    process.env.NATS_MONITOR_TOKEN = 'nats_secret_tok_999';
    const initial = await slots.panel.render({ state: {} });
    expect(initial.badgeText).toBe('HTTP 就绪');

    const probed = await slots.panel.action('probe', {}, { state: {} });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.slowConsumers).toBe(1);
    expect(JSON.stringify(probed)).not.toContain('nats_secret_tok_999');
  });
});
