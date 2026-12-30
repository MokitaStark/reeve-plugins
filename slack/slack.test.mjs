import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { activate, deactivate, slots, tools } from './index.mjs';

const servers = [];

function startMockSlack() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.headers.authorization !== 'Bearer xoxb-test') {
        res.end(JSON.stringify({ ok: false, error: 'invalid_auth' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/conversations.list') {
        res.end(JSON.stringify({ ok: true, channels: [{ id: 'C1', name: 'dev-ops', is_private: false, num_members: 12 }] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/conversations.history') {
        res.end(JSON.stringify({ ok: true, messages: [{ ts: '1700.1', user: 'U1', text: 'Deploy finished' }] }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/chat.postMessage') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.end(JSON.stringify({ ok: true, channel: body.channel, ts: '1700.2', username: body.username || null, icon_url: body.icon_url || null }));
        return;
      }
      res.writeHead(404).end(JSON.stringify({ ok: false, error: 'not_found' }));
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
  delete process.env.SLACK_BOT_TOKEN;
  delete process.env.SLACK_API_BASE_URL;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve Slack 消息协同连接器', () => {
  it('清单声明的工具、图标与插槽与插件导出完全一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('slack');
    expect(manifest.version).toBe('1.1.0');
    expect(manifest.icon).toBe('icon.svg');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());

    expect(Array.isArray(manifest.slots)).toBe(true);
    expect(manifest.slots.length).toBe(1);
    expect(manifest.slots[0].id).toBe('panel');
    expect(manifest.slots[0].slot).toBe('right_panel');
    expect(typeof slots.panel.render).toBe('function');
    expect(typeof slots.panel.action).toBe('function');

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|foreignObject|on[a-z]+\s*=/i);
  });

  it('完成频道读取与消息发送（忽略工具参数 apiBaseUrl）', async () => {
    const apiBaseUrl = await startMockSlack();
    process.env.SLACK_BOT_TOKEN = 'xoxb-test';
    process.env.SLACK_API_BASE_URL = apiBaseUrl;
    await activate({});

    const chans = await tools.list_channels({ apiBaseUrl: 'http://127.0.0.1:9/evil' });
    expect(chans.channels[0].name).toBe('dev-ops');

    const msgs = await tools.read_messages({ channel: 'C1' });
    expect(msgs.messages[0].text).toBe('Deploy finished');

    const post = await tools.post_message({ channel: 'C1', text: 'All green', username: '架构助手', iconUrl: 'https://example.com/a.png' });
    expect(post.ok).toBe(true);
    expect(post.ts).toBe('1700.2');
  });

  it('右侧栏插槽首屏极速自检不泄露令牌，且 probe 支持频道探测与错误兜底', async () => {
    const unauthRender = await slots.panel.render({ state: {} });
    expect(unauthRender.badgeText).toBe('待配置');

    const failProbe = await slots.panel.action('probe', {}, { state: {} });
    expect(failProbe.badgeText).toBe('诊断异常');
    expect(failProbe.state.lastProbe.ok).toBe(false);

    const apiBaseUrl = await startMockSlack();
    process.env.SLACK_BOT_TOKEN = 'xoxb-test';
    process.env.SLACK_API_BASE_URL = apiBaseUrl;

    const readyRender = await slots.panel.render({ state: {} });
    expect(readyRender.badgeText).toBe('令牌就绪');
    expect(JSON.stringify(readyRender)).not.toContain('xoxb-test');

    const okProbe = await slots.panel.action('probe', {}, { state: {} });
    expect(okProbe.badgeText).toBe('已连通');
    expect(okProbe.state.lastProbe.ok).toBe(true);
    expect(okProbe.state.lastProbe.channels[0].name).toBe('dev-ops');
    expect(JSON.stringify(okProbe)).not.toContain('xoxb-test');
  });

  it('拦截 SSRF 元数据/保留地址并在 200 返回非 JSON 时明确报错', async () => {
    process.env.SLACK_BOT_TOKEN = 'xoxb-test';
    for (const badUrl of [
      'https://169.254.170.2/api',
      'https://100.100.100.200/api',
      'https://0.0.0.0/api',
      'https://[fe80::1]/api',
      'https://[::ffff:169.254.169.254]/api',
    ]) {
      process.env.SLACK_API_BASE_URL = badUrl;
      await expect(tools.list_channels({})).rejects.toThrow('元数据地址');
    }

    const htmlSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>Proxy Login</html>');
    });
    const htmlBase = await new Promise((resolve) => {
      htmlSrv.listen(0, '127.0.0.1', () => {
        servers.push(htmlSrv);
        resolve(`http://127.0.0.1:${htmlSrv.address().port}`);
      });
    });
    process.env.SLACK_API_BASE_URL = htmlBase;
    await expect(tools.list_channels({})).rejects.toThrow('非 JSON');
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
    expect(auth.defaultMethod).toBe('api-token');
    const oauth = auth.methods.find((m) => m.id === 'oauth2');
    expect(oauth.oauth2.scopeSeparator).toBe(',');
    expect(oauth.oauth2.redirectPort).toBe(43825);
    expect(oauth.oauth2.scopes).toContain('groups:read');
    expect(oauth.oauth2.scopes).toContain('groups:history');
  });
});

