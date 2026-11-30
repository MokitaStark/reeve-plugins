import path from 'node:path';

const MAX_PNG_DIMENSION = 65535;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function rgbaToHex(color, opacity = 1) {
  if (!color || typeof color !== 'object') return null;
  const r = Math.round(Math.min(Math.max(Number(color.r ?? 0), 0), 1) * 255);
  const g = Math.round(Math.min(Math.max(Number(color.g ?? 0), 0), 1) * 255);
  const b = Math.round(Math.min(Math.max(Number(color.b ?? 0), 0), 1) * 255);
  const a = Math.min(Math.max(Number(color.a ?? 1) * Number(opacity ?? 1), 0), 1);
  const hex = `#${[r, g, b].map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
  if (a < 0.999) {
    return `${hex} (${Math.round(a * 100)}%)`;
  }
  return hex;
}

export function rgbaToCssColor(color, opacity = 1) {
  if (!color || typeof color !== 'object') return null;
  const r = Math.round(Math.min(Math.max(Number(color.r ?? 0), 0), 1) * 255);
  const g = Math.round(Math.min(Math.max(Number(color.g ?? 0), 0), 1) * 255);
  const b = Math.round(Math.min(Math.max(Number(color.b ?? 0), 0), 1) * 255);
  const a = Math.min(Math.max(Number(color.a ?? 1) * Number(opacity ?? 1), 0), 1);
  if (a >= 0.999) {
    return `#${[r, g, b].map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
  }
  return `rgba(${r}, ${g}, ${b}, ${Number(a.toFixed(3))})`;
}

export function formatCssNumber(num) {
  const n = Number(num);
  if (!Number.isFinite(n)) return '0';
  return String(Math.round(n * 100) / 100);
}

export function slugifyTokenName(raw, fallback = 'token') {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[\/_\s.]+/g, '-')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return cleaned || fallback;
}

/** 仅当名称包含有效英文字母语义时才返回 slug，避免纯中文图层名（如 "按钮 1"）退化为 "1" 或空缀导致命名碰撞。 */
export function extractSemanticSlug(raw) {
  const slug = slugifyTokenName(raw, '');
  if (!slug || !/[a-z]/.test(slug)) return '';
  return slug;
}

export function assertPngBytes(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) {
    throw new Error('下载内容不是有效的 PNG 图片（文件长度不足）');
  }
  if (!buf.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new Error('下载内容不是有效的 PNG 图片（魔数校验失败）');
  }
  const ihdrLen = buf.readUInt32BE(8);
  if (ihdrLen !== 13 || buf.subarray(12, 16).toString('ascii') !== 'IHDR') {
    throw new Error('下载内容不是有效的 PNG 图片（缺少合法 IHDR 头部块）');
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (!width || !height || width > MAX_PNG_DIMENSION || height > MAX_PNG_DIMENSION) {
    throw new Error('下载内容不是有效的 PNG 图片（宽高无效）');
  }
  return { width, height };
}

export function sanitizeBaselineFilename(raw, fallbackName) {
  const input = String(raw || '').trim();
  if (input && (input.includes('/') || input.includes('\\') || input.includes('\0'))) {
    throw new Error('基线图片文件名禁止包含路径分隔符或空字节');
  }
  const base = input || path.basename(String(fallbackName || 'baseline.png'));
  let safe = base
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/\s+/g, '-')
    .trim();
  safe = safe.replace(/^\.+/, '');
  if (!safe || safe === '.' || safe === '..' || safe.toLowerCase() === '.png') {
    throw new Error('基线图片文件名无效');
  }
  if (!safe.toLowerCase().endsWith('.png')) {
    safe = `${safe}.png`;
  }
  if (safe.length > 200) {
    safe = `${safe.slice(0, 196)}.png`;
  }
  if (safe.includes('..')) {
    throw new Error('基线图片文件名禁止包含连续点号');
  }
  return safe;
}

export function resolveVariableValue(variable, modeId, variablesMap, collectionsMap, visited = new Set(), depth = 0) {
  if (!variable || depth > 8) return null;
  const varId = variable.id || variable.name;
  if (varId && visited.has(varId)) return null;
  if (varId) visited.add(varId);
  const col = collectionsMap?.[variable.variableCollectionId];
  const valuesByMode = variable.valuesByMode || {};
  const targetMode =
    modeId && valuesByMode[modeId] !== undefined
      ? modeId
      : col?.defaultModeId && valuesByMode[col.defaultModeId] !== undefined
        ? col.defaultModeId
        : Object.keys(valuesByMode)[0];
  if (!targetMode) return null;
  const rawVal = valuesByMode[targetMode];
  if (rawVal && typeof rawVal === 'object' && rawVal.type === 'VARIABLE_ALIAS' && rawVal.id) {
    const aliased = variablesMap?.[rawVal.id];
    if (!aliased) return null;
    return resolveVariableValue(aliased, targetMode, variablesMap, collectionsMap, visited, depth + 1);
  }
  return rawVal;
}

export function extractTokensFromVariablesMeta(meta) {
  const out = { colors: [], typography: [], spacing: [], radii: [], shadows: [] };
  const variablesMap = meta?.variables && typeof meta.variables === 'object' ? meta.variables : {};
  const collectionsMap =
    meta?.variableCollections && typeof meta.variableCollections === 'object' ? meta.variableCollections : {};

  for (const variable of Object.values(variablesMap)) {
    if (!variable || variable.remote === true) continue;
    const col = collectionsMap[variable.variableCollectionId];
    const resolved = resolveVariableValue(variable, col?.defaultModeId, variablesMap, collectionsMap);
    if (resolved === null || resolved === undefined) continue;

    const group = col?.name ? String(col.name).trim() : undefined;
    const description = variable.description ? String(variable.description).trim() : undefined;
    const scopes = Array.isArray(variable.scopes) ? variable.scopes : [];
    const name = slugifyTokenName(variable.name, slugifyTokenName(variable.id, 'var'));

    if (variable.resolvedType === 'COLOR' && typeof resolved === 'object' && 'r' in resolved) {
      const cssColor = rgbaToCssColor(resolved);
      if (cssColor) {
        out.colors.push({
          name,
          value: cssColor,
          type: 'color',
          ...(description ? { description } : {}),
          ...(group ? { group } : {}),
        });
      }
      continue;
    }

    if (variable.resolvedType === 'FLOAT' && typeof resolved === 'number' && Number.isFinite(resolved)) {
      const n = formatCssNumber(resolved);
      if (scopes.includes('CORNER_RADIUS') || /radius|corner|round/i.test(variable.name || '')) {
        out.radii.push({
          name,
          value: `${n}px`,
          type: 'radius',
          ...(description ? { description } : {}),
          ...(group ? { group } : {}),
        });
      } else if (
        scopes.some((s) => ['FONT_SIZE', 'LINE_HEIGHT', 'LETTER_SPACING', 'FONT_WEIGHT'].includes(s)) ||
        /font|text|leading|tracking/i.test(variable.name || '')
      ) {
        const isWeight = scopes.includes('FONT_WEIGHT') || /weight/i.test(variable.name || '');
        out.typography.push({
          name,
          value: isWeight ? n : `${n}px`,
          type: 'typography',
          ...(description ? { description } : {}),
          ...(group ? { group } : {}),
        });
      } else {
        out.spacing.push({
          name,
          value: `${n}px`,
          type: 'dimension',
          ...(description ? { description } : {}),
          ...(group ? { group } : {}),
        });
      }
      continue;
    }

    if (variable.resolvedType === 'STRING' && typeof resolved === 'string' && resolved.trim()) {
      if (scopes.includes('FONT_FAMILY') || /font/i.test(variable.name || '')) {
        out.typography.push({
          name,
          value: resolved.trim(),
          type: 'typography',
          ...(description ? { description } : {}),
          ...(group ? { group } : {}),
        });
      }
    }
  }
  return out;
}

export function collectNodeDesignTokens(roots, styleMap = {}) {
  const out = { colors: [], typography: [], spacing: [], radii: [], shadows: [] };
  const seenColorKeys = new Set();
  const seenAnonColorVals = new Set();
  const seenTypoKeys = new Set();
  const seenAnonTypoVals = new Set();
  const seenSpacingNames = new Set();
  const seenRadiiNames = new Set();
  const seenShadowKeys = new Set();
  let shadowCounter = 0;
  let visited = 0;

  function addNamedOrAnon(arr, seenNames, seenAnonVals, entry, hasStyleName) {
    const key = entry.name.trim().toLowerCase();
    if (seenNames.has(key)) return;
    if (!hasStyleName && seenAnonVals.has(entry.value)) return;
    seenNames.add(key);
    if (!hasStyleName) seenAnonVals.add(entry.value);
    arr.push(entry);
  }

  function visit(node) {
    if (!node || typeof node !== 'object' || node.visible === false) return;
    if (visited >= 2000) return;
    visited += 1;

    const fillStyle = node.styles?.fill ? styleMap[node.styles.fill] : null;
    const strokeStyle = node.styles?.stroke ? styleMap[node.styles.stroke] : null;
    const textStyle = node.styles?.text ? styleMap[node.styles.text] : null;
    const effectStyle = node.styles?.effect ? styleMap[node.styles.effect] : null;

    if (Array.isArray(node.fills)) {
      for (const paint of node.fills) {
        if (!paint || paint.visible === false || paint.type !== 'SOLID' || !paint.color) continue;
        const css = rgbaToCssColor(paint.color, paint.opacity ?? 1);
        if (!css) continue;
        const hasStyle = Boolean(fillStyle?.name);
        const fallback = `color-${css.replace(/[^a-z0-9]/gi, '').toLowerCase()}`;
        const name = slugifyTokenName(fillStyle?.name || extractSemanticSlug(node.name), fallback);
        addNamedOrAnon(
          out.colors,
          seenColorKeys,
          seenAnonColorVals,
          {
            name,
            value: css,
            type: 'color',
            ...(fillStyle?.description ? { description: fillStyle.description } : {}),
            group: hasStyle ? 'figma-styles' : 'figma-nodes',
          },
          hasStyle,
        );
      }
    }

    if (Array.isArray(node.strokes)) {
      for (const paint of node.strokes) {
        if (!paint || paint.visible === false || paint.type !== 'SOLID' || !paint.color) continue;
        const css = rgbaToCssColor(paint.color, paint.opacity ?? 1);
        if (!css) continue;
        const hasStyle = Boolean(strokeStyle?.name);
        const fallback = `border-${css.replace(/[^a-z0-9]/gi, '').toLowerCase()}`;
        const nodeSlug = extractSemanticSlug(node.name);
        const name = slugifyTokenName(strokeStyle?.name || (nodeSlug ? `${nodeSlug}-border` : ''), fallback);
        addNamedOrAnon(
          out.colors,
          seenColorKeys,
          seenAnonColorVals,
          {
            name,
            value: css,
            type: 'color',
            ...(strokeStyle?.description ? { description: strokeStyle.description } : {}),
            group: hasStyle ? 'figma-styles' : 'figma-nodes',
          },
          hasStyle,
        );
      }
    }

    if (node.backgroundColor && typeof node.backgroundColor === 'object') {
      const bg = rgbaToCssColor(node.backgroundColor);
      if (bg) {
        const fallback = `bg-${bg.replace(/[^a-z0-9]/gi, '').toLowerCase()}`;
        const nodeSlug = extractSemanticSlug(node.name);
        const name = slugifyTokenName(nodeSlug ? `${nodeSlug}-bg` : '', fallback);
        addNamedOrAnon(
          out.colors,
          seenColorKeys,
          seenAnonColorVals,
          {
            name,
            value: bg,
            type: 'color',
            group: 'figma-nodes',
          },
          false,
        );
      }
    }

    if (node.style && (node.style.fontFamily || node.style.fontSize)) {
      const fSize = node.style.fontSize ? formatCssNumber(node.style.fontSize) : '14';
      const fWeight = node.style.fontWeight ? formatCssNumber(node.style.fontWeight) : '400';
      const fFamily = String(node.style.fontFamily || 'sans-serif').trim();
      const val = `${fSize}px / ${fWeight} ${fFamily}`;
      const hasStyle = Boolean(textStyle?.name);
      const fallback = `text-${fSize}px-${fWeight}`;
      const name = slugifyTokenName(textStyle?.name || extractSemanticSlug(node.name), fallback);
      addNamedOrAnon(
        out.typography,
        seenTypoKeys,
        seenAnonTypoVals,
        {
          name,
          value: val,
          type: 'typography',
          ...(textStyle?.description ? { description: textStyle.description } : {}),
          group: hasStyle ? 'figma-styles' : 'figma-nodes',
        },
        hasStyle,
      );
    }

    if (node.layoutMode && node.layoutMode !== 'NONE') {
      const candidates = [node.itemSpacing, node.paddingTop, node.paddingRight, node.paddingBottom, node.paddingLeft];
      for (const rawNum of candidates) {
        if (typeof rawNum === 'number' && Number.isFinite(rawNum) && rawNum > 0) {
          const n = formatCssNumber(rawNum);
          const name = `space-${n}`;
          if (!seenSpacingNames.has(name)) {
            seenSpacingNames.add(name);
            out.spacing.push({
              name,
              value: `${n}px`,
              type: 'dimension',
              group: 'figma-layout',
            });
          }
        }
      }
    }

    let radiusVal = null;
    if (typeof node.cornerRadius === 'number' && Number.isFinite(node.cornerRadius) && node.cornerRadius > 0) {
      radiusVal = node.cornerRadius;
    } else if (
      Array.isArray(node.rectangleCornerRadii) &&
      node.rectangleCornerRadii.length === 4 &&
      node.rectangleCornerRadii.every((v) => typeof v === 'number' && v === node.rectangleCornerRadii[0]) &&
      node.rectangleCornerRadii[0] > 0
    ) {
      radiusVal = node.rectangleCornerRadii[0];
    }
    if (radiusVal !== null) {
      const n = formatCssNumber(radiusVal);
      const name = `radius-${n}`;
      if (!seenRadiiNames.has(name)) {
        seenRadiiNames.add(name);
        out.radii.push({
          name,
          value: `${n}px`,
          type: 'radius',
          group: 'figma-nodes',
        });
      }
    }

    if (Array.isArray(node.effects)) {
      for (const eff of node.effects) {
        if (!eff || eff.visible === false) continue;
        if (eff.type !== 'DROP_SHADOW' && eff.type !== 'INNER_SHADOW') continue;
        const inset = eff.type === 'INNER_SHADOW' ? 'inset ' : '';
        const x = formatCssNumber(eff.offset?.x ?? 0);
        const y = formatCssNumber(eff.offset?.y ?? 0);
        const blur = formatCssNumber(eff.radius ?? 0);
        const spread = formatCssNumber(eff.spread ?? 0);
        const col = rgbaToCssColor(eff.color || { r: 0, g: 0, b: 0, a: 0.25 }) || 'rgba(0, 0, 0, 0.25)';
        const val = `${inset}${x}px ${y}px ${blur}px ${spread}px ${col}`;
        shadowCounter += 1;
        const nodeSlug = extractSemanticSlug(node.name);
        const name = slugifyTokenName(effectStyle?.name || (nodeSlug ? `${nodeSlug}-shadow` : ''), `shadow-${shadowCounter}`);
        const key = name.toLowerCase();
        if (!seenShadowKeys.has(key)) {
          seenShadowKeys.add(key);
          out.shadows.push({
            name,
            value: val,
            type: 'shadow',
            ...(effectStyle?.description ? { description: effectStyle.description } : {}),
            group: effectStyle?.name ? 'figma-styles' : 'figma-nodes',
          });
        }
      }
    }

    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        visit(child);
      }
    }
  }

  for (const root of roots) {
    visit(root);
  }
  return out;
}

export function mergeTokenArrays(primaryArr, secondaryArr) {
  const result = [];
  const indexMap = new Map();
  const appendList = (list, overwriteExisting) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!item || typeof item !== 'object' || !String(item.name || '').trim()) continue;
      const key = String(item.name).trim().toLowerCase();
      if (indexMap.has(key)) {
        if (overwriteExisting) {
          const idx = indexMap.get(key);
          const prev = result[idx];
          const desc = String(item.description || prev.description || '').trim();
          const grp = String(item.group || prev.group || '').trim();
          result[idx] = {
            name: String(item.name).trim(),
            value: String(item.value ?? ''),
            type: String(item.type || prev.type || ''),
            ...(desc ? { description: desc } : {}),
            ...(grp ? { group: grp } : {}),
          };
        }
      } else {
        indexMap.set(key, result.length);
        result.push({
          name: String(item.name).trim(),
          value: String(item.value ?? ''),
          type: String(item.type || ''),
          ...(item.description ? { description: String(item.description) } : {}),
          ...(item.group ? { group: String(item.group) } : {}),
        });
      }
    }
  };
  appendList(primaryArr, false);
  appendList(secondaryArr, true);
  return result;
}

