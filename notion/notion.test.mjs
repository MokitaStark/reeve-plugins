import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { activate, deactivate, slots, tools } from './index.mjs';

const servers = [];

function startMockNotion() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.headers.authorization !== 'Bearer secret_notion') {
        res.writeHead(401).end(JSON.stringify({ message: 'Unauthorized' }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/search') {
        res.end(
          JSON.stringify({
            results: [{ id: 'pg_1', object: 'page', properties: { Name: { type: 'title', title: [{ plain_text: '架构设计' }] } } }],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/pages/pg_1') {
        res.end(JSON.stringify({ id: 'pg_1', properties: { Name: { type: 'title', title: [{ plain_text: '架构设计' }] } } }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/blocks/pg_1/children') {
        res.end(
          JSON.stringify({
            results: [
              { type: 'heading_2', heading_2: { rich_text: [{ plain_text: '目标' }] } },
              { type: 'paragraph', paragraph: { rich_text: [{ plain_text: '零外部依赖插件体系' }] } },
            ],
          }),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/databases/db_1/query') {
        res.end(JSON.stringify({ results: [{ id: 'row_1', properties: { Title: { type: 'title', title: [{ plain_text: '需求 A' }] } } }] }));
        return;
      }
      if (req.method === 'PATCH' && url.pathname === '/blocks/pg_1/children') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.end(JSON.stringify({ results: body.children }));
        return;
      }
      res.writeHead(404).end(JSON.stringify({ message: 'not found' }));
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
  delete process.env.NOTION_TOKEN;
  delete process.env.NOTION_API_KEY;
  delete process.env.NOTION_API_BASE_URL;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve Notion 知识库连接器', () => {
  it('清单声明的工具、图标与插槽与插件导出完全一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('notion');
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

  it('完成搜索、Markdown 读取、数据库查询与段落追加（忽略工具参数 apiBaseUrl）', async () => {
    const apiBaseUrl = await startMockNotion();
    process.env.NOTION_TOKEN = 'secret_notion';
    process.env.NOTION_API_BASE_URL = apiBaseUrl;
    await activate({});

    const s = await tools.search({ apiBaseUrl: 'http://127.0.0.1:9/evil', query: '架构' });
    expect(s.results[0].title).toBe('架构设计');

    const md = await tools.get_page_markdown({ pageId: 'pg_1' });
    expect(md.markdown).toContain('## 目标');
    expect(md.markdown).toContain('零外部依赖插件体系');

    const db = await tools.query_database({ databaseId: 'db_1' });
    expect(db.items[0].title).toBe('需求 A');

    const app = await tools.append_paragraph({ pageId: 'pg_1', text: '第一行\n第二行' });
    expect(app.appendedCount).toBe(2);
  });

  it('右侧栏插槽首屏极速渲染不泄露令牌，且 probe 诊断能优雅处理成功与异常', async () => {
    // 1. 未配置令牌时首屏渲染与 probe 兜底
    const initRender = await slots.panel.render({ state: {} });
    expect(initRender.badgeText).toBe('待配置');
    expect(initRender.view.type).toBe('column');

    const failProbe = await slots.panel.action('probe', {}, { state: {} });
    expect(failProbe.badgeText).toBe('诊断异常');
    expect(failProbe.state.lastProbe.ok).toBe(false);
    expect(failProbe.toast).toContain('缺少 Notion 访问令牌');

    // 2. 配置令牌后验证不泄露明文且 probe 正常检索
    const apiBaseUrl = await startMockNotion();
    process.env.NOTION_TOKEN = 'secret_notion';
    process.env.NOTION_API_BASE_URL = apiBaseUrl;

    const readyRender = await slots.panel.render({ state: {} });
    expect(readyRender.badgeText).toBe('凭据就绪');
    expect(JSON.stringify(readyRender)).not.toContain('secret_notion');

    const okProbe = await slots.panel.action('probe', {}, { state: {} });
    expect(okProbe.badgeText).toBe('已连通');
    expect(okProbe.state.lastProbe.ok).toBe(true);
    expect(okProbe.state.lastProbe.count).toBe(1);
    expect(okProbe.state.lastProbe.items[0].title).toBe('架构设计');
    expect(JSON.stringify(okProbe)).not.toContain('secret_notion');
  });

  it('拦截 SSRF 元数据/保留地址并在 200 返回非 JSON 时明确报错', async () => {
    process.env.NOTION_TOKEN = 'secret_notion';
    for (const badUrl of [
      'https://169.254.170.2/v1',
      'https://100.100.100.200/v1',
      'https://0.0.0.0/v1',
      'https://[fe80::1]/v1',
      'https://[::ffff:169.254.169.254]/v1',
    ]) {
      process.env.NOTION_API_BASE_URL = badUrl;
      await expect(tools.search({ query: 'test' })).rejects.toThrow('元数据地址');
    }

    const htmlSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>Proxy</html>');
    });
    const htmlBase = await new Promise((resolve) => {
      htmlSrv.listen(0, '127.0.0.1', () => {
        servers.push(htmlSrv);
        resolve(`http://127.0.0.1:${htmlSrv.address().port}`);
      });
    });
    process.env.NOTION_API_BASE_URL = htmlBase;
    await expect(tools.search({ query: 'test' })).rejects.toThrow('非 JSON');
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
    expect(oauth.oauth2.tokenAuthMethod).toBe('basic');
    expect(oauth.oauth2.tokenContentType).toBe('json');
    expect(oauth.oauth2.redirectPort).toBe(43825);
  });

  it('NOTION_API_KEY 优先于旧别名 NOTION_TOKEN', async () => {
    let seenAuth = '';
    const srv = http.createServer((req, res) => {
      seenAuth = req.headers.authorization || '';
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ results: [] }));
    });
    const baseUrl = await new Promise((resolve) => {
      srv.listen(0, '127.0.0.1', () => {
        servers.push(srv);
        resolve(`http://127.0.0.1:${srv.address().port}`);
      });
    });

    process.env.NOTION_API_BASE_URL = baseUrl;
    process.env.NOTION_TOKEN = 'ntn_old_alias';
    process.env.NOTION_API_KEY = 'ntn_primary_vault_key';
    try {
      await tools.search({ query: 'roadmap' });
      expect(seenAuth).toBe('Bearer ntn_primary_vault_key');
      const rendered = await slots.panel.render({ state: {} });
      expect(JSON.stringify(rendered.view)).toContain('NOTION_API_KEY');
    } finally {
      delete process.env.NOTION_API_KEY;
      delete process.env.NOTION_TOKEN;
      delete process.env.NOTION_API_BASE_URL;
    }
  });
});

