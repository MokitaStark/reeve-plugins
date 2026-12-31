import { describe, expect, test } from 'bun:test';
import { chmod, lstat, mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inferWallpaperToneFromHex, isValidHexColor, parseHexRgb, renderPresetGif, SKIN_PRESETS } from './gif-encoder.mjs';
import {
  fromPercentScaleToUnit,
  getDesktopPreferencesPath,
  getWallpaperDir,
  isHeadlessGuiEnvironment,
  normalizeBackgroundMediaItems,
  normalizeWallpaperMode,
  normalizeWallpaperTone,
  normalizeWindowEffect,
  persistWallpaperFile,
  pickLocalMediaFile,
  sanitizeFileName,
  slots,
  toBlurScale,
  toPercentScale,
  tools,
} from './index.mjs';
import { buildMediaAccessError } from './media-access.mjs';
import { parseSteamLibraryFoldersVdf, parseWorkshopItem, scanWorkshopDirectory, waitForWorkshopDownload } from './workshop.mjs';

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

    for (const file of ['index.mjs', 'media-access.mjs', 'workshop.mjs', 'gif-encoder.mjs']) {
      const code = await readFile(new URL(`./${file}`, import.meta.url), 'utf8');
      expect(code).not.toMatch(/\bconsole\.log\s*\(/);
      expect(code).not.toMatch(/process\.stdout\.write/);
    }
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

      // 同名异源且内容不同时自动附加短哈希，避免静默覆盖已有壁纸
      const srcDir2 = await mkdtemp(path.join(os.tmpdir(), 'we-src2-'));
      const srcFile2 = path.join(srcDir2, 'clip.mp4');
      await writeFile(srcFile2, Buffer.from('different-video-content'));
      const persisted2 = await persistWallpaperFile(srcFile2);
      expect(persisted2.path).not.toBe(persisted.path);
      expect(persisted2.path.endsWith('.mp4')).toBe(true);
      expect((await stat(persisted2.path)).isFile()).toBe(true);

      await rm(srcDir, { recursive: true, force: true });
      await rm(srcDir2, { recursive: true, force: true });
    } finally {
      if (prevHome === undefined) delete process.env.REEVE_HOME;
      else process.env.REEVE_HOME = prevHome;
      await rm(tmpHome, { recursive: true, force: true });
    }
  });

  test('与 Go 桌面端 DesktopPreferences 协议严格对齐：backgroundMediaItems 结构、windowEffect、还原不丢失其他设置与 UI 刻度', async () => {
    const tmpWorkspace = await mkdtemp(path.join(os.tmpdir(), 'we-proto-ws-'));
    const tmpHome = await mkdtemp(path.join(os.tmpdir(), 'we-proto-home-'));
    const prevHome = process.env.REEVE_HOME;
    process.env.REEVE_HOME = tmpHome;

    try {
      // 预置带有字体/快捷键/已有壁纸库的桌面端偏好，以及历史误写的 "[object Object]" 脏项
      const prefsPath = path.join(tmpHome, 'desktop-preferences.json');
      await writeFile(
        prefsPath,
        JSON.stringify({
          version: 1,
          theme: 'dark',
          skin: 'apple',
          fontFamily: 'SF Pro',
          quickCaptureShortcut: 'Cmd+Shift+K',
          backgroundMediaItems: [
            { path: '/existing/sky.mp4', tone: 'light' },
            '[object Object]',
          ],
        }),
      );

      const ctx = { project: { id: 'p1', rootPath: tmpWorkspace }, state: {} };
      const res = await tools.apply_wallpaper_skin(
        {
          preset: 'nebula',
          backgroundOpacity: 0.45,
          backgroundBlur: 20,
          windowEffect: 'opaque', // 兼容别名必须归一化为桌面端合法值 "none"
          wallpaperTone: 'dark',
          backgroundMediaMode: 'random',
        },
        ctx,
      );
      expect(res.ok).toBe(true);
      expect(res.applied.windowEffect).toBe('none');
      expect(res.applied.backgroundMediaMode).toBe('random');
      expect(res.applied.wallpaperTone).toBe('dark');

      const saved = JSON.parse(await readFile(prefsPath, 'utf8'));
      expect(saved.skin).toBe('wallpaper');
      expect(saved.windowEffect).toBe('none');
      expect(saved.backgroundMediaMode).toBe('random');
      expect(saved.wallpaperTone).toBe('dark');
      // 核心回归：backgroundMediaItems 必须是对象数组 [{ path, tone? }]，绝不能为 string[] 或含 "[object Object]"
      expect(Array.isArray(saved.backgroundMediaItems)).toBe(true);
      expect(saved.backgroundMediaItems.every((it) => it && typeof it === 'object' && typeof it.path === 'string')).toBe(true);
      expect(saved.backgroundMediaItems[0]).toEqual({ path: '/existing/sky.mp4', tone: 'light' });
      expect(saved.backgroundMediaItems[1].path).toBe(res.applied.backgroundMediaPath);
      expect(saved.backgroundMediaItems[1].tone).toBe('dark');

      // Studio 渲染视图不得出现 4500% 刻度翻倍问题，且 update_appearance / download_workshop 动作闭环正常
      const studio = await slots.studio.render(ctx);
      const studioJson = JSON.stringify(studio.view);
      expect(studioJson).toContain('45% / 20px');
      expect(studioJson).not.toContain('4500%');
      expect(studio.state.opacity).toBe('0.45');

      const updatedAppearance = await slots.studio.action(
        'update_appearance',
        {},
        {
          ...ctx,
          state: {
            ...studio.state,
            opacity: '60',
            blur: '12',
            glassStrength: '0.8',
            windowEffect: 'transparent',
            wallpaperTone: 'light',
            backgroundMediaMode: 'fixed',
          },
        },
      );
      expect(updatedAppearance.toast).toContain('60% / 12px / transparent');
      const afterAppearance = JSON.parse(await readFile(prefsPath, 'utf8'));
      expect(afterAppearance.backgroundOpacity).toBe(60);
      expect(afterAppearance.backgroundBlur).toBe(12);
      expect(afterAppearance.windowGlassStrength).toBe(80);
      expect(afterAppearance.windowEffect).toBe('transparent');
      expect(afterAppearance.wallpaperTone).toBe('light');

      // 预置本机已下载工坊条目，验证 Studio download_workshop 直接复制并应用
      const mockWorkshopRoot = await mkdtemp(path.join(os.tmpdir(), 'we-dl-studio-'));
      try {
        const wsItemDir = path.join(mockWorkshopRoot, '777888');
        await mkdir(wsItemDir, { recursive: true });
        await writeFile(path.join(wsItemDir, 'scene.mp4'), Buffer.from('mock-workshop-video'));
        await writeFile(
          path.join(wsItemDir, 'project.json'),
          JSON.stringify({ title: 'Neon Rain', type: 'video', file: 'scene.mp4' }),
        );
        const dlRes = await slots.studio.action(
          'download_workshop',
          { field: 'workshopUrl', value: 'https://steamcommunity.com/sharedfiles/filedetails/?id=777888' },
          { ...ctx, state: { ...updatedAppearance.state, workshopDir: mockWorkshopRoot } },
        );
        expect(dlRes.state.lastApplied.endsWith('777888.mp4')).toBe(true);
      } finally {
        await rm(mockWorkshopRoot, { recursive: true, force: true });
      }

      // 模拟用户在应用壁纸后修改了字体与快捷键，随后点击还原默认皮肤：不能丢失新修改的非外观设置
      const beforeRestore = JSON.parse(await readFile(prefsPath, 'utf8'));
      beforeRestore.fontFamily = 'JetBrains Mono';
      beforeRestore.quickCaptureShortcut = 'Cmd+Shift+Space';
      await writeFile(prefsPath, JSON.stringify(beforeRestore, null, 2));

      const restored = await tools.restore_default_skin();
      expect(restored.restoredFromBackup).toBe(true);
      const afterRestore = JSON.parse(await readFile(prefsPath, 'utf8'));
      expect(afterRestore.skin).toBe('apple');
      expect(afterRestore.fontFamily).toBe('JetBrains Mono');
      expect(afterRestore.quickCaptureShortcut).toBe('Cmd+Shift+Space');

      // 无备份场景下再次应用并还原：必须同时清空 backgroundMediaItems 且退出 wallpaper 皮肤，防止桌面端复活首项
      await tools.apply_wallpaper_skin({ preset: 'matrix' }, ctx);
      await rm(path.join(tmpHome, 'desktop-preferences.wallpaper-backup.json'), { force: true });
      const restoredNoBackup = await tools.restore_default_skin();
      expect(restoredNoBackup.restoredFromBackup).toBe(false);
      expect(restoredNoBackup.skin).toBe('apple');
      const afterNoBackup = JSON.parse(await readFile(prefsPath, 'utf8'));
      expect(afterNoBackup.skin).toBe('apple');
      expect(afterNoBackup.backgroundMediaPath).toBe('');
      expect(afterNoBackup.backgroundMediaItems).toBeUndefined();
    } finally {
      if (prevHome === undefined) delete process.env.REEVE_HOME;
      else process.env.REEVE_HOME = prevHome;
      await rm(tmpWorkspace, { recursive: true, force: true });
      await rm(tmpHome, { recursive: true, force: true });
    }
  });

  test('GIF 调色板 LUT 利用自定义渐变槽、十六进制校验与路径安全/工坊 VDF 解析', async () => {
    expect(isValidHexColor('#38BDF8')).toBe(true);
    expect(isValidHexColor('#0af')).toBe(true);
    expect(isValidHexColor('#123456extra')).toBe(false);
    expect(parseHexRgb('#0af')).toEqual([0, 170, 255]);
    expect(inferWallpaperToneFromHex('#07131B')).toBe('dark');
    expect(inferWallpaperToneFromHex('#F8FAFC')).toBe('light');
    expect(fromPercentScaleToUnit(45)).toBe(0.45);
    expect(fromPercentScaleToUnit(0.42)).toBe(0.42);
    expect(normalizeWindowEffect('opaque')).toBe('none');
    expect(normalizeWindowEffect('transparent')).toBe('transparent');
    expect(normalizeWallpaperTone('LIGHT')).toBe('light');
    expect(normalizeWallpaperMode('random')).toBe('random');
    expect(normalizeBackgroundMediaItems(['/a.mp4', '[object Object]', { path: '/a.mp4', tone: 'dark' }], '/b.gif', 'light')).toEqual([
      { path: '/a.mp4', tone: 'dark' },
      { path: '/b.gif', tone: 'light' },
    ]);

    // 验证 Steam libraryfolders.vdf 副盘路径解析
    const vdfSample = `"libraryfolders"\n{\n  "0"\n  {\n    "path" "/Users/demo/Library/Application Support/Steam"\n  }\n  "1"\n  {\n    "path" "D:\\\\SteamLibrary"\n  }\n}`;
    expect(parseSteamLibraryFoldersVdf(vdfSample)).toEqual([
      '/Users/demo/Library/Application Support/Steam',
      'D:\\SteamLibrary',
    ]);

    // 验证恶意工坊 project.json 的 ../ 路径穿越与目录外符号链接被拦截
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'we-sec-'));
    const outsideDir = await mkdtemp(path.join(os.tmpdir(), 'we-out-'));
    try {
      const secretImg = path.join(outsideDir, 'secret.png');
      await writeFile(secretImg, Buffer.from('secret-png-bytes'));

      const evilItem = path.join(tmpRoot, '9999');
      await mkdir(evilItem, { recursive: true });
      await symlink(secretImg, path.join(evilItem, 'link.png'));
      await writeFile(
        path.join(evilItem, 'project.json'),
        JSON.stringify({ title: 'Evil', type: 'video', file: '../secret.png', preview: 'link.png' }),
      );
      const parsed = await parseWorkshopItem(evilItem);
      expect(parsed.playablePath).toBe('');
      expect(parsed.directlyPlayable).toBe(false);

      // 验证工作区符号链接逃逸与非法十六进制色被拒绝
      const wsDir = path.join(tmpRoot, 'ws');
      await mkdir(wsDir, { recursive: true });
      await symlink(secretImg, path.join(wsDir, 'escape.png'));
      await expect(
        tools.apply_wallpaper_skin({ mediaPath: 'escape.png' }, { project: { rootPath: wsDir } }),
      ).rejects.toThrow('符号链接');

      await expect(
        tools.generate_animated_skin({ preset: 'aurora', primaryHex: 'not-a-color' }),
      ).rejects.toThrow('颜色格式无效');

      // 验证空文件被拒绝
      const emptyMp4 = path.join(wsDir, 'empty.mp4');
      await writeFile(emptyMp4, Buffer.alloc(0));
      await expect(
        tools.apply_wallpaper_skin({ mediaPath: 'empty.mp4' }, { project: { rootPath: wsDir } }),
      ).rejects.toThrow('为空');

      // 验证 waitForWorkshopDownload 在 project.json 先写入、视频稍后落盘时能正确等待直到就绪
      const dlItem = path.join(tmpRoot, '2026');
      await mkdir(dlItem, { recursive: true });
      await writeFile(
        path.join(dlItem, 'project.json'),
        JSON.stringify({ title: 'Delayed Video', type: 'video', file: 'clip.mp4' }),
      );
      setTimeout(() => {
        writeFile(path.join(dlItem, 'clip.mp4'), Buffer.from('ready-video-payload')).catch(() => {});
      }, 220);
      const waited = await waitForWorkshopDownload('2026', { customDir: tmpRoot, timeoutMs: 3000, intervalMs: 200 });
      expect(waited.timedOut).toBe(false);
      expect(waited.item?.directlyPlayable).toBe(true);
      expect(waited.item?.playablePath.endsWith('clip.mp4')).toBe(true);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  test('双语 locale/{zh,en}.json 与静态矢量预览图 previews/panel.svg 严格合规', async () => {
    const manifest = JSON.parse(await readFile(new URL('./reeve.plugin.json', import.meta.url), 'utf8'));
    const allowedKeys = new Set(['title', 'description', 'detail']);

    for (const lang of ['zh', 'en']) {
      const localeUrl = new URL(`./locale/${lang}.json`, import.meta.url);
      const st = await lstat(localeUrl);
      expect(st.isFile()).toBe(true);
      expect(st.isSymbolicLink()).toBe(false);
      const raw = await readFile(localeUrl, 'utf8');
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
    const svgStat = await lstat(svgUrl);
    expect(svgStat.isFile()).toBe(true);
    expect(svgStat.isSymbolicLink()).toBe(false);
    const svg = await readFile(svgUrl, 'utf8');
    expect(Buffer.byteLength(svg, 'utf8')).toBeLessThan(16384);
    expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svg).toContain('width="480"');
    expect(svg).toContain('height="280"');
    expect(svg).toContain('viewBox="0 0 480 280"');
    expect(svg).not.toMatch(/<(script|style|filter|image|foreignObject|pattern|text|tspan)\b/i);
    expect(svg).not.toMatch(/\b(style|on[a-z]+|fx|fy)\s*=/i);
    expect(svg).not.toMatch(/javascript:/i);
  });

  test('无头环境与沙箱限制下文件选择器快速友好报错，不挂死且不误吞异常', async () => {
    // 1. Linux 无 DISPLAY/WAYLAND_DISPLAY、Reeve Station、Windows Services 与 macOS SSH 均应前置拦截且绝不调用 execFile
    expect(isHeadlessGuiEnvironment('linux', {}).headless).toBe(true);
    expect(isHeadlessGuiEnvironment('linux', { DISPLAY: ':0' }).headless).toBe(false);
    expect(isHeadlessGuiEnvironment('linux', { WAYLAND_DISPLAY: 'wayland-0' }).headless).toBe(false);
    expect(isHeadlessGuiEnvironment('darwin', { REEVE_STATION: '1' }).headless).toBe(true);
    expect(isHeadlessGuiEnvironment('darwin', { REEVE_HEADLESS: 'true' }).headless).toBe(true);
    expect(isHeadlessGuiEnvironment('darwin', { SSH_TTY: '/dev/ttys001' }).headless).toBe(true);
    expect(isHeadlessGuiEnvironment('darwin', {}).headless).toBe(false);
    expect(isHeadlessGuiEnvironment('win32', { SESSIONNAME: 'Services' }).headless).toBe(true);
    expect(isHeadlessGuiEnvironment('win32', { SESSIONNAME: 'Console' }).headless).toBe(false);

    let invoked = 0;
    const failExec = async () => {
      invoked += 1;
      throw new Error('should not invoke');
    };
    await expect(
      pickLocalMediaFile({ platform: 'linux', env: {}, execFileFn: failExec }),
    ).rejects.toThrow('无头/远程环境');
    await expect(
      pickLocalMediaFile({ platform: 'darwin', env: { REEVE_STATION: '1' }, execFileFn: failExec }),
    ).rejects.toThrow('REEVE_STATION');
    expect(invoked).toBe(0);

    // 2. Linux zenity 返回退出码 1 且 stderr 含 cannot open display 时绝不能当取消静默返回空串
    await expect(
      pickLocalMediaFile({
        platform: 'linux',
        env: { DISPLAY: ':99' },
        execFileFn: async () => {
          const err = new Error('Command failed: zenity');
          err.code = 1;
          err.stderr = '(zenity:123): Gtk-WARNING **: cannot open display: :99';
          throw err;
        },
      }),
    ).rejects.toThrow('安全沙箱或无桌面交互权限');

    // 3. 真正用户取消（zenity exit 1 且无 stderr；macOS -128 User canceled）仍返回空字符串
    expect(
      await pickLocalMediaFile({
        platform: 'linux',
        env: { DISPLAY: ':0' },
        execFileFn: async () => {
          const err = new Error('Command failed');
          err.code = 1;
          err.stderr = '';
          throw err;
        },
      }),
    ).toBe('');
    expect(
      await pickLocalMediaFile({
        platform: 'darwin',
        env: {},
        execFileFn: async () => {
          const err = new Error('execution error: User canceled. (-128)');
          err.code = 1;
          throw err;
        },
      }),
    ).toBe('');

    // 4. 沙箱 EPERM / macOS -1713 / 缺失命令 ENOENT / 超时均返回清晰指引
    await expect(
      pickLocalMediaFile({
        platform: 'darwin',
        env: {},
        execFileFn: async () => {
          const err = new Error('execution error: No user interaction allowed. (-1713)');
          err.code = 1;
          throw err;
        },
      }),
    ).rejects.toThrow('安全沙箱或无桌面交互权限');

    await expect(
      pickLocalMediaFile({
        platform: 'linux',
        env: { DISPLAY: ':0' },
        execFileFn: async () => {
          const err = new Error('spawn zenity ENOENT');
          err.code = 'ENOENT';
          throw err;
        },
      }),
    ).rejects.toThrow('未检测到系统文件选择器命令 zenity');

    await expect(
      pickLocalMediaFile({
        platform: 'win32',
        env: { SESSIONNAME: 'Console' },
        execFileFn: async () => {
          const err = new Error('timed out');
          err.killed = true;
          err.signal = 'SIGTERM';
          throw err;
        },
      }),
    ).rejects.toThrow('响应超时');
  });

  test('跨工作区绝对路径被沙箱拒绝或隔离不可见时给出明确可读指引', async () => {
    const tmpWorkspace = await mkdtemp(path.join(os.tmpdir(), 'we-sb-ws-'));
    const tmpHome = await mkdtemp(path.join(os.tmpdir(), 'we-sb-home-'));
    const outsideDir = await mkdtemp(path.join(os.tmpdir(), 'we-sb-out-'));
    const prevHome = process.env.REEVE_HOME;
    process.env.REEVE_HOME = tmpHome;

    try {
      // 1. 跨工作区不存在的绝对路径（类似 Linux bwrap 隔离不可见）给出明确沙箱指引
      const hiddenPath = path.join(outsideDir, 'missing-from-sandbox.mp4');
      await expect(
        tools.apply_wallpaper_skin({ mediaPath: hiddenPath }, { project: { rootPath: tmpWorkspace } }),
      ).rejects.toThrow('插件安全沙箱隔离不可见');

      // 2. EACCES / EPERM 错误辅助构造器输出明确沙箱指引与目标壁纸目录
      const epermErr = Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      const formatted = buildMediaAccessError(epermErr, '/Users/demo/Downloads/bg.mp4', {
        isOutsideAllowedDirs: true,
        wallpaperDir: getWallpaperDir(),
      });
      expect(formatted.message).toContain('插件安全沙箱');
      expect(formatted.message).toContain('EPERM');
      expect(formatted.message).toContain(getWallpaperDir());

      // 3. 在非 root 用户下实际验证无读取权限目录触发 EACCES 友好指引
      if (typeof process.getuid === 'function' && process.getuid() !== 0) {
        const lockedDir = path.join(outsideDir, 'locked');
        await mkdir(lockedDir, { recursive: true });
        const lockedFile = path.join(lockedDir, 'wall.mp4');
        await writeFile(lockedFile, Buffer.from('mp4-bytes'));
        await chmod(lockedDir, 0o000);
        try {
          await expect(
            tools.apply_wallpaper_skin({ mediaPath: lockedFile }, { project: { rootPath: tmpWorkspace } }),
          ).rejects.toThrow('插件安全沙箱');
        } finally {
          await chmod(lockedDir, 0o755);
        }
      }
    } finally {
      if (prevHome === undefined) delete process.env.REEVE_HOME;
      else process.env.REEVE_HOME = prevHome;
      await rm(tmpWorkspace, { recursive: true, force: true });
      await rm(tmpHome, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });
});
