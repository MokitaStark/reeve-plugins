import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { activate, assertSafeIndexUid, deactivate, slots, tools } from './index.mjs';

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
  delete process.env.MEILISEARCH_URL;
  delete process.env.MEILI_HOST;
  delete process.env.MEILISEARCH_API_KEY;
  delete process.env.MEILI_MASTER_KEY;
  while (servers.length > 0) {
    const s = servers.pop();
    await new Promise((resolve) => s.close(resolve));
  }
});

describe('Reeve Meilisearch 插件', () => {
  it('清单、图标与导出接口完整对齐', () => {
    const manifest = JSON.parse(readFileSync(path.join(__dirname, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('meilisearch');
    expect(manifest.version).toBe('1.0.0');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    expect(manifest.slots.map((s) => s.id)).toEqual(Object.keys(slots));
    expect(manifest.slots[0].order).toBe(63);
    const svg = readFileSync(path.join(__dirname, manifest.icon), 'utf8');
    expect(svg).toContain('<svg');
    expect(svg).not.toMatch(/<script|javascript:|on[a-z]+\s*=|<foreignObject|<image/i);
  });

  it('校验 indexUid 合法性', () => {
    expect(assertSafeIndexUid('products_v2-cn')).toBe('products_v2-cn');
    expect(() => assertSafeIndexUid('../tasks')).toThrow();
    expect(() => assertSafeIndexUid('a/b')).toThrow();
  });

  it('覆盖健康统计、索引列表、设置自省、只读搜索、Tasks 排障与面板探测', async () => {
    await activate();
    const base = await startServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.headers.authorization !== 'Bearer meili_master_secret_42') {
        res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: 'invalid api key' }));
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'GET' && url.pathname === '/health') {
        res.end(JSON.stringify({ status: 'available' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/version') {
        res.end(JSON.stringify({ pkgVersion: '1.11.0', commitSha: 'abcdef1' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/stats') {
        res.end(
          JSON.stringify({
            databaseSize: 204800,
            lastUpdate: '2026-11-30T08:00:00Z',
            indexes: { docs: { numberOfDocuments: 350, isIndexing: false } },
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/indexes') {
        res.end(JSON.stringify({ total: 1, results: [{ uid: 'docs', primaryKey: 'id', createdAt: '2026-01-01T00:00:00Z' }] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/indexes/docs/settings') {
        res.end(JSON.stringify({ searchableAttributes: ['title', 'body'], filterableAttributes: ['category'] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/indexes/docs/stats') {
        res.end(JSON.stringify({ numberOfDocuments: 350, isIndexing: false, fieldDistribution: { title: 350 } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/indexes/docs/search') {
        res.end(
          JSON.stringify({
            query: 'reeve',
            processingTimeMs: 3,
            estimatedTotalHits: 1,
            hits: [{ id: '1', title: 'Reeve Guide', secretToken: 'tok_leak_meili' }],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/tasks') {
        res.end(
          JSON.stringify({
            total: 1,
            results: [
              {
                uid: 9,
                indexUid: 'docs',
                status: 'failed',
                type: 'documentAdditionOrUpdate',
                error: { code: 'invalid_document_id', type: 'invalid_request', message: 'bad id' },
              },
            ],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/tasks/9') {
        res.end(
          JSON.stringify({
            uid: 9,
            indexUid: 'docs',
            status: 'failed',
            type: 'documentAdditionOrUpdate',
            duration: 'PT0.05S',
            details: { receivedDocuments: 10, api_key: 'should_redact' },
            error: { code: 'invalid_document_id', type: 'invalid_request', message: 'bad id' },
          }),
        );
        return;
      }
      res.writeHead(404).end(JSON.stringify({ message: 'not found' }));
    });

    process.env.MEILISEARCH_URL = base;
    process.env.MEILISEARCH_API_KEY = 'meili_master_secret_42';

    const hs = await tools.health_and_stats();
    expect(hs.status).toBe('available');
    expect(hs.version.pkgVersion).toBe('1.11.0');
    expect(hs.stats.indexes[0].uid).toBe('docs');

    const idxs = await tools.list_indexes({});
    expect(idxs.indexes[0].primaryKey).toBe('id');

    const settings = await tools.get_index_settings({ indexUid: 'docs' });
    expect(settings.settings.filterableAttributes).toEqual(['category']);

    const search = await tools.search_documents({ indexUid: 'docs', q: 'reeve', filter: 'category = "guide"' });
    expect(search.hits[0].secretToken).toBe('***');

    const tasks = await tools.list_tasks({ statuses: ['failed'], indexUids: ['docs'] });
    expect(tasks.tasks[0].uid).toBe(9);
    expect(tasks.tasks[0].error.code).toBe('invalid_document_id');

    const task = await tools.get_task({ taskUid: 9 });
    expect(task.details.api_key).toBe('***');

    const rendered = await slots.panel.render({ state: {} });
    expect(rendered.view.type).toBe('column');
    const probed = await slots.panel.action('probe', {}, { state: rendered.state });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.failedTasks).toBe(1);
  });

  it('拦截 SSRF 地址、HTTP 200 非 JSON 响应并脱敏错误凭据', async () => {
    for (const badUrl of [
      'https://169.254.169.254',
      'https://100.100.100.200',
      'https://metadata.google.internal',
      'https://metadata.goog',
      'https://0.0.0.0',
      'https://[::]',
      'https://[fe80::1]',
      'https://[::ffff:127.0.0.1]',
    ]) {
      process.env.MEILISEARCH_URL = badUrl;
      await expect(tools.health_and_stats()).rejects.toThrow('元数据地址');
    }

    const htmlBase = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>proxy</html>');
    });
    process.env.MEILISEARCH_URL = htmlBase;
    await expect(tools.list_indexes({})).rejects.toThrow('非 JSON');

    const errBase = await startServer((_req, res) => {
      res.writeHead(403, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({ message: 'denied for key super_meili_key_88' }),
      );
    });
    process.env.MEILISEARCH_URL = errBase;
    process.env.MEILISEARCH_API_KEY = 'super_meili_key_88';
    await expect(tools.list_indexes({})).rejects.toThrow('***');
    await expect(tools.list_indexes({})).rejects.not.toThrow('super_meili_key_88');
  });
});
