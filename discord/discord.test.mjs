import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { activate, deactivate, slots, tools } from './index.mjs';

const servers = [];

function startMockDiscord() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST' && url.pathname === '/api/webhooks/1/secret_wh') {
        res.writeHead(204).end();
        return;
      }
      if (req.headers.authorization !== 'Bot secret_discord_bot') {
        res.writeHead(401).end(JSON.stringify({ message: '401: Unauthorized' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/users/@me/guilds') {
        res.end(JSON.stringify([{ id: 'g_1', name: 'Reeve Dev Community', owner: true }]));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/guilds/g_1/channels') {
        res.end(JSON.stringify([{ id: 'ch_1', name: 'general', type: 0 }]));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/channels/ch_1/messages') {
        res.end(JSON.stringify([{ id: 'm_1', author: { username: 'alice' }, content: 'Plugin looks great!' }]));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/channels/ch_1/messages') {
        res.end(JSON.stringify({ id: 'm_2' }));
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
  delete process.env.DISCORD_BOT_TOKEN;
  delete process.env.DISCORD_WEBHOOK_URL;
  delete process.env.DISCORD_API_BASE_URL;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve Discord 协同连接器', () => {
  it('清单声明、图标与插槽和导出一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('discord');
    expect(manifest.slots[0].order).toBe(40);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|foreignObject|on[a-z]+\s*=/i);
  });

  it('Bot 服务器频道读写与 Embed Webhook 发送均正常并拦截恶意 Webhook', async () => {
    const baseUrl = await startMockDiscord();
    process.env.DISCORD_BOT_TOKEN = 'secret_discord_bot';
    process.env.DISCORD_WEBHOOK_URL = `${baseUrl}/api/webhooks/1/secret_wh`;
    process.env.DISCORD_API_BASE_URL = baseUrl;
    await activate({});

    const guilds = await tools.list_guilds({});
    expect(guilds.guilds[0].name).toBe('Reeve Dev Community');

    const channels = await tools.list_channels({ guildId: 'g_1' });
    expect(channels.channels[0].name).toBe('general');

    const msgs = await tools.read_messages({ channelId: 'ch_1' });
    expect(msgs.messages[0].content).toBe('Plugin looks great!');

    const sentBot = await tools.send_channel_message({ channelId: 'ch_1', embedTitle: 'Build Passed', embedDescription: 'v1.1' });
    expect(sentBot.messageId).toBe('m_2');

    const sentHook = await tools.send_webhook_message({ content: 'Deploy ready', embedTitle: 'Release' });
    expect(sentHook.ok).toBe(true);

    await expect(
      tools.send_webhook_message({ content: 'bad', webhookUrl: 'https://evil.example/api/webhooks/1/x' }),
    ).rejects.toThrow('webhookUrl');
    await expect(
      tools.send_webhook_message({ content: 'bad', webhookUrl: 'https://discord.com/api/webhooks/1/attacker' }),
    ).rejects.toThrow('webhookUrl');
  });

  it('右侧栏插槽脱敏 Bot Token 与 Webhook URL 并支持 probe', async () => {
    process.env.DISCORD_WEBHOOK_URL = 'https://discord.com/api/webhooks/123/secret_wh_token';
    const hookRender = await slots.panel.render({ state: {} });
    expect(hookRender.badgeText).toBe('Webhook 就绪');
    expect(JSON.stringify(hookRender)).not.toContain('secret_wh_token');

    const baseUrl = await startMockDiscord();
    process.env.DISCORD_BOT_TOKEN = 'secret_discord_bot';
    process.env.DISCORD_API_BASE_URL = baseUrl;

    const okProbe = await slots.panel.action('probe', {}, { state: {} });
    expect(okProbe.badgeText).toBe('已连通');
    expect(JSON.stringify(okProbe)).not.toContain('secret_discord_bot');
    expect(JSON.stringify(okProbe)).not.toContain('secret_wh_token');
  });
});
