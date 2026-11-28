import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { activate, deactivate, slots, tools } from './index.mjs';

const servers = [];

function startMockAirtable() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      res.setHeader('Content-Type', 'application/json');
      if (req.headers.authorization !== 'Bearer pat_secret_airtable') {
        res.writeHead(401).end(JSON.stringify({ error: { message: 'Authentication required' } }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/meta/bases') {
        res.end(JSON.stringify({ bases: [{ id: 'app_1', name: 'Roadmap Base', permissionLevel: 'create' }] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/meta/bases/app_1/tables') {
        res.end(
          JSON.stringify({
            tables: [{ id: 'tbl_1', name: 'Tasks', fields: [{ id: 'fld_1', name: 'Title', type: 'singleLineText' }] }],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/app_1/Tasks') {
        res.end(JSON.stringify({ records: [{ id: 'rec_1', fields: { Title: 'Ship Airtable plugin' } }] }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/app_1/Tasks') {
        const body = JSON.parse(rawBody);
        res.end(JSON.stringify({ id: 'rec_2', fields: body.fields }));
        return;
      }
      if (req.method === 'PATCH' && url.pathname === '/app_1/Tasks/rec_1') {
        const body = JSON.parse(rawBody);
        res.end(JSON.stringify({ id: 'rec_1', fields: body.fields }));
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
  delete process.env.AIRTABLE_TOKEN;
  delete process.env.AIRTABLE_API_KEY;
  delete process.env.AIRTABLE_API_BASE_URL;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve Airtable 多维表连接器', () => {
  it('清单声明、图标与插槽和导出一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('airtable');
    expect(manifest.slots[0].order).toBe(42);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|foreignObject|on[a-z]+\s*=/i);
  });

  it('Base 自省、公式查询、新增记录与更新记录均正常', async () => {
    const baseUrl = await startMockAirtable();
    process.env.AIRTABLE_TOKEN = 'pat_secret_airtable';
    process.env.AIRTABLE_API_BASE_URL = baseUrl;
    await activate({});

    const bases = await tools.list_bases();
    expect(bases.bases[0].name).toBe('Roadmap Base');

    const schema = await tools.get_base_schema({ baseId: 'app_1' });
    expect(schema.tables[0].fields[0].name).toBe('Title');

    const rows = await tools.list_records({ baseId: 'app_1', tableIdOrName: 'Tasks', filterByFormula: "{Status}='Todo'" });
    expect(rows.records[0].fields.Title).toBe('Ship Airtable plugin');

    const created = await tools.create_record({ baseId: 'app_1', tableIdOrName: 'Tasks', fields: { Title: 'New item' } });
    expect(created.id).toBe('rec_2');

    const updated = await tools.update_record({ baseId: 'app_1', tableIdOrName: 'Tasks', recordId: 'rec_1', fields: { Status: 'Done' } });
    expect(updated.id).toBe('rec_1');
  });

  it('右侧栏插槽脱敏 PAT 并支持 probe', async () => {
    const empty = await slots.panel.render({ state: {} });
    expect(empty.badgeText).toBe('待配置');

    const baseUrl = await startMockAirtable();
    process.env.AIRTABLE_TOKEN = 'pat_secret_airtable';
    process.env.AIRTABLE_API_BASE_URL = baseUrl;

    const okProbe = await slots.panel.action('probe', {}, { state: {} });
    expect(okProbe.badgeText).toBe('已连通');
    expect(JSON.stringify(okProbe)).not.toContain('pat_secret_airtable');
  });

  it('拒绝目录穿越路径、明文非回环 BaseURL 以及超 2MiB 响应体', async () => {
    process.env.AIRTABLE_TOKEN = 'pat_secret_airtable';
    process.env.AIRTABLE_API_BASE_URL = 'http://evil.example.com/v0';
    await expect(tools.list_bases()).rejects.toThrow('仅支持 HTTPS');

    const oversizeServer = http.createServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end('{"bases":[{"id":"app_1","name":"' + 'a'.repeat(2 * 1024 * 1024 + 512) + '"}]}');
    });
    const oversizeUrl = await new Promise((resolve) => {
      oversizeServer.listen(0, '127.0.0.1', () => {
        servers.push(oversizeServer);
        resolve(`http://127.0.0.1:${oversizeServer.address().port}`);
      });
    });

    process.env.AIRTABLE_API_BASE_URL = oversizeUrl;
    await expect(tools.get_base_schema({ baseId: '../etc' })).rejects.toThrow('目录穿越');
    await expect(tools.list_bases()).rejects.toThrow('安全上限');
  });
});
