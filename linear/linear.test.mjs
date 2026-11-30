import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { activate, deactivate, slots, tools } from './index.mjs';

const servers = [];

function startMockLinear() {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.headers.authorization !== 'lin_api_test') {
        res.writeHead(401).end(JSON.stringify({ errors: [{ message: 'Unauthorized' }] }));
        return;
      }
      const { query } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (query.includes('ListTeams')) {
        res.end(JSON.stringify({ data: { teams: { nodes: [{ id: 't1', key: 'ENG', name: 'Engineering', states: { nodes: [{ id: 's1', name: 'Todo', type: 'unstarted' }] } }] } } }));
        return;
      }
      if (query.includes('ListIssues')) {
        res.end(JSON.stringify({ data: { issues: { nodes: [{ id: 'i1', identifier: 'ENG-1', title: 'Fix auth' }] } } }));
        return;
      }
      if (query.includes('GetIssue')) {
        res.end(JSON.stringify({ data: { issue: { id: 'i1', identifier: 'ENG-1', title: 'Fix auth', comments: { nodes: [{ id: 'c1', body: 'Investigating' }] } } } }));
        return;
      }
      if (query.includes('CreateIssue')) {
        res.end(JSON.stringify({ data: { issueCreate: { success: true, issue: { id: 'i2', identifier: 'ENG-2', title: 'New task' } } } }));
        return;
      }
      if (query.includes('UpdateIssue')) {
        res.end(JSON.stringify({ data: { issueUpdate: { success: true, issue: { id: 'i1', identifier: 'ENG-1' } } } }));
        return;
      }
      if (query.includes('CreateComment')) {
        res.end(JSON.stringify({ data: { commentCreate: { success: true } } }));
        return;
      }
      res.writeHead(400).end(JSON.stringify({ errors: [{ message: 'unknown query' }] }));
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
  delete process.env.LINEAR_API_KEY;
  delete process.env.LINEAR_API_URL;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve Linear 研发协同连接器', () => {
  it('清单声明的工具与插件导出完全一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('linear');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
  });

  it('完成团队、Issue 查询与创建/更新（忽略工具参数 apiUrl）', async () => {
    const apiUrl = await startMockLinear();
    process.env.LINEAR_API_KEY = 'lin_api_test';
    process.env.LINEAR_API_URL = apiUrl;
    await activate({});

    const teams = await tools.list_teams({ apiUrl: 'http://127.0.0.1:9/evil' });
    expect(teams.teams[0].key).toBe('ENG');

    const issues = await tools.list_issues({ teamKey: 'ENG' });
    expect(issues.issues[0].identifier).toBe('ENG-1');

    const detail = await tools.get_issue({ id: 'ENG-1' });
    expect(detail.comments[0].body).toBe('Investigating');

    const created = await tools.create_issue({ teamId: 't1', title: 'New task' });
    expect(created.ok).toBe(true);

    const updated = await tools.update_issue({ id: 'i1', stateId: 's1', comment: 'Done' });
    expect(updated.ok).toBe(true);
    expect(updated.commentCreated).toBe(true);

    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(readFileSync(path.join(import.meta.dir, manifest.icon), 'utf8')).toContain('<svg');
    expect(manifest.slots.map((s) => s.id)).toEqual(Object.keys(slots));
    const rendered = await slots.panel.render({ state: {} });
    expect(rendered.view.type).toBe('column');
    const probed = await slots.panel.action('probe', {}, { state: rendered.state });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.teamCount).toBe(1);
  });

  it('拦截 SSRF 元数据/IPv6 映射地址，并在 200 返回非 JSON 时明确报错', async () => {
    process.env.LINEAR_API_KEY = 'lin_api_test';
    for (const badUrl of [
      'https://169.254.170.2/graphql',
      'https://100.100.100.200/graphql',
      'https://0.0.0.0/graphql',
      'https://[fe80::1]/graphql',
      'https://[::ffff:169.254.169.254]/graphql',
    ]) {
      process.env.LINEAR_API_URL = badUrl;
      await expect(tools.list_teams()).rejects.toThrow('元数据地址');
    }

    const htmlSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html><body>SSO Login</body></html>');
    });
    const htmlUrl = await new Promise((resolve) => {
      htmlSrv.listen(0, '127.0.0.1', () => {
        servers.push(htmlSrv);
        resolve(`http://127.0.0.1:${htmlSrv.address().port}/graphql`);
      });
    });
    process.env.LINEAR_API_URL = htmlUrl;
    await expect(tools.list_teams()).rejects.toThrow('非 JSON');
  });
});
