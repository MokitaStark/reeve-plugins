import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { encodeFieldKey } from './compiler.mjs';
import { activate, deactivate, slots, tools } from './index.mjs';
import { setByJsonPointer, validateA2UIMessages } from './protocol.mjs';

const tempDirs = [];
const servers = [];

function createTempProjectDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-a2ui-test-'));
  tempDirs.push(dir);
  return dir;
}

function startMockA2UIServer(handler) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      handler(req, res, rawBody);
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
  delete process.env.A2UI_ENDPOINT_URL;
  delete process.env.A2UI_API_KEY;
  delete process.env.A2UI_AUTH_HEADER;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
  while (servers.length > 0) {
    const srv = servers.pop();
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
  }
});

describe('Reeve Google A2UI 生成式 UI 插件', () => {
  it('清单声明的工具、图标、插槽与模块导出严格一致且无 stdout 污染', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('a2ui');
    expect(manifest.kind).toBe('worker');
    expect(manifest.version).toBe('1.1.0');
    expect(manifest.icon).toBe('icon.svg');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    expect(manifest.slots.map((s) => s.slot)).toEqual(['right_panel', 'main', 'sidebar.nav']);
    expect(typeof slots.panel.render).toBe('function');
    expect(typeof slots.panel.action).toBe('function');
    expect(typeof slots.studio.render).toBe('function');
    expect(typeof slots.studio.action).toBe('function');

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|foreignObject|on[a-z]+\s*=/i);

    for (const file of ['protocol.mjs', 'compiler.mjs', 'index.mjs']) {
      const code = readFileSync(path.join(import.meta.dir, file), 'utf8');
      expect(code).not.toMatch(/\bconsole\.log\s*\(/);
      expect(code).not.toMatch(/process\.stdout\.write/);
    }
  });

  it('支持 v0.8 / v0.9 / v1.0 协议解析、adjacency 解码与 Markdown JSONL', async () => {
    await activate({});

    const v08Stream = [
      JSON.stringify({ beginRendering: { surfaceId: 'legacy_card', root: 'root_col' } }),
      JSON.stringify({
        surfaceUpdate: {
          surfaceId: 'legacy_card',
          components: [
            { id: 'root_col', component: { Column: { children: { explicitList: ['title_txt', 'cta_btn'] } } } },
            { id: 'title_txt', component: { Text: { text: { path: '/title' }, usageHint: 'h2' } } },
            {
              id: 'cta_btn',
              component: {
                Button: {
                  child: 'cta_label',
                  primary: true,
                  action: { name: 'confirm_v08', context: [{ key: 'title', value: { path: '/title' } }] },
                },
              },
            },
            { id: 'cta_label', component: { Text: { text: { literalString: '确认操作' } } } },
          ],
        },
      }),
      JSON.stringify({
        dataModelUpdate: {
          surfaceId: 'legacy_card',
          path: '/',
          contents: [
            { key: 'title', valueString: 'v0.8 兼容测试卡片' },
            { key: 'count', valueNumber: 42 },
          ],
        },
      }),
    ].join('\n');

    const check = await tools.validate_stream({ jsonl: `\`\`\`jsonl\n${v08Stream}\n\`\`\`` });
    expect(check.ok).toBe(true);
    expect(check.detectedVersion).toBe('v0.8');
    expect(check.messageCount).toBe(3);

    const applied = await tools.apply_messages({ jsonl: `\`\`\`jsonl\n${v08Stream}\n\`\`\`` });
    expect(applied.ok).toBe(true);
    expect(applied.affectedSurfaces).toEqual(['legacy_card']);

    const got = await tools.get_surface({ surfaceId: 'legacy_card' });
    expect(got.surface.dataModel.title).toBe('v0.8 兼容测试卡片');
    expect(got.surface.dataModel.count).toBe(42);

    const exportedV10 = await tools.export_jsonl({ surfaceId: 'legacy_card', version: 'v1.0' });
    expect(exportedV10.jsonl).toContain('agent_to_renderer');
    expect(exportedV10.jsonl).toContain('"@path":"/"');
  });

  it('拦截 JSON Pointer 原型链污染并检测组件循环引用', () => {
    expect(() => setByJsonPointer({}, '/__proto__/polluted', true)).toThrow('非法 JSON Pointer');
    expect(() => setByJsonPointer({}, '/a/constructor/x', 1)).toThrow('非法 JSON Pointer');

    const cyclicStream = [
      { version: 'v0.9', createSurface: { surfaceId: 'cyc', root: 'a' } },
      {
        version: 'v0.9',
        updateComponents: {
          surfaceId: 'cyc',
          components: [
            { id: 'a', component: 'Column', children: ['b'] },
            { id: 'b', component: 'Card', children: ['a'] },
          ],
        },
      },
    ];
    const check = validateA2UIMessages(cyclicStream);
    expect(check.ok).toBe(false);
    expect(check.errors.some((e) => e.includes('循环引用'))).toBe(true);
  });

  it('加载全部示例模板并编译为 render_ui GenUISpec 与工作区安全保存', async () => {
    const rootPath = createTempProjectDir();
    await activate({ project: { id: 'p1', rootPath } });

    const cat = await tools.get_catalog();
    expect(cat.templates.length).toBe(3);
    expect(Object.keys(cat.standardCatalog.components).length).toBe(20);

    const loaded = await tools.load_template({ templateId: 'travel-booking' });
    expect(loaded.ok).toBe(true);
    expect(loaded.affectedSurfaces).toEqual(['travel_booking']);

    const compiled = await tools.compile_to_render_ui({ surfaceId: 'travel_booking' });
    expect(compiled.renderUiSpec.title).toBe('智能差旅预订向导');
    expect(compiled.renderUiSpec.blocks.some((b) => b.type === 'form')).toBe(true);
    const formBlock = compiled.renderUiSpec.blocks.find((b) => b.type === 'form');
    expect(formBlock.fields.some((f) => f.type === 'toggle')).toBe(true);
    expect(formBlock.fields.some((f) => f.type === 'slider')).toBe(true);
    expect(compiled.renderUiSpec.actions.length).toBe(2);

    await tools.load_template({ templateId: 'release-dashboard' });
    const dashSpec = await tools.compile_to_render_ui({ surfaceId: 'release_dashboard' });
    expect(dashSpec.renderUiSpec.blocks.some((b) => b.type === 'tabs')).toBe(true);

    const saved = await tools.save_surface_file({
      surfaceId: 'travel_booking',
      filePath: '.reeve/a2ui/booking.a2ui.jsonl',
      version: 'v0.9',
    });
    expect(saved.ok).toBe(true);

    const loadedFile = await tools.load_surface_file({ filePath: '.reeve/a2ui/booking.a2ui.jsonl' });
    expect(loadedFile.ok).toBe(true);
    expect(loadedFile.validation.surfacesPreview[0].surfaceId).toBe('travel_booking');

    await expect(tools.save_surface_file({ surfaceId: 'travel_booking', filePath: '../escape.jsonl' })).rejects.toThrow(
      '工作区之外',
    );
    await expect(tools.load_surface_file({ filePath: '/etc/passwd' })).rejects.toThrow('绝对路径');

    // 符号链接逃逸与超大数组索引安全拦截
    const outsideDir = createTempProjectDir();
    const outsideFile = path.join(outsideDir, 'secret.txt');
    writeFileSync(outsideFile, 'SECRET_DATA', 'utf8');
    symlinkSync(outsideFile, path.join(rootPath, 'link.jsonl'));
    await expect(tools.load_surface_file({ filePath: 'link.jsonl' })).rejects.toThrow('符号链接');

    symlinkSync(outsideDir, path.join(rootPath, 'linkdir'));
    await expect(
      tools.save_surface_file({ surfaceId: 'travel_booking', filePath: 'linkdir/evil.jsonl' }),
    ).rejects.toThrow('符号链接');

    // 默认路径对 surfaceId 做安全清洗，防止 ../../ 逃出 .reeve/a2ui/
    await tools.apply_messages({
      messages: [
        { version: 'v0.9', createSurface: { surfaceId: '../../escape_id', root: 'r' } },
        { version: 'v0.9', updateComponents: { surfaceId: '../../escape_id', components: [{ id: 'r', component: 'Text', text: 'ok' }] } },
      ],
    });
    const sanitizedSave = await tools.save_surface_file({ surfaceId: '../../escape_id' });
    expect(sanitizedSave.path.startsWith('.reeve/a2ui/') || sanitizedSave.path.startsWith('.reeve\\a2ui\\')).toBe(true);

    expect(() => setByJsonPointer({ items: [] }, '/items/100000000', 'boom')).toThrow('超出安全上限');

    const delRes = await tools.delete_surface({ surfaceId: 'release_dashboard' });
    expect(delRes.deleted).toBe(true);
  });

  it('原生插槽支持交互编辑、滑块步进、标签切换与 userAction 事件回传', async () => {
    await activate({});

    const emptyPanel = await slots.panel.render({ state: {} });
    expect(emptyPanel.badgeText).toBe('待加载');

    const loaded = await slots.panel.action('load_template', { templateId: 'travel-booking' }, { state: {} });
    expect(loaded.badgeText).toBe('1 面板');
    expect(loaded.toast).toContain('行程预订');

    const destKey = encodeFieldKey('travel_booking', '/form/destination');
    const stepRes = await slots.panel.action(
      'a2ui_slider_step',
      { surfaceId: 'travel_booking', pointer: '/form/budgetK', delta: 3, min: 2, max: 30 },
      { state: { ...loaded.state, [destKey]: '大阪 (KIX)' } },
    );
    expect(stepRes.state[encodeFieldKey('travel_booking', '/form/budgetK')]).toBe(15);

    const actionRes = await slots.panel.action(
      'a2ui_user_action',
      {
        surfaceId: 'travel_booking',
        componentId: 'submit_btn',
        actionName: 'submit_booking',
        contextSpec: {
          destination: { '@path': '/form/destination' },
          budgetK: { '@path': '/form/budgetK' },
        },
      },
      { state: stepRes.state },
    );
    expect(actionRes.toast).toContain('submit_booking');
    expect(actionRes.insertText).toContain('大阪 (KIX)');
    expect(actionRes.insertText).toContain('"budgetK": 15');

    const dashLoaded = await slots.studio.action('load_template', { templateId: 'release-dashboard' }, { state: {} });
    const tabSwitched = await slots.studio.action(
      'a2ui_select_tab',
      { surfaceId: 'release_dashboard', tabIndex: 1 },
      { state: dashLoaded.state },
    );
    expect(tabSwitched.state['a2uiTab::release_dashboard']).toBe(1);
    expect(JSON.stringify(tabSwitched.view)).toContain('批准全量发布');
  });

  it('远端 A2UI Endpoint 回流更新 Surface 且不泄露鉴权密钥', async () => {
    const endpoint = await startMockA2UIServer((req, res, rawBody) => {
      if (req.headers.authorization !== 'Bearer a2ui_secret_xyz') {
        res.writeHead(401).end('unauthorized a2ui_secret_xyz');
        return;
      }
      const parsed = JSON.parse(rawBody);
      const act = parsed.renderer_to_agent?.action || parsed.action || parsed.userAction;
      expect(act.name).toBe('escalate_incident');
      res.setHeader('Content-Type', 'application/a2ui+json');
      res.end(
        JSON.stringify({
          version: 'v1.0',
          agent_to_renderer: {
            updateDataModel: {
              surfaceId: 'incident_triage',
              '@path': '/incident/severity',
              value: 'P0',
            },
          },
        }),
      );
    });

    process.env.A2UI_ENDPOINT_URL = endpoint;
    process.env.A2UI_API_KEY = 'a2ui_secret_xyz';
    await activate({});
    await tools.load_template({ templateId: 'incident-triage' });

    const res = await tools.dispatch_user_action({
      surfaceId: 'incident_triage',
      name: 'escalate_incident',
      sourceComponentId: 'inc_ack_btn',
      context: { incidentId: 'INC-2026-884' },
    });
    expect(res.ok).toBe(true);
    expect(res.remoteResult.forwarded).toBe(true);
    expect(res.remoteResult.appliedCount).toBe(1);

    const updated = await tools.get_surface({ surfaceId: 'incident_triage' });
    expect(updated.surface.dataModel.incident.severity).toBe('P0');
    expect(JSON.stringify(res)).not.toContain('a2ui_secret_xyz');
  });
});
