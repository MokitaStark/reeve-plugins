import { describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { renderPresetGif, SKIN_PRESETS } from './gif-encoder.mjs';
import {
  getDesktopPreferencesPath,
  getWallpaperDir,
  persistWallpaperFile,
  sanitizeFileName,
  slots,
  toBlurScale,
  toPercentScale,
  tools,
} from './index.mjs';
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
      // 桌面端背景不透明度使用 0~100 刻度，插件入参 0.45 需换算为 45
      expect(savedPrefs.backgroundOpacity).toBe(45);
      expect(savedPrefs.backgroundBlur).toBe(20);
      expect(savedPrefs.windowEffect).toBe('glass');
      // windowGlassStrength 同样为 0~100 刻度，不能写 0~1 小数
      expect(savedPrefs.windowGlassStrength).toBeGreaterThanOrEqual(0);
      expect(savedPrefs.windowGlassStrength).toBeLessThanOrEqual(100);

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
      // 修复后：媒体文件被复制进 $REEVE_HOME/wallpapers，避免引用临时/版本目录
      expect(customRes.state.lastApplied).toContain(`${path.sep}wallpapers${path.sep}`);
      expect(customRes.state.lastApplied.endsWith('my-video.mp4')).toBe(true);
      expect(customRes.state.lastApplied).not.toBe(customFile);
      // 复制后文件真实存在，且扩展名未被篡改为 .mp4.gif
      const persistedStat = await stat(customRes.state.lastApplied);
      expect(persistedStat.isFile()).toBe(true);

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

  test('桌面端偏好路径必须与 Go os.UserConfigDir 语义一致（回归：写偏配置文件）', async () => {
    const prevHome = process.env.REEVE_HOME;
    try {
      delete process.env.REEVE_HOME;
      const resolved = getDesktopPreferencesPath();
      // 绝不能落到 ~/.reeve —— 桌面端永远不读这里
      expect(resolved.includes(`${path.sep}.reeve${path.sep}`)).toBe(false);
      if (process.platform === 'darwin') {
        expect(resolved).toBe(
          path.join(os.homedir(), 'Library', 'Application Support', 'Reeve', 'desktop-preferences.json'),
        );
      }
      // 设置了 REEVE_HOME 时必须严格优先
      process.env.REEVE_HOME = os.tmpdir();
      expect(getDesktopPreferencesPath()).toBe(
        path.join(path.resolve(os.tmpdir()), 'desktop-preferences.json'),
      );
    } finally {
      if (prevHome === undefined) delete process.env.REEVE_HOME;
      else process.env.REEVE_HOME = prevHome;
    }
  });

  test('参数刻度换算到桌面端 0~100 区间（回归：值被 clip 成 10）', () => {
    // 0~1 小数 -> 百分数（核心回归：0.42 过去被桌面端 clamp 成 10）
    expect(toPercentScale(0.42)).toBe(42);
    expect(toPercentScale(0.08)).toBe(8);
    expect(toPercentScale(1)).toBe(100);
    // 已是百分数则原样保留，避免二次放大
    expect(toPercentScale(55)).toBe(55);
    expect(toPercentScale(1.5)).toBe(1.5);
    // 越界值被夹紧到 0~100
    expect(toPercentScale(150)).toBe(100);
    expect(toPercentScale(-3)).toBe(0);
    // 非法输入回落到默认值
    expect(toPercentScale(Number.NaN, 55)).toBe(55);

    // 模糊强度：桌面端上限 30
    expect(toBlurScale(18)).toBe(18);
    expect(toBlurScale(48)).toBe(30);
    expect(toBlurScale(-5)).toBe(0);
  });

  test('媒体文件名保留原扩展名且复制进稳定目录（回归：mp4 变 mp4.gif）', async () => {
    expect(sanitizeFileName('my-video.mp4')).toBe('my-video.mp4');
    expect(sanitizeFileName('clip.webm')).toBe('clip.webm');
    expect(sanitizeFileName('aurora')).toBe('aurora.gif');
    // 路径分隔符被中和，且前导点被剥离，无法越出目标目录
    expect(sanitizeFileName('../evil.gif')).toBe('-evil.gif');
    expect(sanitizeFileName('a/b/movie.mp4')).toBe('a-b-movie.mp4');

    const prevHome = process.env.REEVE_HOME;
    const tmpHome = await mkdtemp(path.join(os.tmpdir(), 'we-home-'));
    try {
      process.env.REEVE_HOME = tmpHome;
      expect(getWallpaperDir()).toBe(path.join(path.resolve(tmpHome), 'wallpapers'));

      const srcDir = await mkdtemp(path.join(os.tmpdir(), 'we-src-'));
      const srcFile = path.join(srcDir, 'clip.mp4');
      await writeFile(srcFile, Buffer.from('fake'));
      const persisted = await persistWallpaperFile(srcFile);
      expect(persisted.path).toBe(path.join(path.resolve(tmpHome), 'wallpapers', 'clip.mp4'));
      expect((await stat(persisted.path)).isFile()).toBe(true);
      await rm(srcDir, { recursive: true, force: true });
    } finally {
      if (prevHome === undefined) delete process.env.REEVE_HOME;
      else process.env.REEVE_HOME = prevHome;
      await rm(tmpHome, { recursive: true, force: true });
    }
  });
});
