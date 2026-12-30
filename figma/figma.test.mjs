import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { activate, deactivate, extractDesignSummary, parseFigmaUrl, slots, tools } from './index.mjs';

const servers = [];
const tempDirs = [];

function createTempWorkspace() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-figma-test-'));
  tempDirs.push(dir);
  return dir;
}

function makeValidPngBuffer(width = 360, height = 420) {
  const buf = Buffer.alloc(32);
  // PNG 魔数
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  // IHDR 块长度 (13) + 类型 ('IHDR') + 宽高
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function startMockFigma(options = {}) {
  const imageRequests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');

      // 模拟第三方 CDN / S3 图片下载端点（不要求 X-Figma-Token，用于验证不泄露令牌）
      if (req.method === 'GET' && url.pathname === '/cdn/valid-baseline.png') {
        imageRequests.push({
          path: url.pathname,
          rawUrl: req.url || '',
          hasFigmaToken: Boolean(req.headers['x-figma-token']),
        });
        res.setHeader('Content-Type', 'image/png');
        res.end(makeValidPngBuffer(480, 320));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/cdn/bad-ihdr.png') {
        imageRequests.push({ path: url.pathname, hasFigmaToken: Boolean(req.headers['x-figma-token']) });
        const bad = makeValidPngBuffer(480, 320);
        bad.writeUInt32BE(99, 8);
        res.setHeader('Content-Type', 'image/png');
        res.end(bad);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/cdn/fake-html.png') {
        imageRequests.push({ path: url.pathname, hasFigmaToken: Boolean(req.headers['x-figma-token']) });
        res.setHeader('Content-Type', 'text/html');
        res.end('<html><body>403 Forbidden</body></html>');
        return;
      }

      if (options.returnHtmlOn200 && req.method === 'GET' && url.pathname === '/me') {
        res.setHeader('Content-Type', 'text/html');
        res.end('<html><body>SSO Login</body></html>');
        return;
      }

      res.setHeader('Content-Type', 'application/json');
      if (req.headers['x-figma-token'] !== 'figd_secret_123') {
        res.writeHead(403).end(JSON.stringify({ status: 403, err: 'Invalid token' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/me') {
        res.end(JSON.stringify({ id: 'u_1', handle: '设计师小王', email: 'designer@example.com' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/files/FILEKEY123/variables/local') {
        if (options.variablesStatus && options.variablesStatus !== 200) {
          res.writeHead(options.variablesStatus).end(JSON.stringify({ status: options.variablesStatus, err: 'Missing file_variables:read scope' }));
          return;
        }
        res.end(
          JSON.stringify({
            status: 200,
            error: false,
            meta: {
              variableCollections: {
                'col:1': { id: 'col:1', name: 'Theme', defaultModeId: 'mode:light', modes: [{ modeId: 'mode:light', name: 'Light' }] },
              },
              variables: {
                'var:raw-blue': {
                  id: 'var:raw-blue',
                  name: 'palette/blue-500',
                  variableCollectionId: 'col:1',
                  resolvedType: 'COLOR',
                  valuesByMode: { 'mode:light': { r: 0.231, g: 0.51, b: 0.965, a: 1 } },
                  description: '基础蓝色',
                },
                'var:brand-primary': {
                  id: 'var:brand-primary',
                  name: 'brand/primary',
                  variableCollectionId: 'col:1',
                  resolvedType: 'COLOR',
                  valuesByMode: { 'mode:light': { type: 'VARIABLE_ALIAS', id: 'var:raw-blue' } },
                },
                'var:cycle-a': {
                  id: 'var:cycle-a',
                  name: 'cycle/a',
                  variableCollectionId: 'col:1',
                  resolvedType: 'COLOR',
                  valuesByMode: { 'mode:light': { type: 'VARIABLE_ALIAS', id: 'var:cycle-b' } },
                },
                'var:cycle-b': {
                  id: 'var:cycle-b',
                  name: 'cycle/b',
                  variableCollectionId: 'col:1',
                  resolvedType: 'COLOR',
                  valuesByMode: { 'mode:light': { type: 'VARIABLE_ALIAS', id: 'var:cycle-a' } },
                },
                'var:gap-md': {
                  id: 'var:gap-md',
                  name: 'spacing/md',
                  variableCollectionId: 'col:1',
                  resolvedType: 'FLOAT',
                  scopes: ['GAP'],
                  valuesByMode: { 'mode:light': 16 },
                },
                'var:radius-card': {
                  id: 'var:radius-card',
                  name: 'radius/card',
                  variableCollectionId: 'col:1',
                  resolvedType: 'FLOAT',
                  scopes: ['CORNER_RADIUS'],
                  valuesByMode: { 'mode:light': 12 },
                },
              },
            },
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/files/FILEKEY123/styles') {
        res.end(
          JSON.stringify({
            meta: {
              styles: [
                { node_id: 's:fill-surface', name: 'Surface/Card', style_type: 'FILL', description: '卡片底色' },
                { node_id: 's:text-title', name: 'Heading/Title', style_type: 'TEXT', description: '主标题' },
              ],
            },
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/files/FILEKEY123') {
        res.end(
          JSON.stringify({
            name: '移动端改版设计稿',
            lastModified: '2026-11-24T10:00:00Z',
            version: '42',
            document: {
              id: '0:0',
              name: 'Document',
              type: 'DOCUMENT',
              children: [
                {
                  id: '0:1',
                  name: '首页改版',
                  type: 'CANVAS',
                  children: [
                    {
                      id: '12:34',
                      name: '登录卡片',
                      type: 'FRAME',
                      layoutMode: 'VERTICAL',
                      itemSpacing: 20,
                      cornerRadius: 12,
                      styles: { fill: 's:fill-surface' },
                      fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 } }],
                      effects: [
                        {
                          type: 'DROP_SHADOW',
                          visible: true,
                          offset: { x: 0, y: 4 },
                          radius: 12,
                          spread: 0,
                          color: { r: 0, g: 0, b: 0, a: 0.1 },
                        },
                      ],
                    },
                  ],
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
                  styles: { fill: 's:fill-surface' },
                  fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 } }],
                  effects: [
                    {
                      type: 'DROP_SHADOW',
                      visible: true,
                      offset: { x: 0, y: 4 },
                      radius: 16,
                      spread: 0,
                      color: { r: 0, g: 0, b: 0, a: 0.12 },
                    },
                  ],
                  children: [
                    {
                      id: '12:35',
                      name: '标题',
                      type: 'TEXT',
                      characters: '欢迎登录 Reeve',
                      styles: { text: 's:text-title' },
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
        const port = server.address().port;
        const imgEndpoint = options.fakeHtmlImage
          ? '/cdn/fake-html.png'
          : options.badIhdrImage
            ? '/cdn/bad-ihdr.png'
            : options.presignedTrailingSlash
              ? '/cdn/valid-baseline.png?X-Amz-Signature=sig_secret_abc/'
              : '/cdn/valid-baseline.png';
        const resolvedImgUrl = options.customImageUrl
          ? options.customImageUrl
          : options.externalS3Url
            ? 'https://figma-alpha-api.s3.example.com/images/12-34.png'
            : `http://127.0.0.1:${port}${imgEndpoint}`;
        res.end(
          JSON.stringify({
            err: null,
            images: {
              '12:34': resolvedImgUrl,
            },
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
      const baseUrl = `http://127.0.0.1:${server.address().port}`;
      server._baseUrl = baseUrl;
      server._imageRequests = imageRequests;
      resolve(baseUrl);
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
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Reeve Figma 设计稿连接器', () => {
  it('清单声明的工具、图标、技能与插槽与模块导出一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('figma');
    expect(manifest.version).toBe('1.2.0');
    expect(manifest.icon).toBe('icon.svg');
    expect(manifest.permissions).toEqual(['network:api.figma.com', 'network:*.figma.com', 'network:*.amazonaws.com', 'fs:project-read', 'fs:project-write']);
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
    const baseUrl = await startMockFigma({ externalS3Url: true });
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

  it('export_design_tokens 支持 Variables 优先、Alias 防环与协议合规输出', async () => {
    const ws = createTempWorkspace();
    const baseUrl = await startMockFigma({ variablesStatus: 200 });
    process.env.FIGMA_TOKEN = 'figd_secret_123';
    process.env.FIGMA_API_BASE_URL = baseUrl;
    await activate({ project: { rootPath: ws } });

    const res = await tools.export_design_tokens({
      fileKeyOrUrl: 'https://www.figma.com/design/FILEKEY123/App?node-id=12-34',
    });
    expect(res.ok).toBe(true);
    expect(res.path).toBe('.reeve/design-tokens.json');
    expect(res.sourcesUsed.variables).toBe(true);
    expect(res.sourcesUsed.styles).toBe(true);
    expect(res.sourcesUsed.nodes).toBe(true);
    expect(res.variablesFallbackReason).toBeNull();

    const saved = JSON.parse(readFileSync(path.join(ws, '.reeve', 'design-tokens.json'), 'utf8'));
    expect(saved.schemaVersion).toBe('1.0');
    expect(saved.rawJson).toBeUndefined();
    expect(saved.colors.find((c) => c.name === 'brand-primary')?.value).toBe('#3B82F6');
    expect(saved.colors.find((c) => c.name === 'surface-card')?.value).toBe('#FFFFFF');
    expect(saved.typography.find((t) => t.name === 'heading-title')?.value).toBe('20px / 600 PingFang SC');
    expect(saved.spacing.every((s) => s.type === 'dimension')).toBe(true);
    expect(saved.radii.some((r) => r.value === '12px' && r.type === 'radius')).toBe(true);
    expect(saved.shadows.length).toBeGreaterThan(0);
    expect(saved.shadows[0].type).toBe('shadow');
  });

  it('export_design_tokens 在 Variables 403 时自动降级并在无 node-id 时扫描全文件', async () => {
    const ws = createTempWorkspace();
    const baseUrl = await startMockFigma({ variablesStatus: 403 });
    process.env.FIGMA_TOKEN = 'figd_secret_123';
    process.env.FIGMA_API_BASE_URL = baseUrl;
    await activate({ project: { rootPath: ws } });

    const res = await tools.export_design_tokens({
      fileKeyOrUrl: 'https://www.figma.com/design/FILEKEY123/App',
    });
    expect(res.ok).toBe(true);
    expect(res.sourcesUsed.variables).toBe(false);
    expect(res.sourcesUsed.nodes).toBe(true);
    expect(res.variablesFallbackReason).toContain('403');
    expect(res.variablesFallbackReason).not.toContain('figd_secret_123');

    const saved = JSON.parse(readFileSync(path.join(ws, '.reeve', 'design-tokens.json'), 'utf8'));
    expect(saved.colors.find((c) => c.name === 'surface-card')?.value).toBe('#FFFFFF');
    expect(saved.spacing.some((s) => s.value === '20px' && s.type === 'dimension')).toBe(true);
  });

  it('export_design_tokens 正确处理 merge / overwrite 与损坏 JSON 保护', async () => {
    const ws = createTempWorkspace();
    const baseUrl = await startMockFigma({ variablesStatus: 200 });
    process.env.FIGMA_TOKEN = 'figd_secret_123';
    process.env.FIGMA_API_BASE_URL = baseUrl;
    await activate({ project: { rootPath: ws } });

    const outFile = path.join(ws, 'tokens.json');
    writeFileSync(
      outFile,
      JSON.stringify({
        schemaVersion: '1.0',
        name: 'Custom Local',
        colors: [
          { name: 'local-only', value: '#111111', type: 'color' },
          { name: 'brand-primary', value: '#000000', type: 'color', description: '旧描述' },
        ],
      }),
      'utf8',
    );

    await tools.export_design_tokens({
      fileKeyOrUrl: 'FILEKEY123',
      outputPath: 'tokens.json',
      mode: 'merge',
    });
    const merged = JSON.parse(readFileSync(outFile, 'utf8'));
    expect(merged.name).toBe('Custom Local');
    expect(merged.colors.find((c) => c.name === 'local-only')?.value).toBe('#111111');
    expect(merged.colors.find((c) => c.name === 'brand-primary')?.value).toBe('#3B82F6');

    writeFileSync(outFile, '{broken-json', 'utf8');
    await expect(
      tools.export_design_tokens({ fileKeyOrUrl: 'FILEKEY123', outputPath: 'tokens.json', mode: 'merge' }),
    ).rejects.toThrow('merge');

    await tools.export_design_tokens({
      fileKeyOrUrl: 'FILEKEY123',
      outputPath: 'tokens.json',
      mode: 'overwrite',
    });
    const overwritten = JSON.parse(readFileSync(outFile, 'utf8'));
    expect(overwritten.colors.find((c) => c.name === 'local-only')).toBeUndefined();
  });

  it('download_node_baseline 校验 PNG 魔数、剥离 Token、清洗文件名并拦截越界路径', async () => {
    const ws = createTempWorkspace();
    const baseUrl = await startMockFigma();
    process.env.FIGMA_TOKEN = 'figd_secret_123';
    process.env.FIGMA_API_BASE_URL = baseUrl;
    await activate({ project: { rootPath: ws } });

    const res = await tools.download_node_baseline({
      fileKeyOrUrl: 'https://www.figma.com/design/FILEKEY123/App?node-id=12-34',
      filename: 'card..hero..png',
    });
    expect(res.ok).toBe(true);
    expect(res.path).toBe('.reeve/design-baselines/card.hero.png');
    expect(res.path).not.toContain('..');
    expect(res.width).toBe(480);
    expect(res.height).toBe(320);

    // 验证下载图片请求未携带 X-Figma-Token
    const mockServer = servers[servers.length - 1];
    expect(mockServer._imageRequests.length).toBe(1);
    expect(mockServer._imageRequests[0].hasFigmaToken).toBe(false);

    // 拒绝非 PNG（HTML 错误页）
    await startMockFigma({ fakeHtmlImage: true });
    process.env.FIGMA_API_BASE_URL = servers[servers.length - 1]._baseUrl;
    await expect(
      tools.download_node_baseline({
        fileKeyOrUrl: 'FILEKEY123',
        nodeId: '12:34',
      }),
    ).rejects.toThrow('PNG');

    // 拦截路径越界与符号链接逃逸
    await expect(
      tools.export_design_tokens({
        fileKeyOrUrl: 'FILEKEY123',
        outputPath: '../outside.json',
      }),
    ).rejects.toThrow('工作区之外');

    const outsideDir = createTempWorkspace();
    symlinkSync(outsideDir, path.join(ws, 'escape-link'));
    await expect(
      tools.download_node_baseline({
        fileKeyOrUrl: 'FILEKEY123',
        nodeId: '12:34',
        outputDir: 'escape-link',
      }),
    ).rejects.toThrow('工作区之外');

    // 拦截指向工作区外不存在目标的悬空符号链接文件写入
    const danglingJson = path.join(outsideDir, 'nonexistent-tokens.json');
    symlinkSync(danglingJson, path.join(ws, 'dangling-tokens.json'));
    await expect(
      tools.export_design_tokens({
        fileKeyOrUrl: 'FILEKEY123',
        outputPath: 'dangling-tokens.json',
      }),
    ).rejects.toThrow('符号链接');
    expect(existsSync(danglingJson)).toBe(false);

    mkdirSync(path.join(ws, '.reeve', 'design-baselines'), { recursive: true });
    const danglingPng = path.join(outsideDir, 'nonexistent-baseline.png');
    symlinkSync(danglingPng, path.join(ws, '.reeve', 'design-baselines', 'dangling.png'));
    await startMockFigma();
    process.env.FIGMA_API_BASE_URL = servers[servers.length - 1]._baseUrl;
    await expect(
      tools.download_node_baseline({
        fileKeyOrUrl: 'FILEKEY123',
        nodeId: '12:34',
        filename: 'dangling.png',
      }),
    ).rejects.toThrow('符号链接');
    expect(existsSync(danglingPng)).toBe(false);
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
    // 面板快捷指令应覆盖 export_design_tokens 与 download_node_baseline
    const panelStr = JSON.stringify(okProbe.view);
    expect(panelStr).toContain('export_design_tokens');
    expect(panelStr).toContain('download_node_baseline');
  });

  it('边界与安全加固：branch 链接、非法 fileKey、非 JSON 200 拦截、SSRF、预签名 URL 保留与中文图层防碰撞', async () => {
    // 1. parseFigmaUrl 支持 branch 与 slides 链接，并拒绝非法 fileKey / URL 凭据 / 错误编码
    expect(parseFigmaUrl('https://www.figma.com/design/ROOTKEY123/branch/BRANCHKEY99/App?node-id=12%3A34')).toEqual({
      fileKey: 'BRANCHKEY99',
      fileType: 'design',
      nodeId: '12:34',
    });
    expect(parseFigmaUrl('https://www.figma.com/slides/SLIDEKEY123/Deck')).toEqual({
      fileKey: 'SLIDEKEY123',
      fileType: 'slides',
      nodeId: null,
    });
    expect(() => parseFigmaUrl('https://user:pass@www.figma.com/design/FILEKEY123/App')).toThrow('凭据');
    expect(() => parseFigmaUrl('https://www.figma.com/design/../../etc/passwd')).toThrow('fileKey');
    expect(() => parseFigmaUrl('https://www.figma.com/design/abc')).toThrow('fileKey');
    expect(() => parseFigmaUrl('https://www.figma.com/design/%E0%A4%A')).toThrow('编码');

    // 2. 200 返回 HTML 非 JSON 时明确抛错，不静默误报连通
    const htmlBaseUrl = await startMockFigma({ returnHtmlOn200: true });
    process.env.FIGMA_TOKEN = 'figd_secret_123';
    process.env.FIGMA_API_BASE_URL = htmlBaseUrl;
    await expect(tools.get_me()).rejects.toThrow('非 JSON');

    // 3. 拦截云元数据 / 链路本地 / IPv6 映射地址
    process.env.FIGMA_API_BASE_URL = 'https://169.254.170.2/v1';
    await expect(tools.get_me()).rejects.toThrow('元数据');
    process.env.FIGMA_API_BASE_URL = 'https://[::ffff:169.254.169.254]/v1';
    await expect(tools.get_me()).rejects.toThrow('元数据');

    // 4. export_node_images 校验 format 白名单，download_node_baseline 保留 S3 预签名尾部斜杠与校验非法文件名/IHDR/目录冲突
    const ws = createTempWorkspace();
    await activate({ project: { rootPath: ws } });
    const slashBaseUrl = await startMockFigma({ presignedTrailingSlash: true });
    process.env.FIGMA_API_BASE_URL = slashBaseUrl;

    await expect(
      tools.export_node_images({ fileKeyOrUrl: 'FILEKEY123', nodeIds: ['12:34'], format: 'exe' }),
    ).rejects.toThrow('format');

    const dl = await tools.download_node_baseline({ fileKeyOrUrl: 'FILEKEY123', nodeId: '12:34' });
    expect(dl.ok).toBe(true);
    const mockSrv = servers[servers.length - 1];
    expect(mockSrv._imageRequests[0].rawUrl).toBe('/cdn/valid-baseline.png?X-Amz-Signature=sig_secret_abc/');

    await expect(
      tools.download_node_baseline({ fileKeyOrUrl: 'FILEKEY123', nodeId: '12:34', filename: '../evil.png' }),
    ).rejects.toThrow('路径分隔符');

    // outputDir 为普通文件时明确拒绝
    writeFileSync(path.join(ws, 'not-a-dir'), 'x', 'utf8');
    await expect(
      tools.download_node_baseline({ fileKeyOrUrl: 'FILEKEY123', nodeId: '12:34', outputDir: 'not-a-dir' }),
    ).rejects.toThrow('不是目录');

    // IHDR 块长度非法时拒绝
    const badIhdrUrl = await startMockFigma({ badIhdrImage: true });
    process.env.FIGMA_API_BASE_URL = badIhdrUrl;
    await expect(
      tools.download_node_baseline({ fileKeyOrUrl: 'FILEKEY123', nodeId: '12:34' }),
    ).rejects.toThrow('IHDR');

    // 图片下载指向元数据 IP 时拦截
    const metaImgUrl = await startMockFigma({ customImageUrl: 'https://169.254.169.254/latest/meta-data/' });
    process.env.FIGMA_API_BASE_URL = metaImgUrl;
    await expect(
      tools.download_node_baseline({ fileKeyOrUrl: 'FILEKEY123', nodeId: '12:34' }),
    ).rejects.toThrow('元数据');

    // 5. export_design_tokens 拦截目录目标、非法 mode、非 .json，并报告 missingNodeIds 且中文阴影不碰撞
    mkdirSync(path.join(ws, 'dir.json'), { recursive: true });
    process.env.FIGMA_API_BASE_URL = slashBaseUrl;
    await expect(
      tools.export_design_tokens({ fileKeyOrUrl: 'FILEKEY123', outputPath: 'dir.json' }),
    ).rejects.toThrow('目录');
    await expect(
      tools.export_design_tokens({ fileKeyOrUrl: 'FILEKEY123', mode: 'invalid' }),
    ).rejects.toThrow('merge');
    await expect(
      tools.export_design_tokens({ fileKeyOrUrl: 'FILEKEY123', outputPath: 'tokens.txt' }),
    ).rejects.toThrow('.json');

    const partial = await tools.export_design_tokens({
      fileKeyOrUrl: 'FILEKEY123',
      nodeIds: ['12:34', '12-34', '99:99'],
      outputPath: 'partial.json',
    });
    expect(partial.missingNodeIds).toEqual(['99:99']);
    const partialDoc = JSON.parse(readFileSync(path.join(ws, 'partial.json'), 'utf8'));
    // 中文图层 "登录卡片" 的阴影使用唯一 fallback 名 shadow-1，不再退化为碰撞名 "shadow"
    expect(partialDoc.shadows[0].name).toBe('shadow-1');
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
    expect(oauth.oauth2.tokenContentType).toBe('form');
    expect(oauth.oauth2.redirectPort).toBe(43825);
    expect(oauth.oauth2.scopes).not.toContain('file_variables:read');
  });

  it('FIGMA_ACCESS_TOKEN 优先于旧别名 FIGMA_TOKEN，且 OAuth 令牌使用 Bearer 鉴权头', async () => {
    const received = [];
    const srv = http.createServer((req, res) => {
      received.push({
        xFigmaToken: req.headers['x-figma-token'] || null,
        authorization: req.headers.authorization || null,
      });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ id: 'u_oauth', handle: 'OAuth 设计师', email: 'oauth@example.com' }));
    });
    const baseUrl = await new Promise((resolve) => {
      srv.listen(0, '127.0.0.1', () => {
        servers.push(srv);
        resolve(`http://127.0.0.1:${srv.address().port}`);
      });
    });

    process.env.FIGMA_API_BASE_URL = baseUrl;
    process.env.FIGMA_TOKEN = 'figd_legacy_stale';
    process.env.FIGMA_ACCESS_TOKEN = 'figu_oauth_token_123';
    try {
      const me1 = await tools.get_me({});
      expect(me1.id).toBe('u_oauth');
      expect(received[0]).toEqual({
        xFigmaToken: null,
        authorization: 'Bearer figu_oauth_token_123',
      });

      process.env.FIGMA_ACCESS_TOKEN = 'figd_personal_token_456';
      const me2 = await tools.get_me({});
      expect(me2.id).toBe('u_oauth');
      expect(received[1]).toEqual({
        xFigmaToken: 'figd_personal_token_456',
        authorization: null,
      });
    } finally {
      delete process.env.FIGMA_ACCESS_TOKEN;
      delete process.env.FIGMA_TOKEN;
      delete process.env.FIGMA_API_BASE_URL;
    }
  });

  it('双语 locale/{zh,en}.json 元数据文件结构与字节上限合规', () => {
    const manifest = JSON.parse(readFileSync(new URL('./reeve.plugin.json', import.meta.url), 'utf8'));
    const allowedKeys = new Set(['title', 'description', 'detail']);

    for (const lang of ['zh', 'en']) {
      const localeUrl = new URL(`./locale/${lang}.json`, import.meta.url);
      const st = lstatSync(localeUrl);
      expect(st.isFile()).toBe(true);
      expect(st.isSymbolicLink()).toBe(false);
      const raw = readFileSync(localeUrl, 'utf8');
      expect(Buffer.byteLength(raw, 'utf8')).toBeLessThan(8192);
      const data = JSON.parse(raw);
      for (const k of Object.keys(data)) {
        expect(allowedKeys.has(k)).toBe(true);
      }
      expect(Buffer.byteLength(data.title, 'utf8')).toBeGreaterThan(0);
      expect(Buffer.byteLength(data.title, 'utf8')).toBeLessThanOrEqual(120);
      expect(Buffer.byteLength(data.description, 'utf8')).toBeGreaterThan(0);
      expect(Buffer.byteLength(data.description, 'utf8')).toBeLessThanOrEqual(1000);
      expect(Buffer.byteLength(data.detail, 'utf8')).toBeGreaterThan(0);
      expect(Buffer.byteLength(data.detail, 'utf8')).toBeLessThanOrEqual(16384);
      if (lang === 'zh') {
        expect(data.title).toBe(manifest.name);
      } else {
        expect(data.title).not.toMatch(/[\u4e00-\u9fff]/);
      }
    }
  });
});

