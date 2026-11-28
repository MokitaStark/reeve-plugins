import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { activate, deactivate, parseFeishuUrl, signFeishuWebhook, slots, tools } from './index.mjs';

const servers = [];

function startMockFeishu() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST' && url.pathname === '/auth/v3/tenant_access_token/internal') {
        res.end(JSON.stringify({ code: 0, tenant_access_token: 't-feishu-tok' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/im/v1/chats') {
        res.end(JSON.stringify({ code: 0, data: { items: [{ chat_id: 'oc_1', name: '研发群' }] } }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/im/v1/messages') {
        res.end(JSON.stringify({ code: 0, data: { items: [{ message_id: 'om_1', msg_type: 'text', body: { content: '{"text":"hello"}' } }] } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/im/v1/messages') {
        res.end(JSON.stringify({ code: 0, data: { message_id: 'om_2' } }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/wiki/v2/spaces/get_node') {
        const token = url.searchParams.get('token');
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              node: {
                space_id: 'spc_1',
                node_token: token,
                obj_token: token === 'wik_base_1' ? 'app_bi_1' : 'dox_1',
                obj_type: token === 'wik_base_1' ? 'bitable' : 'docx',
                title: 'Wiki 文档',
              },
            },
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/docx/v1/documents/dox_1') {
        res.end(JSON.stringify({ code: 0, data: { document: { document_id: 'dox_1', title: '需求规格说明书', revision_id: 7 } } }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/docx/v1/documents/dox_1/raw_content') {
        res.end(JSON.stringify({ code: 0, data: { content: '背景目标\n支持 Docx 与 Bitable 接入' } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/docx/v1/documents/dox_1/blocks/dox_1/children') {
        const body = JSON.parse(raw);
        res.end(JSON.stringify({ code: 0, data: { children: body.children, document_revision_id: 8 } }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/bitable/v1/apps/app_bi_1/tables') {
        res.end(JSON.stringify({ code: 0, data: { items: [{ table_id: 'tbl_1', name: '需求跟踪表' }] } }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/bitable/v1/apps/app_bi_1/tables/tbl_1/records') {
        res.end(JSON.stringify({ code: 0, data: { total: 1, items: [{ record_id: 'rec_1', fields: { 需求名称: '插件槽支持' } }] } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/bitable/v1/apps/app_bi_1/tables/tbl_1/records') {
        const body = JSON.parse(raw);
        res.end(JSON.stringify({ code: 0, data: { record: { record_id: 'rec_2', fields: body.fields } } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/webhook') {
        const body = JSON.parse(raw);
        if (!body.sign || !body.timestamp) {
          res.writeHead(400).end(JSON.stringify({ code: 1, msg: 'missing sign' }));
          return;
        }
        res.end(JSON.stringify({ code: 0, StatusCode: 0 }));
        return;
      }
      res.writeHead(404).end(JSON.stringify({ code: 404, msg: 'not found' }));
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
  delete process.env.FEISHU_APP_ID;
  delete process.env.FEISHU_APP_SECRET;
  delete process.env.FEISHU_API_BASE_URL;
  delete process.env.FEISHU_WEBHOOK_URL;
  delete process.env.FEISHU_WEBHOOK_SECRET;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve 飞书协同连接器', () => {
  it('清单声明的工具、图标与插槽与插件导出完全一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('feishu');
    expect(manifest.version).toBe('1.1.0');
    expect(manifest.icon).toBe('icon.svg');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    expect(manifest.tools.length).toBe(8);

    expect(Array.isArray(manifest.slots)).toBe(true);
    expect(manifest.slots.length).toBe(1);
    expect(manifest.slots[0].id).toBe('panel');
    expect(manifest.slots[0].slot).toBe('right_panel');
    expect(typeof slots.panel.render).toBe('function');
    expect(typeof slots.panel.action).toBe('function');

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|foreignObject|on[a-z]+\s*=/i);
  });

  it('正确解析飞书 Docx/Wiki/Bitable 链接并拒绝非官方域名', () => {
    expect(parseFeishuUrl('https://sample.feishu.cn/wiki/wik_doc_1')).toEqual({
      kind: 'wiki',
      token: 'wik_doc_1',
      tableId: null,
      viewId: null,
    });
    expect(parseFeishuUrl('https://sample.feishu.cn/base/app_bi_1?table=tbl_1&view=vew_1')).toEqual({
      kind: 'base',
      token: 'app_bi_1',
      tableId: 'tbl_1',
      viewId: 'vew_1',
    });
    expect(() => parseFeishuUrl('https://evil.example.com/docx/dox_1')).toThrow('feishu.cn');
  });

  it('Webhook 签名、开放平台群聊、Docx/Wiki 云文档与多维表格操作均正常', async () => {
    const apiBaseUrl = await startMockFeishu();
    process.env.FEISHU_APP_ID = 'cli_1';
    process.env.FEISHU_APP_SECRET = 'sec_1';
    process.env.FEISHU_API_BASE_URL = apiBaseUrl;
    process.env.FEISHU_WEBHOOK_URL = `${apiBaseUrl}/webhook`;
    process.env.FEISHU_WEBHOOK_SECRET = 'hook_sec';

    expect(signFeishuWebhook('hook_sec', 1700000000).length).toBeGreaterThan(10);
    await activate({});

    const chats = await tools.list_chats({ apiBaseUrl: 'http://127.0.0.1:9/evil' });
    expect(chats.chats[0].name).toBe('研发群');

    const msgs = await tools.read_messages({ chatId: 'oc_1' });
    expect(msgs.messages[0].messageId).toBe('om_1');

    const sentOpen = await tools.send_message({ chatId: 'oc_1', title: '构建通知', text: '通过' });
    expect(sentOpen.mode).toBe('open-api');

    const sentHook = await tools.send_message({ text: '上线完成' });
    expect(sentHook.mode).toBe('webhook');

    await expect(
      tools.send_message({ text: 'bad', webhookUrl: 'https://collector.example/steal' }),
    ).rejects.toThrow('webhookUrl');
    await expect(
      tools.send_message({ text: 'bad', webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/attacker' }),
    ).rejects.toThrow('webhookUrl');

    const wikiNode = await tools.resolve_wiki_node({ tokenOrUrl: 'https://sample.feishu.cn/wiki/wik_doc_1' });
    expect(wikiNode.objToken).toBe('dox_1');

    const doc = await tools.read_doc({ documentIdOrUrl: 'https://sample.feishu.cn/wiki/wik_doc_1' });
    expect(doc.title).toBe('需求规格说明书');
    expect(doc.content).toContain('支持 Docx 与 Bitable 接入');

    const appended = await tools.append_doc_text({ documentIdOrUrl: 'dox_1', text: '第一段\n第二段' });
    expect(appended.appendedCount).toBe(2);
    expect(appended.revisionId).toBe(8);

    const rows = await tools.query_bitable_records({ appTokenOrUrl: 'https://sample.feishu.cn/base/app_bi_1' });
    expect(rows.tableId).toBe('tbl_1');
    expect(rows.records[0].fields['需求名称']).toBe('插件槽支持');

    const createdRow = await tools.create_bitable_record({
      appTokenOrUrl: 'https://sample.feishu.cn/wiki/wik_base_1',
      tableId: 'tbl_1',
      fields: { 需求名称: '飞书多维表格写回' },
    });
    expect(createdRow.ok).toBe(true);
    expect(createdRow.recordId).toBe('rec_2');
  });

  it('右侧栏插槽首屏极速自检不泄露密钥或 Webhook URL，且 probe 支持群聊探测与异常兜底', async () => {
    const emptyRender = await slots.panel.render({ state: {} });
    expect(emptyRender.badgeText).toBe('待配置');

    process.env.FEISHU_WEBHOOK_URL = 'https://open.feishu.cn/open-apis/bot/v2/hook/secret_hook_token';
    process.env.FEISHU_WEBHOOK_SECRET = 'my_super_secret';
    const hookRender = await slots.panel.render({ state: {} });
    expect(hookRender.badgeText).toBe('Webhook 就绪');
    expect(JSON.stringify(hookRender)).not.toContain('secret_hook_token');
    expect(JSON.stringify(hookRender)).not.toContain('my_super_secret');

    const noAppProbe = await slots.panel.action('probe', {}, { state: {} });
    expect(noAppProbe.state.lastProbe.ok).toBe(false);
    expect(noAppProbe.badgeText).toBe('仅 Webhook');

    const apiBaseUrl = await startMockFeishu();
    process.env.FEISHU_APP_ID = 'cli_secret_id';
    process.env.FEISHU_APP_SECRET = 'app_secret_val';
    process.env.FEISHU_API_BASE_URL = apiBaseUrl;

    const okProbe = await slots.panel.action('probe', {}, { state: {} });
    expect(okProbe.badgeText).toBe('已连通');
    expect(okProbe.state.lastProbe.ok).toBe(true);
    expect(okProbe.state.lastProbe.chats[0].name).toBe('研发群');
    const serialized = JSON.stringify(okProbe);
    expect(serialized).not.toContain('cli_secret_id');
    expect(serialized).not.toContain('app_secret_val');
    expect(serialized).not.toContain('secret_hook_token');
  });
});
