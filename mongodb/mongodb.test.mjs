import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  activate,
  assertSafeMongoUri,
  assertSafeReadonlyPipeline,
  deactivate,
  maskMongoUri,
  setExecRunner,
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
  delete process.env.MONGODB_URI;
  delete process.env.MONGODB_DATABASE;
  delete process.env.MONGODB_DATA_API_URL;
  delete process.env.MONGODB_DATA_API_KEY;
  delete process.env.MONGODB_DATA_SOURCE;
  delete process.env.MONGODB_ATLAS_API_URL;
  delete process.env.MONGODB_ATLAS_GROUP_ID;
  delete process.env.MONGODB_ATLAS_API_TOKEN;
  delete process.env.MONGODB_ATLAS_PUBLIC_KEY;
  delete process.env.MONGODB_ATLAS_PRIVATE_KEY;
  while (servers.length > 0) {
    const s = servers.pop();
    await new Promise((resolve) => s.close(resolve));
  }
});

describe('Reeve MongoDB 插件', () => {
  it('清单、图标与导出接口完整对齐', () => {
    const manifest = JSON.parse(readFileSync(path.join(__dirname, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('mongodb');
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.version).toBe('1.0.0');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    expect(manifest.slots.map((s) => s.id)).toEqual(Object.keys(slots));
    expect(manifest.slots[0].order).toBe(61);
    const svg = readFileSync(path.join(__dirname, manifest.icon), 'utf8');
    expect(svg).toContain('<svg');
    expect(svg).not.toMatch(/<script|javascript:|on[a-z]+\s*=|<foreignObject|<image/i);
  });

  it('只读聚合管道深度拦截 $out / $merge / $where / $function 等危险阶段', () => {
    const safe = assertSafeReadonlyPipeline([{ $match: { active: true } }], 25);
    expect(safe[safe.length - 1]).toEqual({ $limit: 25 });

    expect(() => assertSafeReadonlyPipeline([{ $match: {} }, { $out: 'stolen' }])).toThrow('$out');
    expect(() => assertSafeReadonlyPipeline([{ $merge: { into: 'target' } }])).toThrow('$merge');
    expect(() =>
      assertSafeReadonlyPipeline([
        {
          $lookup: {
            from: 'orders',
            pipeline: [{ $merge: { into: 'hack' } }],
            as: 'o',
          },
        },
      ]),
    ).toThrow('$merge');
    expect(() => assertSafeReadonlyPipeline([{ $match: { $where: 'sleep(1000)' } }])).toThrow('$where');
    expect(() =>
      assertSafeReadonlyPipeline([{ $addFields: { x: { $function: { body: 'return 1', args: [], lang: 'js' } } } }]),
    ).toThrow('$function');
  });

  it('URI 校验拦截 SSRF 元数据地址并对凭据严格脱敏', () => {
    expect(maskMongoUri('mongodb://admin:super_secret_pwd@127.0.0.1:27017/app')).toBe(
      'mongodb://admin:***@127.0.0.1:27017/app',
    );
    for (const badUri of [
      'mongodb://169.254.169.254:27017/test',
      'mongodb://100.100.100.200:27017/test',
      'mongodb://metadata.google.internal:27017/test',
      'mongodb://metadata.goog:27017/test',
      'mongodb://0.0.0.0:27017/test',
      'mongodb://[fe80::1]:27017/test',
      'mongodb://[::ffff:169.254.169.254]:27017/test',
      'mongodb://[::]:27017/test',
    ]) {
      expect(() => assertSafeMongoUri(badUri)).toThrow('元数据地址');
    }
  });

  it('通过 mock mongosh CLI 完成状态探测、库/集合自省、只读查询、聚合与慢查询诊断', async () => {
    await activate();
    process.env.MONGODB_URI = 'mongodb://reader:pwd12345@127.0.0.1:27017/shop';
    setExecRunner(async (_bin, _args, { payload }) => {
      if (payload.op === 'status') {
        return '__REEVE_MONGO_BEGIN__' + JSON.stringify({ ok: true, version: '7.0.12', isWritablePrimary: true }) + '__REEVE_MONGO_END__';
      }
      if (payload.op === 'listDatabases') {
        return '__REEVE_MONGO_BEGIN__' + JSON.stringify({ totalSize: 4096, databases: [{ name: 'shop', sizeOnDisk: 4096, empty: false }] }) + '__REEVE_MONGO_END__';
      }
      if (payload.op === 'listCollections') {
        return '__REEVE_MONGO_BEGIN__' + JSON.stringify({ collections: [{ name: 'users', type: 'collection', readOnly: false }] }) + '__REEVE_MONGO_END__';
      }
      if (payload.op === 'find') {
        return '__REEVE_MONGO_BEGIN__' + JSON.stringify({
          documents: [{ _id: '1', name: 'Alice', passwordHash: 'raw_secret', nested: { api_key: 'k_live' } }],
        }) + '__REEVE_MONGO_END__';
      }
      if (payload.op === 'aggregate') {
        return '__REEVE_MONGO_BEGIN__' + JSON.stringify({
          documents: [{ _id: 'vip', total: 42, secretToken: 'tok_xyz' }],
        }) + '__REEVE_MONGO_END__';
      }
      if (payload.op === 'diagnose') {
        return '__REEVE_MONGO_BEGIN__' + JSON.stringify({
          indexes: [{ name: '_id_', key: { _id: 1 } }],
          indexStats: [{ name: '_id_', accesses: { ops: 120 } }],
          slowQueries: [{ op: 'query', ns: 'shop.users', millis: 320, planSummary: 'COLLSCAN', command: { filter: { password: 'leak' } } }],
        }) + '__REEVE_MONGO_END__';
      }
      return '{}';
    });

    const st = await tools.cluster_status({});
    expect(st.localStatus.connected).toBe(true);
    expect(st.localStatus.uriMasked).not.toContain('pwd12345');

    const dbs = await tools.list_databases({});
    expect(dbs.databases[0].name).toBe('shop');

    const cols = await tools.list_collections({});
    expect(cols.collections[0].name).toBe('users');

    const found = await tools.find_documents({ collection: 'users', filter: { name: 'Alice' } });
    expect(found.documents[0].passwordHash).toBe('***');
    expect(found.documents[0].nested.api_key).toBe('***');

    const agg = await tools.aggregate_readonly({ collection: 'users', pipeline: [{ $group: { _id: '$tier', total: { $sum: 1 } } }] });
    expect(agg.documents[0].secretToken).toBe('***');

    const diag = await tools.inspect_indexes_and_slow_queries({ collection: 'users', slowMs: 200 });
    expect(diag.indexes.length).toBe(1);
    expect(diag.slowQueries[0].millis).toBe(320);
    expect(diag.slowQueries[0].command.filter.password).toBe('***');

    const rendered = await slots.panel.render({ state: {} });
    expect(rendered.view.type).toBe('column');
    const probed = await slots.panel.action('probe', {}, { state: rendered.state });
    expect(probed.state.lastProbe.ok).toBe(true);
  });

  it('支持 Atlas Admin Digest 鉴权、Data API 查询，并拦截 SSRF 与 200 非 JSON 响应', async () => {
    const atlasBase = await startServer((req, res) => {
      const auth = String(req.headers.authorization || '');
      if (!auth.startsWith('Digest ')) {
        res.writeHead(401, {
          'WWW-Authenticate': 'Digest realm="MMS Public API", nonce="abc123", qop="auth", algorithm=SHA-256',
          'Content-Type': 'application/json',
        });
        res.end(JSON.stringify({ detail: 'Digest required' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results: [{ name: 'Cluster0', mongoDBVersion: '7.0', stateName: 'IDLE', clusterType: 'REPLICASET' }] }));
    });

    const dataApiBase = await startServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.headers['api-key'] !== 'secret_data_api_key_99') {
          res.writeHead(401).end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ documents: [{ _id: 'd1', token: 'tok_hidden', city: 'Beijing' }] }));
      });
    });

    process.env.MONGODB_ATLAS_API_URL = atlasBase;
    process.env.MONGODB_ATLAS_GROUP_ID = '507f1f77bcf86cd799439011';
    process.env.MONGODB_ATLAS_PUBLIC_KEY = 'pub_key';
    process.env.MONGODB_ATLAS_PRIVATE_KEY = 'priv_secret_value';
    process.env.MONGODB_DATA_API_URL = dataApiBase;
    process.env.MONGODB_DATA_API_KEY = 'secret_data_api_key_99';
    process.env.MONGODB_DATA_SOURCE = 'Cluster0';
    process.env.MONGODB_DATABASE = 'analytics';

    const st = await tools.cluster_status({});
    expect(st.atlasClusters[0].name).toBe('Cluster0');

    const docs = await tools.find_documents({ collection: 'events' });
    expect(docs.source).toBe('data-api');
    expect(docs.documents[0].token).toBe('***');

    // SSRF 拦截测试
    for (const badUrl of [
      'https://169.254.169.254',
      'https://100.100.100.200',
      'https://[fe80::1]',
      'https://[::ffff:127.0.0.1]',
    ]) {
      process.env.MONGODB_DATA_API_URL = badUrl;
      await expect(tools.find_documents({ collection: 'events' })).rejects.toThrow('元数据地址');
    }

    // HTTP 200 非 JSON 抛脱敏错
    const htmlBase = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>gateway</html>');
    });
    process.env.MONGODB_DATA_API_URL = htmlBase;
    await expect(tools.find_documents({ collection: 'events' })).rejects.toThrow('非 JSON');

    // HTTP 204 空响应体保持契约
    const noContentBase = await startServer((_req, res) => {
      res.writeHead(204).end();
    });
    process.env.MONGODB_DATA_API_URL = noContentBase;
    const emptyRes = await tools.find_documents({ collection: 'events' });
    expect(emptyRes.count).toBe(0);

    // mongosh CLI 缺失（MONGOSH_NOT_FOUND）优雅降级
    delete process.env.MONGODB_ATLAS_GROUP_ID;
    delete process.env.MONGODB_DATA_API_URL;
    process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/app';
    setExecRunner(async () => {
      const e = new Error('本机未安装 mongosh CLI');
      e.code = 'MONGOSH_NOT_FOUND';
      throw e;
    });
    const degraded = await tools.cluster_status({});
    expect(degraded.localStatus.connected).toBe(false);
    expect(degraded.localStatus.degraded).toBe(true);
  });
});
