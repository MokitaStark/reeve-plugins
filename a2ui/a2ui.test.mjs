import { afterEach, describe, expect, it } from 'bun:test';
import { lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { assertSafeHttpBaseUrl, encodeFieldKey, sanitizeA2UIMessage, sanitizeAuthHeaderName } from './compiler.mjs';
import { activate, deactivate, slots, tools } from './index.mjs';
import { getByJsonPointer, setByJsonPointer, validateA2UIMessages } from './protocol.mjs';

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

  it('修复 CheckBox toggle 的 { field, checked } 载荷与小数滑块精度及列表内相对路径', async () => {
    await activate({});
    await tools.load_template({ templateId: 'travel-booking' });

    // 桌面端 ui.Switch 派发 { field, checked } 而非 { field, value }
    const checkKey = encodeFieldKey('travel_booking', '/form/includeInsurance');
    const toggledOff = await slots.panel.action(
      'a2ui_sync_field',
      { surfaceId: 'travel_booking', fieldKey: checkKey, field: checkKey, checked: false },
      { state: { activeSurfaceId: 'travel_booking', [checkKey]: true } },
    );
    expect(toggledOff.state[checkKey]).toBe(false);
    const afterOff = await tools.get_surface({ surfaceId: 'travel_booking' });
    expect(afterOff.surface.dataModel.form.includeInsurance).toBe(false);

    // 列表模板中的相对路径 Slider 应解析为完整条目路径 /items/1/weight 且步进不出现浮点尾差
    await tools.apply_messages({
      messages: [
        { version: 'v0.9', createSurface: { surfaceId: 'list_sliders', root: 'root_list' } },
        {
          version: 'v0.9',
          updateComponents: {
            surfaceId: 'list_sliders',
            components: [
              { id: 'root_list', component: 'ListView', itemTemplate: { componentId: 'item_slider', path: '/items' } },
              {
                id: 'item_slider',
                component: 'Slider',
                label: { '@path': 'name' },
                minValue: 0,
                maxValue: 1,
                step: 0.1,
                value: { '@path': 'weight' },
              },
            ],
          },
        },
        {
          version: 'v0.9',
          updateDataModel: {
            surfaceId: 'list_sliders',
            path: '/',
            value: {
              items: [
                { name: 'A', weight: 0.1 },
                { name: 'B', weight: 0.2 },
              ],
            },
          },
        },
      ],
    });
    const rendered = await slots.panel.render({ state: { activeSurfaceId: 'list_sliders' } });
    const serializedView = JSON.stringify(rendered.view);
    expect(serializedView).toContain('"/items/1/weight"');

    const stepped = await slots.panel.action(
      'a2ui_slider_step',
      { surfaceId: 'list_sliders', pointer: '/items/1/weight', delta: 0.1, min: 0, max: 1, step: 0.1 },
      { state: rendered.state },
    );
    expect(stepped.state[encodeFieldKey('list_sliders', '/items/1/weight')]).toBe(0.3);
    const updatedList = await tools.get_surface({ surfaceId: 'list_sliders' });
    expect(updatedList.surface.dataModel.items[1].weight).toBe(0.3);
  });

  it('支持多 Tabs 独立状态、Tabs/Modal/Image/MultiSelect 深度编译与 v0.8 按钮上下文', async () => {
    await activate({});

    // release-dashboard 的第二个 Tab（approval_card）不再降级为占位 markdown，而是完整编译出 form 区块与按钮动作
    await tools.load_template({ templateId: 'release-dashboard' });
    const dashSpec = await tools.compile_to_render_ui({ surfaceId: 'release_dashboard' });
    const tabsBlk = dashSpec.renderUiSpec.blocks.find((b) => b.type === 'tabs');
    expect(tabsBlk.tabs.length).toBe(2);
    expect(tabsBlk.tabs[1].blocks.some((b) => b.type === 'form')).toBe(true);
    expect(dashSpec.renderUiSpec.actions.some((a) => a.label === '批准全量发布')).toBe(true);

    // 复杂组件综合编译：Image + MultipleChoice + Modal(多块折叠) + v0.8 数组 action.context + TextField 正则提示 + 多 Tabs 隔离
    await tools.apply_messages({
      messages: [
        { version: 'v0.9', createSurface: { surfaceId: 'rich_ui', root: 'root' } },
        {
          version: 'v0.9',
          updateComponents: {
            surfaceId: 'rich_ui',
            components: [
              { id: 'root', component: 'Column', children: ['hero_img', 'tags_pick', 'code_input', 'detail_modal', 'tabs_a', 'tabs_b', 'v08_btn'] },
              { id: 'hero_img', component: 'Image', url: 'https://example.com/banner.png', alt: '示例横幅' },
              {
                id: 'tags_pick',
                component: 'ChoicePicker',
                label: '标签多选',
                maxAllowedSelections: 3,
                value: { '@path': '/tags' },
                options: [
                  { label: '前端', value: 'fe' },
                  { label: '后端', value: 'be' },
                  { label: '安全', value: 'sec' },
                ],
              },
              {
                id: 'code_input',
                component: 'TextField',
                label: '工单号',
                validationRegexp: '^INC-\\d+$',
                text: { '@path': '/ticket' },
              },
              { id: 'detail_modal', component: 'Modal', title: '展开详情', open: { literalBoolean: true }, contentChild: 'modal_col' },
              { id: 'modal_col', component: 'Column', children: ['modal_t1', 'modal_t2'] },
              { id: 'modal_t1', component: 'Text', text: '第一段诊断' },
              { id: 'modal_t2', component: 'Text', text: '第二段诊断' },
              { id: 'tabs_a', component: 'Tabs', activeTab: 1, tabItems: [{ title: 'A1', child: 'modal_t1' }, { title: 'A2', child: 'modal_t2' }] },
              { id: 'tabs_b', component: 'Tabs', tabItems: [{ title: 'B1', child: 'modal_t1' }, { title: 'B2', child: 'modal_t2' }] },
              {
                id: 'v08_btn',
                component: 'Button',
                label: '提交 v0.8',
                primary: { literalBoolean: true },
                action: { name: 'submit_v08', context: [{ key: 'ticket', value: { path: '/ticket' } }] },
              },
            ],
          },
        },
        {
          version: 'v0.9',
          updateDataModel: {
            surfaceId: 'rich_ui',
            path: '/',
            value: { tags: ['fe', 'sec'], ticket: 'BAD_ID' },
          },
        },
      ],
    });

    const specRes = await tools.compile_to_render_ui({ surfaceId: 'rich_ui' });
    expect(specRes.renderUiSpec.blocks.some((b) => b.type === 'image' && b.items[0].url === 'https://example.com/banner.png')).toBe(true);
    const formBlk = specRes.renderUiSpec.blocks.find((b) => b.type === 'form');
    const multiField = formBlk.fields.find((f) => f.name === 'tags_pick');
    expect(multiField.type).toBe('multiselect');
    expect(multiField.value).toEqual(['fe', 'sec']);
    expect(specRes.renderUiSpec.blocks.some((b) => b.type === 'accordion' && b.items[0].defaultOpen === true)).toBe(true);
    expect(specRes.renderUiSpec.actions[0].prompt).toContain('"ticket":"BAD_ID"');

    // 原生插槽应渲染 TextField 正则不匹配提示，并隔离两个 Tabs 组件状态
    const panelRes = await slots.panel.render({ state: { activeSurfaceId: 'rich_ui' } });
    expect(JSON.stringify(panelRes.view)).toContain('格式未匹配规则');

    const switchB = await slots.panel.action(
      'a2ui_select_tab',
      { surfaceId: 'rich_ui', componentId: 'tabs_b', tabIndex: 1 },
      { state: panelRes.state },
    );
    expect(switchB.state['a2uiTab::rich_ui::tabs_b']).toBe(1);
    expect(switchB.state['a2uiTab::rich_ui::tabs_a']).toBeUndefined();
  });

  it('严格 RFC 6901 索引解析、带说明文字的围栏提取、跨版本导出往返与安全防护', async () => {
    const rootPath = createTempProjectDir();
    await activate({ project: { id: 'p2', rootPath } });

    // 空段或前导零不应命中数组下标 0/1
    expect(getByJsonPointer({ arr: ['first', 'second'] }, '/arr/')).toBeUndefined();
    expect(getByJsonPointer({ arr: ['first', 'second'] }, '/arr/01')).toBeUndefined();
    expect(getByJsonPointer({ arr: ['first', 'second'] }, '/arr/0')).toBe('first');

    // 带前后说明文字的 Markdown 代码块应被正确提取，且 updateDataModel 省略 value 时删除非根键
    const proseWrapped = [
      '以下是为您生成的界面流：',
      '```jsonl',
      '{"version":"v0.9","createSurface":{"surfaceId":"prose_demo","root":"t"}}',
      '{"version":"v0.9","updateComponents":{"surfaceId":"prose_demo","components":[{"id":"t","component":"Text","text":{"path":"/a"}}]}}',
      '{"version":"v0.9","updateDataModel":{"surfaceId":"prose_demo","path":"/","value":{"a":"hello","obsolete":"drop_me"}}}',
      '{"version":"v0.9","updateDataModel":{"surfaceId":"prose_demo","path":"/obsolete"}}',
      '```',
      '希望符合预期。',
    ].join('\n');
    const applied = await tools.apply_messages({ jsonl: proseWrapped });
    expect(applied.ok).toBe(true);
    const surf = await tools.get_surface({ surfaceId: 'prose_demo' });
    expect(surf.surface.dataModel).toEqual({ a: 'hello' });

    // 跨版本导出 v0.9 -> v0.8 应正确转换为 explicitList / path 并可再次通过静态校验
    await tools.load_template({ templateId: 'travel-booking' });
    const exportedV08 = await tools.export_jsonl({ surfaceId: 'travel_booking', version: 'v0.8' });
    expect(exportedV08.jsonl).toContain('"explicitList"');
    expect(exportedV08.jsonl).not.toContain('"@path"');
    const recheck = await tools.validate_stream({ jsonl: exportedV08.jsonl });
    expect(recheck.ok).toBe(true);
    expect(recheck.detectedVersion).toBe('v0.8');

    // Studio 交互动作：载入编辑器、静态校验、错误草稿降级提示、保存与删除
    const toDraft = await slots.studio.action('load_active_to_draft', { surfaceId: 'travel_booking' }, { state: {} });
    expect(toDraft.state.draftJsonl).toContain('travel_booking');
    const validDraft = await slots.studio.action('validate_draft', {}, { state: toDraft.state });
    expect(validDraft.toast).toContain('校验通过');
    const badDraft = await slots.studio.action('apply_draft', {}, { state: { draftJsonl: '{broken json' } });
    expect(badDraft.toast).toContain('应用失败');
    expect(badDraft.state.draftFeedback.tone).toBe('danger');
    const saved = await slots.studio.action('save_active_surface', { surfaceId: 'travel_booking' }, { state: toDraft.state, project: { rootPath } });
    expect(saved.toast).toContain('.reeve/a2ui/');
    const deleted = await slots.studio.action('delete_active_surface', { surfaceId: 'travel_booking' }, { state: saved.state });
    expect(deleted.toast).toContain('已移除');

    // SSRF 与自定义鉴权头注入防护
    expect(() => assertSafeHttpBaseUrl('http://0.0.0.0:8080/a2ui')).toThrow('禁止指向');
    expect(() => assertSafeHttpBaseUrl('https://100.100.100.200/latest/meta-data/')).toThrow('禁止指向');
    expect(() => assertSafeHttpBaseUrl('https://[fe80::1]/a2ui')).toThrow('禁止指向');
    expect(() => sanitizeAuthHeaderName('X-Bad\r\nInject: 1')).toThrow('仅允许 ASCII');
    process.env.A2UI_AUTH_HEADER = 'X-My-Secret';
    expect(sanitizeA2UIMessage('err X-My-Secret: topsecret999 ?token=abc123')).toBe('err X-My-Secret: *** ?token=***');
  });

  it('双语 locale/{zh,en}.json 与静态矢量预览图 previews/panel.svg 严格合规', () => {
    const manifest = JSON.parse(readFileSync(new URL('./reeve.plugin.json', import.meta.url), 'utf8'));
    const allowedKeys = new Set(['title', 'description', 'detail']);

    for (const lang of ['zh', 'en']) {
      const localeUrl = new URL(`./locale/${lang}.json`, import.meta.url);
      const st = lstatSync(localeUrl);
      expect(st.isFile()).toBe(true);
      expect(st.isSymbolicLink()).toBe(false);
      const raw = readFileSync(localeUrl, 'utf8');
      expect(Buffer.byteLength(raw, 'utf8')).toBeLessThan(8192);
      const data = JSON.parse(raw);
      for (const k of Object.keys(data)) {
        expect(allowedKeys.has(k)).toBe(true);
      }
      expect(Buffer.byteLength(data.title, 'utf8')).toBeGreaterThan(0);
      expect(Buffer.byteLength(data.title, 'utf8')).toBeLessThanOrEqual(120);
      expect(Buffer.byteLength(data.description, 'utf8')).toBeGreaterThan(0);
      expect(Buffer.byteLength(data.description, 'utf8')).toBeLessThanOrEqual(1000);
      expect(Buffer.byteLength(data.detail, 'utf8')).toBeGreaterThan(0);
      expect(Buffer.byteLength(data.detail, 'utf8')).toBeLessThanOrEqual(16384);
      if (lang === 'zh') {
        expect(data.title).toBe(manifest.name);
      } else {
        expect(data.title).not.toMatch(/[\u4e00-\u9fff]/);
      }
    }

    expect(manifest.previews).toEqual(['previews/panel.svg']);
    const svgUrl = new URL('./previews/panel.svg', import.meta.url);
    const svgStat = lstatSync(svgUrl);
    expect(svgStat.isFile()).toBe(true);
    expect(svgStat.isSymbolicLink()).toBe(false);
    const svg = readFileSync(svgUrl, 'utf8');
    expect(Buffer.byteLength(svg, 'utf8')).toBeLessThan(16384);
    expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svg).toContain('width="480"');
    expect(svg).toContain('height="280"');
    expect(svg).toContain('viewBox="0 0 480 280"');
    expect(svg).not.toMatch(/<(script|style|filter|image|foreignObject|pattern|text|tspan)\b/i);
    expect(svg).not.toMatch(/\b(style|on[a-z]+|fx|fy)\s*=/i);
    expect(svg).not.toMatch(/javascript:/i);
  });
});
