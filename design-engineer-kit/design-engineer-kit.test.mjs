import { describe, expect, it } from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const ALLOWED_NODE_TYPES = new Set([
  'column', 'row', 'card', 'box', 'scroll', 'collapsible',
  'text', 'markdown', 'code', 'svg', 'badge', 'stat', 'progress',
  'list_item', 'button', 'input', 'textarea', 'select', 'toggle',
  'divider', 'spacer', 'empty',
]);
const ALLOWED_TONES = new Set(['default', 'neutral', 'muted', 'accent', 'success', 'warning', 'danger', 'subtle']);
const ALLOWED_VARIANTS = new Set(['default', 'primary', 'quiet', 'danger']);

function collectActions(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (node.action && typeof node.action === 'object') {
    out.push(node.action);
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      collectActions(child, out);
    }
  }
  return out;
}

function inspectViewTree(node, depth = 0, stats = { nodes: 0, maxDepth: 0, errors: [] }) {
  if (!node || typeof node !== 'object') return stats;
  stats.nodes += 1;
  if (depth > stats.maxDepth) stats.maxDepth = depth;
  if (!ALLOWED_NODE_TYPES.has(node.type)) {
    stats.errors.push(`未知 UI 节点类型: ${node.type}`);
  }
  if (node.tone && !ALLOWED_TONES.has(node.tone)) {
    stats.errors.push(`未知 tone: ${node.tone}`);
  }
  if (node.variant && !ALLOWED_VARIANTS.has(node.variant)) {
    stats.errors.push(`未知 variant: ${node.variant}`);
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      inspectViewTree(child, depth + 1, stats);
    }
  }
  return stats;
}

describe('Reeve Design Engineer Kit 纯配置规范套件', () => {
  it('清单符合 kind=config 零进程规范且目录保持扁平', () => {
    const entries = readdirSync(import.meta.dir, { withFileTypes: true });
    const subDirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
    expect(subDirs).toEqual([]);

    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.id).toBe('design-engineer-kit');
    expect(manifest.kind).toBe('config');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.engines?.reeve).toBe('>=0.1.020');
    expect(manifest.icon).toBe('icon.svg');
    expect(manifest.entry).toBeUndefined();
    expect(Array.isArray(manifest.permissions)).toBe(true);
    expect(manifest.permissions).toEqual([]);
    expect(Array.isArray(manifest.tools)).toBe(true);
    expect(manifest.tools.length).toBe(0);
  });

  it('内置 4 套设计工程 Skills 且名称唯一、描述与正文非空', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    const skills = manifest.skills || [];
    expect(skills.map((s) => s.name)).toEqual([
      'design-dna-bootstrap',
      'ui-craft-polish',
      'wcag-a11y-fix',
      'ux-persona-critique',
    ]);
    const uniqueNames = new Set(skills.map((s) => s.name.toLowerCase()));
    expect(uniqueNames.size).toBe(4);
    for (const sk of skills) {
      expect(typeof sk.description).toBe('string');
      expect(sk.description.trim().length).toBeGreaterThan(10);
      expect(typeof sk.content).toBe('string');
      expect(sk.content.trim().length).toBeGreaterThan(100);
    }
  });

  it('声明 conversation.composer.dock 与 conversation.starter 插槽且仅使用本地动作', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    const slots = manifest.slots || [];
    expect(slots.length).toBe(2);
    expect(slots.map((s) => s.slot)).toEqual(['conversation.composer.dock', 'conversation.starter']);

    for (const sl of slots) {
      expect(sl.view).toBeDefined();
      expect(typeof sl.view).toBe('object');
      const actions = collectActions(sl.view);
      expect(actions.length).toBeGreaterThanOrEqual(4);
      for (const act of actions) {
        expect(act.type).toBe('insert_text');
        expect(act.type).not.toBe('dispatch');
        expect(act.type).not.toBe('call_tool');
        expect(typeof act.text).toBe('string');
        expect(act.text.trim().length).toBeGreaterThan(10);
      }
    }
  });

  it('icon.svg 与 README.md 存在且 SVG 符合安全白名单要求', () => {
    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const readmePath = path.join(import.meta.dir, 'README.md');
    expect(existsSync(svgPath)).toBe(true);
    expect(existsSync(readmePath)).toBe(true);

    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw.trimStart().startsWith('<svg')).toBe(true);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|<style|foreignObject|on[a-z]+\s*=/i);
  });

  it('插槽声明式视图严格遵守 Reeve 节点/样式白名单与深度限制，且双向覆盖全部 4 套 Skills', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    const skillNames = (manifest.skills || []).map((s) => s.name);

    for (const sl of manifest.slots || []) {
      expect(sl.id).toMatch(/^[a-z0-9][a-z0-9_-]{0,63}$/);
      expect(sl.title.trim().length).toBeGreaterThan(0);
      expect(sl.title.length).toBeLessThanOrEqual(120);
      expect(existsSync(path.join(import.meta.dir, sl.icon))).toBe(true);

      const stats = inspectViewTree(sl.view);
      expect(stats.errors).toEqual([]);
      expect(stats.maxDepth).toBeLessThanOrEqual(12);
      expect(stats.nodes).toBeLessThanOrEqual(250);

      // 每个插槽都应覆盖全部 4 个内置技能的快捷触发
      const actionTexts = collectActions(sl.view).map((a) => a.text).join('\n');
      for (const name of skillNames) {
        expect(actionTexts).toContain(name);
      }
    }

    // 核对 Skills 引用的后端协议字段与动态工具名无漂移
    const byName = new Map((manifest.skills || []).map((s) => [s.name, s.content]));
    expect(byName.get('design-dna-bootstrap')).toContain('computedStyles');
    expect(byName.get('design-dna-bootstrap')).toContain('browser_inspect_point');
    expect(byName.get('design-dna-bootstrap')).not.toContain('styleEntropy');
    expect(byName.get('ui-craft-polish')).toContain('plugin_design_tokens__scan_token_drift');
    expect(byName.get('wcag-a11y-fix')).toContain('browser_a11y_tree');
    expect(byName.get('wcag-a11y-fix')).not.toContain('ContrastIssues');
    expect(byName.get('wcag-a11y-fix')).not.toContain('TouchTargetIssues');
  });
});
