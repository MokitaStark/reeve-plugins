import { describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { renderPresetGif, SKIN_PRESETS } from './gif-encoder.mjs';
import { slots, tools } from './index.mjs';
import { scanWorkshopDirectory } from './workshop.mjs';

describe('wallpaper-engine plugin', () => {
  test('manifest 与代码导出对齐且 SVG 合规', async () => {
    const manifestRaw = await readFile(new URL('./reeve.plugin.json', import.meta.url), 'utf8');
    const manifest = JSON.parse(manifestRaw);

    expect(manifest.id).toBe('wallpaper-engine');
    expect(manifest.kind).toBe('worker');

    const toolNames = manifest.tools.map((t) => t.name);
    for (const name of toolNames) {
      expect(typeof tools[name]).toBe('function');
    }

    const slotIds = [...new Set(manifest.slots.map((s) => s.id))];
    for (const id of slotIds) {
      expect(typeof slots[id]?.render).toBe('function');
      expect(typeof slots[id]?.action).toBe('function');
    }

    const svgRaw = await readFile(new URL('./icon.svg', import.meta.url), 'utf8');
    expect(svgRaw.includes('<script')).toBe(false);
    expect(svgRaw.includes('onload=')).toBe(false);
  });

  test('GIF89a 编码器输出有效多帧动态壁纸', () => {
    for (const preset of SKIN_PRESETS) {
      const bytes = renderPresetGif(preset.id, { width: 120, height: 80, frameCount: 12 });
      const header = String.fromCharCode(...bytes.slice(0, 6));
      expect(header).toBe('GIF89a');
      expect(bytes[bytes.length - 1]).toBe(0x3b);
      expect(bytes.length).toBeGreaterThan(500);
    }
  });

  test('支持扫描模拟 Steam Wallpaper Engine 创意工坊目录', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'we-workshop-'));
    try {
      const item1 = path.join(tmpRoot, '1001');
      await mkdir(item1, { recursive: true });
      await writeFile(path.join(item1, 'bg.mp4'), Buffer.from('fake-mp4'));
      await writeFile(
        path.join(item1, 'project.json'),
        JSON.stringify({
          title: 'Cyber City Rain',
          type: 'video',
          file: 'bg.mp4',
          tags: ['Cyberpunk', 'Rain'],
        }),
      );

      const res = await scanWorkshopDirectory(tmpRoot, { onlyPlayable: true });
      expect(res.found).toBe(true);
      expect(res.items.length).toBe(1);
      expect(res.items[0].title).toBe('Cyber City Rain');
      expect(res.items[0].directlyPlayable).toBe(true);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  test('生成动态皮肤、写入桌面偏好并支持一键还原', async () => {
    const tmpWorkspace = await mkdtemp(path.join(os.tmpdir(), 'we-ws-'));
    const tmpHome = await mkdtemp(path.join(os.tmpdir(), 'we-home-'));
    const prevHome = process.env.REEVE_HOME;
    process.env.REEVE_HOME = tmpHome;

    try {
      await writeFile(
        path.join(tmpHome, 'desktop-preferences.json'),
        JSON.stringify({ version: 1, theme: 'dark', skin: 'apple', backgroundMediaPath: '' }),
      );

      const ctx = { project: { id: 'p1', rootPath: tmpWorkspace }, state: {} };
      const applied = await tools.apply_wallpaper_skin(
        { preset: 'aurora', backgroundOpacity: 0.45, backgroundBlur: 20 },
        ctx,
      );
      expect(applied.ok).toBe(true);
      expect(applied.applied.backgroundMediaPath.endsWith('aurora-skin.gif')).toBe(true);

      const savedPrefs = JSON.parse(
        await readFile(path.join(tmpHome, 'desktop-preferences.json'), 'utf8'),
      );
      expect(savedPrefs.backgroundOpacity).toBe(0.45);
      expect(savedPrefs.backgroundBlur).toBe(20);
      expect(savedPrefs.windowEffect).toBe('glass');

      const studioRender = await slots.studio.render(ctx);
      expect(studioRender.badgeText).toBe('已启用');
      expect(studioRender.view.type).toBe('column');

      const restored = await tools.restore_default_skin();
      expect(restored.ok).toBe(true);
      expect(restored.restoredFromBackup).toBe(true);
      expect(restored.backgroundMediaPath).toBe('');

      // 验证自定义本地文件与自定义配色动作
      const customFile = path.join(tmpWorkspace, 'my-video.mp4');
      await writeFile(customFile, Buffer.from('fake-mp4-data'));
      const customRes = await slots.studio.action(
        'apply_custom_media',
        { field: 'customMediaPath', value: customFile },
        ctx,
      );
      expect(customRes.state.lastApplied).toBe(customFile);

      const colorRes = await slots.studio.action(
        'generate_custom_skin',
        {},
        { ...ctx, state: { customPrimaryHex: '#22D3EE', customSecondaryHex: '#F472B6' } },
      );
      expect(colorRes.state.lastApplied.endsWith('custom-skin.gif')).toBe(true);
    } finally {
      if (prevHome === undefined) {
        delete process.env.REEVE_HOME;
      } else {
        process.env.REEVE_HOME = prevHome;
      }
      await rm(tmpWorkspace, { recursive: true, force: true });
      await rm(tmpHome, { recursive: true, force: true });
    }
  });
});
