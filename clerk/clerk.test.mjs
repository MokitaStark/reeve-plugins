import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { activate, deactivate, sanitizeClerkMessage, slots, tools } from './index.mjs';

const servers = [];

function startMockClerk(options = {}) {
  let revoked = false;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      if (options.mode === 'html') {
        res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html><body>Proxy Login</body></html>');
        return;
      }
      if (options.mode === '204') {
        res.writeHead(204).end();
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      if (req.headers.authorization !== 'Bearer sk_test_clerk_secret_999') {
        res.writeHead(401).end(
          JSON.stringify({
            errors: [{ code: 'authentication_invalid', message: 'Invalid key sk_test_clerk_secret_999' }],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/users') {
        res.end(
          JSON.stringify([
            {
              id: 'user_1',
              username: 'alice',
              first_name: 'Alice',
              last_name: 'Chen',
              primary_email_address_id: 'idn_1',
              email_addresses: [{ id: 'idn_1', email_address: 'alice@example.com', verification: { status: 'verified' } }],
              banned: false,
              locked: false,
              two_factor_enabled: true,
              last_sign_in_at: 1732900000000,
              created_at: 1732000000000,
            },
          ]),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/users/user_1') {
        res.end(
          JSON.stringify({
            id: 'user_1',
            username: 'alice',
            first_name: 'Alice',
            last_name: 'Chen',
            primary_email_address_id: 'idn_1',
            email_addresses: [{ id: 'idn_1', email_address: 'alice@example.com', verification: { status: 'verified' } }],
            external_accounts: [
              { id: 'ext_1', provider: 'oauth_github', email_address: 'alice@example.com', verification: { status: 'verified' } },
            ],
            public_metadata: { tier: 'pro' },
            private_metadata: { internalSecret: 'never-expose' },
            two_factor_enabled: true,
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/organizations') {
        res.end(
          JSON.stringify({
            total_count: 1,
            data: [{ id: 'org_1', name: 'Reeve Team', slug: 'reeve-team', members_count: 5, created_at: 1732000000000 }],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/organizations/org_1/memberships') {
        res.end(
          JSON.stringify({
            total_count: 1,
            data: [
              {
                id: 'orgmem_1',
                role: 'org:admin',
                public_user_data: { user_id: 'user_1', identifier: 'alice@example.com', first_name: 'Alice', last_name: 'Chen' },
                created_at: 1732000000000,
              },
            ],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/sessions') {
        res.end(
          JSON.stringify([
            {
              id: 'sess_1',
              user_id: 'user_1',
              client_id: 'client_1',
              status: revoked ? 'revoked' : 'active',
              last_active_at: 1732900000000,
              expire_at: 1733500000000,
            },
          ]),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/sessions/sess_1/revoke') {
        revoked = true;
        res.end(JSON.stringify({ id: 'sess_1', user_id: 'user_1', status: 'revoked' }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/organizations/org_1/invitations') {
        const body = JSON.parse(rawBody);
        res.end(
          JSON.stringify({
            id: 'orginv_1',
            organization_id: 'org_1',
            email_address: body.email_address,
            role: body.role,
            status: 'pending',
            created_at: 1732900001000,
          }),
        );
        return;
      }
      res.writeHead(404).end(JSON.stringify({ errors: [{ message: 'not found' }] }));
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
  delete process.env.CLERK_SECRET_KEY;
  delete process.env.CLERK_API_KEY;
  delete process.env.CLERK_API_BASE_URL;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve Clerk 身份认证连接器', () => {
  it('清单声明的工具、权限、图标、技能与插槽与模块导出一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.id).toBe('clerk');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.engines?.reeve).toBe('>=0.1.020');
    expect(manifest.permissions).toEqual(['network:api.clerk.com']);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    expect(manifest.tools.find((t) => t.name === 'revoke_session')?.readOnly).toBe(false);
    expect(manifest.tools.find((t) => t.name === 'create_organization_invitation')?.readOnly).toBe(false);
    expect(manifest.slots[0].slot).toBe('right_panel');
    expect(manifest.slots[0].order).toBe(56);
    expect(manifest.skills[0].content).toContain('plugin_clerk__list_users');

    const svgPath = path.join(import.meta.dir, manifest.icon);
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|<style|foreignObject|on[a-z]+\s*=/i);
  });

  it('完成用户、组织成员、会话查询及受控吊销与组织邀请闭环', async () => {
    const baseUrl = await startMockClerk();
    process.env.CLERK_SECRET_KEY = 'sk_test_clerk_secret_999';
    process.env.CLERK_API_BASE_URL = baseUrl;
    await activate({});

    const users = await tools.list_users({ query: 'alice', limit: 10 });
    expect(users.count).toBe(1);
    expect(users.users[0].primaryEmail).toBe('alice@example.com');

    const detail = await tools.get_user({ userId: 'user_1' });
    expect(detail.user.externalAccounts[0].provider).toBe('oauth_github');
    expect(detail.user.private_metadata).toBeUndefined();

    const orgs = await tools.list_organizations({ query: 'reeve' });
    expect(orgs.totalCount).toBe(1);
    expect(orgs.organizations[0].membersCount).toBe(5);

    const members = await tools.list_organization_members({ organizationId: 'org_1' });
    expect(members.members[0].role).toBe('org:admin');

    const sessions = await tools.list_sessions({ userId: 'user_1', status: 'active' });
    expect(sessions.sessions[0].status).toBe('active');

    const revoked = await tools.revoke_session({ sessionId: 'sess_1' });
    expect(revoked.ok).toBe(true);
    expect(revoked.session.status).toBe('revoked');

    const invited = await tools.create_organization_invitation({
      organizationId: 'org_1',
      emailAddress: 'bob@example.com',
      role: 'org:member',
      redirectUrl: 'https://app.example.com/welcome',
    });
    expect(invited.ok).toBe(true);
    expect(invited.invitation.emailAddress).toBe('bob@example.com');
  });

  it('纵深拦截 SSRF 元数据/保留地址、200 非 JSON 响应，兼容 204 并脱敏凭据与侧栏插槽', async () => {
    process.env.CLERK_SECRET_KEY = 'sk_test_clerk_secret_999';
    for (const badUrl of [
      'https://169.254.169.254/v1',
      'https://169.254.170.2/v1',
      'https://100.100.100.200/v1',
      'https://metadata.google.internal/v1',
      'https://metadata.goog/v1',
      'https://0.0.0.0/v1',
      'https://[fe80::1]/v1',
      'https://[::ffff:169.254.169.254]/v1',
    ]) {
      process.env.CLERK_API_BASE_URL = badUrl;
      await expect(tools.list_users({})).rejects.toThrow('元数据地址');
    }

    process.env.CLERK_API_BASE_URL = await startMockClerk({ mode: 'html' });
    await expect(tools.list_users({})).rejects.toThrow('非 JSON');

    process.env.CLERK_API_BASE_URL = await startMockClerk({ mode: '204' });
    const empty = await tools.list_users({});
    expect(empty.users).toEqual([]);

    // 鉴权失败报错不泄露明文密钥
    process.env.CLERK_API_BASE_URL = await startMockClerk();
    process.env.CLERK_SECRET_KEY = 'sk_test_wrong_key_123';
    try {
      await tools.list_users({});
      throw new Error('should fail');
    } catch (err) {
      expect(err.message).toContain('401');
      expect(err.message).not.toContain('sk_test_clerk_secret_999');
      expect(err.message).not.toContain('sk_test_wrong_key_123');
    }
    expect(sanitizeClerkMessage('Bearer sk_live_abc123456')).toBe('Bearer ***');

    // 右侧栏插槽脱敏与 probe
    process.env.CLERK_SECRET_KEY = 'sk_test_clerk_secret_999';
    const rendered = await slots.panel.render({ state: {} });
    expect(rendered.badgeText).toBe('测试环境');
    expect(JSON.stringify(rendered)).not.toContain('sk_test_clerk_secret_999');

    const probed = await slots.panel.action('probe', {}, { state: {} });
    expect(probed.badgeText).toBe('已连通');
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.userSampleCount).toBe(1);
    expect(JSON.stringify(probed)).not.toContain('sk_test_clerk_secret_999');
  });

  it('manifest.auth 声明式授权配置合规且环境变量名与源码一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    const src = readFileSync(path.join(import.meta.dir, 'index.mjs'), 'utf8');
    const auth = manifest.auth;
    expect(auth && typeof auth === 'object').toBe(true);
    expect(Array.isArray(auth.methods)).toBe(true);
    expect(auth.methods.length).toBeGreaterThanOrEqual(1);
    expect(auth.methods.length).toBeLessThanOrEqual(6);
    if (auth.docsUrl) {
      expect(new URL(auth.docsUrl).protocol).toBe('https:');
    }
    const ids = new Set();
    const providers = new Set(['wrangler', 'gh', 'vercel', 'supabase', 'gcloud', 'railway', 'flyctl', 'firebase', 'eas']);
    for (const m of auth.methods) {
      expect(m.id).toMatch(/^[a-z0-9][a-z0-9_-]{0,47}$/);
      expect(ids.has(m.id)).toBe(false);
      ids.add(m.id);
      expect(['cli_session', 'oauth2', 'token']).toContain(m.type);
      if (m.setupUrl) expect(new URL(m.setupUrl).protocol).toBe('https:');
      if (m.type === 'cli_session') {
        expect(providers.has(m.cli?.provider)).toBe(true);
        expect(m.cli?.targetEnv).toMatch(/^[A-Z][A-Z0-9_]{1,63}$/);
        expect(src).toContain(m.cli.targetEnv);
      }
      if (m.type === 'oauth2') {
        expect(new URL(m.oauth2?.authUrl).protocol).toBe('https:');
        expect(new URL(m.oauth2?.tokenUrl).protocol).toBe('https:');
        expect(m.oauth2?.accessTokenEnv).toMatch(/^[A-Z][A-Z0-9_]{1,63}$/);
        expect(src).toContain(m.oauth2.accessTokenEnv);
      }
      for (const f of m.fields || []) {
        expect(f.key).toMatch(/^[a-z0-9][a-z0-9_-]{0,47}$/);
        expect(f.env).toMatch(/^[A-Z][A-Z0-9_]{1,63}$/);
        expect(src).toContain(f.env);
      }
    }
    if (auth.defaultMethod) {
      expect(ids.has(auth.defaultMethod)).toBe(true);
    }
  });
});

