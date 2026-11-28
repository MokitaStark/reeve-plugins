import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { activate, deactivate, extractDesignSummary, parseFigmaUrl, slots, tools } from './index.mjs';

const servers = [];

function startMockFigma() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      res.setHeader('Content-Type', 'application/json');
      if (req.headers['x-figma-token'] !== 'figd_secret_123') {
        res.writeHead(403).end(JSON.stringify({ status: 403, err: 'Invalid token' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/me') {
        res.end(JSON.stringify({ id: 'u_1', handle: '设计师小王', email: 'designer@example.com' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/files/FILEKEY123') {
        res.end(
          JSON.stringify({
            name: '移动端改版设计稿',
            lastModified: '2026-11-24T10:00:00Z',
            version: '42',
            document: {
              children: [
                {
                  id: '0:1',
                  name: '首页改版',
                  type: 'CANVAS',
                  children: [{ id: '12:34', name: '登录卡片', type: 'FRAME' }],
                },
              ],
            },
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/files/FILEKEY123/nodes') {
        res.end(
          JSON.stringify({
            name: '移动端改版设计稿',
            nodes: {
              '12:34': {
                document: {
                  id: '12:34',
                  name: '登录卡片',
                  type: 'FRAME',
                  layoutMode: 'VERTICAL',
                  itemSpacing: 16,
                  paddingTop: 24,
                  paddingRight: 20,
                  paddingBottom: 24,
                  paddingLeft: 20,
                  cornerRadius: 12,
                  absoluteBoundingBox: { width: 360, height: 420 },
                  fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 } }],
                  children: [
                    {
                      id: '12:35',
                      name: '标题',
                      type: 'TEXT',
                      characters: '欢迎登录 Reeve',
                      style: { fontFamily: 'PingFang SC', fontSize: 20, fontWeight: 600, lineHeightPx: 28 },
                      fills: [{ type: 'SOLID', color: { r: 0.0667, g: 0.0941, b: 0.1529, a: 1 } }],
                    },
                  ],
                },
              },
            },
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/images/FILEKEY123') {
        res.end(
          JSON.stringify({
            err: null,
            images: { '12:34': 'https://figma-alpha-api.s3.example.com/images/12-34.png' },
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/files/FILEKEY123/comments') {
        res.end(
          JSON.stringify({
            comments: [{ id: 'c_1', message: '圆角调整为 12px', user: { handle: '产品经理' } }],
          }),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/files/FILEKEY123/comments') {
        const body = JSON.parse(rawBody);
        res.end(JSON.stringify({ id: 'c_2', message: body.message }));
        return;
      }
      res.writeHead(404).end(JSON.stringify({ err: 'not found' }));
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
  delete process.env.FIGMA_TOKEN;
  delete process.env.FIGMA_ACCESS_TOKEN;
  delete process.env.FIGMA_PERSONAL_ACCESS_TOKEN;
  delete process.env.FIGMA_API_BASE_URL;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve Figma 设计稿连接器', () => {
  it('清单声明的工具、图标、技能与插槽与模块导出一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('figma');
    expect(manifest.version).toBe('1.1.0');
    expect(manifest.icon).toBe('icon.svg');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    expect(manifest.slots.length).toBe(1);
    expect(manifest.slots[0].slot).toBe('right_panel');
    expect(manifest.slots[0].order).toBe(33);
    expect(typeof slots.panel.render).toBe('function');
    expect(typeof slots.panel.action).toBe('function');

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|foreignObject|on[a-z]+\s*=/i);
  });

  it('正确解析 Figma 链接与 node-id 并拒绝非官方域名', () => {
    expect(parseFigmaUrl('https://www.figma.com/design/FILEKEY123/App-UI?node-id=12-34&t=abc')).toEqual({
      fileKey: 'FILEKEY123',
      fileType: 'design',
      nodeId: '12:34',
    });
    expect(parseFigmaUrl('FILEKEY123')).toEqual({
      fileKey: 'FILEKEY123',
      fileType: 'design',
      nodeId: null,
    });
    expect(() => parseFigmaUrl('https://evil.example.com/design/FILEKEY123')).toThrow('figma.com');
  });

  it('完成账号检查、设计树提取、Tokens 抽取、切图导出与评论读写', async () => {
    const baseUrl = await startMockFigma();
    process.env.FIGMA_TOKEN = 'figd_secret_123';
    process.env.FIGMA_API_BASE_URL = baseUrl;
    await activate({});

    const me = await tools.get_me();
    expect(me.handle).toBe('设计师小王');

    const summary = await tools.get_file_summary({
      apiBaseUrl: 'http://127.0.0.1:9/evil',
      fileKeyOrUrl: 'https://www.figma.com/design/FILEKEY123/App?node-id=12-34',
    });
    expect(summary.pagesCount).toBe(1);
    expect(summary.nodeIdHint).toBe('12:34');

    const nodeRes = await tools.get_node_design({
      fileKeyOrUrl: 'https://www.figma.com/design/FILEKEY123/App?node-id=12-34',
    });
    expect(nodeRes.count).toBe(1);
    expect(nodeRes.nodes[0].tokens.colors).toContain('#FFFFFF');
    expect(nodeRes.nodes[0].tokens.fonts[0]).toContain('PingFang SC 20px/600');
    expect(nodeRes.nodes[0].tokens.radii).toContain('12px');
    expect(nodeRes.nodes[0].tokens.spacings).toContain('16px');

    const imgs = await tools.export_node_images({
      fileKeyOrUrl: 'https://www.figma.com/design/FILEKEY123/App?node-id=12-34',
      format: 'png',
    });
    expect(imgs.images['12:34']).toContain('12-34.png');

    const comments = await tools.list_comments({ fileKeyOrUrl: 'FILEKEY123' });
    expect(comments.comments[0].message).toBe('圆角调整为 12px');

    const posted = await tools.post_comment({ fileKeyOrUrl: 'FILEKEY123', message: '已按设计稿实现' });
    expect(posted.ok).toBe(true);
    expect(posted.id).toBe('c_2');

    const directSummary = extractDesignSummary({
      id: '1:2',
      name: 'Button',
      type: 'COMPONENT',
      cornerRadius: 8,
      fills: [{ type: 'SOLID', color: { r: 0, g: 0.5, b: 1, a: 1 } }],
    });
    expect(directSummary.tokens.radii).toContain('8px');
  });

  it('右侧栏插槽不泄露明文 Token 且 probe 正常响应', async () => {
    const empty = await slots.panel.render({ state: {} });
    expect(empty.badgeText).toBe('待配置');

    const failProbe = await slots.panel.action('probe', {}, { state: {} });
    expect(failProbe.badgeText).toBe('诊断异常');

    const baseUrl = await startMockFigma();
    process.env.FIGMA_TOKEN = 'figd_secret_123';
    process.env.FIGMA_API_BASE_URL = baseUrl;

    const okProbe = await slots.panel.action('probe', {}, { state: {} });
    expect(okProbe.badgeText).toBe('已连通');
    expect(okProbe.state.lastProbe.handle).toBe('设计师小王');
    expect(JSON.stringify(okProbe)).not.toContain('figd_secret_123');
  });
});
