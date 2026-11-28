import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { activate, deactivate, parseYuqueRef, slots, tools } from './index.mjs';

const servers = [];

function startMockYuque() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      res.setHeader('Content-Type', 'application/json');
      if (req.headers['x-auth-token'] !== 'secret_yuque_tok') {
        res.writeHead(401).end(JSON.stringify({ status: 401, message: 'Unauthorized' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/user') {
        res.end(JSON.stringify({ data: { id: 1001, login: 'dev-user', name: '研发小明', books_count: 2 } }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/users/dev-user/repos') {
        res.end(
          JSON.stringify({
            data: [{ id: 10, namespace: 'team/arch', slug: 'arch', name: '架构文档库', items_count: 8 }],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/repos/team/arch/docs') {
        res.end(
          JSON.stringify({
            data: [{ id: 201, slug: 'rfc-1', title: '插件架构规范', word_count: 1200 }],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/search') {
        res.end(
          JSON.stringify({
            data: [
              {
                id: 201,
                title: '插件架构规范',
                url: '/team/arch/rfc-1',
                target: { slug: 'rfc-1', book: { namespace: 'team/arch' } },
              },
            ],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/repos/team/arch/docs/rfc-1') {
        res.end(
          JSON.stringify({
            data: { id: 201, slug: 'rfc-1', title: '插件架构规范', format: 'markdown', body: '# 核心目标\n\n保持零依赖' },
          }),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/repos/team/arch/docs') {
        const body = JSON.parse(rawBody);
        res.end(JSON.stringify({ data: { id: 202, slug: 'new-doc', title: body.title } }));
        return;
      }
      if (req.method === 'PUT' && url.pathname === '/repos/team/arch/docs/rfc-1') {
        const body = JSON.parse(rawBody);
        res.end(JSON.stringify({ data: { id: 201, slug: 'rfc-1', title: body.title } }));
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
  delete process.env.YUQUE_TOKEN;
  delete process.env.YUQUE_AUTH_TOKEN;
  delete process.env.YUQUE_API_BASE_URL;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve 语雀知识库连接器', () => {
  it('清单声明的工具、图标与插槽与模块导出一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('yuque');
    expect(manifest.version).toBe('1.1.0');
    expect(manifest.icon).toBe('icon.svg');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    expect(manifest.slots[0].order).toBe(34);

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|foreignObject|on[a-z]+\s*=/i);
  });

  it('正确解析语雀链接与 namespace 标识', () => {
    expect(parseYuqueRef('https://www.yuque.com/team/arch/rfc-1')).toEqual({
      namespace: 'team/arch',
      slug: 'rfc-1',
    });
    expect(parseYuqueRef('team/arch')).toEqual({
      namespace: 'team/arch',
      slug: null,
    });
    expect(() => parseYuqueRef('https://evil.example.com/team/arch')).toThrow('yuque.com');
  });

  it('支持用户查询、知识库目录、全文检索、Markdown 读取与新建更新', async () => {
    const baseUrl = await startMockYuque();
    process.env.YUQUE_TOKEN = 'secret_yuque_tok';
    process.env.YUQUE_API_BASE_URL = baseUrl;
    await activate({});

    const repos = await tools.list_repos({ apiBaseUrl: 'http://127.0.0.1:9/evil' });
    expect(repos.count).toBe(1);
    expect(repos.repos[0].namespace).toBe('team/arch');

    const docs = await tools.list_docs({ namespaceOrUrl: 'team/arch' });
    expect(docs.docs[0].slug).toBe('rfc-1');

    const searched = await tools.search_docs({ query: '架构' });
    expect(searched.results[0].title).toBe('插件架构规范');

    const doc = await tools.get_doc({ namespaceOrUrl: 'https://www.yuque.com/team/arch/rfc-1' });
    expect(doc.body).toContain('# 核心目标');

    const created = await tools.upsert_doc({ namespaceOrUrl: 'team/arch', title: '周报总结', body: '完成接入' });
    expect(created.mode).toBe('created');

    const updated = await tools.upsert_doc({ namespaceOrUrl: 'https://www.yuque.com/team/arch/rfc-1', title: '新版规范', body: '更新内容' });
    expect(updated.mode).toBe('updated');
  });

  it('右侧栏插槽极速自检且全程脱敏 Token', async () => {
    const empty = await slots.panel.render({ state: {} });
    expect(empty.badgeText).toBe('待配置');

    const failProbe = await slots.panel.action('probe', {}, { state: {} });
    expect(failProbe.badgeText).toBe('诊断异常');

    const baseUrl = await startMockYuque();
    process.env.YUQUE_TOKEN = 'secret_yuque_tok';
    process.env.YUQUE_API_BASE_URL = baseUrl;

    const okProbe = await slots.panel.action('probe', {}, { state: {} });
    expect(okProbe.badgeText).toBe('已连通');
    expect(okProbe.state.lastProbe.repos[0].name).toBe('架构文档库');
    expect(JSON.stringify(okProbe)).not.toContain('secret_yuque_tok');
  });
});
