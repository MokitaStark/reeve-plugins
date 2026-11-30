/**
 * 零依赖纯 JavaScript GIF89a 动态壁纸编码器
 * 支持 LZW 压缩与多帧循环动画，用于程序化生成 Reeve 动态皮肤背景（.gif）
 */

/**
 * 256 色调色板量化与 LZW 编码器（GIF89a）
 */
export function encodeGif89a({ width, height, frames, delayCs = 8, loopCount = 0 }) {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error('至少需要一帧画面');
  }
  const w = Math.max(16, Math.min(640, Math.floor(width)));
  const h = Math.max(16, Math.min(360, Math.floor(height)));

  const chunks = [];
  const pushBytes = (...bytes) => {
    chunks.push(Uint8Array.from(bytes));
  };
  const pushUint16LE = (val) => {
    chunks.push(Uint8Array.from([val & 0xff, (val >> 8) & 0xff]));
  };
  const pushString = (str) => {
    const arr = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) {
      arr[i] = str.charCodeAt(i) & 0xff;
    }
    chunks.push(arr);
  };

  // 1. GIF89a Header
  pushString('GIF89a');

  // 2. Logical Screen Descriptor (无全局调色板，每帧使用局部 256 色调色板)
  pushUint16LE(w);
  pushUint16LE(h);
  pushBytes(0x70, 0x00, 0x00); // Global Color Table Flag=0, Color Res=7 (8-bit)

  // 3. Netscape 2.0 Application Extension (无限循环)
  pushBytes(0x21, 0xff, 0x0b);
  pushString('NETSCAPE2.0');
  pushBytes(0x03, 0x01);
  pushUint16LE(loopCount);
  pushBytes(0x00);

  // 4. 逐帧写入 Graphic Control Extension + Image Descriptor + Local Color Table + LZW Data
  for (const frame of frames) {
    const { indices, palette } = frame;
    if (!(indices instanceof Uint8Array) || indices.length !== w * h) {
      throw new Error('帧像素索引长度与宽高不匹配');
    }
    if (!(palette instanceof Uint8Array) || palette.length !== 256 * 3) {
      throw new Error('调色板必须为 256 色 RGB (768 字节)');
    }

    // Graphic Control Extension
    pushBytes(0x21, 0xf9, 0x04, 0x04);
    pushUint16LE(Math.max(2, Math.floor(delayCs)));
    pushBytes(0x00, 0x00);

    // Image Descriptor (Local Color Table Flag = 1, Size = 7 -> 256 colors)
    pushBytes(0x2c);
    pushUint16LE(0);
    pushUint16LE(0);
    pushUint16LE(w);
    pushUint16LE(h);
    pushBytes(0x87);

    // Local Color Table (256 * 3 bytes)
    chunks.push(palette);

    // LZW Image Data (minimum code size = 8)
    pushBytes(0x08);
    const lzwBlocks = lzwEncodeSubBlocks(indices, 8);
    chunks.push(lzwBlocks);
  }

  // 5. GIF Trailer
  pushBytes(0x3b);

  const totalLen = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/**
 * 标准 GIF LZW 压缩并按最多 255 字节分块
 */
function lzwEncodeSubBlocks(indices, minCodeSize) {
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  const outBytes = [];

  let bitBuffer = 0;
  let bitCount = 0;

  const writeCode = (code, codeSize) => {
    bitBuffer |= code << bitCount;
    bitCount += codeSize;
    while (bitCount >= 8) {
      outBytes.push(bitBuffer & 0xff);
      bitBuffer >>= 8;
      bitCount -= 8;
    }
  };

  let codeSize = minCodeSize + 1;
  let nextCode = eoiCode + 1;
  let dict = new Map();

  const resetDict = () => {
    dict = new Map();
    codeSize = minCodeSize + 1;
    nextCode = eoiCode + 1;
  };

  writeCode(clearCode, codeSize);

  let prefix = indices[0];
  for (let i = 1; i < indices.length; i++) {
    const k = indices[i];
    const key = (prefix << 8) | k;
    const found = dict.get(key);
    if (found !== undefined) {
      prefix = found;
    } else {
      writeCode(prefix, codeSize);
      if (nextCode < 4096) {
        dict.set(key, nextCode++);
        if (nextCode > (1 << codeSize) && codeSize < 12) {
          codeSize++;
        }
      } else {
        writeCode(clearCode, codeSize);
        resetDict();
      }
      prefix = k;
    }
  }

  writeCode(prefix, codeSize);
  writeCode(eoiCode, codeSize);
  if (bitCount > 0) {
    outBytes.push(bitBuffer & 0xff);
  }

  // 封装成 GIF 数据子块 (最多 255 字节一块，以 0x00 结尾)
  const blocks = [];
  for (let i = 0; i < outBytes.length; i += 255) {
    const slice = outBytes.slice(i, i + 255);
    blocks.push(slice.length, ...slice);
  }
  blocks.push(0x00);
  return Uint8Array.from(blocks);
}

/**
 * 校验十六进制颜色格式（支持 #RGB 与 #RRGGBB）
 */
export function isValidHexColor(hex) {
  const clean = String(hex || '').trim();
  return /^#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})$/.test(clean);
}

/**
 * 解析 #RRGGBB 或 #RGB 为 [r, g, b]
 */
export function parseHexRgb(hex, fallback = [37, 99, 235]) {
  const clean = String(hex || '').trim();
  const match6 = /^#([0-9a-fA-F]{6})$/.exec(clean);
  if (match6) {
    const num = Number.parseInt(match6[1], 16);
    return [(num >> 16) & 0xff, (num >> 8) & 0xff, num & 0xff];
  }
  const match3 = /^#([0-9a-fA-F]{3})$/.exec(clean);
  if (match3) {
    const [r, g, b] = match3[1].split('').map((ch) => Number.parseInt(ch + ch, 16));
    return [r, g, b];
  }
  return fallback;
}

/**
 * 根据背景主色相对亮度推断桌面动态画布建议基调（light / dark）
 */
export function inferWallpaperToneFromHex(hex) {
  const [r, g, b] = parseHexRgb(hex, [7, 19, 27]);
  const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luma >= 150 ? 'light' : 'dark';
}

/**
 * 构建 6-8-5 / 渐变混合调色板（256 色）
 * 使用 3 个主色调的连续渐变 + 6x6x6 Web 安全色立方体（216 色）+ 40 级主视觉渐变，保证画质平滑且无额外依赖
 */
function buildPalette(bgRgb, primaryRgb, secondaryRgb) {
  const palette = new Uint8Array(256 * 3);
  // 前 216 色：6x6x6 RGB 立方体
  let idx = 0;
  for (let r = 0; r < 6; r++) {
    for (let g = 0; g < 6; g++) {
      for (let b = 0; b < 6; b++) {
        palette[idx * 3] = Math.round((r / 5) * 255);
        palette[idx * 3 + 1] = Math.round((g / 5) * 255);
        palette[idx * 3 + 2] = Math.round((b / 5) * 255);
        idx++;
      }
    }
  }
  // 后 40 色：专门用于 bg -> primary -> secondary 的平滑渐变插值
  for (let i = 0; i < 40; i++) {
    const t = i / 39;
    let rgb;
    if (t < 0.5) {
      const k = t * 2;
      rgb = [
        Math.round(bgRgb[0] + (primaryRgb[0] - bgRgb[0]) * k),
        Math.round(bgRgb[1] + (primaryRgb[1] - bgRgb[1]) * k),
        Math.round(bgRgb[2] + (primaryRgb[2] - bgRgb[2]) * k),
      ];
    } else {
      const k = (t - 0.5) * 2;
      rgb = [
        Math.round(primaryRgb[0] + (secondaryRgb[0] - primaryRgb[0]) * k),
        Math.round(primaryRgb[1] + (secondaryRgb[1] - primaryRgb[1]) * k),
        Math.round(primaryRgb[2] + (secondaryRgb[2] - primaryRgb[2]) * k),
      ];
    }
    palette[idx * 3] = rgb[0];
    palette[idx * 3 + 1] = rgb[1];
    palette[idx * 3 + 2] = rgb[2];
    idx++;
  }
  return palette;
}

function quantizeRgbToCube(r, g, b) {
  const ri = Math.max(0, Math.min(5, Math.round((r / 255) * 5)));
  const gi = Math.max(0, Math.min(5, Math.round((g / 255) * 5)));
  const bi = Math.max(0, Math.min(5, Math.round((b / 255) * 5)));
  return ri * 36 + gi * 6 + bi;
}

/**
 * 为 256 色调色板构建 16×16×16 4-bit 加速查找表（覆盖 216 立方体 + 40 级主题平滑渐变色），
 * 解决以往仅查 6×6×6 立方体导致 40 级自定义渐变色闲置与暗部色带断层的问题。
 */
function buildPaletteLut(palette) {
  const lut = new Uint8Array(16 * 16 * 16);
  for (let r4 = 0; r4 < 16; r4++) {
    const r = (r4 << 4) | r4;
    for (let g4 = 0; g4 < 16; g4++) {
      const g = (g4 << 4) | g4;
      for (let b4 = 0; b4 < 16; b4++) {
        const b = (b4 << 4) | b4;
        let bestIdx = quantizeRgbToCube(r, g, b);
        let dr = r - palette[bestIdx * 3];
        let dg = g - palette[bestIdx * 3 + 1];
        let db = b - palette[bestIdx * 3 + 2];
        let bestDist = dr * dr + dg * dg + db * db;
        // 重点比对 216..255 的 40 级主视觉平滑渐变槽，显著提升暗底极光/星云过渡质量
        for (let i = 216; i < 256; i++) {
          dr = r - palette[i * 3];
          dg = g - palette[i * 3 + 1];
          db = b - palette[i * 3 + 2];
          const dist = dr * dr + dg * dg + db * db;
          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = i;
          }
        }
        lut[(r4 << 8) | (g4 << 4) | b4] = bestIdx;
      }
    }
  }
  return lut;
}

const BAYER_2X2 = [
  [-6, 4],
  [6, -4],
];

/**
 * 5 套内置动态皮肤渲染预设
 */
export const SKIN_PRESETS = [
  {
    id: 'aurora',
    name: '极光流动 · Aurora',
    themeId: 'wallpaper',
    recommendedTone: 'dark',
    description: '北极夜空下的翡翠与青蓝极光波纹，柔和呼吸，适合长时间沉浸编码。',
    bgHex: '#07131B',
    primaryHex: '#10B981',
    secondaryHex: '#38BDF8',
    recommendedOpacity: 0.42,
    recommendedBlur: 18,
    recommendedGlassStrength: 0.72,
    recommendedWindowEffect: 'glass',
  },
  {
    id: 'cyberpunk',
    name: '赛博霓虹 · Cyber Grid',
    themeId: 'wallpaper',
    recommendedTone: 'dark',
    description: '透视脉冲霓虹网格与品红/电青扫描光束，充满未来感。',
    bgHex: '#0B0718',
    primaryHex: '#EC4899',
    secondaryHex: '#06B6D4',
    recommendedOpacity: 0.36,
    recommendedBlur: 12,
    recommendedGlassStrength: 0.68,
    recommendedWindowEffect: 'glass',
  },
  {
    id: 'nebula',
    name: '深空星云 · Deep Nebula',
    themeId: 'wallpaper',
    recommendedTone: 'dark',
    description: '深邃紫靛星云涡旋与漂浮星尘，静谧且富有层次感。',
    bgHex: '#090A1A',
    primaryHex: '#6366F1',
    secondaryHex: '#A855F7',
    recommendedOpacity: 0.44,
    recommendedBlur: 22,
    recommendedGlassStrength: 0.75,
    recommendedWindowEffect: 'glass',
  },
  {
    id: 'matrix',
    name: '矩阵光雨 · Matrix Rain',
    themeId: 'wallpaper',
    recommendedTone: 'dark',
    description: '经典数字光柱垂直流淌，极客终端氛围拉满。',
    bgHex: '#041009',
    primaryHex: '#10B981',
    secondaryHex: '#34D399',
    recommendedOpacity: 0.34,
    recommendedBlur: 10,
    recommendedGlassStrength: 0.65,
    recommendedWindowEffect: 'glass',
  },
  {
    id: 'sunset',
    name: '落日余晖 · Synthwave',
    themeId: 'wallpaper',
    recommendedTone: 'dark',
    description: '暖橙与暮紫交织的复古地平线与波光水面。',
    bgHex: '#180B18',
    primaryHex: '#F97316',
    secondaryHex: '#E11D48',
    recommendedOpacity: 0.4,
    recommendedBlur: 16,
    recommendedGlassStrength: 0.7,
    recommendedWindowEffect: 'glass',
  },
];

/**
 * 渲染指定预设的循环动态 GIF 字节数据
 */
export function renderPresetGif(presetId, options = {}) {
  const preset = SKIN_PRESETS.find((p) => p.id === presetId) || SKIN_PRESETS[0];
  const width = Math.max(120, Math.min(480, Math.floor(Number(options.width) || 240)));
  const height = Math.max(80, Math.min(270, Math.floor(Number(options.height) || 135)));
  const frameCount = Math.max(12, Math.min(36, Math.floor(Number(options.frameCount) || 20)));
  const delayCs = Math.max(4, Math.min(20, Math.floor(Number(options.delayCs) || 8)));

  const bgRgb = parseHexRgb(options.bgHex || preset.bgHex, [7, 19, 27]);
  const primaryRgb = parseHexRgb(options.primaryHex || preset.primaryHex, [16, 185, 129]);
  const secondaryRgb = parseHexRgb(options.secondaryHex || preset.secondaryHex, [56, 189, 248]);

  const palette = buildPalette(bgRgb, primaryRgb, secondaryRgb);
  const paletteLut = buildPaletteLut(palette);
  const frames = [];

  for (let f = 0; f < frameCount; f++) {
    const phase = (f / frameCount) * Math.PI * 2;
    const indices = new Uint8Array(width * height);

    for (let y = 0; y < height; y++) {
      const ny = y / height;
      for (let x = 0; x < width; x++) {
        const nx = x / width;
        let intensityPrimary = 0;
        let intensitySecondary = 0;

        if (preset.id === 'aurora') {
          const wave1 = Math.sin(nx * 5.0 + phase) * 0.14 + Math.cos(nx * 2.5 - phase) * 0.08;
          const dist1 = Math.abs(ny - (0.42 + wave1));
          intensityPrimary = Math.exp(-dist1 * 9.5);
          const wave2 = Math.cos(nx * 4.0 - phase) * 0.12;
          const dist2 = Math.abs(ny - (0.58 + wave2));
          intensitySecondary = Math.exp(-dist2 * 8.0) * 0.85;
        } else if (preset.id === 'cyberpunk') {
          const horizon = 0.45;
          if (ny > horizon) {
            const depth = (ny - horizon) / (1 - horizon);
            const gridY = ((1 / (depth + 0.08) + phase / Math.PI) * 1.4) % 1;
            const gridX = Math.abs(((nx - 0.5) / (depth + 0.12)) * 3.2) % 1;
            const line = gridY < 0.09 || gridX < 0.07 ? 1 : 0;
            intensitySecondary = line * depth * 0.95;
            intensityPrimary = Math.exp(-Math.abs(ny - horizon) * 10) * 0.8;
          } else {
            const glow = Math.exp(-Math.abs(ny - horizon) * 8) * (0.65 + 0.25 * Math.sin(phase));
            intensityPrimary = glow;
          }
        } else if (preset.id === 'nebula') {
          const cx1 = 0.35 + 0.12 * Math.cos(phase);
          const cy1 = 0.45 + 0.1 * Math.sin(phase);
          const cx2 = 0.68 + 0.1 * Math.sin(phase);
          const cy2 = 0.55 + 0.12 * Math.cos(phase);
          const d1 = Math.hypot(nx - cx1, ny - cy1);
          const d2 = Math.hypot(nx - cx2, ny - cy2);
          intensityPrimary = Math.exp(-d1 * 4.2) * 0.95;
          intensitySecondary = Math.exp(-d2 * 4.6) * 0.9;
          // 细小星尘闪烁
          const starHash = ((x * 73856093) ^ (y * 19349663)) & 1023;
          if (starHash < 4) {
            const twinkle = 0.5 + 0.5 * Math.sin(phase + starHash);
            intensitySecondary = Math.max(intensitySecondary, twinkle * 0.9);
          }
        } else if (preset.id === 'matrix') {
          const col = Math.floor(nx * 28);
          const speed = 1 + (col % 3);
          const dropY = ((ny * 1.2 - (f / frameCount) * speed + (col * 0.37)) % 1 + 1) % 1;
          const isStripe = Math.abs(nx * 28 - col - 0.5) < 0.25;
          if (isStripe && dropY < 0.45) {
            const tail = 1 - dropY / 0.45;
            intensityPrimary = tail * 0.85;
            if (dropY < 0.06) intensitySecondary = 0.95;
          }
        } else {
          // sunset
          const sunDist = Math.hypot((nx - 0.5) * 1.5, ny - 0.42);
          if (sunDist < 0.26) {
            const stripe = Math.sin(ny * 45 + phase) > -0.3 || ny < 0.35 ? 1 : 0.2;
            intensityPrimary = stripe * (1 - sunDist * 1.5);
          }
          if (ny > 0.52) {
            const ripple = Math.sin(nx * 18 + phase) * 0.5 + 0.5;
            const centerBeam = Math.exp(-Math.abs(nx - 0.5) * 7.5);
            intensitySecondary = centerBeam * ripple * 0.9;
          } else {
            intensitySecondary = Math.exp(-Math.abs(ny - 0.52) * 5.5) * 0.65;
          }
        }

        const dither = BAYER_2X2[y & 1][x & 1];
        const r = Math.max(0, Math.min(255, Math.round(bgRgb[0] + primaryRgb[0] * intensityPrimary + secondaryRgb[0] * intensitySecondary) + dither));
        const g = Math.max(0, Math.min(255, Math.round(bgRgb[1] + primaryRgb[1] * intensityPrimary + secondaryRgb[1] * intensitySecondary) + dither));
        const b = Math.max(0, Math.min(255, Math.round(bgRgb[2] + primaryRgb[2] * intensityPrimary + secondaryRgb[2] * intensitySecondary) + dither));

        indices[y * width + x] = paletteLut[((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4)];
      }
    }

    frames.push({ indices, palette });
  }

  return encodeGif89a({ width, height, frames, delayCs, loopCount: 0 });
}
