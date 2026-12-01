import { afterEach, describe, expect, it } from 'bun:test';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { activate, deactivate, resolvePluginConfig, slots, tarjanSCC, tools } from './index.mjs';

const ALLOWED_UI_NODES = new Set([
  'column', 'row', 'card', 'box', 'scroll', 'collapsible',
  'text', 'markdown', 'code', 'svg', 'badge', 'stat', 'progress',
  'list_item', 'button', 'input', 'textarea', 'select', 'toggle',
  'divider', 'spacer', 'empty',
]);
const ALLOWED_TONES = new Set(['default', 'neutral', 'muted', 'accent', 'success', 'warning', 'danger', 'subtle']);
const ALLOWED_VARIANTS = new Set(['default', 'primary', 'quiet', 'danger']);
const ALLOWED_ACTIONS = new Set(['dispatch', 'call_tool', 'insert_text', 'open_slot', 'copy_text', 'open_url']);

function assertValidUiTree(node) {
  let count = 0;
  function walk(n, depth) {
    expect(depth).toBeLessThanOrEqual(12);
    count += 1;
    expect(count).toBeLessThanOrEqual(250);
    expect(ALLOWED_UI_NODES.has(n.type)).toBe(true);
    if (n.tone) expect(ALLOWED_TONES.has(n.tone)).toBe(true);
    if (n.variant) expect(ALLOWED_VARIANTS.has(n.variant)).toBe(true);
    if (n.action) expect(ALLOWED_ACTIONS.has(n.action.type)).toBe(true);
    for (const child of n.children || []) walk(child, depth + 1);
  }
  walk(node, 1);
}

const tempDirs = [];

function createTempWorkspace() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-arch-lens-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await deactivate();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Reeve 代码架构与依赖透视插件 (arch-lens)', () => {
  it('清单、全只读工具、多插槽、技能与 SVG 图标完全合规对齐', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.id).toBe('arch-lens');
    expect(manifest.kind).toBe('worker');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.engines?.reeve).toBe('>=0.1.020');
    expect(manifest.icon).toBe('icon.svg');
    expect(manifest.permissions).toEqual(['fs:project-read']);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());

    // 核心架构承诺：所有工具必须为只读，天然适配 plan 模式
    for (const tool of manifest.tools) {
      expect(tool.readOnly).toBe(true);
    }

    expect(manifest.slots.map((s) => `${s.slot}:${s.id}`).sort()).toEqual([
      'main:studio',
      'right_panel:panel',
      'sidebar.nav:studio',
    ]);
    expect(typeof slots.panel.render).toBe('function');
    expect(typeof slots.panel.action).toBe('function');
    expect(typeof slots.studio.render).toBe('function');
    expect(typeof slots.studio.action).toBe('function');
    expect(manifest.skills.length).toBeGreaterThanOrEqual(1);
    expect(manifest.skills[0].content).toContain('plugin_arch_lens__analyze_impact');

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|<style|foreignObject|on[a-z]+\s*=/i);
  });

  it('严格拦截工作区外路径与符号链接逃逸', async () => {
    const ws = createTempWorkspace();
    const outside = createTempWorkspace();
    symlinkSync(outside, path.join(ws, 'bad-link'));
    await activate({ project: { rootPath: ws } });

    await expect(tools.build_dependency_graph({ subDir: '../outside' })).rejects.toThrow('工作区之外');
    await expect(tools.build_dependency_graph({ subDir: 'bad-link' })).rejects.toThrow('工作区之外');
    await expect(tools.build_dependency_graph({ subDir: 'src\0bad' })).rejects.toThrow('空字节');
    await expect(tools.find_circular_deps({ subDir: '../outside' })).rejects.toThrow('工作区之外');
    await expect(tools.scan_code_hotspots({ subDir: 'bad-link' })).rejects.toThrow('工作区之外');
    await expect(tools.analyze_impact({ targets: ['../secret.ts'] })).rejects.toThrow('工作区之外');
    await expect(tools.analyze_impact({ targets: ['bad-link/a.ts'] })).rejects.toThrow('工作区之外');
    await expect(tools.analyze_impact({ targets: [] })).rejects.toThrow('targets 不能为空');
  });

  it('精准解析 JS/TS（含 tsconfig paths、barrel、type-only、注释跳过）并计算爆炸半径与循环依赖', async () => {
    const ws = createTempWorkspace();
    mkdirSync(path.join(ws, 'src', 'core'), { recursive: true });
    mkdirSync(path.join(ws, 'src', 'auth'), { recursive: true });
    mkdirSync(path.join(ws, 'src', 'api'), { recursive: true });
    mkdirSync(path.join(ws, 'src', 'orphan'), { recursive: true });

    // 含注释与尾逗号的 tsconfig.json（JSONC）
    writeFileSync(
      path.join(ws, 'tsconfig.json'),
      `{
  // 路径别名配置
  "compilerOptions": {
    "baseUrl": ".",
    "paths": {
      "@/*": ["src/*"],
    },
  }
}`,
      'utf8',
    );

    // 底层核心模块 core/token.ts（被 auth -> api -> test 多跳依赖）
    writeFileSync(
      path.join(ws, 'src', 'core', 'token.ts'),
      [
        '// TODO: 支持 EdDSA 签名验证',
        'export const sign = (v: string) => v;',
      ].join('\n'),
      'utf8',
    );
    // barrel 重导出
    writeFileSync(path.join(ws, 'src', 'core', 'index.ts'), 'export { sign } from "./token";\n', 'utf8');

    // auth/session.ts 与 auth/user.ts 构成 2 节点循环依赖，其中一条边为 import type
    writeFileSync(
      path.join(ws, 'src', 'auth', 'session.ts'),
      [
        '// import { fake } from "../orphan/dead"; 注释内导入不应计入',
        'export const dummy = 1',
        'import { sign } from "@/core"',
        'import type { UserProfile } from "./user"',
        'export function createSession(u: UserProfile) { return sign(u.id); }',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      path.join(ws, 'src', 'auth', 'user.ts'),
      [
        'import { createSession } from "./session.js";',
        'export interface UserProfile { id: string; }',
        'export const boot = () => createSession({ id: "1" });',
      ].join('\n'),
      'utf8',
    );

    // 上层 API 与测试
    writeFileSync(
      path.join(ws, 'src', 'api', 'handler.ts'),
      [
        'import { createSession } from "@/auth/session";',
        '// FIXME: 补齐超时控制',
        'export const handle = () => createSession({ id: "u" });',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      path.join(ws, 'src', 'api', 'handler.test.ts'),
      'import { handle } from "./handler";\nexport const run = () => handle();\n',
      'utf8',
    );

    // 孤立模块（无入边且非入口文件）
    writeFileSync(path.join(ws, 'src', 'orphan', 'dead.ts'), 'export const unused = 42;\n', 'utf8');
    // 入口文件（无入边但不应被误报为孤立文件）
    writeFileSync(path.join(ws, 'src', 'main.ts'), 'import { handle } from "./api/handler";\nhandle();\n', 'utf8');

    await activate({ project: { rootPath: ws } });

    // 1. 文件级依赖图 + Mermaid 校验
    const fileGraph = await tools.build_dependency_graph({ groupBy: 'file' });
    expect(fileGraph.ok).toBe(true);
    expect(fileGraph.summary.nodeCount).toBe(8);
    expect(fileGraph.mermaid).toContain('graph LR');
    expect(fileGraph.edges.some((e) => e.from === 'src/auth/session.ts' && e.to === 'src/core/index.ts')).toBe(true);
    expect(fileGraph.edges.some((e) => e.from === 'src/auth/session.ts' && e.to === 'src/orphan/dead.ts')).toBe(false);

    // 2. 目录聚合依赖图
    const dirGraph = await tools.build_dependency_graph({ groupBy: 'directory', directoryDepth: 2 });
    expect(dirGraph.edges.some((e) => e.from === 'src/api' && e.to === 'src/auth')).toBe(true);
    expect(dirGraph.edges.some((e) => e.from === 'src/auth' && e.to === 'src/core')).toBe(true);

    // 3. Tarjan 循环依赖检测 + 优先推荐断开 type-only 边
    const cyclesAll = await tools.find_circular_deps({ includeTypeOnly: true });
    expect(cyclesAll.totalCycles).toBe(1);
    expect(cyclesAll.cycles[0].size).toBe(2);
    expect(cyclesAll.cycles[0].suggestedBreakEdge).toEqual({
      from: 'src/auth/session.ts',
      to: 'src/auth/user.ts',
      typeOnly: true,
      reason: expect.stringContaining('type-only'),
    });

    // 排除 type-only 边后应无循环依赖
    const cyclesRuntimeOnly = await tools.find_circular_deps({ includeTypeOnly: false });
    expect(cyclesRuntimeOnly.totalCycles).toBe(0);

    // 4. 多跳爆炸半径 + 受影响测试归类
    const impact = await tools.analyze_impact({ targets: ['src/core/token.ts'], maxDepth: 5 });
    expect(impact.matchedSeedCount).toBe(1);
    expect(impact.directDependents.map((d) => d.file)).toContain('src/core/index.ts');
    expect(impact.transitiveDependents.map((d) => d.file)).toContain('src/auth/session.ts');
    expect(impact.transitiveDependents.map((d) => d.file)).toContain('src/api/handler.ts');
    expect(impact.transitiveDependents.map((d) => d.file)).toContain('src/api/handler.test.ts');
    expect(impact.affectedTests).toEqual(['src/api/handler.test.ts']);

    // 5. 热点、孤立文件与 TODO/FIXME 债务
    const hotspots = await tools.scan_code_hotspots({ topN: 10, largeFileLines: 50 });
    expect(hotspots.summary.totalDebtMarkers).toBe(2);
    expect(hotspots.orphanCandidates.map((o) => o.file)).toContain('src/orphan/dead.ts');
    expect(hotspots.orphanCandidates.map((o) => o.file)).not.toContain('src/main.ts');
  });

  it('跨语言支持 Go（go.mod）、Python 相对导入与 Rust crate 导入', async () => {
    const ws = createTempWorkspace();

    // Go 模块
    writeFileSync(path.join(ws, 'go.mod'), 'module example.com/demo\n\ngo 1.23\n', 'utf8');
    mkdirSync(path.join(ws, 'internal', 'store'), { recursive: true });
    mkdirSync(path.join(ws, 'internal', 'service'), { recursive: true });
    writeFileSync(path.join(ws, 'internal', 'store', 'store.go'), 'package store\nfunc Get() {}\n', 'utf8');
    writeFileSync(path.join(ws, 'internal', 'store', 'store_test.go'), 'package store\n', 'utf8');
    writeFileSync(
      path.join(ws, 'internal', 'service', 'svc.go'),
      'package service\nimport (\n  "fmt"\n  "example.com/demo/internal/store"\n)\nfunc Run() { fmt.Println(); store.Get() }\n',
      'utf8',
    );

    // Python 模块
    mkdirSync(path.join(ws, 'pypkg'), { recursive: true });
    writeFileSync(path.join(ws, 'pypkg', '__init__.py'), '', 'utf8');
    writeFileSync(path.join(ws, 'pypkg', 'utils.py'), 'def helper():\n  return 1\n', 'utf8');
    writeFileSync(
      path.join(ws, 'pypkg', 'app.py'),
      '"""\nfrom .fake import nope\n"""\nfrom .utils import helper\n',
      'utf8',
    );

    // Rust 模块
    mkdirSync(path.join(ws, 'crates', 'src'), { recursive: true });
    writeFileSync(path.join(ws, 'crates', 'src', 'db.rs'), 'pub fn init() {}\n', 'utf8');
    writeFileSync(path.join(ws, 'crates', 'src', 'lib.rs'), 'mod db;\nuse crate::db::init;\n', 'utf8');

    await activate({ project: { rootPath: ws } });

    const graph = await tools.build_dependency_graph({ groupBy: 'file' });
    expect(graph.edges.some((e) => e.from === 'internal/service/svc.go' && e.to === 'internal/store/store.go')).toBe(
      true,
    );
    expect(graph.edges.some((e) => e.from === 'pypkg/app.py' && e.to === 'pypkg/utils.py')).toBe(true);
    expect(graph.edges.some((e) => e.from === 'crates/src/lib.rs' && e.to === 'crates/src/db.rs')).toBe(true);

    // Go 影响半径应同时命中外部调用包与同包测试文件
    const goImpact = await tools.analyze_impact({ targets: ['internal/store/store.go'] });
    expect(goImpact.directDependents.map((d) => d.file)).toContain('internal/service/svc.go');
    expect(goImpact.affectedTests).toContain('internal/store/store_test.go');

    // Monorepo 子目录扫描：subDir 在 internal 下时也能向上发现祖先 go.mod
    const subImpact = await tools.analyze_impact({ subDir: 'internal', targets: ['internal/store/store.go'] });
    expect(subImpact.directDependents.map((d) => d.file)).toContain('internal/service/svc.go');

    // 验证独立 Tarjan SCC 处理多环
    const sccs = tarjanSCC(
      ['a', 'b', 'c', 'd', 'e'],
      new Map([
        ['a', new Set(['b'])],
        ['b', new Set(['a', 'c'])],
        ['c', new Set(['d'])],
        ['d', new Set(['e'])],
        ['e', new Set(['c'])],
      ]),
    );
    const multiNode = sccs.filter((c) => c.length >= 2);
    expect(multiNode).toEqual([
      ['c', 'd', 'e'],
      ['a', 'b'],
    ]);
  });

  it('right_panel 与 main(studio) 插槽渲染、合规内联 SVG 与表单 dispatch 闭环正常', async () => {
    const ws = createTempWorkspace();
    mkdirSync(path.join(ws, 'src'), { recursive: true });
    writeFileSync(path.join(ws, 'package.json'), '{"name":"demo"}\n', 'utf8');
    writeFileSync(path.join(ws, 'src', 'a.ts'), 'import { b } from "./b";\nexport const a = b;\n', 'utf8');
    writeFileSync(path.join(ws, 'src', 'b.ts'), 'import { a } from "./a";\nexport const b = a;\n', 'utf8');
    writeFileSync(path.join(ws, 'src', 'c&d.ts'), 'import { a } from "./a";\nexport const c = a;\n', 'utf8');

    await activate({ project: { rootPath: ws } });

    const initialPanel = await slots.panel.render({ project: { rootPath: ws }, state: {} });
    expect(initialPanel.view.type).toBe('column');
    expect(initialPanel.view.padding).toBeUndefined();
    expect(initialPanel.badgeText).toBe('JS/TS');
    assertValidUiTree(initialPanel.view);

    // 触发全库扫描
    const scanAction = await slots.studio.action('scan_arch', {}, { project: { rootPath: ws }, state: {} });
    expect(scanAction.toast).toContain('1 处循环依赖');

    // 渲染 studio 工作台并严格验证内联 SVG 合规与 XML 转义（含 & 字符文件名）
    const studioRendered = await slots.studio.render({ project: { rootPath: ws }, state: scanAction.state });
    expect(studioRendered.view.type).toBe('column');
    expect(studioRendered.view.padding).toBeUndefined();
    assertValidUiTree(studioRendered.view);
    const chartCard = studioRendered.view.children.find((c) => c.type === 'card' && c.title === '模块耦合度分布热力图');
    const svgNode = chartCard?.children?.find((c) => c.type === 'svg');
    expect(svgNode?.svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svgNode?.svg).not.toMatch(/<script|<style|foreignObject|on[a-z]+\s*=/i);
    // 验证含 & 的路径名被正确 XML 转义为 &amp;
    if (svgNode?.svg.includes('c&')) {
      expect(svgNode.svg).toContain('c&amp;d.ts');
    }

    // 通过表单回车载荷契约 { field, value } 触发影响半径分析
    const impactAction = await slots.panel.action(
      'analyze_impact',
      { field: 'impactTarget', value: 'src/a.ts' },
      { project: { rootPath: ws }, state: scanAction.state },
    );
    expect(impactAction.toast).toContain('影响半径分析完成');
    expect(impactAction.state.lastImpact.totalAffected).toBe(2);
  });

  it('校验 contractVersion/configSchema 契约并验证 ctx.config（includeTestsInGraph/defaultImpactDepth/maxFiles）与单次覆盖', async () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.contractVersion).toBe(1);
    expect(manifest.configSchema.fields.map((f) => f.key)).toEqual([
      'maxFiles',
      'defaultImpactDepth',
      'includeTestsInGraph',
    ]);
    for (const f of manifest.configSchema.fields) {
      expect(f.key).toMatch(/^[a-z][a-zA-Z0-9_-]{0,47}$/);
      expect(Buffer.byteLength(f.label, 'utf8')).toBeLessThanOrEqual(80);
    }
    expect(resolvePluginConfig({ config: { maxFiles: 10, defaultImpactDepth: 99 } })).toEqual({
      maxFiles: 100,
      defaultImpactDepth: 10,
      includeTestsInGraph: true,
    });
    for (const dirty of [null, undefined, '', '  ', false, true, [], {}]) {
      expect(resolvePluginConfig({ config: { maxFiles: dirty, defaultImpactDepth: dirty } })).toEqual({
        maxFiles: 1500,
        defaultImpactDepth: 4,
        includeTestsInGraph: true,
      });
    }

    const ws = mkdtempSync(path.join(os.tmpdir(), 'reeve-arch-cfg-'));
    tempDirs.push(ws);
    mkdirSync(path.join(ws, 'src'), { recursive: true });
    writeFileSync(path.join(ws, 'src', 'a.ts'), 'export const a = 1;\n');
    writeFileSync(path.join(ws, 'src', 'b.ts'), "import { a } from './a';\nexport const b = a + 1;\n");
    writeFileSync(path.join(ws, 'src', 'c.ts'), "import { b } from './b';\nexport const c = b + 1;\n");
    writeFileSync(path.join(ws, 'src', 'a.test.ts'), "import { a } from './a';\nconsole.error(a);\n");

    const ctx = {
      project: { rootPath: ws },
      config: { maxFiles: 200, defaultImpactDepth: 1, includeTestsInGraph: false },
    };
    await activate(ctx);

    const graphNoTests = await tools.build_dependency_graph({ groupBy: 'file' }, ctx);
    expect(graphNoTests.nodes.map((n) => n.id)).not.toContain('src/a.test.ts');

    const impactDepth1 = await tools.analyze_impact({ targets: ['src/a.ts'] }, ctx);
    expect(impactDepth1.maxDepth).toBe(1);
    expect(impactDepth1.includeTestsInGraph).toBe(false);
    expect(impactDepth1.summary.totalAffected).toBe(1);

    // 单次传参 maxDepth=3 覆盖 ctx.config.defaultImpactDepth=1
    const impactDepth3 = await tools.analyze_impact({ targets: ['src/a.ts'], maxDepth: 3 }, ctx);
    expect(impactDepth3.maxDepth).toBe(3);
    expect(impactDepth3.summary.totalAffected).toBe(2);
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
