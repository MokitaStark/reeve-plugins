import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { activate, deactivate, slots, tools } from './index.mjs';

const servers = [];

function startMockWeCom() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'GET' && url.pathname === '/cgi-bin/gettoken') {
        if (url.searchParams.get('corpid') !== 'ww_corp_1' || url.searchParams.get('corpsecret') !== 'ww_sec_1') {
          res.end(JSON.stringify({ errcode: 40013, errmsg: 'invalid corpid' }));
          return;
        }
        res.end(JSON.stringify({ errcode: 0, access_token: 'ww_acc_tok', expires_in: 7200 }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/cgi-bin/webhook/send') {
        res.end(JSON.stringify({ errcode: 0, errmsg: 'ok' }));
        return;
      }
      if (url.searchParams.get('access_token') !== 'ww_acc_tok') {
        res.writeHead(401).end(JSON.stringify({ errcode: 40014, errmsg: 'invalid access_token' }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/cgi-bin/message/send') {
        const body = JSON.parse(rawBody);
        res.end(JSON.stringify({ errcode: 0, errmsg: 'ok', msgid: `msg_${body.agentid}` }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/cgi-bin/wedoc/get_doc_base_info') {
        res.end(JSON.stringify({ errcode: 0, doc_base_info: { docid: 'dc_1', doc_name: '架构说明', doc_type: 3 } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/cgi-bin/wedoc/document/get') {
        res.end(JSON.stringify({ errcode: 0, version: 5, document: { children: [{ text_run: { content: '微文档正文内容' } }] } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/cgi-bin/wedoc/create_doc') {
        const body = JSON.parse(rawBody);
        res.end(JSON.stringify({ errcode: 0, docid: 'dc_new', url: `https://doc.weixin.qq.com/doc/${body.doc_type}` }));
        return;
      }
      res.writeHead(404).end(JSON.stringify({ errcode: 404, errmsg: 'not found' }));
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
  delete process.env.WECOM_CORP_ID;
  delete process.env.WECOM_CORP_SECRET;
  delete process.env.WECOM_AGENT_ID;
  delete process.env.WECOM_WEBHOOK_URL;
  delete process.env.WECOM_WEBHOOK_KEY;
  delete process.env.WECOM_API_BASE_URL;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve 企业微信协同连接器', () => {
  it('清单声明的工具、图标与插槽与模块导出一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('wecom');
    expect(manifest.slots[0].order).toBe(35);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|foreignObject|on[a-z]+\s*=/i);
  });

  it('群机器人 Webhook、应用消息与 WeDoc 微文档操作正常并拦截恶意 Webhook', async () => {
    const baseUrl = await startMockWeCom();
    process.env.WECOM_CORP_ID = 'ww_corp_1';
    process.env.WECOM_CORP_SECRET = 'ww_sec_1';
    process.env.WECOM_AGENT_ID = '1000002';
    process.env.WECOM_WEBHOOK_KEY = 'hook_key_1';
    process.env.WECOM_API_BASE_URL = baseUrl;
    await activate({});

    const wh = await tools.send_webhook_message({ msgType: 'markdown', content: '**构建成功**' });
    expect(wh.ok).toBe(true);

    await expect(
      tools.send_webhook_message({ content: 'bad', webhookUrl: 'https://evil.example/hook' }),
    ).rejects.toThrow('webhookUrl');
    await expect(
      tools.send_webhook_message({ content: 'bad', webhookUrl: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=attacker' }),
    ).rejects.toThrow('webhookUrl');

    const appMsg = await tools.send_app_message({ content: '测试通知' });
    expect(appMsg.msgId).toBe('msg_1000002');

    const info = await tools.get_doc_info({ docId: 'dc_1' });
    expect(info.docName).toBe('架构说明');

    const doc = await tools.read_doc({ docId: 'dc_1' });
    expect(doc.content).toContain('微文档正文内容');

    const created = await tools.create_doc({ docName: '发布记录', docType: 'sheet' });
    expect(created.docId).toBe('dc_new');
  });

  it('右侧栏插槽脱敏凭据与 Webhook Key 并支持 probe 诊断', async () => {
    process.env.WECOM_WEBHOOK_URL = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=secret_hook_key';
    const hookRender = await slots.panel.render({ state: {} });
    expect(hookRender.badgeText).toBe('Webhook 就绪');
    expect(JSON.stringify(hookRender)).not.toContain('secret_hook_key');

    const failProbe = await slots.panel.action('probe', {}, { state: {} });
    expect(failProbe.badgeText).toBe('仅 Webhook');

    const baseUrl = await startMockWeCom();
    process.env.WECOM_CORP_ID = 'ww_corp_1';
    process.env.WECOM_CORP_SECRET = 'ww_sec_1';
    process.env.WECOM_API_BASE_URL = baseUrl;

    const okProbe = await slots.panel.action('probe', {}, { state: {} });
    expect(okProbe.badgeText).toBe('已连通');
    expect(JSON.stringify(okProbe)).not.toContain('ww_sec_1');
    expect(JSON.stringify(okProbe)).not.toContain('secret_hook_key');
  });
});
