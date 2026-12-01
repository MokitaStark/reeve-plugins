import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { activate, deactivate, parseCssColor, slots, tools } from './index.mjs';

const tempDirs = [];

function createTempWorkspace() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-design-tokens-test-'));
  tempDirs.push(dir);
  return dir;
}

function writeSampleTokens(ws) {
  mkdirSync(path.join(ws, '.reeve'), { recursive: true });
  writeFileSync(
    path.join(ws, '.reeve', 'design-tokens.json'),
    JSON.stringify(
      {
        schemaVersion: '1.0',
        name: 'Reeve UI Kit',
        colors: [
          { name: 'brand-primary', value: '#3B82F6', type: 'color' },
          { name: 'brand-hover', value: '#2563EB', type: 'color' },
          { name: 'surface-card', value: '#FFFFFF', type: 'color' },
        ],
        typography: [
          { name: 'text-title', value: '20px / 600 PingFang SC', type: 'typography' },
          { name: 'text-body', value: '14px / 400 Inter', type: 'typography' },
        ],
        spacing: [
          { name: 'space-4', value: '16px', type: 'dimension' },
          { name: 'space-6', value: '24px', type: 'dimension' },
        ],
        radii: [
          { name: 'radius-md', value: '8px', type: 'radius' },
          { name: 'radius-lg', value: '12px', type: 'radius' },
        ],
        shadows: [
          { name: 'shadow-card', value: '0px 4px 12px 0px rgba(0, 0, 0, 0.1)', type: 'shadow' },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );
}

afterEach(async () => {
  await deactivate();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Reeve Design Tokens 治理与同步插件', () => {
  it('清单声明的工具、图标、技能与插槽与模块导出一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('design-tokens');
    expect(manifest.kind).toBe('worker');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.icon).toBe('icon.svg');
    expect(manifest.permissions).toEqual(['fs:project-read', 'fs:project-write']);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    expect(manifest.slots.length).toBe(1);
    expect(manifest.slots[0].slot).toBe('right_panel');
    expect(manifest.slots[0].order).toBe(47);
    expect(typeof slots.panel.render).toBe('function');
    expect(typeof slots.panel.action).toBe('function');

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|<style|foreignObject|on[a-z]+\s*=/i);

    // 校验内置技能引用的动态工具名遵循后端 slugPart 下划线命名规范（plugin_design_tokens__*）
    expect(manifest.skills.length).toBeGreaterThan(0);
    expect(manifest.skills[0].content).toContain('plugin_design_tokens__scan_token_drift');
    expect(manifest.skills[0].content).toContain('plugin_design_tokens__sync_tokens_to_code');
    expect(manifest.skills[0].content).not.toContain('plugin_design-tokens__');
  });

  it('拒绝工作区路径越界与符号链接逃逸', async () => {
    const ws = createTempWorkspace();
    writeSampleTokens(ws);
    const outside = createTempWorkspace();
    symlinkSync(outside, path.join(ws, 'bad-link'));
    await activate({ project: { rootPath: ws } });

    await expect(tools.scan_token_drift({ subDir: '../outside' })).rejects.toThrow('工作区之外');
    await expect(tools.scan_token_drift({ subDir: 'bad-link' })).rejects.toThrow('工作区之外');
    await expect(tools.sync_tokens_to_code({ format: 'css', outputPath: '../escape.css' })).rejects.toThrow('工作区之外');
    await expect(tools.sync_tokens_to_code({ format: 'css', outputPath: 'bad-link/out.css' })).rejects.toThrow('工作区之外');
  });

  it('scan_token_drift 忽略定义行与注释并准确命中最近语义 Token', async () => {
    const ws = createTempWorkspace();
    writeSampleTokens(ws);

    mkdirSync(path.join(ws, 'src'), { recursive: true });
    mkdirSync(path.join(ws, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(path.join(ws, 'node_modules', 'pkg', 'ignored.css'), '.a { color: #FF0000; }', 'utf8');

    writeFileSync(
      path.join(ws, 'src', 'styles.css'),
      [
        ':root {',
        '  --brand-primary: #3B82F6;',
        '  --space-4: 16px;',
        '}',
        '/* 注释里的 #FF00FF 和 padding: 99px 不应被扫描 */',
        '.card {',
        '  color: #3b82f6;',
        '  padding: 15px;',
        '  border-radius: 11px;',
        '  font-size: 19px;',
        '  border: 1px solid var(--brand-primary);',
        '}',
      ].join('\n'),
      'utf8',
    );

    writeFileSync(
      path.join(ws, 'src', 'Button.tsx'),
      [
        '// 单行注释 #AABBCC',
        'export function Button() {',
        '  return <button className="bg-[#2563EB] p-[16px]">确定</button>;',
        '}',
      ].join('\n'),
      'utf8',
    );

    await activate({ project: { rootPath: ws } });
    const report = await tools.scan_token_drift({});
    expect(report.ok).toBe(true);
    expect(report.hasTokensFile).toBe(true);
    expect(report.scannedFiles).toBe(2);

    // 确认未误报 :root 定义行、注释与 1px 细边框
    const linesInCss = report.findings.filter((f) => f.file === 'src/styles.css').map((f) => f.line);
    expect(linesInCss).not.toContain(2);
    expect(linesInCss).not.toContain(3);
    expect(linesInCss).not.toContain(5);
    expect(linesInCss).not.toContain(11);

    const exactHex = report.findings.find((f) => f.file === 'src/styles.css' && f.category === 'color');
    expect(exactHex.exactMatch).toBe(true);
    expect(exactHex.suggestedToken).toBe('brand-primary');

    const spacingDrift = report.findings.find((f) => f.file === 'src/styles.css' && f.category === 'spacing');
    expect(spacingDrift.suggestedToken).toBe('space-4');
    expect(spacingDrift.distance).toBe(1);

    const radiusDrift = report.findings.find((f) => f.file === 'src/styles.css' && f.category === 'radius');
    expect(radiusDrift.suggestedToken).toBe('radius-lg');

    const typoDrift = report.findings.find((f) => f.file === 'src/styles.css' && f.category === 'typography');
    expect(typoDrift.suggestedToken).toBe('text-title');

    const twColor = report.findings.find((f) => f.file === 'src/Button.tsx' && f.category === 'color');
    expect(twColor.exactMatch).toBe(true);
    expect(twColor.suggestedToken).toBe('brand-hover');

    const twSpace = report.findings.find((f) => f.file === 'src/Button.tsx' && f.category === 'spacing');
    expect(twSpace.exactMatch).toBe(true);
    expect(twSpace.suggestedToken).toBe('space-4');
  });

  it('sync_tokens_to_code 支持 CSS / Tailwind v4 / SwiftUI 与 dryRun 语义', async () => {
    const ws = createTempWorkspace();
    writeSampleTokens(ws);
    await activate({ project: { rootPath: ws } });

    const cssDry = await tools.sync_tokens_to_code({ format: 'css', prefix: 'rv', dryRun: true });
    expect(cssDry.dryRun).toBe(true);
    expect(cssDry.written).toBe(false);
    expect(existsSync(path.join(ws, '.reeve', 'tokens', 'design-tokens.css'))).toBe(false);
    expect(cssDry.code).toContain(':root {');
    expect(cssDry.code).toContain('--rv-brand-primary: #3B82F6;');
    expect(cssDry.code).toContain('--rv-space-4: 16px;');

    const twRes = await tools.sync_tokens_to_code({ format: 'tailwind' });
    expect(twRes.written).toBe(true);
    expect(twRes.outputPath).toBe('.reeve/tokens/design-tokens.theme.css');
    const twFile = readFileSync(path.join(ws, twRes.outputPath), 'utf8');
    expect(twFile).toContain('@theme {');
    expect(twFile).toContain('--color-brand-primary: #3B82F6;');
    expect(twFile).toContain('--spacing-4: 16px;');
    expect(twFile).toContain('--radius-md: 8px;');
    expect(twFile).toContain('--shadow-card:');
    expect(twFile).toContain('--text-title: 20px;');

    const swiftRes = await tools.sync_tokens_to_code({ format: 'swiftui' });
    expect(swiftRes.written).toBe(true);
    expect(swiftRes.outputPath).toBe('.reeve/tokens/DesignTokens.swift');
    const swiftFile = readFileSync(path.join(ws, swiftRes.outputPath), 'utf8');
    expect(swiftFile).toContain('import SwiftUI');
    expect(swiftFile).toContain('public extension Color {');
    expect(swiftFile).toContain('static let brandPrimary = Color(.sRGB,');
    expect(swiftFile).toContain('public enum DesignTokens {');
    expect(swiftFile).toContain('public static let space4: CGFloat = 16');
    expect(swiftFile).toContain('public static let radiusMd: CGFloat = 8');
  });

  it('right_panel 插槽可渲染空态并执行 scan 动作更新状态', async () => {
    const ws = createTempWorkspace();
    const emptyPanel = await slots.panel.render({ project: { rootPath: ws }, state: {} });
    expect(emptyPanel.badgeText).toBe('待配置');

    writeSampleTokens(ws);
    mkdirSync(path.join(ws, 'src'), { recursive: true });
    writeFileSync(path.join(ws, 'src', 'app.css'), '.box { color: #3B82F6; }', 'utf8');

    const scanned = await slots.panel.action('scan', {}, { project: { rootPath: ws }, state: {} });
    expect(scanned.badgeText).toBe('10 Tokens');
    expect(scanned.state.lastScan.scannedFiles).toBe(1);
    expect(scanned.state.lastScan.totalDrifts).toBe(1);
    expect(scanned.toast).toContain('发现 1 处 Token 漂移');
  });

  it('回归测试：单行/混合行内 CSS 自定义变量、JSX 撇号注释与悬空符号链接拦截', async () => {
    const ws = createTempWorkspace();
    writeSampleTokens(ws);
    const outside = createTempWorkspace();

    mkdirSync(path.join(ws, 'src'), { recursive: true });
    // 1. 单行 :root / .dark / @theme 自定义变量定义返回 totalDrifts === 0
    writeFileSync(
      path.join(ws, 'src', 'vars.css'),
      [
        ':root { --brand: #123456; --gap: 16px; --border-radius: 8px; --font-size: 14px; }',
        '.dark { --bg: #0f172a; --line-height: 24px; --padding-top: 12px; }',
        '@theme { --color-brand: #2563eb; --spacing-card: 20px; }',
      ].join('\n'),
      'utf8',
    );

    // 2. 混合单行：仅检出非自定义变量规则里的 #222222，且不破坏 var(--brand) 识别
    writeFileSync(
      path.join(ws, 'src', 'mixed.css'),
      ':root { --a: #111111; } .btn { color: #222222; background: var(--brand); }\n',
      'utf8',
    );

    // 3. TSX 文本中的撇号不跨行吞噬后续注释
    writeFileSync(
      path.join(ws, 'src', 'Article.tsx'),
      [
        'export function Article() {',
        '  return (',
        '    <div>',
        "      <p>It's ready</p>",
        '      /* #ff0000 */',
        '      {/* #00ff00 */}',
        '    </div>',
        '  );',
        '}',
      ].join('\n'),
      'utf8',
    );

    await activate({ project: { rootPath: ws } });

    const varsOnly = await tools.scan_token_drift({ subDir: 'src', extensions: ['.css'] });
    const varsFindings = varsOnly.findings.filter((f) => f.file === 'src/vars.css');
    expect(varsFindings).toEqual([]);

    const mixedFindings = varsOnly.findings.filter((f) => f.file === 'src/mixed.css');
    expect(mixedFindings.length).toBe(1);
    expect(mixedFindings[0].category).toBe('color');
    expect(mixedFindings[0].value).toBe('#222222');

    const tsxOnly = await tools.scan_token_drift({ subDir: 'src', extensions: ['.tsx'] });
    expect(tsxOnly.totalDrifts).toBe(0);

    // 4. 悬空符号链接写入拦截（指向工作区外不存在的文件）
    mkdirSync(path.join(ws, '.reeve', 'tokens'), { recursive: true });
    const danglingTarget = path.join(outside, 'nonexistent-outside.css');
    symlinkSync(danglingTarget, path.join(ws, '.reeve', 'tokens', 'dangling.css'));
    await expect(
      tools.sync_tokens_to_code({
        format: 'css',
        outputPath: '.reeve/tokens/dangling.css',
      }),
    ).rejects.toThrow('符号链接');
    expect(existsSync(danglingTarget)).toBe(false);
  });

  it('边界与增强测试：现代 CSS 色值/HSL、HTML 注释、锚点与 ID 选择器防误报、单文件扫描与代码生成净化', async () => {
    // 1. parseCssColor 支持 CSS Color Level 4 空格 rgb/rgba 与 hsl/hsla，并拒绝越界通道
    expect(parseCssColor('rgb(59 130 246 / 50%)')).toEqual({ r: 59, g: 130, b: 246, a: 0.5 });
    expect(parseCssColor('rgba(59, 130, 246, .25)')).toEqual({ r: 59, g: 130, b: 246, a: 0.25 });
    expect(parseCssColor('hsl(0, 100%, 50%)')).toEqual({ r: 255, g: 0, b: 0, a: 1 });
    expect(parseCssColor('hsl(120 100% 50% / 0.5)')).toEqual({ r: 0, g: 255, b: 0, a: 0.5 });
    expect(parseCssColor('rgb(999, 0, 0)')).toBeNull();
    expect(parseCssColor('hsl(0, 150%, 50%)')).toBeNull();

    const ws = createTempWorkspace();
    writeSampleTokens(ws);
    mkdirSync(path.join(ws, 'src'), { recursive: true });

    // 2. HTML/Vue 注释、href="#add"、URL#feed 与 #fab:hover 选择器均不误报；空格 rgb / hsl / logical spacing / gap-x 正确检出
    writeFileSync(
      path.join(ws, 'src', 'Page.vue'),
      [
        '<template>',
        '  <!-- 注释里的 #FF0000 与 padding: 20px 不应告警 -->',
        '  <a href="#add">跳转到新增</a>',
        '  <a href="https://docs.example.com/guide#feed">文档</a>',
        '  <div class="gap-x-[16px] rounded-s-[8px] outline-[#3B82F6]">内容</div>',
        '</template>',
        '<style>',
        '#fab:hover { color: rgb(59 130 246 / 1); }',
        '.panel { background: hsl(217 91% 60%); padding-inline: 16px; }',
        '</style>',
      ].join('\n'),
      'utf8',
    );

    await activate({ project: { rootPath: ws } });
    // 支持直接对单个源码文件执行 scan_token_drift
    const singleFileReport = await tools.scan_token_drift({ subDir: 'src/Page.vue' });
    expect(singleFileReport.scannedFiles).toBe(1);
    const values = singleFileReport.findings.map((f) => f.value);
    expect(values).not.toContain('#FF0000');
    expect(values).not.toContain('#add');
    expect(values).not.toContain('#feed');
    expect(values).not.toContain('#fab');
    expect(values).toContain('#3B82F6');
    expect(values).toContain('rgb(59 130 246 / 1)');
    expect(values).toContain('hsl(217 91% 60%)');
    expect(singleFileReport.summaryByCategory.spacing).toBe(2);
    expect(singleFileReport.summaryByCategory.radius).toBe(1);

    // 3. maxFindings 截断语义校验
    const capped = await tools.scan_token_drift({ subDir: 'src/Page.vue', maxFindings: 2 });
    expect(capped.findings.length).toBe(2);
    expect(capped.truncated).toBe(true);
    expect(capped.totalDrifts).toBeGreaterThan(2);

    // 4. Tailwind v4 带 prefix 保持命名空间前置 + CSS 值净化防注入 + SwiftUI 保留驼峰与关键字/换行安全转义
    writeFileSync(
      path.join(ws, '.reeve', 'design-tokens.json'),
      JSON.stringify({
        schemaVersion: '1.0',
        name: 'Edge Kit',
        colors: [
          { name: 'brandPrimary', value: '#3B82F6', type: 'color' },
          { name: 'default', value: 'hsl(217 91% 60%)', type: 'color' },
          { name: 'dynamic-grad', value: 'linear-gradient(red,\nblue); } body { display: none', type: 'color' },
          { name: 'empty-val', value: '   ', type: 'color' },
        ],
        typography: [
          { name: 'body-family', value: 'Inter, sans-serif', type: 'typography' },
        ],
        spacing: [{ name: 'space-4', value: '16px', type: 'dimension' }],
        radii: [{ name: 'radius-md', value: '8px', type: 'radius' }],
        shadows: [],
      }),
      'utf8',
    );

    const twPrefixed = await tools.sync_tokens_to_code({ format: 'tailwind', prefix: 'rv', dryRun: true });
    expect(twPrefixed.code).toContain('--color-rv-brand-primary: #3B82F6;');
    expect(twPrefixed.code).toContain('--spacing-rv-4: 16px;');
    expect(twPrefixed.code).toContain('--radius-rv-md: 8px;');
    expect(twPrefixed.code).toContain('--font-rv-body-family: Inter, sans-serif;');
    // 净化掉空值与注入的花括号/分号/换行
    expect(twPrefixed.code).not.toContain('--color-rv-empty-val');
    expect(twPrefixed.code).not.toContain('body { display: none');

    const swiftEdge = await tools.sync_tokens_to_code({ format: 'swiftui', dryRun: true });
    expect(swiftEdge.code).toContain('static let brandPrimary = Color(.sRGB,');
    expect(swiftEdge.code).toContain('static let tokenDefault = Color(.sRGB,');
    // 非静态色值注释不得被换行截断成非法 Swift 代码
    expect(swiftEdge.code).toContain('// 跳过非静态 RGB 色值：dynamic-grad = linear-gradient(red, blue)');
    expect(swiftEdge.code).not.toContain('\nblue');

    // 5. 异常路径校验：非法 format、目录冲突、损坏 JSON、缺失自定义 tokensPath、面板损坏 JSON 提示
    await expect(tools.sync_tokens_to_code({ format: 'less' })).rejects.toThrow('format');
    mkdirSync(path.join(ws, 'out-dir'), { recursive: true });
    await expect(tools.sync_tokens_to_code({ format: 'css', outputPath: 'out-dir' })).rejects.toThrow('目录');
    await expect(tools.scan_token_drift({ tokensPath: 'missing.json' })).rejects.toThrow('不存在');

    writeFileSync(path.join(ws, '.reeve', 'design-tokens.json'), '{broken', 'utf8');
    await expect(tools.scan_token_drift({})).rejects.toThrow('合法 JSON');
    await expect(tools.sync_tokens_to_code({ format: 'css' })).rejects.toThrow('合法 JSON');

    const brokenPanel = await slots.panel.render({ project: { rootPath: ws }, state: {} });
    expect(brokenPanel.badgeText).toBe('待配置');
    expect(JSON.stringify(brokenPanel.view)).toContain('Token 文件读取异常');
  });

  it('双语 locale/{zh,en}.json 元数据文件结构与字节上限合规', () => {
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
  });
});
