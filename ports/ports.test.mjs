import { afterEach, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { parseLsofMachineOutput, parseSsOutput, slots, tools } from './index.mjs';

const servers = [];

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop();
    await new Promise((resolve) => s.close(resolve));
  }
});

describe('Reeve 端口与网络探针插件', () => {
  it('清单声明的工具与导出完全一致且均为只读', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('ports');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    for (const tool of manifest.tools) {
      expect(tool.readOnly).toBe(true);
    }
  });

  it('正确解析 lsof 与 ss 输出', () => {
    const lsofRaw = ['p1234', 'cnode', 'n127.0.0.1:8791', 'n*:3000', 'p5678', 'cpostgres', 'n[::1]:5432'].join('\n');
    expect(parseLsofMachineOutput(lsofRaw)).toEqual([
      { pid: 1234, command: 'node', protocol: 'tcp', address: '127.0.0.1', port: 8791 },
      { pid: 1234, command: 'node', protocol: 'tcp', address: '*', port: 3000 },
      { pid: 5678, command: 'postgres', protocol: 'tcp', address: '[::1]', port: 5432 },
    ]);

    const ssRaw = 'LISTEN 0 128 127.0.0.1:5432 0.0.0.0:* users:(("postgres",pid=5678,fd=6))';
    expect(parseSsOutput(ssRaw)).toEqual([
      { pid: 5678, command: 'postgres', protocol: 'tcp', address: '127.0.0.1', port: 5432 },
    ]);
  });

  it('探测真实监听端口、TCP 可达性与不可达端口', async () => {
    const server = net.createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const port = server.address().port;

    const tcpOk = await tools.probe_tcp({ host: '127.0.0.1', port });
    expect(tcpOk.reachable).toBe(true);

    const check = await tools.check_port({ port });
    expect(check.inUse).toBe(true);
    expect(check.tcpReachable).toBe(true);

    const closedProbe = await tools.probe_tcp({ host: '127.0.0.1', port: 1, timeoutMs: 500 });
    expect(closedProbe.reachable).toBe(false);

    const dnsRes = await tools.dns_lookup({ hostname: 'localhost', type: 'ALL' });
    expect(dnsRes.addresses.length).toBeGreaterThan(0);
  });

  it('校验 icon.svg、manifest.slots 声明以及侧栏面板首屏渲染与端口 probe 交互', async () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.version).toBe('1.1.0');
    expect(manifest.icon).toBe('icon.svg');
    expect(manifest.slots?.[0]).toMatchObject({
      id: 'panel',
      slot: 'right_panel',
      icon: 'icon.svg',
    });

    const svgRaw = readFileSync(path.join(import.meta.dir, 'icon.svg'), 'utf8');
    expect(Buffer.byteLength(svgRaw, 'utf8')).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|foreignObject|\son[a-z]+=/i);

    const initial = await slots.panel.render({ state: {} });
    expect(initial.view?.type).toBe('column');
    expect(JSON.stringify(initial.view)).toContain('立即扫描端口');

    const server = net.createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const port = server.address().port;

    const singleProbe = await slots.panel.action('probe', { port: String(port) }, { state: {} });
    expect(singleProbe.state.lastProbe.ok).toBe(true);
    expect(singleProbe.state.lastProbe.inUse).toBe(true);
    expect(singleProbe.badgeText).toBe(`:${port} 占用`);
    expect(singleProbe.toast).toContain(`端口 ${port}`);

    const badPortProbe = await slots.panel.action('probe', { port: '99999' }, { state: {} });
    expect(badPortProbe.state.lastProbe.ok).toBe(false);
    expect(badPortProbe.badgeText).toBe('异常');
    expect(badPortProbe.toast).toContain('端口扫描失败');
  });
});
