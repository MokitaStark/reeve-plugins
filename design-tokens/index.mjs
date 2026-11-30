import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const DEFAULT_EXTENSIONS = new Set([
  '.css',
  '.scss',
  '.sass',
  '.less',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.vue',
  '.svelte',
  '.html',
]);

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.reeve',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.output',
  'coverage',
  'vendor',
  'target',
  '.venv',
]);

const MAX_SCAN_FILE_BYTES = 512 * 1024;

const SWIFT_KEYWORDS = new Set([
  'associatedtype',
  'class',
  'deinit',
  'enum',
  'extension',
  'fileprivate',
  'func',
  'import',
  'init',
  'inout',
  'internal',
  'let',
  'open',
  'operator',
  'private',
  'precedencegroup',
  'protocol',
  'public',
  'rethrows',
  'static',
  'struct',
  'subscript',
  'typealias',
  'var',
  'break',
  'case',
  'catch',
  'continue',
  'default',
  'defer',
  'do',
  'else',
  'fallthrough',
  'for',
  'guard',
  'if',
  'in',
  'repeat',
  'return',
  'switch',
  'throw',
  'where',
  'while',
  'as',
  'any',
  'false',
  'is',
  'nil',
  'self',
  'super',
  'throws',
  'true',
  'try',
]);

let pluginContext = null;

function projectRootFrom(ctx) {
  return ctx?.project?.rootPath || pluginContext?.project?.rootPath || '';
}

function pathExistsOrSymlink(targetPath) {
  try {
    lstatSync(targetPath);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
}

function assertNotOutsideOrDanglingSymlinkSync(targetPath, realRoot, errorMsg) {
  let st = null;
  try {
    st = lstatSync(targetPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    let realTarget;
    try {
      realTarget = realpathSync(targetPath);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        throw new Error(errorMsg);
      }
      throw err;
    }
    const relTarget = path.relative(realRoot, realTarget);
    if (relTarget.startsWith('..') || path.isAbsolute(relTarget)) {
      throw new Error(errorMsg);
    }
  }
}

async function assertSafeWriteTarget(targetPath, realRoot, errorMsg) {
  let st = null;
  try {
    st = lstatSync(targetPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    let realExisting;
    try {
      realExisting = await realpath(targetPath);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        throw new Error(errorMsg);
      }
      throw err;
    }
    const relExisting = path.relative(realRoot, realExisting);
    if (relExisting.startsWith('..') || path.isAbsolute(relExisting)) {
      throw new Error(errorMsg);
    }
  }
}

function resolveInsideWorkspace(rootPath, subPath = '.') {
  if (!rootPath || !String(rootPath).trim()) {
    throw new Error('缺少项目工作区路径 context.project.rootPath');
  }
  const rawRoot = String(rootPath);
  const rawSub = String(subPath || '.');
  if (rawRoot.includes('\0') || rawSub.includes('\0')) {
    throw new Error('路径禁止包含空字节');
  }
  const base = path.resolve(rawRoot);
  const resolved = path.resolve(base, rawSub);
  const rel = path.relative(base, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('不允许访问项目工作区之外的路径');
  }
  const realRoot = existsSync(base) ? realpathSync(base) : base;
  let probe = resolved;
  while (probe && probe !== path.dirname(probe) && !pathExistsOrSymlink(probe)) {
    probe = path.dirname(probe);
  }
  if (pathExistsOrSymlink(probe)) {
    assertNotOutsideOrDanglingSymlinkSync(
      probe,
      realRoot,
      '不允许通过符号链接访问项目工作区之外的路径',
    );
    const realProbe = realpathSync(probe);
    const relReal = path.relative(realRoot, realProbe);
    if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
      throw new Error('不允许通过符号链接访问项目工作区之外的路径');
    }
  }
  assertNotOutsideOrDanglingSymlinkSync(
    resolved,
    realRoot,
    '不允许通过符号链接访问项目工作区之外的路径',
  );
  return resolved;
}

async function ensureDirInsideWorkspace(rootPath, dirPath) {
  const base = path.resolve(String(rootPath));
  const realRoot = existsSync(base) ? await realpath(base) : base;
  await mkdir(dirPath, { recursive: true });
  const realDir = await realpath(dirPath);
  const relDir = path.relative(realRoot, realDir);
  if (relDir.startsWith('..') || path.isAbsolute(relDir)) {
    throw new Error('目标目录符号链接越界，拒绝写入');
  }
  return { realRoot, realDir };
}

function parseAlphaComponent(raw) {
  if (raw === undefined || raw === null || raw === '') return 1;
  const s = String(raw).trim();
  const isPct = s.endsWith('%');
  const num = parseFloat(isPct ? s.slice(0, -1) : s);
  if (!Number.isFinite(num)) return null;
  const val = isPct ? num / 100 : num;
  if (val < 0 || val > 1) return Math.min(Math.max(val, 0), 1);
  return val;
}

function hslToRgb(h, sPct, lPct) {
  const hue = ((h % 360) + 360) % 360;
  const s = Math.min(Math.max(sPct, 0), 100) / 100;
  const l = Math.min(Math.max(lPct, 0), 100) / 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = l - c / 2;
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (hue < 60) {
    [r1, g1, b1] = [c, x, 0];
  } else if (hue < 120) {
    [r1, g1, b1] = [x, c, 0];
  } else if (hue < 180) {
    [r1, g1, b1] = [0, c, x];
  } else if (hue < 240) {
    [r1, g1, b1] = [0, x, c];
  } else if (hue < 300) {
    [r1, g1, b1] = [x, 0, c];
  } else {
    [r1, g1, b1] = [c, 0, x];
  }
  return {
    r: Math.round((r1 + m) * 255),
    g: Math.round((g1 + m) * 255),
    b: Math.round((b1 + m) * 255),
  };
}

export function parseCssColor(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;

  const hexMatch = s.match(/^#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/);
  if (hexMatch) {
    const h = hexMatch[1];
    if (h.length === 3 || h.length === 4) {
      const r = parseInt(h[0] + h[0], 16);
      const g = parseInt(h[1] + h[1], 16);
      const b = parseInt(h[2] + h[2], 16);
      const a = h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1;
      return { r, g, b, a };
    }
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
    return { r, g, b, a };
  }

  // 支持逗号语法 rgba(59, 130, 246, 0.5) 与 CSS Color Level 4 空格语法 rgb(59 130 246 / 50%)
  const rgbComma = s.match(
    /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*((?:\d+(?:\.\d+)?|\.\d+)%?))?\s*\)$/i,
  );
  const rgbSpace = !rgbComma
    ? s.match(
        /^rgba?\(\s*(\d{1,3})\s+(\d{1,3})\s+(\d{1,3})(?:\s*\/\s*((?:\d+(?:\.\d+)?|\.\d+)%?))?\s*\)$/i,
      )
    : null;
  const rgbMatch = rgbComma || rgbSpace;
  if (rgbMatch) {
    const r = Number(rgbMatch[1]);
    const g = Number(rgbMatch[2]);
    const b = Number(rgbMatch[3]);
    if (r > 255 || g > 255 || b > 255) return null;
    const a = parseAlphaComponent(rgbMatch[4]);
    if (a === null) return null;
    return { r, g, b, a };
  }

  // 支持逗号与空格语法 hsl(217, 91%, 60%) / hsl(217 91% 60% / 50%)
  const hslComma = s.match(
    /^hsla?\(\s*(-?\d+(?:\.\d+)?)(?:deg)?\s*,\s*(\d+(?:\.\d+)?)%\s*,\s*(\d+(?:\.\d+)?)%(?:\s*,\s*((?:\d+(?:\.\d+)?|\.\d+)%?))?\s*\)$/i,
  );
  const hslSpace = !hslComma
    ? s.match(
        /^hsla?\(\s*(-?\d+(?:\.\d+)?)(?:deg)?\s+(\d+(?:\.\d+)?)%\s+(\d+(?:\.\d+)?)%(?:\s*\/\s*((?:\d+(?:\.\d+)?|\.\d+)%?))?\s*\)$/i,
      )
    : null;
  const hslMatch = hslComma || hslSpace;
  if (hslMatch) {
    const h = parseFloat(hslMatch[1]);
    const sat = parseFloat(hslMatch[2]);
    const lig = parseFloat(hslMatch[3]);
    if (!Number.isFinite(h) || !Number.isFinite(sat) || !Number.isFinite(lig) || sat > 100 || lig > 100) {
      return null;
    }
    const a = parseAlphaComponent(hslMatch[4]);
    if (a === null) return null;
    const { r, g, b } = hslToRgb(h, sat, lig);
    return { r, g, b, a };
  }

  return null;
}

function perceptualColorDistance(c1, c2) {
  const dr = c1.r - c2.r;
  const dg = c1.g - c2.g;
  const db = c1.b - c2.b;
  const rgbDist = Math.sqrt(0.299 * dr * dr + 0.587 * dg * dg + 0.114 * db * db);
  const da = Math.abs((c1.a ?? 1) - (c2.a ?? 1)) * 255;
  return Math.round((rgbDist + da * 0.5) * 100) / 100;
}

function parsePxValue(raw) {
  const s = String(raw || '').trim();
  const m = s.match(/([0-9]+(?:\.[0-9]+)?)\s*(px|rem)\b/i);
  if (!m) return null;
  const n = parseFloat(m[1]);
  if (!Number.isFinite(n)) return null;
  return m[2].toLowerCase() === 'rem' ? n * 16 : n;
}

function stripCommentsPreserveLines(source) {
  const text = String(source || '');
  let out = '';
  let i = 0;
  let quote = '';
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];

    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < text.length) {
        out += text[i + 1];
        i += 2;
        if (text[i - 1] === '\r' && text[i] === '\n') {
          out += '\n';
          i += 1;
        }
        continue;
      }
      if (ch === quote || (ch === '\n' && (quote === '\'' || quote === '"'))) {
        quote = '';
      }
      i += 1;
      continue;
    }

    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '<' && text.startsWith('<!--', i)) {
      out += '    ';
      i += 4;
      while (i < text.length) {
        if (text.startsWith('-->', i)) {
          out += '   ';
          i += 3;
          break;
        }
        out += text[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < text.length) {
        if (text[i] === '*' && text[i + 1] === '/') {
          out += '  ';
          i += 2;
          break;
        }
        out += text[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      const prev = i > 0 ? text[i - 1] : '';
      if (prev !== ':') {
        while (i < text.length && text[i] !== '\n') {
          i += 1;
        }
        continue;
      }
    }

    out += ch;
    i += 1;
  }
  return out;
}

/**
 * 屏蔽单行中的全部 CSS 自定义变量声明片段（如 :root { --brand: #123456; --gap: 16px; }），
 * 保留同一行上的其他非自定义属性规则（如 .btn { color: #222; }）以及 var(--brand) 引用。
 */
function maskCssCustomProperties(line) {
  const s = String(line || '');
  if (!s.includes('--')) return s;
  const chars = s.split('');
  const declRe = /(^|[;{])\s*--[A-Za-z0-9_-]+\s*:/g;
  let match;
  while ((match = declRe.exec(s)) !== null) {
    const prefixLen = match[1] ? match[1].length : 0;
    const declStart = match.index + prefixLen;
    let i = match.index + match[0].length;
    let inQuote = '';
    let parenDepth = 0;
    while (i < s.length) {
      const ch = s[i];
      if (inQuote) {
        if (ch === '\\' && i + 1 < s.length) {
          i += 2;
          continue;
        }
        if (ch === inQuote) {
          inQuote = '';
        }
        i += 1;
        continue;
      }
      if (ch === '\'' || ch === '"') {
        inQuote = ch;
        i += 1;
        continue;
      }
      if (ch === '(') {
        parenDepth += 1;
        i += 1;
        continue;
      }
      if (ch === ')' && parenDepth > 0) {
        parenDepth -= 1;
        i += 1;
        continue;
      }
      if (parenDepth === 0 && (ch === ';' || ch === '}')) {
        break;
      }
      i += 1;
    }
    for (let k = declStart; k < i; k += 1) {
      chars[k] = ' ';
    }
    declRe.lastIndex = i;
  }
  return chars.join('');
}

function normalizeExtensions(rawExts) {
  if (!Array.isArray(rawExts) || rawExts.length === 0) {
    return DEFAULT_EXTENSIONS;
  }
  const set = new Set();
  for (const ext of rawExts) {
    const s = String(ext || '').trim().toLowerCase();
    if (!s) continue;
    set.add(s.startsWith('.') ? s : `.${s}`);
  }
  return set.size > 0 ? set : DEFAULT_EXTENSIONS;
}

async function collectSourceFiles(startDir, allowedExts, maxFiles) {
  const results = [];

  async function walk(dir) {
    if (results.length >= maxFiles) return;
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        await walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const lowerName = entry.name.toLowerCase();
      if (lowerName.includes('.min.') || lowerName.endsWith('.d.ts')) continue;
      const ext = path.extname(lowerName);
      if (!allowedExts.has(ext)) continue;
      const st = await stat(full);
      if (st.size > MAX_SCAN_FILE_BYTES) continue;
      results.push(full);
    }
  }

  await walk(startDir);
  return results;
}

function findNearestColorToken(literal, colorTokens) {
  const parsed = parseCssColor(literal);
  if (!parsed || colorTokens.length === 0) return null;
  let best = null;
  let bestDist = Infinity;
  for (const tok of colorTokens) {
    if (!tok.rgba) continue;
    const dist = perceptualColorDistance(parsed, tok.rgba);
    if (dist < bestDist) {
      bestDist = dist;
      best = tok;
    }
  }
  if (!best) return null;
  return {
    suggestedToken: best.name,
    suggestedValue: best.value,
    distance: bestDist,
    exactMatch: bestDist === 0,
  };
}

function findNearestPxToken(pxValue, pxTokens) {
  if (pxValue === null || pxTokens.length === 0) return null;
  let best = null;
  let bestDist = Infinity;
  for (const tok of pxTokens) {
    if (tok.px === null) continue;
    const dist = Math.round(Math.abs(pxValue - tok.px) * 100) / 100;
    if (dist < bestDist) {
      bestDist = dist;
      best = tok;
    }
  }
  if (!best) return null;
  return {
    suggestedToken: best.name,
    suggestedValue: best.value,
    distance: bestDist,
    exactMatch: bestDist === 0,
  };
}

function stripLeadingDashes(name) {
  return String(name || '').replace(/^-+/, '');
}

function toKebabCase(name, fallback = 'token') {
  const cleaned = stripLeadingDashes(name)
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/[\/_\s.]+/g, '-')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return cleaned || fallback;
}

function stripCategoryPrefix(slug, prefixes) {
  for (const p of prefixes) {
    if (slug.startsWith(`${p}-`) && slug.length > p.length + 1) {
      return slug.slice(p.length + 1);
    }
  }
  return slug;
}

function sanitizeCssValue(raw) {
  const cleaned = String(raw ?? '')
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .replace(/[;{}]/g, '')
    .trim();
  return cleaned;
}

function buildUniqueVarName(rawName, prefix, categoryPrefix, stripPrefixes, usedNames, fallback, options = {}) {
  let slug = toKebabCase(rawName, fallback);
  if (stripPrefixes.length > 0) {
    slug = stripCategoryPrefix(slug, stripPrefixes);
  }
  const parts = [];
  if (options.namespaceFirst) {
    // Tailwind CSS v4 @theme 必须以命名空间（color/spacing/radius/shadow/text/font）开头才能生成语义工具类
    if (categoryPrefix) parts.push(categoryPrefix);
    if (prefix) parts.push(prefix);
    if (slug !== categoryPrefix) {
      parts.push(slug);
    }
  } else {
    if (prefix) parts.push(prefix);
    if (categoryPrefix && !slug.startsWith(`${categoryPrefix}-`) && slug !== categoryPrefix) {
      parts.push(categoryPrefix);
    }
    parts.push(slug);
  }
  const base = `--${parts.join('-')}`;
  if (!usedNames.has(base)) {
    usedNames.add(base);
    return base;
  }
  let idx = 2;
  while (usedNames.has(`${base}-${idx}`)) {
    idx += 1;
  }
  const unique = `${base}-${idx}`;
  usedNames.add(unique);
  return unique;
}

function toSwiftCamelCase(rawName, usedNames, fallback = 'token') {
  const parts = stripLeadingDashes(rawName)
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean);
  let ident =
    parts.length === 0
      ? fallback
      : parts
          .map((part, index) => {
            const lower = part.toLowerCase();
            if (index === 0) return lower;
            return lower.charAt(0).toUpperCase() + lower.slice(1);
          })
          .join('');
  if (/^[0-9]/.test(ident) || SWIFT_KEYWORDS.has(ident)) {
    ident = `token${ident.charAt(0).toUpperCase()}${ident.slice(1)}`;
  }
  if (!usedNames.has(ident)) {
    usedNames.add(ident);
    return ident;
  }
  let idx = 2;
  while (usedNames.has(`${ident}${idx}`)) {
    idx += 1;
  }
  const unique = `${ident}${idx}`;
  usedNames.add(unique);
  return unique;
}

function generateCssTokens(doc, prefix) {
  const used = new Set();
  const lines = ['/* Generated by Reeve Design Tokens Plugin */', ':root {'];

  const emitSection = (title, items, categoryPrefix, stripPrefixes, fallbackPrefix) => {
    if (!Array.isArray(items) || items.length === 0) return;
    const sectionLines = [];
    items.forEach((item, index) => {
      if (!item || !String(item.name || '').trim()) return;
      const safeVal = sanitizeCssValue(item.value);
      if (!safeVal) return;
      const varName = buildUniqueVarName(
        item.name,
        prefix,
        categoryPrefix,
        stripPrefixes,
        used,
        `${fallbackPrefix}-${index + 1}`,
      );
      sectionLines.push(`  ${varName}: ${safeVal};`);
    });
    if (sectionLines.length > 0) {
      lines.push(`  /* ${title} */`, ...sectionLines);
    }
  };

  emitSection('Colors', doc.colors, '', [], 'color');
  emitSection('Typography', doc.typography, '', [], 'typography');
  emitSection('Spacing', doc.spacing, 'space', ['space', 'spacing'], 'space');
  emitSection('Radii', doc.radii, 'radius', ['radius', 'radii'], 'radius');
  emitSection('Shadows', doc.shadows, 'shadow', ['shadow', 'shadows'], 'shadow');

  lines.push('}');
  return `${lines.join('\n')}\n`;
}

function generateTailwindThemeTokens(doc, prefix) {
  const used = new Set();
  const lines = ['/* Generated by Reeve Design Tokens Plugin (Tailwind CSS v4) */', '@theme {'];

  const emitTwSection = (title, items, ns, stripPrefixes, transformValue) => {
    if (!Array.isArray(items) || items.length === 0) return;
    const sectionLines = [];
    items.forEach((item, index) => {
      if (!item || !String(item.name || '').trim()) return;
      const rawVal = sanitizeCssValue(item.value);
      if (!rawVal) return;
      const { namespace, value } = transformValue ? transformValue(rawVal, item) : { namespace: ns, value: rawVal };
      const safeVal = sanitizeCssValue(value);
      if (!safeVal) return;
      const varName = buildUniqueVarName(
        item.name,
        prefix,
        namespace,
        stripPrefixes,
        used,
        `${namespace}-${index + 1}`,
        { namespaceFirst: true },
      );
      sectionLines.push(`  ${varName}: ${safeVal};`);
    });
    if (sectionLines.length > 0) {
      lines.push(`  /* ${title} */`, ...sectionLines);
    }
  };

  emitTwSection('Colors', doc.colors, 'color', ['color', 'colors'], null);
  emitTwSection('Spacing', doc.spacing, 'spacing', ['spacing', 'space'], null);
  emitTwSection('Radii', doc.radii, 'radius', ['radius', 'radii'], null);
  emitTwSection('Shadows', doc.shadows, 'shadow', ['shadow', 'shadows'], null);
  emitTwSection('Typography', doc.typography, 'text', ['text', 'font', 'typography'], (rawVal, item) => {
    const px = parsePxValue(rawVal);
    if (px !== null) {
      const m = rawVal.match(/([0-9]+(?:\.[0-9]+)?\s*(?:px|rem))/i);
      return { namespace: 'text', value: m ? m[1].replace(/\s+/g, '') : `${px}px` };
    }
    if (!/\d/.test(rawVal) && /font|family/i.test(item.name || '')) {
      return { namespace: 'font', value: rawVal };
    }
    return { namespace: 'text', value: rawVal };
  });

  lines.push('}');
  return `${lines.join('\n')}\n`;
}

function generateSwiftUITokens(doc, prefix) {
  const lines = ['// Generated by Reeve Design Tokens Plugin', 'import SwiftUI', ''];
  const usedColorNames = new Set();

  lines.push('public extension Color {');
  const colors = Array.isArray(doc.colors) ? doc.colors : [];
  colors.forEach((item, index) => {
    if (!item || !String(item.name || '').trim()) return;
    const rawName = prefix ? `${prefix}-${item.name}` : item.name;
    const rgba = parseCssColor(item.value);
    if (!rgba) {
      const safeRawName = String(rawName).replace(/[\r\n]+/g, ' ').trim();
      const safeVal = String(item.value ?? '').replace(/[\r\n]+/g, ' ').trim();
      lines.push(`  // 跳过非静态 RGB 色值：${safeRawName} = ${safeVal}`);
      return;
    }
    const ident = toSwiftCamelCase(rawName, usedColorNames, `color${index + 1}`);
    const r = (rgba.r / 255).toFixed(4);
    const g = (rgba.g / 255).toFixed(4);
    const b = (rgba.b / 255).toFixed(4);
    const a = rgba.a.toFixed(4);
    lines.push(`  static let ${ident} = Color(.sRGB, red: ${r}, green: ${g}, blue: ${b}, opacity: ${a})`);
  });
  lines.push('}');

  const spacingItems = (Array.isArray(doc.spacing) ? doc.spacing : [])
    .map((item) => ({ item, px: parsePxValue(item?.value) }))
    .filter((entry) => entry.item && entry.px !== null);
  const radiiItems = (Array.isArray(doc.radii) ? doc.radii : [])
    .map((item) => ({ item, px: parsePxValue(item?.value) }))
    .filter((entry) => entry.item && entry.px !== null);

  if (spacingItems.length > 0 || radiiItems.length > 0) {
    lines.push('', 'public enum DesignTokens {');
    if (spacingItems.length > 0) {
      const usedSpacing = new Set();
      lines.push('  public enum Spacing {');
      spacingItems.forEach(({ item, px }, index) => {
        const rawName = prefix ? `${prefix}-${item.name}` : item.name;
        const ident = toSwiftCamelCase(rawName, usedSpacing, `space${index + 1}`);
        lines.push(`    public static let ${ident}: CGFloat = ${Number(px.toFixed(2))}`);
      });
      lines.push('  }');
    }
    if (radiiItems.length > 0) {
      const usedRadii = new Set();
      lines.push('  public enum Radius {');
      radiiItems.forEach(({ item, px }, index) => {
        const rawName = prefix ? `${prefix}-${item.name}` : item.name;
        const ident = toSwiftCamelCase(rawName, usedRadii, `radius${index + 1}`);
        lines.push(`    public static let ${ident}: CGFloat = ${Number(px.toFixed(2))}`);
      });
      lines.push('  }');
    }
    lines.push('}');
  }

  return `${lines.join('\n')}\n`;
}

async function readTokensDocumentSafe(rootPath) {
  if (!rootPath) return { exists: false, doc: null, error: '缺少项目路径' };
  let resolved;
  try {
    resolved = resolveInsideWorkspace(rootPath, '.reeve/design-tokens.json');
  } catch (err) {
    return { exists: false, doc: null, error: err.message };
  }
  if (!existsSync(resolved)) {
    return { exists: false, doc: null, error: null };
  }
  try {
    const raw = await readFile(resolved, 'utf8');
    const doc = JSON.parse(raw);
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      return { exists: true, doc: null, error: 'design-tokens.json 结构无效' };
    }
    return { exists: true, doc, error: null };
  } catch (err) {
    return { exists: true, doc: null, error: `解析失败：${err.message}` };
  }
}

function buildPanelResult(tokenInfo, state = {}) {
  const doc = tokenInfo?.doc;
  const counts = {
    colors: Array.isArray(doc?.colors) ? doc.colors.length : 0,
    typography: Array.isArray(doc?.typography) ? doc.typography.length : 0,
    spacing: Array.isArray(doc?.spacing) ? doc.spacing.length : 0,
    radii: Array.isArray(doc?.radii) ? doc.radii.length : 0,
    shadows: Array.isArray(doc?.shadows) ? doc.shadows.length : 0,
  };
  const totalTokens = counts.colors + counts.typography + counts.spacing + counts.radii + counts.shadows;
  const lastScan = state?.lastScan && typeof state.lastScan === 'object' ? state.lastScan : null;

  const badgeText = doc ? `${totalTokens} Tokens` : '待配置';
  const badgeTone = doc ? 'accent' : tokenInfo?.error ? 'danger' : 'warning';

  const scanChildren = [];
  if (!lastScan) {
    scanChildren.push({
      type: 'empty',
      title: '尚未运行源码 Token 漂移扫描',
      subtitle: '点击下方「立即扫描 Token 漂移」检测硬编码色值、字号、间距与圆角。',
    });
  } else {
    scanChildren.push({
      type: 'list_item',
      title: `共扫描 ${lastScan.scannedFiles} 个文件，发现 ${lastScan.totalDrifts} 处漂移`,
      subtitle: `Color: ${lastScan.summaryByCategory?.color ?? 0} · Typo: ${lastScan.summaryByCategory?.typography ?? 0} · Spacing: ${lastScan.summaryByCategory?.spacing ?? 0} · Radius: ${lastScan.summaryByCategory?.radius ?? 0}`,
      meta: lastScan.scannedAt || '',
      tone: lastScan.totalDrifts === 0 ? 'success' : 'warning',
    });
  }

  return {
    badgeText,
    state,
    view: {
      type: 'column',
      gap: 10,
      children: [
        {
          type: 'row',
          gap: 8,
          align: 'center',
          children: [
            { type: 'text', text: '.reeve/design-tokens.json', size: 'xs', tone: 'muted', grow: 1 },
            { type: 'badge', text: badgeText, tone: badgeTone },
          ],
        },
        {
          type: 'row',
          gap: 8,
          wrap: true,
          children: [
            {
              type: 'stat',
              label: 'Colors / Typo',
              value: `${counts.colors} / ${counts.typography}`,
              meta: doc?.name || (tokenInfo?.error ? 'JSON 异常' : '尚未建立'),
              tone: doc ? 'accent' : tokenInfo?.error ? 'danger' : 'warning',
            },
            {
              type: 'stat',
              grow: 1,
              label: 'Space / Radii / Shadow',
              value: `${counts.spacing} / ${counts.radii} / ${counts.shadows}`,
              meta: doc?.schemaVersion ? `v${doc.schemaVersion}` : '等待导入',
              tone: 'neutral',
            },
          ],
        },
        ...(tokenInfo?.error
          ? [
              {
                type: 'text',
                text: `Token 文件读取异常：${tokenInfo.error}`,
                size: 'xs',
                tone: 'danger',
              },
            ]
          : []),
        {
          type: 'button',
          label: '立即扫描 Token 漂移',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'scan' },
        },
        {
          type: 'card',
          title: '最近漂移扫描快照',
          subtitle: lastScan?.scannedAt ? `扫描时间：${lastScan.scannedAt}` : '检查工作区源码中的硬编码样式字面量',
          gap: 6,
          children: scanChildren,
        },
        {
          type: 'card',
          title: '多端令牌代码同步',
          subtitle: '一键填入对话输入框执行 sync_tokens_to_code',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '同步生成 CSS Variables (:root)',
              variant: 'default',
              action: {
                type: 'insert_text',
                text: '请调用 design-tokens 插件的 sync_tokens_to_code（format: "css"）将 .reeve/design-tokens.json 生成标准 CSS Variables。',
              },
            },
            {
              type: 'button',
              label: '同步生成 Tailwind v4 @theme',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 design-tokens 插件的 sync_tokens_to_code（format: "tailwind"）生成 Tailwind CSS v4 @theme 变量文件。',
              },
            },
            {
              type: 'button',
              label: '同步生成 SwiftUI Color Extensions',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 design-tokens 插件的 sync_tokens_to_code（format: "swiftui"）生成 SwiftUI Color 与 DesignTokens 常量。',
              },
            },
          ],
        },
      ],
    },
  };
}

export async function activate(context) {
  pluginContext = context || null;
}

export async function deactivate() {
  pluginContext = null;
}

export const tools = {
  async scan_token_drift(args = {}, ctx = {}) {
    const rootPath = projectRootFrom(ctx);
    const subDirArg = String(args.subDir || '.').trim() || '.';
    const scanRoot = resolveInsideWorkspace(rootPath, subDirArg);
    if (!existsSync(scanRoot)) {
      throw new Error(`扫描路径不存在：${subDirArg}`);
    }
    const scanStat = await stat(scanRoot);
    if (!scanStat.isDirectory() && !scanStat.isFile()) {
      throw new Error(`扫描路径不是有效文件或目录：${subDirArg}`);
    }

    const customTokensPath = String(args.tokensPath || '').trim();
    const tokensRelPath = customTokensPath || '.reeve/design-tokens.json';
    const resolvedTokensPath = resolveInsideWorkspace(rootPath, tokensRelPath);

    let hasTokensFile = false;
    let tokensDoc = { colors: [], typography: [], spacing: [], radii: [], shadows: [] };
    if (existsSync(resolvedTokensPath)) {
      if (lstatSync(resolvedTokensPath).isDirectory()) {
        throw new Error(`Token 路径指向目录而非文件：${tokensRelPath}`);
      }
      const raw = await readFile(resolvedTokensPath, 'utf8');
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new Error(`Token 文件不是合法 JSON：${tokensRelPath}`);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`Token 文件结构无效：${tokensRelPath}`);
      }
      tokensDoc = parsed;
      hasTokensFile = true;
    } else if (customTokensPath) {
      throw new Error(`指定的 Token 文件不存在：${customTokensPath}`);
    }

    const colorTokens = (Array.isArray(tokensDoc.colors) ? tokensDoc.colors : []).map((t) => ({
      name: String(t?.name || ''),
      value: String(t?.value || ''),
      rgba: parseCssColor(t?.value),
    }));
    const typographyTokens = (Array.isArray(tokensDoc.typography) ? tokensDoc.typography : []).map((t) => ({
      name: String(t?.name || ''),
      value: String(t?.value || ''),
      px: parsePxValue(t?.value),
    }));
    const spacingTokens = (Array.isArray(tokensDoc.spacing) ? tokensDoc.spacing : []).map((t) => ({
      name: String(t?.name || ''),
      value: String(t?.value || ''),
      px: parsePxValue(t?.value),
    }));
    const radiiTokens = (Array.isArray(tokensDoc.radii) ? tokensDoc.radii : []).map((t) => ({
      name: String(t?.name || ''),
      value: String(t?.value || ''),
      px: parsePxValue(t?.value),
    }));

    const allowedExts = normalizeExtensions(args.extensions);
    const maxFiles = Math.min(Math.max(Math.floor(Number(args.maxFiles) || 300), 1), 2000);
    const maxFindings = Math.min(Math.max(Math.floor(Number(args.maxFindings) || 100), 1), 500);

    let files = [];
    if (scanStat.isFile()) {
      const lowerBase = path.basename(scanRoot).toLowerCase();
      const ext = path.extname(lowerBase);
      if (allowedExts.has(ext) && !lowerBase.includes('.min.') && !lowerBase.endsWith('.d.ts') && scanStat.size <= MAX_SCAN_FILE_BYTES) {
        files = [scanRoot];
      }
    } else {
      files = await collectSourceFiles(scanRoot, allowedExts, maxFiles);
    }
    const realRoot = await realpath(path.resolve(rootPath));

    const findings = [];
    const summaryByCategory = { color: 0, typography: 0, spacing: 0, radius: 0 };
    let totalDrifts = 0;
    let truncated = false;

    const recordFinding = (entry) => {
      totalDrifts += 1;
      summaryByCategory[entry.category] = (summaryByCategory[entry.category] || 0) + 1;
      if (findings.length < maxFindings) {
        findings.push(entry);
      } else {
        truncated = true;
      }
    };

    for (const filePath of files) {
      const realFile = await realpath(filePath);
      const relRaw = path.relative(realRoot, realFile);
      if (relRaw.startsWith('..') || path.isAbsolute(relRaw)) continue;
      const content = await readFile(realFile, 'utf8');
      const stripped = stripCommentsPreserveLines(content);
      const lines = stripped.split(/\r?\n/);
      const relFile = relRaw.split(path.sep).join('/');

      for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
        const rawLine = lines[lineIdx];
        if (!rawLine.trim()) continue;
        // 屏蔽单行中的所有 CSS 自定义变量声明，保留同一行中其他非自定义属性规则与 var(...) 引用
        const line = maskCssCustomProperties(rawLine);
        if (!line.trim()) continue;
        const lineNo = lineIdx + 1;

        const colorMatchedSpans = [];
        const addSpan = (start, end) => colorMatchedSpans.push([start, end]);
        const overlapsSpan = (start, end) =>
          colorMatchedSpans.some(([s, e]) => !(end <= s || start >= e));

        // 1a. Tailwind 任意色值，如 bg-[#2563EB]、text-[rgb(59_130_246)]、outline-[hsl(...)]
        const twColorRe =
          /\b(?:bg|text|border|ring|fill|stroke|outline|decoration|accent|caret|from|via|to)-\[(#[^\]]+|(?:rgba?|hsla?)\([^)]+\))\]/gi;
        for (const m of line.matchAll(twColorRe)) {
          const literal = m[1].trim().replace(/_/g, ' ');
          const start = m.index ?? 0;
          addSpan(start, start + m[0].length);
          const matchInfo = findNearestColorToken(literal, colorTokens);
          recordFinding({
            file: relFile,
            line: lineNo,
            category: 'color',
            literal: m[0],
            value: literal,
            ...(matchInfo || { suggestedToken: null, suggestedValue: null, distance: null, exactMatch: false }),
            suggestion: matchInfo
              ? `建议替换为语义颜色 Token：${matchInfo.suggestedToken}（${matchInfo.suggestedValue}）`
              : '建议抽取为项目 Design Token 颜色变量',
          });
        }

        // 1b. 通用 Hex / RGB（含空格语法） / HSL 色值（跳过 URL 锚点、href/to/id 引用与 CSS ID 选择器）
        const colorRe =
          /(?<![A-Za-z0-9_/-])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})\b|\brgba?\(\s*\d{1,3}(?:\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:\d+(?:\.\d+)?|\.\d+)%?)?|\s+\d{1,3}\s+\d{1,3}(?:\s*\/\s*(?:\d+(?:\.\d+)?|\.\d+)%?)?)\s*\)|\bhsla?\(\s*-?\d+(?:\.\d+)?(?:deg)?(?:\s*,\s*\d+(?:\.\d+)?%\s*,\s*\d+(?:\.\d+)?%(?:\s*,\s*(?:\d+(?:\.\d+)?|\.\d+)%?)?|\s+\d+(?:\.\d+)?%\s+\d+(?:\.\d+)?%(?:\s*\/\s*(?:\d+(?:\.\d+)?|\.\d+)%?)?)\s*\)/gi;
        for (const m of line.matchAll(colorRe)) {
          const start = m.index ?? 0;
          const end = start + m[0].length;
          if (overlapsSpan(start, end)) continue;
          const literal = m[0];
          if (literal.startsWith('#')) {
            const before = line.slice(0, start);
            const after = line.slice(end);
            // 排除 HTML/JSX 链接锚点属性（如 href="#add"、to="#feed"、id="#bed"）
            if (/\b(?:href|to|id|for|aria-labelledby|aria-describedby)\s*=\s*["']\s*$/i.test(before)) {
              continue;
            }
            // 排除 CSS ID 选择器（如 #fff {、#fab:hover {、#cafe .item {、, #bed {）
            const inCssRuleHeader =
              /^\s*(?:[^:;{}]*,\s*)?$/.test(before) &&
              /^(?:\s*[.#:\[>+~,\w-][^;{}]*)?\{/.test(after);
            if (inCssRuleHeader) {
              continue;
            }
          }
          const matchInfo = findNearestColorToken(literal, colorTokens);
          recordFinding({
            file: relFile,
            line: lineNo,
            category: 'color',
            literal,
            value: literal,
            ...(matchInfo || { suggestedToken: null, suggestedValue: null, distance: null, exactMatch: false }),
            suggestion: matchInfo
              ? `建议替换为语义颜色 Token：${matchInfo.suggestedToken}（${matchInfo.suggestedValue}）`
              : '建议抽取为项目 Design Token 颜色变量',
          });
        }

        // 2. 字号/行高 (typography)
        const typoCssRe = /(?<![A-Za-z0-9_-])(font-size|line-height)\s*:\s*([0-9]+(?:\.[0-9]+)?\s*(?:px|rem))\b/gi;
        for (const m of line.matchAll(typoCssRe)) {
          const rawVal = m[2].replace(/\s+/g, '');
          const px = parsePxValue(rawVal);
          if (px === null || px <= 1) continue;
          const matchInfo = findNearestPxToken(px, typographyTokens);
          recordFinding({
            file: relFile,
            line: lineNo,
            category: 'typography',
            literal: m[0],
            value: rawVal,
            ...(matchInfo || { suggestedToken: null, suggestedValue: null, distance: null, exactMatch: false }),
            suggestion: matchInfo
              ? `建议替换为排版 Token：${matchInfo.suggestedToken}（${matchInfo.suggestedValue}）`
              : '建议收口至标准字阶 Token',
          });
        }
        const twTypoRe = /\btext-\[([0-9]+(?:\.[0-9]+)?(?:px|rem))\]/g;
        for (const m of line.matchAll(twTypoRe)) {
          const rawVal = m[1];
          const px = parsePxValue(rawVal);
          if (px === null || px <= 1) continue;
          const matchInfo = findNearestPxToken(px, typographyTokens);
          recordFinding({
            file: relFile,
            line: lineNo,
            category: 'typography',
            literal: m[0],
            value: rawVal,
            ...(matchInfo || { suggestedToken: null, suggestedValue: null, distance: null, exactMatch: false }),
            suggestion: matchInfo
              ? `建议替换为排版 Token：${matchInfo.suggestedToken}（${matchInfo.suggestedValue}）`
              : '建议收口至标准字阶 Token',
          });
        }

        // 3. 圆角 (radius)
        const radiusCssRe =
          /(?<![A-Za-z0-9_-])(border(?:-(?:top-left|top-right|bottom-left|bottom-right|start-start|start-end|end-start|end-end))?-radius)\s*:\s*([^;}\n]+)/gi;
        for (const m of line.matchAll(radiusCssRe)) {
          const expr = m[2];
          for (const unitM of expr.matchAll(/([0-9]+(?:\.[0-9]+)?\s*(?:px|rem))\b/gi)) {
            const rawVal = unitM[1].replace(/\s+/g, '');
            const px = parsePxValue(rawVal);
            if (px === null || px <= 1) continue;
            const matchInfo = findNearestPxToken(px, radiiTokens);
            recordFinding({
              file: relFile,
              line: lineNo,
              category: 'radius',
              literal: m[0].trim(),
              value: rawVal,
              ...(matchInfo || { suggestedToken: null, suggestedValue: null, distance: null, exactMatch: false }),
              suggestion: matchInfo
                ? `建议替换为圆角 Token：${matchInfo.suggestedToken}（${matchInfo.suggestedValue}）`
                : '建议收口至标准圆角 Token',
            });
          }
        }
        const twRadiusRe = /\brounded(?:-(?:[trbl]{1,2}|[se]{1,2}))?-\[([0-9]+(?:\.[0-9]+)?(?:px|rem))\]/g;
        for (const m of line.matchAll(twRadiusRe)) {
          const rawVal = m[1];
          const px = parsePxValue(rawVal);
          if (px === null || px <= 1) continue;
          const matchInfo = findNearestPxToken(px, radiiTokens);
          recordFinding({
            file: relFile,
            line: lineNo,
            category: 'radius',
            literal: m[0],
            value: rawVal,
            ...(matchInfo || { suggestedToken: null, suggestedValue: null, distance: null, exactMatch: false }),
            suggestion: matchInfo
              ? `建议替换为圆角 Token：${matchInfo.suggestedToken}（${matchInfo.suggestedValue}）`
              : '建议收口至标准圆角 Token',
          });
        }

        // 4. 间距 (spacing)
        const spacingCssRe =
          /(?<![A-Za-z0-9_-])((?:margin|padding)(?:-(?:top|right|bottom|left|inline(?:-start|-end)?|block(?:-start|-end)?))?|(?:row-|column-)?gap)\s*:\s*([^;}\n]+)/gi;
        for (const m of line.matchAll(spacingCssRe)) {
          const expr = m[2];
          for (const unitM of expr.matchAll(/([0-9]+(?:\.[0-9]+)?\s*(?:px|rem))\b/gi)) {
            const rawVal = unitM[1].replace(/\s+/g, '');
            const px = parsePxValue(rawVal);
            if (px === null || px <= 1) continue;
            const matchInfo = findNearestPxToken(px, spacingTokens);
            recordFinding({
              file: relFile,
              line: lineNo,
              category: 'spacing',
              literal: m[0].trim(),
              value: rawVal,
              ...(matchInfo || { suggestedToken: null, suggestedValue: null, distance: null, exactMatch: false }),
              suggestion: matchInfo
                ? `建议替换为间距 Token：${matchInfo.suggestedToken}（${matchInfo.suggestedValue}）`
                : '建议收口至标准间距 Token',
            });
          }
        }
        const twSpacingRe = /\b(?:(?:p|m)[xytrblse]?|gap(?:-[xy])?)-\[([0-9]+(?:\.[0-9]+)?(?:px|rem))\]/g;
        for (const m of line.matchAll(twSpacingRe)) {
          const rawVal = m[1];
          const px = parsePxValue(rawVal);
          if (px === null || px <= 1) continue;
          const matchInfo = findNearestPxToken(px, spacingTokens);
          recordFinding({
            file: relFile,
            line: lineNo,
            category: 'spacing',
            literal: m[0],
            value: rawVal,
            ...(matchInfo || { suggestedToken: null, suggestedValue: null, distance: null, exactMatch: false }),
            suggestion: matchInfo
              ? `建议替换为间距 Token：${matchInfo.suggestedToken}（${matchInfo.suggestedValue}）`
              : '建议收口至标准间距 Token',
          });
        }
      }
    }

    return {
      ok: true,
      subDir: subDirArg,
      tokensPath: tokensRelPath,
      hasTokensFile,
      ...(hasTokensFile ? {} : { notice: '未找到 .reeve/design-tokens.json，仅统计硬编码字面量，请先导出或创建 Token 文件以获得语义替换建议。' }),
      scannedFiles: files.length,
      totalDrifts,
      truncated,
      summaryByCategory,
      findings,
    };
  },

  async sync_tokens_to_code(args = {}, ctx = {}) {
    const rootPath = projectRootFrom(ctx);
    const format = String(args.format || '').trim().toLowerCase();
    if (!['css', 'tailwind', 'swiftui'].includes(format)) {
      throw new Error('format 仅支持 css、tailwind 或 swiftui');
    }

    const tokensRelPath = String(args.tokensPath ?? '.reeve/design-tokens.json').trim() || '.reeve/design-tokens.json';
    const resolvedTokensPath = resolveInsideWorkspace(rootPath, tokensRelPath);
    if (!existsSync(resolvedTokensPath)) {
      throw new Error(`未找到 Design Tokens 文件：${tokensRelPath}`);
    }
    if (lstatSync(resolvedTokensPath).isDirectory()) {
      throw new Error(`Design Tokens 路径指向目录而非文件：${tokensRelPath}`);
    }
    const rawJson = await readFile(resolvedTokensPath, 'utf8');
    let doc;
    try {
      doc = JSON.parse(rawJson);
    } catch {
      throw new Error(`Design Tokens 文件不是合法 JSON：${tokensRelPath}`);
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      throw new Error(`Design Tokens 文件结构无效：${tokensRelPath}`);
    }

    const prefix = args.prefix ? toKebabCase(args.prefix, '') : '';
    let code = '';
    if (format === 'css') {
      code = generateCssTokens(doc, prefix);
    } else if (format === 'tailwind') {
      code = generateTailwindThemeTokens(doc, prefix);
    } else {
      code = generateSwiftUITokens(doc, prefix);
    }

    const defaultOutMap = {
      css: '.reeve/tokens/design-tokens.css',
      tailwind: '.reeve/tokens/design-tokens.theme.css',
      swiftui: '.reeve/tokens/DesignTokens.swift',
    };
    const outRelArg = String(args.outputPath ?? defaultOutMap[format]).trim() || defaultOutMap[format];
    const resolvedOutPath = resolveInsideWorkspace(rootPath, outRelArg);
    if (existsSync(resolvedOutPath) && lstatSync(resolvedOutPath).isDirectory()) {
      throw new Error(`目标输出路径指向已存在目录，拒绝写入：${outRelArg}`);
    }
    const dryRun = Boolean(args.dryRun);

    let normalizedOutRel = outRelArg.replace(/\\/g, '/');
    if (!dryRun) {
      const { realRoot, realDir } = await ensureDirInsideWorkspace(rootPath, path.dirname(resolvedOutPath));
      const safeOutPath = path.join(realDir, path.basename(resolvedOutPath));
      await assertSafeWriteTarget(safeOutPath, realRoot, '目标输出文件符号链接越界，拒绝写入');
      await writeFile(safeOutPath, code, 'utf8');
      normalizedOutRel = path.relative(realRoot, safeOutPath).split(path.sep).join('/');
    }

    return {
      ok: true,
      format,
      tokensPath: tokensRelPath,
      outputPath: normalizedOutRel,
      dryRun,
      written: !dryRun,
      bytes: Buffer.byteLength(code, 'utf8'),
      counts: {
        colors: Array.isArray(doc.colors) ? doc.colors.length : 0,
        typography: Array.isArray(doc.typography) ? doc.typography.length : 0,
        spacing: Array.isArray(doc.spacing) ? doc.spacing.length : 0,
        radii: Array.isArray(doc.radii) ? doc.radii.length : 0,
        shadows: Array.isArray(doc.shadows) ? doc.shadows.length : 0,
      },
      code,
    };
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      const tokenInfo = await readTokensDocumentSafe(projectRootFrom(ctx));
      return buildPanelResult(tokenInfo, state);
    },

    async action(handler, _payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      const rootPath = projectRootFrom(ctx);
      if (handler !== 'scan') {
        const tokenInfo = await readTokensDocumentSafe(rootPath);
        return buildPanelResult(tokenInfo, prevState);
      }

      const scannedAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
      try {
        const report = await tools.scan_token_drift({}, ctx);
        const nextState = {
          ...prevState,
          lastScan: {
            scannedAt,
            scannedFiles: report.scannedFiles,
            totalDrifts: report.totalDrifts,
            summaryByCategory: report.summaryByCategory,
          },
        };
        const tokenInfo = await readTokensDocumentSafe(rootPath);
        const rendered = buildPanelResult(tokenInfo, nextState);
        return {
          ...rendered,
          toast: `已扫描 ${report.scannedFiles} 个文件，发现 ${report.totalDrifts} 处 Token 漂移`,
        };
      } catch (err) {
        const tokenInfo = await readTokensDocumentSafe(rootPath);
        const rendered = buildPanelResult(tokenInfo, prevState);
        return {
          ...rendered,
          toast: `Token 扫描失败：${err?.message || err}`,
        };
      }
    },
  },
};
