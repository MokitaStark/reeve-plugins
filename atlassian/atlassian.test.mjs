import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { activate, adfToText, deactivate, slots, storageHtmlToMarkdown, tools } from './index.mjs';

const servers = [];

function startMockAtlassian() {
  let currentStatus = 'To Do';
  const expectedBasic = `Basic ${Buffer.from('dev@example.com:tok_atl_secret').toString('base64')}`;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      res.setHeader('Content-Type', 'application/json');
      if (req.headers.authorization !== expectedBasic) {
        res.writeHead(401).end(JSON.stringify({ message: 'Unauthorized' }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/rest/api/3/myself') {
        res.end(JSON.stringify({ displayName: '研发工程师', emailAddress: 'dev@example.com' }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/rest/api/3/search/jql') {
        res.end(
          JSON.stringify({
            total: 1,
            issues: [{ id: '100', key: 'REEVE-1', fields: { summary: '接入插件市场', status: { name: currentStatus }, issuetype: { name: 'Story' } } }],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/rest/api/3/issue/REEVE-1') {
        res.end(
          JSON.stringify({
            id: '100',
            key: 'REEVE-1',
            fields: {
              summary: '接入插件市场',
              status: { name: currentStatus },
              description: {
                type: 'doc',
                content: [{ type: 'paragraph', content: [{ type: 'text', text: '支持官方插件生态' }] }],
              },
              comment: { comments: [] },
            },
          }),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/rest/api/3/issue') {
        res.end(JSON.stringify({ id: '101', key: 'REEVE-2' }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/rest/api/3/issue/REEVE-1/comment') {
        res.end(JSON.stringify({ id: 'cm_1' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/rest/api/3/issue/REEVE-1/transitions') {
        res.end(JSON.stringify({ transitions: [{ id: '21', name: 'In Progress', to: { name: 'In Progress' } }] }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/rest/api/3/issue/REEVE-1/transitions') {
        currentStatus = 'In Progress';
        res.writeHead(204).end();
        return;
      }
      if (req.method === 'GET' && url.pathname === '/wiki/rest/api/content/search') {
        res.end(JSON.stringify({ results: [{ id: '9001', title: '系统架构总览', type: 'page', space: { key: 'ARCH' } }] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/wiki/rest/api/content/9001') {
        res.end(
          JSON.stringify({
            id: '9001',
            title: '系统架构总览',
            space: { key: 'ARCH' },
            version: { number: 3 },
            body: { storage: { value: '<h2>目标</h2><p>统一 <strong>Worker</strong> 协议</p><ul><li>零依赖</li></ul>' } },
          }),
        );
        return;
      }
      res.writeHead(404).end(JSON.stringify({ message: `not found: ${url.pathname}` }));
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
  delete process.env.ATLASSIAN_BASE_URL;
  delete process.env.CONFLUENCE_BASE_URL;
  delete process.env.ATLASSIAN_EMAIL;
  delete process.env.ATLASSIAN_API_TOKEN;
  delete process.env.ATLASSIAN_PAT;
  delete process.env.JIRA_API_VERSION;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve Jira 与 Confluence 协同连接器', () => {
  it('清单声明的工具、图标与插槽与模块导出一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('atlassian');
    expect(manifest.slots[0].order).toBe(37);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|foreignObject|on[a-z]+\s*=/i);
  });

  it('adfToText 与 storageHtmlToMarkdown 能正确转换正文结构', () => {
    expect(
      adfToText({
        type: 'doc',
        content: [
          { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '背景' }] },
          { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: '要点一' }] }] }] },
        ],
      }),
    ).toBe('## 背景\n\n- 要点一');
    expect(storageHtmlToMarkdown('<h2>规范</h2><p>详情</p><ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[const a = 1;]]></ac:plain-text-body></ac:structured-macro>')).toContain('```');
  });

  it('Jira JQL、单据读写流转与 Confluence 页面读写均正常', async () => {
    const baseUrl = await startMockAtlassian();
    process.env.ATLASSIAN_BASE_URL = baseUrl;
    process.env.ATLASSIAN_EMAIL = 'dev@example.com';
    process.env.ATLASSIAN_API_TOKEN = 'tok_atl_secret';
    await activate({});

    const found = await tools.search_jira_issues({ jql: 'project = REEVE' });
    expect(found.issues[0].key).toBe('REEVE-1');

    const issue = await tools.get_jira_issue({ issueKey: 'REEVE-1' });
    expect(issue.description).toContain('支持官方插件生态');

    const created = await tools.create_jira_issue({ projectKey: 'REEVE', summary: '新增文档', description: '说明' });
    expect(created.key).toBe('REEVE-2');

    const cm = await tools.add_jira_comment({ issueKey: 'REEVE-1', comment: '已联调通过' });
    expect(cm.commentId).toBe('cm_1');

    const tr = await tools.transition_jira_issue({ issueKey: 'REEVE-1', transitionNameOrId: 'In Progress' });
    expect(tr.toStatus).toBe('In Progress');

    const pages = await tools.search_confluence_pages({ cql: 'type = page' });
    expect(pages.pages[0].title).toBe('系统架构总览');

    const page = await tools.get_confluence_page({ pageId: '9001' });
    expect(page.markdown).toContain('## 目标');
    expect(page.markdown).toContain('- 零依赖');
  });

  it('右侧栏插槽脱敏 Token 并支持 probe 验证身份', async () => {
    const empty = await slots.panel.render({ state: {} });
    expect(empty.badgeText).toBe('待配置');

    const baseUrl = await startMockAtlassian();
    process.env.ATLASSIAN_BASE_URL = baseUrl;
    process.env.ATLASSIAN_EMAIL = 'dev@example.com';
    process.env.ATLASSIAN_API_TOKEN = 'tok_atl_secret';

    const okProbe = await slots.panel.action('probe', {}, { state: {} });
    expect(okProbe.badgeText).toBe('已连通');
    expect(okProbe.state.lastProbe.displayName).toBe('研发工程师');
    expect(JSON.stringify(okProbe)).not.toContain('tok_atl_secret');
  });

  it('拦截 SSRF 元数据/保留地址与 200 非 JSON 响应，并兼容 204 空响应', async () => {
    process.env.ATLASSIAN_EMAIL = 'dev@example.com';
    process.env.ATLASSIAN_API_TOKEN = 'tok_atl_secret';
    for (const badUrl of [
      'https://169.254.170.2',
      'https://100.100.100.200',
      'https://0.0.0.0',
      'https://[fe80::1]',
      'https://[::ffff:169.254.169.254]',
    ]) {
      process.env.ATLASSIAN_BASE_URL = badUrl;
      await expect(tools.search_jira_issues({ jql: 'project = DEMO' })).rejects.toThrow('元数据地址');
    }

    let mode = 'html';
    const srv = http.createServer((_req, res) => {
      if (mode === '204') {
        res.writeHead(204).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>SSO Login</html>');
    });
    const baseUrl = await new Promise((resolve) => {
      srv.listen(0, '127.0.0.1', () => {
        servers.push(srv);
        resolve(`http://127.0.0.1:${srv.address().port}`);
      });
    });
    process.env.ATLASSIAN_BASE_URL = baseUrl;
    await expect(tools.search_jira_issues({ jql: 'project = DEMO' })).rejects.toThrow('非 JSON');

    mode = '204';
    const empty = await tools.search_jira_issues({ jql: 'project = DEMO' });
    expect(empty.issues).toEqual([]);
  });
});
