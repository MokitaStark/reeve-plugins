import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { activate, assertSafeBranchName, deactivate, maskPostgresUri, slots, tools } from './index.mjs';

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
  delete process.env.NEON_API_KEY;
  delete process.env.NEON_API_BASE_URL;
  delete process.env.NEON_PROJECT_ID;
  delete process.env.NEON_ORG_ID;
  while (servers.length > 0) {
    const s = servers.pop();
    await new Promise((resolve) => s.close(resolve));
  }
});

describe('Reeve Neon Postgres 插件', () => {
  it('清单、图标与导出接口完整对齐', () => {
    const manifest = JSON.parse(readFileSync(path.join(__dirname, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('neon');
    expect(manifest.version).toBe('1.0.0');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    expect(manifest.slots.map((s) => s.id)).toEqual(Object.keys(slots));
    expect(manifest.slots[0].order).toBe(65);
    const readOnlyMap = Object.fromEntries(manifest.tools.map((t) => [t.name, t.readOnly]));
    expect(readOnlyMap.create_dev_branch).toBe(false);
    expect(readOnlyMap.reset_dev_branch).toBe(false);
    expect(readOnlyMap.list_branches).toBe(true);
    const svg = readFileSync(path.join(__dirname, manifest.icon), 'utf8');
    expect(svg).toContain('<svg');
    expect(svg).not.toMatch(/<script|javascript:|on[a-z]+\s*=|<foreignObject|<image/i);
  });

  it('校验分支名与连接串脱敏', () => {
    expect(assertSafeBranchName('dev/feat-1')).toBe('dev/feat-1');
    expect(() => assertSafeBranchName('../main')).toThrow();
    expect(maskPostgresUri('postgresql://neondb_owner:npg_super_secret@ep-1.neon.tech/neondb')).toBe(
      'postgresql://neondb_owner:***@ep-1.neon.tech/neondb',
    );
  });

  it('覆盖项目、分支拓扑、计算节点、数据库自省、受控创建与重置（含主分支保护）及面板', async () => {
    await activate();
    const base = await startServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.headers.authorization !== 'Bearer napi_test_secret_88') {
          res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: 'unauthorized' }));
          return;
        }
        res.setHeader('Content-Type', 'application/json');
        if (req.method === 'GET' && url.pathname === '/projects') {
          res.end(
            JSON.stringify({
              projects: [{ id: 'proj-alpha-01', name: 'reeve-db', region_id: 'aws-us-east-2', pg_version: 16 }],
            }),
          );
          return;
        }
        if (req.method === 'GET' && url.pathname === '/projects/proj-alpha-01/branches') {
          res.end(
            JSON.stringify({
              branches: [
                { id: 'br-main', name: 'main', default: true, protected: true, current_state: 'ready', logical_size: 4096 },
                { id: 'br-dev', name: 'dev/auth', parent_id: 'br-main', default: false, protected: false, current_state: 'ready', logical_size: 1024 },
              ],
            }),
          );
          return;
        }
        if (req.method === 'GET' && url.pathname === '/projects/proj-alpha-01/branches/br-main') {
          res.end(JSON.stringify({ branch: { id: 'br-main', name: 'main', default: true, protected: true } }));
          return;
        }
        if (req.method === 'GET' && url.pathname === '/projects/proj-alpha-01/branches/br-dev') {
          res.end(JSON.stringify({ branch: { id: 'br-dev', name: 'dev/auth', parent_id: 'br-main', default: false, protected: false } }));
          return;
        }
        if (req.method === 'GET' && url.pathname === '/projects/proj-alpha-01/endpoints') {
          res.end(
            JSON.stringify({
              endpoints: [
                { id: 'ep-1', branch_id: 'br-main', type: 'read_write', host: 'ep-1.neon.tech', current_state: 'active', autoscaling_limit_min_cu: 0.25, autoscaling_limit_max_cu: 2 },
              ],
            }),
          );
          return;
        }
        if (req.method === 'GET' && url.pathname === '/projects/proj-alpha-01/branches/br-dev/databases') {
          res.end(JSON.stringify({ databases: [{ id: 10, name: 'neondb', owner_name: 'neondb_owner' }] }));
          return;
        }
        if (req.method === 'GET' && url.pathname === '/projects/proj-alpha-01/branches/br-dev/roles') {
          res.end(JSON.stringify({ roles: [{ name: 'neondb_owner', protected: false }] }));
          return;
        }
        if (req.method === 'POST' && url.pathname === '/projects/proj-alpha-01/branches') {
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          res.end(
            JSON.stringify({
              branch: { id: 'br-new', name: payload.branch.name, parent_id: 'br-main', default: false, protected: false, current_state: 'init' },
              endpoints: [{ id: 'ep-new', host: 'ep-new.neon.tech', type: 'read_write', current_state: 'init' }],
              connection_uris: [{ connection_uri: 'postgresql://owner:plain_pwd_123@ep-new.neon.tech/neondb' }],
              operations: [{ id: 'op-1' }],
            }),
          );
          return;
        }
        if (req.method === 'POST' && url.pathname === '/projects/proj-alpha-01/branches/br-dev/restore') {
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          res.end(
            JSON.stringify({
              branch: { id: 'br-dev', name: 'dev/auth', parent_id: payload.source_branch_id, current_state: 'ready' },
              operations: [{ id: 'op-2' }],
            }),
          );
          return;
        }
        res.writeHead(404).end(JSON.stringify({ message: 'not found' }));
      });
    });

    process.env.NEON_API_BASE_URL = base;
    process.env.NEON_API_KEY = 'napi_test_secret_88';
    process.env.NEON_PROJECT_ID = 'proj-alpha-01';

    const projs = await tools.list_projects({});
    expect(projs.projects[0].id).toBe('proj-alpha-01');

    const brs = await tools.list_branches({});
    expect(brs.count).toBe(2);
    expect(brs.topology[0].children[0].id).toBe('br-dev');

    const eps = await tools.list_endpoints({});
    expect(eps.endpoints[0].maxCu).toBe(2);

    const dbs = await tools.list_databases({ branchId: 'br-dev', includeRoles: true });
    expect(dbs.databases[0].name).toBe('neondb');
    expect(dbs.roles[0].name).toBe('neondb_owner');

    const created = await tools.create_dev_branch({ name: 'dev/preview-42' });
    expect(created.ok).toBe(true);
    expect(created.connectionUrisMasked[0]).not.toContain('plain_pwd_123');
    expect(created.connectionUrisMasked[0]).toContain('owner:***@');

    // 硬拦截重置主分支 / 受保护分支
    await expect(tools.reset_dev_branch({ branchId: 'br-main' })).rejects.toThrow('禁止重置主分支或受保护分支');

    // 正常重置开发分支
    const resetRes = await tools.reset_dev_branch({ branchId: 'br-dev', preserveUnderName: 'backup/auth-old' });
    expect(resetRes.ok).toBe(true);
    expect(resetRes.restoredFromBranchId).toBe('br-main');
    expect(resetRes.preservedBackupName).toBe('backup/auth-old');

    const rendered = await slots.panel.render({ state: {} });
    expect(rendered.view.type).toBe('column');
    const probed = await slots.panel.action('probe', {}, { state: rendered.state });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.count).toBe(2);
  });

  it('拦截 SSRF 地址、HTTP 200 非 JSON 响应并脱敏 API Key', async () => {
    process.env.NEON_API_KEY = 'napi_secret_key_777';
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
      process.env.NEON_API_BASE_URL = badUrl;
      await expect(tools.list_projects({})).rejects.toThrow('元数据地址');
    }

    const htmlBase = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>maintenance</html>');
    });
    process.env.NEON_API_BASE_URL = htmlBase;
    await expect(tools.list_projects({})).rejects.toThrow('非 JSON');

    // HTTP 204 空响应体保持契约
    const noContentBase = await startServer((_req, res) => {
      res.writeHead(204).end();
    });
    process.env.NEON_API_BASE_URL = noContentBase;
    const emptyProj = await tools.list_projects({});
    expect(emptyProj.count).toBe(0);

    const errBase = await startServer((_req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({ message: 'invalid napi_secret_key_777' }),
      );
    });
    process.env.NEON_API_BASE_URL = errBase;
    await expect(tools.list_projects({})).rejects.toThrow('***');
    await expect(tools.list_projects({})).rejects.not.toThrow('napi_secret_key_777');
  });
});
