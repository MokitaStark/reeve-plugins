import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  activate,
  assertSafeProbeUrl,
  deactivate,
  extractHtmlMeta,
  findChromeBinary,
  formatCdpRemoteArgs,
  redactProbeText,
  resolvePluginConfig,
  resolveSafeScreenshotPath,
  slots,
  tools,
} from './index.mjs';

const servers = [];
const tempDirs = [];

function createTempDir(prefix = 'reeve-probe-test-') {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function startMockSite(customHandler = null) {
  const server = http.createServer((req, res) => {
    if (customHandler) {
      customHandler(req, res);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>Reeve App</title><meta name="description" content="Probe Demo"></head><body><h1>Hello Reeve</h1></body></html>');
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
  while (servers.length > 0) {
    const srv = servers.pop();
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Reeve 浏览器页面探针插件', () => {
  it('清单声明的工具与插件导出完全一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('browser-probe');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
  });

  it('探测本地 HTTP 页面返回状态与标题', async () => {
    const url = await startMockSite();
    await activate({});
    const res = await tools.probe_page({ url });
    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(res.title).toBe('Reeve App');
  }, 15_000);

  it('原生侧栏插槽渲染与页面探测动作正常闭环', async () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    const svg = readFileSync(path.join(import.meta.dir, manifest.icon), 'utf8');
    expect(svg).toContain('<svg');
    expect(manifest.slots.map((s) => s.id)).toEqual(Object.keys(slots));

    const initial = await slots.panel.render({ state: {} });
    expect(initial.view.type).toBe('column');

    const url = await startMockSite();
    const acted = await slots.panel.action('probe', { targetUrl: url }, { state: initial.state });
    expect(acted.state.lastProbe.ok).toBe(true);
    expect(acted.state.lastProbe.status).toBe(200);
  }, 15_000);

  it('拦截云元数据、IPv6映射保留地址与重定向 SSRF，且默认不启用 Chrome --no-sandbox', async () => {
    const source = readFileSync(path.join(import.meta.dir, 'index.mjs'), 'utf8');
    expect(source).toContain("process.env.REEVE_ALLOW_CHROME_NO_SANDBOX === '1'");

    await activate({});
    await expect(tools.probe_page({ url: 'http://169.254.169.254/latest/meta-data/' })).rejects.toThrow(/云元数据/);
    await expect(tools.probe_page({ url: 'http://[::ffff:169.254.169.254]/' })).rejects.toThrow(/云元数据/);
    await expect(tools.probe_page({ url: 'http://[fd00:ec2::254]/' })).rejects.toThrow(/云元数据/);

    const redirServer = http.createServer((_req, res) => {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
    });
    const redirUrl = await new Promise((resolve) => {
      redirServer.listen(0, '127.0.0.1', () => {
        servers.push(redirServer);
        resolve(`http://127.0.0.1:${redirServer.address().port}`);
      });
    });
    await expect(tools.probe_page({ url: redirUrl })).rejects.toThrow(/云元数据/);
    await expect(assertSafeProbeUrl('http://100.100.100.200/latest/meta-data/')).rejects.toThrow(/云元数据/);
    await expect(assertSafeProbeUrl('http://0.0.0.0:8080/')).rejects.toThrow(/云元数据|链路本地/);
    await expect(assertSafeProbeUrl('https://user:pass@example.com/')).rejects.toThrow(/内嵌凭据/);
  });

  it('支持脱敏输出、HTML Meta 提取、截图路径符号链接防护与真实 CDP 异常/截图捕获', async () => {
    const source = readFileSync(path.join(import.meta.dir, 'index.mjs'), 'utf8');
    expect(source).not.toMatch(/\bconsole\.log\s*\(/);
    expect(source).not.toMatch(/process\.stdout\.write/);

    expect(redactProbeText('Bearer sk-abc123456 ?token=xyz999')).toBe('Bearer *** ?token=***');
    expect(formatCdpRemoteArgs([{ value: 'boom' }, { description: 'Error: fail' }])).toBe('boom Error: fail');
    expect(extractHtmlMeta('<title>Demo</title><meta name="description" content="Desc"><h1>Main</h1>')).toEqual({
      title: 'Demo',
      metaDescription: 'Desc',
      h1: 'Main',
    });

    // 符号链接目录与目标文件覆盖均须拦截
    const rootDir = createTempDir('reeve-probe-ws-');
    const outsideDir = createTempDir('reeve-probe-out-');
    const outsidePng = path.join(outsideDir, 'outside.png');
    writeFileSync(outsidePng, 'outside');
    const safeResolved = await resolveSafeScreenshotPath(rootDir, 'home.png');
    expect(safeResolved.relativePath).toBe(path.join('.reeve', 'screenshots', 'home.png'));

    symlinkSync(outsidePng, path.join(safeResolved.realDir, 'evil.png'));
    await expect(resolveSafeScreenshotPath(rootDir, 'evil.png')).rejects.toThrow(/符号链接/);

    // 构造会触发 Console 报错、未捕获异常与 404 子请求的测试页面
    const faultyUrl = await startMockSite((req, res) => {
      if (req.url === '/missing.js') {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Buggy Page</title><meta name="description" content="Error Probe"></head>
        <body><h1 id="hero">Buggy</h1>
        <script src="/missing.js"></script>
        <script>
          console.error('Auth failed with Bearer secret_tok_999');
          setTimeout(() => { throw new Error('uncaught_probe_boom'); }, 10);
        </script></body></html>`);
    });

    await activate({ project: { id: 'p1', rootPath: rootDir } });
    const probed = await tools.probe_page({ url: faultyUrl, waitMs: 250, selector: '#hero' });
    expect(probed.status).toBe(200);
    expect(probed.title).toBe('Buggy Page');
    expect(probed.h1).toBe('Buggy');
    expect(probed.metaDescription).toBe('Error Probe');
    expect(typeof probed.loadTimeMs).toBe('number');

    if (findChromeBinary() && probed.probeMode === 'headless-chrome') {
      expect(probed.selectorMatched).toBe(true);
      expect(probed.consoleErrors.some((e) => e.text.includes('Auth failed') && !e.text.includes('secret_tok_999'))).toBe(true);
      expect(probed.pageExceptions.some((e) => e.text.includes('uncaught_probe_boom'))).toBe(true);
      expect(probed.failedRequests.some((r) => r.status === 404 && r.url.includes('/missing.js'))).toBe(true);

      const shot = await tools.capture_screenshot(
        { url: faultyUrl, filename: 'buggy.png', width: 800, height: 600, fullPage: true, deviceScaleFactor: 2, waitMs: 100 },
        { project: { rootPath: rootDir } },
      );
      expect(shot.ok).toBe(true);
      expect(shot.bytes).toBeGreaterThan(100);
      expect(shot.viewport.fullPage).toBe(true);
      expect(shot.viewport.deviceScaleFactor).toBe(2);
    }
  }, 20_000);

  it('校验 contractVersion/configSchema 契约并验证 ctx.config 默认视口与单次参数覆盖', async () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.contractVersion).toBe(1);
    expect(manifest.configSchema.fields.map((f) => f.key)).toEqual([
      'defaultViewportWidth',
      'defaultViewportHeight',
      'defaultTimeoutMs',
      'defaultFullPage',
    ]);
    for (const f of manifest.configSchema.fields) {
      expect(f.key).toMatch(/^[a-z][a-zA-Z0-9_-]{0,47}$/);
      expect(Buffer.byteLength(f.label, 'utf8')).toBeLessThanOrEqual(80);
    }

    await activate({
      config: {
        defaultViewportWidth: 960,
        defaultViewportHeight: 540,
        defaultTimeoutMs: 25000,
        defaultFullPage: true,
      },
    });
    expect(resolvePluginConfig()).toEqual({
      defaultViewportWidth: 960,
      defaultViewportHeight: 540,
      defaultTimeoutMs: 25000,
      defaultFullPage: true,
    });
    expect(resolvePluginConfig({ config: { defaultViewportWidth: 99999, defaultTimeoutMs: 100 } })).toEqual({
      defaultViewportWidth: 3840,
      defaultViewportHeight: 540,
      defaultTimeoutMs: 3000,
      defaultFullPage: true,
    });
    await deactivate();
    for (const dirty of [null, undefined, '', '  ', false, true, [], {}]) {
      expect(
        resolvePluginConfig({
          config: { defaultViewportWidth: dirty, defaultViewportHeight: dirty, defaultTimeoutMs: dirty },
        }),
      ).toEqual({
        defaultViewportWidth: 1280,
        defaultViewportHeight: 800,
        defaultTimeoutMs: 15000,
        defaultFullPage: false,
      });
    }

    if (findChromeBinary()) {
      const srv = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end('<html><body><h1>Config Shot</h1></body></html>');
      });
      const url = await new Promise((resolve) => {
        srv.listen(0, '127.0.0.1', () => {
          servers.push(srv);
          resolve(`http://127.0.0.1:${srv.address().port}/`);
        });
      });
      const rootDir = mkdtempSync(path.join(os.tmpdir(), 'reeve-bp-cfg-'));
      tempDirs.push(rootDir);
      const ctx = {
        project: { rootPath: rootDir },
        config: { defaultViewportWidth: 960, defaultViewportHeight: 540, defaultFullPage: true },
      };

      // fullPage 传入 null 不得覆盖 ctx.config.defaultFullPage=true
      const shotFromCfg = await tools.capture_screenshot({ url, filename: 'cfg.png', fullPage: null, waitMs: 50 }, ctx);
      expect(shotFromCfg.viewport.width).toBe(960);
      expect(shotFromCfg.viewport.height).toBe(540);
      expect(shotFromCfg.viewport.fullPage).toBe(true);

      const shotOverride = await tools.capture_screenshot(
        { url, filename: 'override.png', width: 640, fullPage: false, waitMs: 50 },
        ctx,
      );
      expect(shotOverride.viewport.width).toBe(640);
      expect(shotOverride.viewport.height).toBe(540);
      expect(shotOverride.viewport.fullPage).toBe(false);
    }
  }, 20_000);
});
