import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { activate, deactivate, slots, tools } from './index.mjs';

const servers = [];

function startMockSite() {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>Reeve App</title></head><body><h1>Hello</h1></body></html>');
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
    await new Promise((r) => servers.pop().close(r));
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
  });
});
