import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { activate, deactivate, sanitizeAuth0Message, slots, tools } from './index.mjs';

const servers = [];

function startMockAuth0(options = {}) {
  let oauthCalls = 0;
  let lastLogQuery = '';
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      if (options.mode === 'html') {
        res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html><body>WAF Block</body></html>');
        return;
      }
      if (options.mode === '204') {
        res.writeHead(204).end();
        return;
      }

      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST' && url.pathname === '/oauth/token') {
        oauthCalls += 1;
        const body = JSON.parse(rawBody || '{}');
        if (body.client_id === 'cid_m2m' && body.client_secret === 'csec_super_secret') {
          res.end(
            JSON.stringify({
              access_token: `m2m_tok_${oauthCalls}`,
              token_type: 'Bearer',
              expires_in: 3600,
            }),
          );
          return;
        }
        res.writeHead(401).end(JSON.stringify({ error: 'access_denied', error_description: 'Bad client_secret csec_super_secret' }));
        return;
      }

      const authHeader = String(req.headers.authorization || '');
      if (options.expireFirstToken && authHeader === 'Bearer m2m_tok_1') {
        res.writeHead(401).end(JSON.stringify({ message: 'Expired token' }));
        return;
      }
      if (
        authHeader !== 'Bearer direct_mgmt_tok' &&
        authHeader !== 'Bearer m2m_tok_1' &&
        authHeader !== 'Bearer m2m_tok_2'
      ) {
        res.writeHead(401).end(JSON.stringify({ message: 'Unauthorized' }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/v2/users') {
        res.end(
          JSON.stringify([
            {
              user_id: 'auth0|u1',
              email: 'dev@example.com',
              email_verified: true,
              name: 'Dev User',
              blocked: false,
              logins_count: 14,
              last_login: '2026-11-30T08:00:00Z',
              identities: [{ provider: 'auth0', access_token: 'never_leak_idp_tok' }],
            },
          ]),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/v2/roles') {
        res.end(JSON.stringify([{ id: 'rol_admin', name: 'Admin', description: '管理员角色' }]));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/v2/roles/rol_admin/permissions') {
        res.end(
          JSON.stringify([
            {
              permission_name: 'read:reports',
              description: '查看报表',
              resource_server_identifier: 'https://api.example.com',
              resource_server_name: 'Core API',
            },
          ]),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/v2/clients') {
        res.end(
          JSON.stringify([
            {
              client_id: 'cli_web_1',
              name: 'Web Console',
              app_type: 'spa',
              client_secret: 'MUST_BE_STRIPPED_SECRET',
              signing_keys: [{ key: 'PRIVATE_KEY' }],
              callbacks: ['https://app.example.com/callback'],
              grant_types: ['authorization_code'],
              is_first_party: true,
              oidc_conformant: true,
            },
          ]),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/v2/logs') {
        lastLogQuery = url.searchParams.get('q') || '';
        res.end(
          JSON.stringify([
            {
              log_id: 'log_901',
              date: '2026-11-30T08:15:00Z',
              type: 'fp',
              description: 'Wrong email or password',
              client_id: 'cli_web_1',
              client_name: 'Web Console',
              user_name: 'dev@example.com',
              ip: '203.0.113.10',
            },
          ]),
        );
        return;
      }
      res.writeHead(404).end(JSON.stringify({ message: 'not found' }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      servers.push(server);
      const origin = `http://127.0.0.1:${server.address().port}`;
      resolve({
        origin,
        apiBase: `${origin}/api/v2`,
        tokenUrl: `${origin}/oauth/token`,
        getOAuthCalls: () => oauthCalls,
        getLastLogQuery: () => lastLogQuery,
      });
    });
  });
}

afterEach(async () => {
  await deactivate();
  delete process.env.AUTH0_DOMAIN;
  delete process.env.AUTH0_API_BASE_URL;
  delete process.env.AUTH0_OAUTH_TOKEN_URL;
  delete process.env.AUTH0_MGMT_TOKEN;
  delete process.env.AUTH0_MANAGEMENT_TOKEN;
  delete process.env.AUTH0_ACCESS_TOKEN;
  delete process.env.AUTH0_CLIENT_ID;
  delete process.env.AUTH0_CLIENT_SECRET;
  delete process.env.AUTH0_AUDIENCE;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve Auth0 身份治理连接器', () => {
  it('清单声明的工具、只读门禁、图标、技能与插槽与模块导出一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.id).toBe('auth0');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.engines?.reeve).toBe('>=0.1.020');
    expect(manifest.permissions).toEqual(['network:*.auth0.com']);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    expect(manifest.tools.every((t) => t.readOnly === true)).toBe(true);
    expect(manifest.slots[0].slot).toBe('right_panel');
    expect(manifest.slots[0].order).toBe(57);
    expect(manifest.skills[0].content).toContain('plugin_auth0__list_logs');

    const svgPath = path.join(import.meta.dir, manifest.icon);
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|<style|foreignObject|on[a-z]+\s*=/i);
  });

  it('支持 M2M Client Credentials 内存缓存与 401 自动刷新，并彻底剥离敏感字段', async () => {
    const mock = await startMockAuth0({ expireFirstToken: true });
    process.env.AUTH0_API_BASE_URL = mock.apiBase;
    process.env.AUTH0_OAUTH_TOKEN_URL = mock.tokenUrl;
    process.env.AUTH0_CLIENT_ID = 'cid_m2m';
    process.env.AUTH0_CLIENT_SECRET = 'csec_super_secret';
    await activate({});

    // 首次请求 m2m_tok_1 收到 401 自动刷新成 m2m_tok_2，后续复用缓存不再重复换取
    const users = await tools.search_users({ query: 'email:*@example.com' });
    expect(users.count).toBe(1);
    expect(users.users[0].providers).toEqual(['auth0']);
    expect(JSON.stringify(users)).not.toContain('never_leak_idp_tok');
    expect(mock.getOAuthCalls()).toBe(2);

    const roles = await tools.list_roles({ nameFilter: 'Admin' });
    expect(roles.roles[0].id).toBe('rol_admin');
    const perms = await tools.get_role_permissions({ roleId: 'rol_admin' });
    expect(perms.permissions[0].permissionName).toBe('read:reports');

    const clients = await tools.list_clients({ appType: 'spa' });
    expect(clients.clients[0].clientId).toBe('cli_web_1');
    expect(JSON.stringify(clients)).not.toContain('MUST_BE_STRIPPED_SECRET');
    expect(JSON.stringify(clients)).not.toContain('PRIVATE_KEY');

    const logs = await tools.list_logs({ onlyErrors: true, query: 'client_id:cli_web_1' });
    expect(logs.logs[0].type).toBe('fp');
    expect(mock.getLastLogQuery()).toContain('type:(f OR');
    // 全程复用 m2m_tok_2，未再次调用 /oauth/token
    expect(mock.getOAuthCalls()).toBe(2);
  });

  it('纵深拦截 SSRF 保留地址与 200 非 JSON 响应，兼容 204 并脱敏凭据与侧栏插槽', async () => {
    process.env.AUTH0_MGMT_TOKEN = 'direct_mgmt_tok';
    for (const badUrl of [
      'https://169.254.169.254/api/v2',
      'https://169.254.170.2/api/v2',
      'https://100.100.100.200/api/v2',
      'https://metadata.google.internal/api/v2',
      'https://metadata.goog/api/v2',
      'https://0.0.0.0/api/v2',
      'https://[fe80::1]/api/v2',
      'https://[::ffff:169.254.169.254]/api/v2',
    ]) {
      process.env.AUTH0_API_BASE_URL = badUrl;
      await expect(tools.list_roles({})).rejects.toThrow('元数据地址');
    }

    const htmlMock = await startMockAuth0({ mode: 'html' });
    process.env.AUTH0_API_BASE_URL = htmlMock.apiBase;
    await expect(tools.list_roles({})).rejects.toThrow('非 JSON');

    const emptyMock = await startMockAuth0({ mode: '204' });
    process.env.AUTH0_API_BASE_URL = emptyMock.apiBase;
    const empty = await tools.list_roles({});
    expect(empty.roles).toEqual([]);

    expect(sanitizeAuth0Message('Bearer direct_mgmt_tok client_secret=abc')).toBe('Bearer *** client_secret=***');

    const okMock = await startMockAuth0();
    process.env.AUTH0_API_BASE_URL = okMock.apiBase;
    const rendered = await slots.panel.render({ state: {} });
    expect(rendered.badgeText).toBe('直连 Token');
    expect(JSON.stringify(rendered)).not.toContain('direct_mgmt_tok');

    const probed = await slots.panel.action('probe', {}, { state: {} });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.badgeText).toBe('1 条异常登录');
    expect(JSON.stringify(probed)).not.toContain('direct_mgmt_tok');
  });
});
