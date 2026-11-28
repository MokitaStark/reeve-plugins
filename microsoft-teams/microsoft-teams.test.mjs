import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { activate, deactivate, slots, tools } from './index.mjs';

const servers = [];

function startMockTeams() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST' && url.pathname === '/webhook') {
        res.end(JSON.stringify({ ok: 1 }));
        return;
      }
      if (req.headers.authorization !== 'Bearer secret_teams_graph') {
        res.writeHead(401).end(JSON.stringify({ error: { message: 'InvalidAuthenticationToken' } }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/me/joinedTeams') {
        res.end(JSON.stringify({ value: [{ id: 'tm_1', displayName: 'Core Engineering' }] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/teams/tm_1/channels') {
        res.end(JSON.stringify({ value: [{ id: 'ch_1', displayName: 'Releases' }] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/teams/tm_1/channels/ch_1/messages') {
        res.end(
          JSON.stringify({
            value: [{ id: 'msg_1', from: { user: { displayName: 'Bob' } }, body: { content: '<p>Deploy ready</p>' } }],
          }),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/teams/tm_1/channels/ch_1/messages') {
        res.end(JSON.stringify({ id: 'msg_2' }));
        return;
      }
      res.writeHead(404).end(JSON.stringify({ error: { message: 'not found' } }));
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
  delete process.env.TEAMS_GRAPH_TOKEN;
  delete process.env.MICROSOFT_GRAPH_TOKEN;
  delete process.env.TEAMS_WEBHOOK_URL;
  delete process.env.TEAMS_GRAPH_BASE_URL;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve Microsoft Teams 协同连接器', () => {
  it('清单声明、图标与插槽和导出一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('microsoft-teams');
    expect(manifest.slots[0].order).toBe(41);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|foreignObject|on[a-z]+\s*=/i);
  });

  it('Graph 团队频道读写与 Adaptive Card Webhook 推送正常并拦截非法 Webhook', async () => {
    const baseUrl = await startMockTeams();
    process.env.TEAMS_GRAPH_TOKEN = 'secret_teams_graph';
    process.env.TEAMS_WEBHOOK_URL = `${baseUrl}/webhook`;
    process.env.TEAMS_GRAPH_BASE_URL = baseUrl;
    await activate({});

    const teams = await tools.list_teams();
    expect(teams.teams[0].displayName).toBe('Core Engineering');

    const channels = await tools.list_channels({ teamId: 'tm_1' });
    expect(channels.channels[0].displayName).toBe('Releases');

    const msgs = await tools.read_channel_messages({ teamId: 'tm_1', channelId: 'ch_1' });
    expect(msgs.messages[0].content).toBe('Deploy ready');

    const sent = await tools.send_channel_message({ teamId: 'tm_1', channelId: 'ch_1', content: 'Shipped' });
    expect(sent.messageId).toBe('msg_2');

    const card = await tools.send_webhook_card({ title: 'Release', text: 'v1.1 deployed' });
    expect(card.ok).toBe(true);

    await expect(
      tools.send_webhook_card({ title: 'X', text: 'Y', webhookUrl: 'https://evil.example/hook' }),
    ).rejects.toThrow('webhookUrl');
    await expect(
      tools.send_webhook_card({ title: 'X', text: 'Y', webhookUrl: 'https://contoso.webhook.office.com/webhookb2/attacker' }),
    ).rejects.toThrow('webhookUrl');
  });

  it('右侧栏插槽脱敏 Graph Token 与 Webhook URL 并支持 probe', async () => {
    process.env.TEAMS_WEBHOOK_URL = 'https://contoso.webhook.office.com/webhookb2/secret_teams_hook';
    const hookRender = await slots.panel.render({ state: {} });
    expect(hookRender.badgeText).toBe('Webhook 就绪');
    expect(JSON.stringify(hookRender)).not.toContain('secret_teams_hook');

    const baseUrl = await startMockTeams();
    process.env.TEAMS_GRAPH_TOKEN = 'secret_teams_graph';
    process.env.TEAMS_GRAPH_BASE_URL = baseUrl;

    const okProbe = await slots.panel.action('probe', {}, { state: {} });
    expect(okProbe.badgeText).toBe('已连通');
    expect(JSON.stringify(okProbe)).not.toContain('secret_teams_graph');
    expect(JSON.stringify(okProbe)).not.toContain('secret_teams_hook');
  });
});
