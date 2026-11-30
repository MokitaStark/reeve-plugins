import { afterEach, describe, expect, it } from 'bun:test';
import { readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { activate, deactivate, setExecRunner, slots, tools } from './index.mjs';

const servers = [];

function startMockKafkaRest(options = {}) {
  let deletedInstances = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (options.requireToken && req.headers.authorization !== `Bearer ${options.requireToken}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: 'Unauthorized' }));
        return;
      }
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'GET' && url.pathname === '/v3/clusters') {
        res.end(JSON.stringify({ data: [{ cluster_id: 'lkc-prod-01' }] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v3/clusters/lkc-prod-01/brokers') {
        res.end(JSON.stringify({ data: [{ broker_id: 1, host: 'b1.internal', port: 9092 }, { broker_id: 2, host: 'b2.internal', port: 9092 }] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v3/clusters/lkc-prod-01/topics') {
        res.end(
          JSON.stringify({
            data: [
              { topic_name: 'orders.created', partitions_count: 3, replication_factor: 2, is_internal: false },
              { topic_name: '__consumer_offsets', partitions_count: 50, replication_factor: 3, is_internal: true },
            ],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v3/clusters/lkc-prod-01/topics/orders.created/partitions') {
        res.end(
          JSON.stringify({
            data: [
              { partition_id: 0, leader: { broker_id: 1 }, replicas: [{ broker_id: 1 }, { broker_id: 2 }], isr: [{ broker_id: 1 }, { broker_id: 2 }] },
              { partition_id: 1, leader: { broker_id: 2 }, replicas: [{ broker_id: 2 }, { broker_id: 1 }], isr: [{ broker_id: 2 }] },
            ],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v3/clusters/lkc-prod-01/consumer-groups') {
        res.end(JSON.stringify({ data: [{ consumer_group_id: 'billing-worker', state: 'STABLE', coordinator: { broker_id: 1 } }] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v3/clusters/lkc-prod-01/consumer-groups/billing-worker/lags') {
        res.end(
          JSON.stringify({
            data: [
              { topic_name: 'orders.created', partition_id: 0, current_offset: 100, log_end_offset: 105, lag: 5, consumer_id: 'c-1' },
              { topic_name: 'orders.created', partition_id: 1, current_offset: 200, log_end_offset: 350, lag: 150, consumer_id: 'c-2' },
            ],
          }),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname.startsWith('/consumers/') && !url.pathname.includes('/instances/')) {
        res.end(JSON.stringify({ instance_id: 'inst-mock-1', base_uri: 'http://127.0.0.1' }));
        return;
      }
      if (req.method === 'POST' && url.pathname.endsWith('/subscription')) {
        res.writeHead(204).end();
        return;
      }
      if (req.method === 'GET' && url.pathname.endsWith('/records')) {
        res.end(
          JSON.stringify([
            {
              topic: 'orders.created',
              partition: 1,
              offset: 349,
              key: 'order-99',
              value: { orderId: '99', password: 'super_secret_password_123', token: 'Bearer tok_live_abc123' },
            },
          ]),
        );
        return;
      }
      if (req.method === 'DELETE' && url.pathname.includes('/instances/')) {
        deletedInstances.push(url.pathname);
        res.writeHead(204).end();
        return;
      }
      res.writeHead(404).end(JSON.stringify({ message: `not found: ${url.pathname}` }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      servers.push(server);
      resolve({ url: `http://127.0.0.1:${server.address().port}`, deletedInstances });
    });
  });
}

afterEach(async () => {
  await deactivate();
  delete process.env.KAFKA_REST_URL;
  delete process.env.KAFKA_REST_TOKEN;
  delete process.env.KAFKA_REST_USERNAME;
  delete process.env.KAFKA_REST_PASSWORD;
  delete process.env.KAFKA_BROKERS;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve Kafka 消息队列诊断插件', () => {
  it('清单声明、图标、插槽 order 与工具导出一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('kafka');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.engines.reeve).toBe('>=0.1.020');
    expect(manifest.slots[0]).toMatchObject({ id: 'panel', slot: 'right_panel', order: 67, icon: 'icon.svg' });
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    for (const tool of manifest.tools) {
      expect(tool.inputSchema.additionalProperties).toBe(false);
    }

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|<foreignObject|<image|\son[a-z]+\s*=|javascript:/i);
  });

  it('REST Proxy 模式完整支持集群、主题副本健康、消费滞后与临时只读采样清理', async () => {
    const mock = await startMockKafkaRest({ requireToken: 'kfk_secret_token_999' });
    process.env.KAFKA_REST_URL = mock.url;
    process.env.KAFKA_REST_TOKEN = 'kfk_secret_token_999';
    await activate({});

    const overview = await tools.cluster_overview({});
    expect(overview.mode).toBe('rest');
    expect(overview.brokerCount).toBe(2);
    expect(overview.topicCount).toBe(1);

    const topics = await tools.list_topics({});
    expect(topics.total).toBe(1);
    expect(topics.topics[0].name).toBe('orders.created');

    const desc = await tools.describe_topic({ topic: 'orders.created' });
    expect(desc.partitionCount).toBe(2);
    expect(desc.underReplicatedPartitions).toBe(1);
    expect(desc.healthy).toBe(false);

    const groups = await tools.list_consumer_groups({});
    expect(groups.groups[0].groupId).toBe('billing-worker');

    const lag = await tools.inspect_consumer_lag({ groupId: 'billing-worker' });
    expect(lag.totalLag).toBe(155);
    expect(lag.maxLagPartition.partition).toBe(1);

    const sample = await tools.sample_messages({ topic: 'orders.created', count: 3 });
    expect(sample.sampledCount).toBe(1);
    expect(sample.messages[0].value).not.toContain('super_secret_password_123');
    expect(sample.messages[0].value).not.toContain('tok_live_abc123');
    expect(mock.deletedInstances.length).toBe(1);
  });

  it('CLI 模式支持 kcat 与 kafka-consumer-groups 解析并拒绝参数注入', async () => {
    process.env.KAFKA_BROKERS = '127.0.0.1:9092';
    await activate({});
    setExecRunner(async (bin, args) => {
      if (bin === 'kcat' && args.includes('-L')) {
        return JSON.stringify({
          brokers: [{ id: 0, name: '127.0.0.1:9092' }],
          topics: [
            {
              topic: 'events.audit',
              partitions: [{ partition: 0, leader: 0, replicas: [{ id: 0 }], isrs: [{ id: 0 }] }],
            },
          ],
        });
      }
      if (bin === 'kcat' && args.includes('-C')) {
        return `${JSON.stringify({ topic: 'events.audit', partition: 0, offset: 42, key: 'k1', payload: '{"api_key":"secret_key_val"}' })}\n`;
      }
      if (bin === 'kafka-consumer-groups' && args.includes('--list')) {
        return 'audit-sink\nanalytics-group\n';
      }
      if (bin === 'kafka-consumer-groups' && args.includes('--describe')) {
        return [
          'GROUP TOPIC PARTITION CURRENT-OFFSET LOG-END-OFFSET LAG CONSUMER-ID HOST CLIENT-ID',
          'audit-sink events.audit 0 40 45 5 c-01 /10.0.0.1 client-1',
        ].join('\n');
      }
      throw new Error(`unexpected ${bin} ${args.join(' ')}`);
    });

    const ov = await tools.cluster_overview({ mode: 'cli' });
    expect(ov.brokerCount).toBe(1);

    const lag = await tools.inspect_consumer_lag({ groupId: 'audit-sink', mode: 'cli' });
    expect(lag.totalLag).toBe(5);

    const sampled = await tools.sample_messages({ topic: 'events.audit', mode: 'cli', count: 1 });
    expect(sampled.messages[0].value).not.toContain('secret_key_val');

    await expect(tools.describe_topic({ topic: '--delete' })).rejects.toThrow(/格式非法/);
    await expect(tools.inspect_consumer_lag({ groupId: '-bad' })).rejects.toThrow(/格式非法/);
  });

  it('拦截 SSRF 元数据地址、HTTP 200 非 JSON 响应并兼容 204 空体，且侧栏渲染零阻塞', async () => {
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
      process.env.KAFKA_REST_URL = badUrl;
      await expect(tools.cluster_overview({})).rejects.toThrow(/元数据地址|保留地址/);
    }

    let mode = 'html';
    const srv = http.createServer((_req, res) => {
      if (mode === '204') {
        res.writeHead(204).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>bad gateway</html>');
    });
    const baseUrl = await new Promise((resolve) => {
      srv.listen(0, '127.0.0.1', () => {
        servers.push(srv);
        resolve(`http://127.0.0.1:${srv.address().port}`);
      });
    });
    process.env.KAFKA_REST_URL = baseUrl;
    await expect(tools.list_topics({})).rejects.toThrow(/非 JSON/);

    mode = '204';
    const res204 = await tools.list_topics({});
    expect(res204.topics).toEqual([]);

    delete process.env.KAFKA_REST_URL;
    const initial = await slots.panel.render({ state: {} });
    expect(initial.badgeText).toBe('待配置');

    const mock = await startMockKafkaRest({ requireToken: 'kfk_panel_secret' });
    process.env.KAFKA_REST_URL = mock.url;
    process.env.KAFKA_REST_TOKEN = 'kfk_panel_secret';
    const probed = await slots.panel.action('probe', {}, { state: {} });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.badgeText).toBe('2 Broker');
    expect(JSON.stringify(probed)).not.toContain('kfk_panel_secret');
  });
});
