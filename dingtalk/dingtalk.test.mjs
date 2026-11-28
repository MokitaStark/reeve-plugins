import { afterEach, describe, expect, it } from 'bun:test';
import crypto from 'node:crypto';
import http from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { activate, deactivate, signDingTalkWebhook, slots, tools } from './index.mjs';

const servers = [];

function startMockDingTalk() {
  let lastWebhookQuery = null;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'POST' && url.pathname === '/robot/send') {
        lastWebhookQuery = {
          access_token: url.searchParams.get('access_token'),
          timestamp: url.searchParams.get('timestamp'),
          sign: url.searchParams.get('sign'),
        };
        res.end(JSON.stringify({ errcode: 0, errmsg: 'ok' }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1.0/oauth2/accessToken') {
        const body = JSON.parse(rawBody);
        if (body.appKey !== 'ding_key_1' || body.appSecret !== 'ding_sec_1') {
          res.writeHead(400).end(JSON.stringify({ message: 'invalid appKey/appSecret' }));
          return;
        }
        res.end(JSON.stringify({ accessToken: 'dt_acc_tok_1', expireIn: 7200 }));
        return;
      }

      if (req.headers['x-acs-dingtalk-access-token'] !== 'dt_acc_tok_1') {
        res.writeHead(401).end(JSON.stringify({ message: 'Unauthorized' }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1.0/todo/users/u_union_1/org/tasks/query') {
        res.end(JSON.stringify({ totalCount: 1, todoCards: [{ taskId: 'td_1', subject: '验证钉钉插件', isDone: false }] }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1.0/todo/users/u_union_1/tasks') {
        const body = JSON.parse(rawBody);
        res.end(JSON.stringify({ id: 'td_2', subject: body.subject }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1.0/robot/groupMessages/send') {
        res.end(JSON.stringify({ processQueryKey: 'pqk_1' }));
        return;
      }

      res.writeHead(404).end(JSON.stringify({ message: 'not found' }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      servers.push(server);
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        getLastWebhookQuery: () => lastWebhookQuery,
      });
    });
  });
}

afterEach(async () => {
  await deactivate();
  delete process.env.DINGTALK_APP_KEY;
  delete process.env.DINGTALK_APP_SECRET;
  delete process.env.DINGTALK_UNION_ID;
  delete process.env.DINGTALK_WEBHOOK_URL;
  delete process.env.DINGTALK_WEBHOOK_SECRET;
  delete process.env.DINGTALK_API_BASE_URL;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve 钉钉协同连接器', () => {
  it('清单声明的工具、图标与插槽与模块导出一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('dingtalk');
    expect(manifest.slots[0].order).toBe(36);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|foreignObject|on[a-z]+\s*=/i);
  });

  it('Webhook HMAC-SHA256 加签、待办 Todo 与开放平台机器人消息均正常', async () => {
    const expectedSig = crypto.createHmac('sha256', 'SEC_1').update('1700000000000\nSEC_1').digest('base64');
    expect(signDingTalkWebhook('SEC_1', '1700000000000')).toBe(expectedSig);

    const mock = await startMockDingTalk();
    process.env.DINGTALK_WEBHOOK_URL = `${mock.baseUrl}/robot/send?access_token=wh_tok_1`;
    process.env.DINGTALK_WEBHOOK_SECRET = 'SEC_HOOK';
    process.env.DINGTALK_APP_KEY = 'ding_key_1';
    process.env.DINGTALK_APP_SECRET = 'ding_sec_1';
    process.env.DINGTALK_UNION_ID = 'u_union_1';
    process.env.DINGTALK_API_BASE_URL = mock.baseUrl;
    await activate({});

    const wh = await tools.send_webhook_message({ title: '上线播报', content: '版本 v1.1 发布完成' });
    expect(wh.ok).toBe(true);
    expect(wh.signed).toBe(true);
    const q = mock.getLastWebhookQuery();
    expect(q.sign).toBe(signDingTalkWebhook('SEC_HOOK', q.timestamp));

    await expect(
      tools.send_webhook_message({ content: 'bad', webhookUrl: 'https://evil.example/robot/send?access_token=x' }),
    ).rejects.toThrow('webhookUrl');
    await expect(
      tools.send_webhook_message({ content: 'bad', webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=attacker' }),
    ).rejects.toThrow('webhookUrl');

    const todos = await tools.list_todos({});
    expect(todos.count).toBe(1);
    expect(todos.todos[0].subject).toBe('验证钉钉插件');

    const created = await tools.create_todo({ subject: '补充发布说明' });
    expect(created.id).toBe('td_2');

    const groupMsg = await tools.send_robot_group_message({
      openConversationId: 'cid_1',
      robotCode: 'rob_1',
      msgParam: { content: '测试群消息' },
    });
    expect(groupMsg.processQueryKey).toBe('pqk_1');
  });

  it('右侧栏插槽脱敏凭据与加签密钥并支持 probe 诊断', async () => {
    process.env.DINGTALK_WEBHOOK_URL = 'https://oapi.dingtalk.com/robot/send?access_token=secret_wh_tok';
    process.env.DINGTALK_WEBHOOK_SECRET = 'SEC_SUPER_SECRET';
    const hookRender = await slots.panel.render({ state: {} });
    expect(hookRender.badgeText).toBe('Webhook 就绪');
    expect(JSON.stringify(hookRender)).not.toContain('secret_wh_tok');
    expect(JSON.stringify(hookRender)).not.toContain('SEC_SUPER_SECRET');

    const failProbe = await slots.panel.action('probe', {}, { state: {} });
    expect(failProbe.badgeText).toBe('仅 Webhook');

    const mock = await startMockDingTalk();
    process.env.DINGTALK_APP_KEY = 'ding_key_1';
    process.env.DINGTALK_APP_SECRET = 'ding_sec_1';
    process.env.DINGTALK_UNION_ID = 'u_union_1';
    process.env.DINGTALK_API_BASE_URL = mock.baseUrl;

    const okProbe = await slots.panel.action('probe', {}, { state: {} });
    expect(okProbe.badgeText).toBe('已连通');
    expect(okProbe.state.lastProbe.todos[0].subject).toBe('验证钉钉插件');
    const serialized = JSON.stringify(okProbe);
    expect(serialized).not.toContain('ding_sec_1');
    expect(serialized).not.toContain('SEC_SUPER_SECRET');
    expect(serialized).not.toContain('secret_wh_tok');
  });
});
