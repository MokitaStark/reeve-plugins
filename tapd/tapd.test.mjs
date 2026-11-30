import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { activate, deactivate, slots, tools } from './index.mjs';

const servers = [];

function startMockTapd() {
  const expectedBasic = `Basic ${Buffer.from('tapd_user_1:tapd_pass_secret').toString('base64')}`;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      res.setHeader('Content-Type', 'application/json');
      if (req.headers.authorization !== expectedBasic) {
        res.writeHead(401).end(JSON.stringify({ status: 0, info: 'Unauthorized' }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/iterations') {
        res.end(JSON.stringify({ status: 1, data: [{ Iteration: { id: 'it_1', name: 'Sprint 12', status: 'open', startdate: '2026-11-18', enddate: '2026-11-30' } }] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/stories') {
        res.end(JSON.stringify({ status: 1, data: [{ Story: { id: 'st_1', name: '新增插件市场生态', status: 'developing', owner: '张工' } }] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/bugs') {
        res.end(JSON.stringify({ status: 1, data: [{ Bug: { id: 'bg_1', title: '空指针异常', status: 'new', severity: 'serious', current_owner: '李工' } }] }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/stories') {
        const form = Object.fromEntries(new URLSearchParams(rawBody).entries());
        res.end(JSON.stringify({ status: 1, data: { Story: { id: form.id || 'st_2', name: form.name || '已更新需求', status: form.status || 'planning' } } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/bugs') {
        const form = Object.fromEntries(new URLSearchParams(rawBody).entries());
        res.end(JSON.stringify({ status: 1, data: { Bug: { id: form.id || 'bg_2', title: form.title || '新缺陷', status: 'new' } } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/comments') {
        res.end(JSON.stringify({ status: 1, data: { Comment: { id: 'cm_1' } } }));
        return;
      }

      res.writeHead(404).end(JSON.stringify({ status: 0, info: 'not found' }));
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
  delete process.env.TAPD_API_USER;
  delete process.env.TAPD_API_PASSWORD;
  delete process.env.TAPD_WORKSPACE_ID;
  delete process.env.TAPD_API_BASE_URL;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve 腾讯 TAPD 研发管理连接器', () => {
  it('清单声明的工具、图标与插槽与模块导出一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('tapd');
    expect(manifest.slots[0].order).toBe(38);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|foreignObject|on[a-z]+\s*=/i);
  });

  it('迭代查询、需求与缺陷检索、新建及更新写回均正常', async () => {
    const baseUrl = await startMockTapd();
    process.env.TAPD_API_USER = 'tapd_user_1';
    process.env.TAPD_API_PASSWORD = 'tapd_pass_secret';
    process.env.TAPD_WORKSPACE_ID = '10104801';
    process.env.TAPD_API_BASE_URL = baseUrl;
    await activate({});

    const iters = await tools.list_iterations({});
    expect(iters.iterations[0].name).toBe('Sprint 12');

    const stories = await tools.search_stories({ name: '插件' });
    expect(stories.stories[0].id).toBe('st_1');

    const bugs = await tools.search_bugs({ status: 'new' });
    expect(bugs.bugs[0].title).toBe('空指针异常');

    const createdStory = await tools.create_story({ name: '补齐自动化单测' });
    expect(createdStory.id).toBe('st_2');

    const createdBug = await tools.create_bug({ title: '回归缺陷', severity: 'normal' });
    expect(createdBug.id).toBe('bg_2');

    const updated = await tools.update_work_item({
      entryType: 'bug',
      id: 'bg_1',
      status: 'resolved',
      owner: '李工',
      comment: '已定位并提交修复',
    });
    expect(updated.updated).toBe(true);
    expect(updated.commented).toBe(true);
  });

  it('右侧栏插槽脱敏 API 口令并支持 probe 诊断迭代', async () => {
    const empty = await slots.panel.render({ state: {} });
    expect(empty.badgeText).toBe('待配置');

    const baseUrl = await startMockTapd();
    process.env.TAPD_API_USER = 'tapd_user_1';
    process.env.TAPD_API_PASSWORD = 'tapd_pass_secret';
    process.env.TAPD_WORKSPACE_ID = '10104801';
    process.env.TAPD_API_BASE_URL = baseUrl;

    const okProbe = await slots.panel.action('probe', {}, { state: {} });
    expect(okProbe.badgeText).toBe('已连通');
    expect(okProbe.state.lastProbe.iterations[0].name).toBe('Sprint 12');
    expect(JSON.stringify(okProbe)).not.toContain('tapd_pass_secret');
  });

  it('拦截 SSRF 元数据/保留地址与 200 非 JSON 响应，并兼容 204 空响应', async () => {
    process.env.TAPD_API_USER = 'tapd_user_1';
    process.env.TAPD_API_PASSWORD = 'tapd_pass_secret';
    process.env.TAPD_WORKSPACE_ID = '10104801';
    for (const badUrl of [
      'https://169.254.170.2',
      'https://100.100.100.200',
      'https://0.0.0.0',
      'https://[fe80::1]',
      'https://[::ffff:169.254.169.254]',
    ]) {
      process.env.TAPD_API_BASE_URL = badUrl;
      await expect(tools.list_iterations({})).rejects.toThrow('元数据地址');
    }

    let mode = 'html';
    const srv = http.createServer((_req, res) => {
      if (mode === '204') {
        res.writeHead(204).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>Portal Login</html>');
    });
    const baseUrl = await new Promise((resolve) => {
      srv.listen(0, '127.0.0.1', () => {
        servers.push(srv);
        resolve(`http://127.0.0.1:${srv.address().port}`);
      });
    });
    process.env.TAPD_API_BASE_URL = baseUrl;
    await expect(tools.list_iterations({})).rejects.toThrow('非 JSON');

    mode = '204';
    const empty = await tools.list_iterations({});
    expect(empty.iterations).toEqual([]);
  });
});
