import { afterEach, describe, expect, it } from 'bun:test';
import { readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { activate, deactivate, slots, tools } from './index.mjs';

const servers = [];

function startMockRabbitMQ() {
  const purged = [];
  const expectedAuth = `Basic ${Buffer.from('admin:rmq_super_secret_99', 'utf8').toString('base64')}`;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.headers.authorization !== expectedAuth) {
        res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'not_authorised', reason: 'Login failed' }));
        return;
      }
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'GET' && url.pathname === '/api/overview') {
        res.end(
          JSON.stringify({
            cluster_name: 'rabbit@prod',
            rabbitmq_version: '3.13.2',
            erlang_version: '26.2',
            object_totals: { queues: 2, exchanges: 5, connections: 2, channels: 4, consumers: 1 },
            queue_totals: { messages: 42, messages_ready: 40, messages_unacknowledged: 2 },
            message_stats: { publish_details: { rate: 12.5 }, deliver_get_details: { rate: 10.2 }, ack_details: { rate: 10.0 } },
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/nodes') {
        res.end(
          JSON.stringify([
            { name: 'rabbit@node1', running: true, type: 'disc', mem_used: 1000, mem_limit: 4000, mem_alarm: false, disk_free: 5000, disk_free_alarm: false },
          ]),
        );
        return;
      }
      if (req.method === 'GET' && (url.pathname === '/api/queues' || url.pathname === '/api/queues/%2F')) {
        res.end(
          JSON.stringify([
            {
              name: 'orders.dlq',
              vhost: '/',
              state: 'running',
              type: 'quorum',
              durable: true,
              messages: 12,
              messages_ready: 12,
              messages_unacknowledged: 0,
              consumers: 0,
              arguments: {},
            },
            {
              name: 'orders.process',
              vhost: '/',
              state: 'running',
              type: 'quorum',
              durable: true,
              messages: 30,
              messages_ready: 28,
              messages_unacknowledged: 2,
              consumers: 1,
              arguments: { 'x-dead-letter-exchange': 'orders.dlx', 'x-dead-letter-routing-key': 'orders.dlq' },
            },
          ]),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/exchanges/%2F') {
        res.end(
          JSON.stringify([
            { name: '', type: 'direct', durable: true },
            { name: 'amq.direct', type: 'direct', durable: true },
            { name: 'orders.exchange', type: 'topic', durable: true },
          ]),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/bindings/%2F') {
        res.end(
          JSON.stringify([
            { source: 'orders.exchange', destination: 'orders.process', destination_type: 'queue', routing_key: 'order.created' },
          ]),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/connections') {
        res.end(
          JSON.stringify([
            { name: '10.0.0.5:41234 -> 10.0.0.1:5672', vhost: '/', user: 'worker', state: 'running', channels: 2, peer_host: '10.0.0.5' },
            { name: '10.0.0.6:51234 -> 10.0.0.1:5672', vhost: '/', user: 'publisher', state: 'blocked', channels: 1, peer_host: '10.0.0.6' },
          ]),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/queues/%2F/orders.dlq/get') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        expect(body.ackmode).toBe('ack_requeue_true');
        res.end(
          JSON.stringify([
            {
              exchange: 'orders.dlx',
              routing_key: 'orders.dlq',
              redelivered: true,
              message_count: 11,
              payload_encoding: 'string',
              payload_bytes: 64,
              payload: '{"order":"101","password":"rmq_super_secret_99","token":"Bearer secret_abc_123"}',
              properties: { content_type: 'application/json' },
            },
          ]),
        );
        return;
      }
      if (req.method === 'DELETE' && url.pathname === '/api/queues/%2F/orders.dlq/contents') {
        purged.push(url.pathname);
        res.writeHead(204).end();
        return;
      }
      res.writeHead(404).end(JSON.stringify({ error: 'not_found', reason: url.pathname }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      servers.push(server);
      resolve({ url: `http://127.0.0.1:${server.address().port}`, purged });
    });
  });
}

afterEach(async () => {
  await deactivate();
  delete process.env.RABBITMQ_URL;
  delete process.env.RABBITMQ_USERNAME;
  delete process.env.RABBITMQ_PASSWORD;
  delete process.env.RABBITMQ_TOKEN;
  delete process.env.RABBITMQ_VHOST;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve RabbitMQ 队列诊断插件', () => {
  it('清单声明、readOnly 区分、图标与插槽 order 一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('rabbitmq');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.engines.reeve).toBe('>=0.1.020');
    expect(manifest.slots[0]).toMatchObject({ id: 'panel', slot: 'right_panel', order: 68, icon: 'icon.svg' });
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    const purgeDecl = manifest.tools.find((t) => t.name === 'purge_queue');
    expect(purgeDecl.readOnly).toBe(false);
    for (const tool of manifest.tools) {
      expect(tool.inputSchema.additionalProperties).toBe(false);
      if (tool.name !== 'purge_queue') expect(tool.readOnly).toBe(true);
    }

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|<foreignObject|<image|\son[a-z]+\s*=|javascript:/i);
  });

  it('完整支持节点概览、积压/死信队列、路由、阻塞连接、只读 Peek 脱敏及二次确认 Purge', async () => {
    const mock = await startMockRabbitMQ();
    process.env.RABBITMQ_URL = mock.url;
    process.env.RABBITMQ_USERNAME = 'admin';
    process.env.RABBITMQ_PASSWORD = 'rmq_super_secret_99';
    await activate({});

    const ov = await tools.cluster_overview();
    expect(ov.rabbitmqVersion).toBe('3.13.2');
    expect(ov.alarmCount).toBe(0);

    const qs = await tools.list_queues({ vhost: '/' });
    expect(qs.total).toBe(2);
    expect(qs.queues[0].name).toBe('orders.process');
    expect(qs.queues[1].isDeadLetter).toBe(true);
    expect(qs.queues[1].noConsumerWithBacklog).toBe(true);

    const topo = await tools.list_exchanges_bindings({ vhost: '/' });
    expect(topo.exchangeCount).toBe(1);
    expect(topo.bindings[0].routingKey).toBe('order.created');

    const conns = await tools.list_connections({ onlyAbnormal: true });
    expect(conns.total).toBe(1);
    expect(conns.blockedCount).toBe(1);

    const peeked = await tools.peek_messages({ queue: 'orders.dlq', vhost: '/', count: 3 });
    expect(peeked.ackmode).toBe('ack_requeue_true');
    expect(peeked.messages[0].payload).not.toContain('rmq_super_secret_99');
    expect(peeked.messages[0].payload).not.toContain('secret_abc_123');

    await expect(tools.purge_queue({ queue: 'orders.dlq', confirmQueueName: 'wrong-name' })).rejects.toThrow(/安全拦截/);
    const purged = await tools.purge_queue({ queue: 'orders.dlq', confirmQueueName: 'orders.dlq', vhost: '/' });
    expect(purged.purged).toBe(true);
    expect(mock.purged.length).toBe(1);
  });

  it('拦截 SSRF 地址、URL 内嵌凭据、HTTP 200 非 JSON 响应，且侧栏渲染脱敏零阻塞', async () => {
    process.env.RABBITMQ_USERNAME = 'admin';
    process.env.RABBITMQ_PASSWORD = 'rmq_super_secret_99';

    process.env.RABBITMQ_URL = 'https://admin:pass@mq.example.com';
    await expect(tools.cluster_overview()).rejects.toThrow(/URL 凭据/);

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
      process.env.RABBITMQ_URL = badUrl;
      await expect(tools.cluster_overview()).rejects.toThrow(/元数据地址|保留地址/);
    }

    let mode = 'html';
    const srv = http.createServer((_req, res) => {
      if (mode === '204') {
        res.writeHead(204).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>RabbitMQ UI</html>');
    });
    const baseUrl = await new Promise((resolve) => {
      srv.listen(0, '127.0.0.1', () => {
        servers.push(srv);
        resolve(`http://127.0.0.1:${srv.address().port}`);
      });
    });
    process.env.RABBITMQ_URL = baseUrl;
    await expect(tools.list_queues({})).rejects.toThrow(/非 JSON/);

    mode = '204';
    const res204 = await tools.list_queues({});
    expect(res204.queues).toEqual([]);

    const mock = await startMockRabbitMQ();
    process.env.RABBITMQ_URL = mock.url;
    const probed = await slots.panel.action('probe', { vhost: '/' }, { state: {} });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.badgeText).toBe('积压 42');
    expect(JSON.stringify(probed)).not.toContain('rmq_super_secret_99');
  });
});
