import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  activate,
  assertSafeIndexPattern,
  assertSafeReadonlyDsl,
  deactivate,
  slots,
  tools,
} from './index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const servers = [];

function startServer(handler) {
  const srv = http.createServer(handler);
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      servers.push(srv);
      resolve(`http://127.0.0.1:${srv.address().port}`);
    });
  });
}

afterEach(async () => {
  await deactivate();
  delete process.env.ELASTICSEARCH_URL;
  delete process.env.OPENSEARCH_URL;
  delete process.env.ELASTICSEARCH_API_KEY;
  delete process.env.ELASTICSEARCH_BEARER_TOKEN;
  delete process.env.ELASTICSEARCH_USERNAME;
  delete process.env.ELASTICSEARCH_PASSWORD;
  while (servers.length > 0) {
    const s = servers.pop();
    await new Promise((resolve) => s.close(resolve));
  }
});

describe('Reeve Elasticsearch / OpenSearch 插件', () => {
  it('清单、图标与导出接口完整对齐', () => {
    const manifest = JSON.parse(readFileSync(path.join(__dirname, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('elasticsearch');
    expect(manifest.version).toBe('1.0.0');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    expect(manifest.slots.map((s) => s.id)).toEqual(Object.keys(slots));
    expect(manifest.slots[0].order).toBe(62);
    const svg = readFileSync(path.join(__dirname, manifest.icon), 'utf8');
    expect(svg).toContain('<svg');
    expect(svg).not.toMatch(/<script|javascript:|on[a-z]+\s*=|<foreignObject|<image/i);
  });

  it('校验索引模式与只读 DSL 门禁', () => {
    expect(assertSafeIndexPattern('logs-2026.*')).toBe('logs-2026.*');
    expect(() => assertSafeIndexPattern('../_all')).toThrow();
    expect(() => assertSafeIndexPattern('-bad-index')).toThrow();
    expect(() =>
      assertSafeReadonlyDsl({
        bool: { filter: [{ script: { script: { source: 'ctx._source.x=1' } } }] },
      }),
    ).toThrow('脚本');
  });

  it('覆盖集群健康、索引、分片、Mapping、只读检索、计数与面板探测', async () => {
    await activate();
    const base = await startServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.headers.authorization !== 'ApiKey es_secret_key_001') {
        res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { reason: 'unauthorized' } }));
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'GET' && url.pathname === '/') {
        res.end(JSON.stringify({ cluster_name: 'reeve-es', version: { number: '8.15.0' }, tagline: 'You Know, for Search' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/_cluster/health') {
        res.end(
          JSON.stringify({
            cluster_name: 'reeve-es',
            status: 'yellow',
            number_of_nodes: 3,
            number_of_data_nodes: 2,
            active_primary_shards: 10,
            active_shards: 18,
            unassigned_shards: 2,
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/_cat/indices') {
        res.end(
          JSON.stringify([
            { index: '.kibana', health: 'green', status: 'open', pri: '1', rep: '0', 'docs.count': '5', 'store.size': '1024' },
            { index: 'app-logs', health: 'yellow', status: 'open', pri: '2', rep: '1', 'docs.count': '1200', 'store.size': '81920' },
          ]),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/_cat/shards') {
        res.end(
          JSON.stringify([
            { index: 'app-logs', shard: '0', prirep: 'p', state: 'STARTED', node: 'node-1' },
            { index: 'app-logs', shard: '0', prirep: 'r', state: 'UNASSIGNED', 'unassigned.reason': 'CLUSTER_RECOVERED' },
          ]),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/app-logs/_mapping') {
        res.end(JSON.stringify({ 'app-logs': { mappings: { properties: { level: { type: 'keyword' } } } } }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/app-logs/_settings') {
        res.end(JSON.stringify({ 'app-logs': { settings: { index: { number_of_shards: '2', number_of_replicas: '1' } } } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/app-logs/_search') {
        res.end(
          JSON.stringify({
            took: 7,
            timed_out: false,
            hits: {
              total: { value: 1 },
              hits: [
                {
                  _index: 'app-logs',
                  _id: 'doc-1',
                  _score: 1.5,
                  _source: { level: 'error', api_key: 'live_key_leak', message: 'timeout' },
                },
              ],
            },
          }),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/app-logs/_count') {
        res.end(JSON.stringify({ count: 1200, _shards: { total: 2, successful: 2, failed: 0 } }));
        return;
      }
      res.writeHead(404).end(JSON.stringify({ error: { reason: 'not found' } }));
    });

    process.env.ELASTICSEARCH_URL = base;
    process.env.ELASTICSEARCH_API_KEY = 'es_secret_key_001';

    const health = await tools.cluster_health({});
    expect(health.status).toBe('yellow');
    expect(health.unassignedShards).toBe(2);

    const indices = await tools.list_indices({});
    expect(indices.count).toBe(1);
    expect(indices.indices[0].index).toBe('app-logs');

    const shards = await tools.list_shards({ state: 'UNASSIGNED' });
    expect(shards.count).toBe(1);
    expect(shards.shards[0].unassignedReason).toBe('CLUSTER_RECOVERED');

    const mapping = await tools.get_mapping({ index: 'app-logs' });
    expect(mapping.indices['app-logs'].mappings.properties.level.type).toBe('keyword');

    const search = await tools.search_readonly({ index: 'app-logs', query: { term: { level: 'error' } } });
    expect(search.hits[0].source.api_key).toBe('***');

    const count = await tools.count_documents({ index: 'app-logs', query: { match_all: {} } });
    expect(count.count).toBe(1200);

    const rendered = await slots.panel.render({ state: {} });
    expect(rendered.view.type).toBe('column');
    const probed = await slots.panel.action('probe', {}, { state: rendered.state });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.indexCount).toBe(1);
  });

  it('拦截 SSRF 地址、URL 内嵌凭据、200 非 JSON 响应并脱敏错误消息', async () => {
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
      process.env.ELASTICSEARCH_URL = badUrl;
      await expect(tools.cluster_health({})).rejects.toThrow('元数据地址');
    }

    process.env.ELASTICSEARCH_URL = 'https://user:pass@es.example.com';
    await expect(tools.cluster_health({})).rejects.toThrow('URL 凭据');

    const htmlBase = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>login</html>');
    });
    process.env.ELASTICSEARCH_URL = htmlBase;
    await expect(tools.list_indices({})).rejects.toThrow('非 JSON');

    const errBase = await startServer((_req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({ error: { reason: 'failed with secret_tok_999' } }),
      );
    });
    process.env.ELASTICSEARCH_URL = errBase;
    process.env.ELASTICSEARCH_BEARER_TOKEN = 'secret_tok_999';
    await expect(tools.list_indices({})).rejects.toThrow('***');
    await expect(tools.list_indices({})).rejects.not.toThrow('secret_tok_999');
  });
});
