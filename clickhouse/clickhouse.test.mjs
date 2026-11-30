import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { activate, assertReadonlyClickHouseSql, deactivate, slots, tools } from './index.mjs';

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
  delete process.env.CLICKHOUSE_URL;
  delete process.env.CLICKHOUSE_HOST;
  delete process.env.CLICKHOUSE_USER;
  delete process.env.CLICKHOUSE_PASSWORD;
  delete process.env.CLICKHOUSE_DATABASE;
  while (servers.length > 0) {
    const s = servers.pop();
    await new Promise((resolve) => s.close(resolve));
  }
});

describe('Reeve ClickHouse 插件', () => {
  it('清单、图标与导出接口完整对齐', () => {
    const manifest = JSON.parse(readFileSync(path.join(__dirname, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('clickhouse');
    expect(manifest.version).toBe('1.0.0');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    expect(manifest.slots.map((s) => s.id)).toEqual(Object.keys(slots));
    expect(manifest.slots[0].order).toBe(64);
    const svg = readFileSync(path.join(__dirname, manifest.icon), 'utf8');
    expect(svg).toContain('<svg');
    expect(svg).not.toMatch(/<script|javascript:|on[a-z]+\s*=|<foreignObject|<image/i);
  });

  it('只读 SQL 白名单门禁拦截 DDL/DML、多语句、SETTINGS、OUTFILE 与外部表函数', () => {
    expect(assertReadonlyClickHouseSql('SELECT count() FROM events;')).toBe('SELECT count() FROM events');
    expect(assertReadonlyClickHouseSql('WITH t AS (SELECT 1) SELECT * FROM t')).toBe('WITH t AS (SELECT 1) SELECT * FROM t');
    expect(() => assertReadonlyClickHouseSql('DROP TABLE events')).toThrow();
    expect(() => assertReadonlyClickHouseSql('INSERT INTO events VALUES (1)')).toThrow();
    expect(() => assertReadonlyClickHouseSql('ALTER TABLE events DELETE WHERE id = 1')).toThrow();
    expect(() => assertReadonlyClickHouseSql('SYSTEM FLUSH LOGS')).toThrow();
    expect(() => assertReadonlyClickHouseSql('SELECT 1; DROP TABLE events')).toThrow();
    expect(() => assertReadonlyClickHouseSql('SELECT 1 SETTINGS readonly=0')).toThrow();
    expect(() => assertReadonlyClickHouseSql("SELECT 1 INTO OUTFILE '/tmp/x'")).toThrow();
    expect(() => assertReadonlyClickHouseSql("SELECT * FROM url('http://169.254.169.254', 'RawBLOB')")).toThrow();
    expect(() => assertReadonlyClickHouseSql("SELECT * FROM file('/etc/passwd')")).toThrow();
    expect(() => assertReadonlyClickHouseSql('SELECT /* block */ 1')).toThrow();
  });

  it('覆盖状态探测、库表/分区自省、只读查询、慢查询、Merge 诊断与面板', async () => {
    await activate();
    const base = await startServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const sql = Buffer.concat(chunks).toString('utf8');
        if (req.method === 'GET' && url.pathname === '/ping') {
          res.writeHead(200, { 'Content-Type': 'text/plain' }).end('Ok.\n');
          return;
        }
        if (req.headers['x-clickhouse-key'] !== 'ch_pwd_secret_77') {
          res.writeHead(401, { 'Content-Type': 'text/plain' }).end('Authentication failed');
          return;
        }
        expect(url.searchParams.get('readonly')).toBe('1');
        res.setHeader('Content-Type', 'application/json');
        if (sql.includes('version() AS version')) {
          res.end(JSON.stringify({ meta: [], data: [{ version: '24.8.3.59', uptime_seconds: 86400, current_database: 'analytics', host_name: 'ch-01' }] }));
          return;
        }
        if (sql.includes('FROM system.processes')) {
          res.end(JSON.stringify({ meta: [], data: [{ active_queries: 3 }] }));
          return;
        }
        if (sql.includes('FROM system.databases')) {
          res.end(JSON.stringify({ meta: [], data: [{ name: 'analytics', engine: 'Atomic' }] }));
          return;
        }
        if (sql.includes('FROM system.tables')) {
          res.end(
            JSON.stringify({
              meta: [],
              data: [
                {
                  database: 'analytics',
                  name: 'events',
                  engine: 'MergeTree',
                  total_rows: '100000',
                  total_bytes: '4096000',
                  partition_key: 'toYYYYMM(ts)',
                  sorting_key: 'event_id',
                },
              ],
            }),
          );
          return;
        }
        if (sql.includes('FROM system.columns')) {
          res.end(JSON.stringify({ meta: [], data: [{ name: 'event_id', type: 'UInt64', default_kind: '', comment: '主键' }] }));
          return;
        }
        if (sql.includes('FROM system.parts')) {
          res.end(
            JSON.stringify({
              meta: [],
              data: [
                {
                  partition: '202611',
                  active_parts: '4',
                  total_rows: '100000',
                  bytes_on_disk: '1000000',
                  uncompressed_bytes: '5000000',
                  last_modified: '2026-11-30 08:00:00',
                },
              ],
            }),
          );
          return;
        }
        if (sql.includes('FROM system.query_log')) {
          res.end(
            JSON.stringify({
              meta: [],
              data: [
                {
                  event_time: '2026-11-30 08:10:00',
                  type: 'QueryFinish',
                  user: 'analyst',
                  query_id: 'qid-1',
                  query_duration_ms: 2400,
                  read_rows: 500000,
                  read_bytes: 20480000,
                  memory_usage: 104857600,
                  exception_code: 0,
                  exception_summary: '',
                  query_snippet: "SELECT * FROM users WHERE password = 'secret_value'",
                },
              ],
            }),
          );
          return;
        }
        if (sql.includes('FROM system.merges')) {
          res.end(
            JSON.stringify({
              meta: [],
              data: [
                {
                  database: 'analytics',
                  table: 'events',
                  elapsed: 12.5,
                  progress: 0.65,
                  num_parts: 5,
                  rows_read: 50000,
                  rows_written: 30000,
                  memory_usage: 52428800,
                  result_part_name: '202611_1_5_1',
                },
              ],
            }),
          );
          return;
        }
        if (sql.includes('FROM system.mutations')) {
          res.end(JSON.stringify({ meta: [], data: [] }));
          return;
        }
        res.end(
          JSON.stringify({
            meta: [{ name: 'id', type: 'UInt64' }, { name: 'api_key', type: 'String' }],
            data: [{ id: 1, api_key: 'ch_secret_row_val' }],
            statistics: { elapsed: 0.01, rows_read: 1, bytes_read: 64 },
          }),
        );
      });
    });

    process.env.CLICKHOUSE_URL = base;
    process.env.CLICKHOUSE_USER = 'readonly_user';
    process.env.CLICKHOUSE_PASSWORD = 'ch_pwd_secret_77';
    process.env.CLICKHOUSE_DATABASE = 'analytics';

    const st = await tools.server_status();
    expect(st.ok).toBe(true);
    expect(st.version).toBe('24.8.3.59');
    expect(st.activeQueries).toBe(3);

    const dt = await tools.list_databases_and_tables({});
    expect(dt.tables[0].name).toBe('events');

    const part = await tools.inspect_table_partitions({ table: 'events' });
    expect(part.partitions[0].compressionRatio).toBe(5);

    const qr = await tools.query_readonly({ query: 'SELECT id, api_key FROM analytics.events LIMIT 1' });
    expect(qr.rows[0].api_key).toBe('***');

    const slow = await tools.diagnose_slow_queries({ minDurationMs: 1000 });
    expect(slow.queries[0].durationMs).toBe(2400);

    const merges = await tools.inspect_merges({});
    expect(merges.activeMergeCount).toBe(1);
    expect(merges.merges[0].numParts).toBe(5);

    const rendered = await slots.panel.render({ state: {} });
    expect(rendered.view.type).toBe('column');
    const probed = await slots.panel.action('probe', {}, { state: rendered.state });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.activeMerges).toBe(1);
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
      'https://[::ffff:169.254.169.254]',
    ]) {
      process.env.CLICKHOUSE_URL = badUrl;
      await expect(tools.query_readonly({ query: 'SELECT 1' })).rejects.toThrow('元数据地址');
    }

    const htmlBase = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>bad gateway</html>');
    });
    process.env.CLICKHOUSE_URL = htmlBase;
    await expect(tools.query_readonly({ query: 'SELECT 1' })).rejects.toThrow('非 JSON');

    // HTTP 204 空响应体保持契约
    const noContentBase = await startServer((_req, res) => {
      res.writeHead(204).end();
    });
    process.env.CLICKHOUSE_URL = noContentBase;
    const emptyQuery = await tools.query_readonly({ query: 'SELECT 1' });
    expect(emptyQuery.rowCount).toBe(0);

    const errBase = await startServer((_req, res) => {
      res.writeHead(500, { 'Content-Type': 'text/plain' }).end('error with password=ch_secret_998');
    });
    process.env.CLICKHOUSE_URL = errBase;
    process.env.CLICKHOUSE_PASSWORD = 'ch_secret_998';
    await expect(tools.query_readonly({ query: 'SELECT 1' })).rejects.toThrow('***');
    await expect(tools.query_readonly({ query: 'SELECT 1' })).rejects.not.toThrow('ch_secret_998');
  });
});
