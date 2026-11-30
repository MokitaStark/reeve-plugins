import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';

const DEFAULT_BASE_URL = 'https://api.figma.com/v1';
const FIGMA_PATH_PREFIXES = new Set(['file', 'design', 'proto', 'board', 'slides']);
const FIGMA_FILE_KEY_RE = /^[A-Za-z0-9_-]{6,80}$/;
const ALLOWED_IMAGE_FORMATS = new Set(['png', 'svg', 'jpg', 'pdf']);
const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_DOWNLOAD_BYTES = 20 * 1024 * 1024;
const MAX_PNG_DIMENSION = 65535;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let pluginContext = null;

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost');
}

function isBlockedMetadataOrLinkLocalHost(hostname) {
  const h = String(hostname || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .split('%')[0];
  if (!h) return true;
  if (
    h === '169.254.169.254' ||
    h === '100.100.100.200' ||
    h === 'metadata.google.internal' ||
    h === 'metadata.goog' ||
    h === '0.0.0.0' ||
    h === '::'
  ) {
    return true;
  }
  if (h.startsWith('169.254.') || h.startsWith('0.')) {
    return true;
  }
  if (/^fe[89ab][0-9a-f]:/i.test(h) || h.startsWith('::ffff:')) {
    return true;
  }
  return false;
}

function isPrivateOrReservedNetworkHost(hostname) {
  const h = String(hostname || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .split('%')[0];
  if (isBlockedMetadataOrLinkLocalHost(h) || isLoopbackHost(h)) {
    return true;
  }
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
  }
  if (h.startsWith('fc') || h.startsWith('fd')) {
    return true;
  }
  if (h.startsWith('::ffff:')) {
    const mapped = h.slice(7);
    if (mapped.includes('.')) {
      return isPrivateOrReservedNetworkHost(mapped);
    }
    if (/^(?:7f|0a|c0a8|ac1[0-9a-f]|a9fe|64[4-7][0-9a-f]|0000)/i.test(mapped.replace(/:/g, ''))) {
      return true;
    }
  }
  return false;
}

function assertSafeHttpUrl(rawUrl, label = 'URL', options = {}) {
  const allowLoopback = options.allowLoopback !== false;
  const blockPrivateNetwork = Boolean(options.blockPrivateNetwork);
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error(`${label} 格式无效`);
  }
  if (u.username || u.password) {
    throw new Error(`${label} 禁止包含 URL 凭据`);
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isBlockedMetadataOrLinkLocalHost(host)) {
    throw new Error(`${label} 禁止指向云厂商元数据地址或链路本地地址`);
  }
  if (blockPrivateNetwork && !allowLoopback && isPrivateOrReservedNetworkHost(host)) {
    throw new Error(`${label} 禁止指向内网或本机保留地址`);
  }
  if (u.protocol === 'https:') {
    return u.toString();
  }
  if (u.protocol === 'http:' && allowLoopback && isLoopbackHost(host)) {
    return u.toString();
  }
  throw new Error(`${label} 仅支持 HTTPS（仅本机回环地址允许 HTTP）`);
}

function assertSafeHttpBaseUrl(rawUrl, label = 'FIGMA_API_BASE_URL') {
  return assertSafeHttpUrl(rawUrl, label, { allowLoopback: true }).replace(/\/+$/, '');
}

function buildSafeHttpUrl(baseUrl, apiPath, label = 'FIGMA_API_BASE_URL') {
  const safeBase = assertSafeHttpBaseUrl(baseUrl, label);
  const raw = String(apiPath || '');
  if (!raw.startsWith('/') || /[\x00-\x1f\x7f\\]/.test(raw) || raw.startsWith('//')) {
    throw new Error('API 路径非法');
  }
  const pathOnly = raw.split('?')[0].split('#')[0];
  let decoded;
  try {
    decoded = decodeURIComponent(pathOnly);
  } catch {
    throw new Error('API 路径包含无效编码');
  }
  const hasTraversal = (p) => p.split('/').some((seg) => seg === '..' || seg === '.');
  if (hasTraversal(pathOnly) || hasTraversal(decoded)) {
    throw new Error('API 路径禁止包含目录穿越段');
  }
  const baseObj = new URL(safeBase);
  const url = new URL(`${safeBase}${raw}`);
  if (url.origin !== baseObj.origin) {
    throw new Error('API 路径企图跨越目标域源');
  }
  return url;
}

async function readBoundedText(res, maxBytes = MAX_HTTP_RESPONSE_BYTES) {
  if (!res?.body || typeof res.body.getReader !== 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`响应体超过 ${maxBytes} 字节安全上限`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : Buffer.from(value);
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`响应体超过 ${maxBytes} 字节安全上限`);
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

async function readBoundedBytes(res, maxBytes = MAX_IMAGE_DOWNLOAD_BYTES) {
  if (!res?.body || typeof res.body.getReader !== 'function') {
    const ab = await res.arrayBuffer();
    const buf = Buffer.from(ab);
    if (buf.byteLength > maxBytes) {
      throw new Error(`下载内容超过 ${maxBytes} 字节安全上限`);
    }
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : Buffer.from(value);
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`下载内容超过 ${maxBytes} 字节安全上限`);
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function readBoundedJsonWithMeta(res, maxBytes = MAX_HTTP_RESPONSE_BYTES) {
  const text = await readBoundedText(res, maxBytes);
  if (!text || !text.trim()) {
    return { parsed: null, hadText: false, parseError: false };
  }
  try {
    return { parsed: JSON.parse(text), hadText: true, parseError: false };
  } catch {
    return { parsed: null, hadText: true, parseError: true };
  }
}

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

function resolveFigmaToken() {
  return String(
    process.env.FIGMA_TOKEN ||
      process.env.FIGMA_ACCESS_TOKEN ||
      process.env.FIGMA_PERSONAL_ACCESS_TOKEN ||
      '',
  ).trim();
}

/** 脱敏 Figma 错误信息中的潜在凭据片段，严禁泄露环境变量明文。 */
function sanitizeFigmaMessage(raw) {
  let msg = String(raw || '');
  const secrets = [
    process.env.FIGMA_TOKEN,
    process.env.FIGMA_ACCESS_TOKEN,
    process.env.FIGMA_PERSONAL_ACCESS_TOKEN,
  ]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/\bX-Figma-Token\s*[:=]\s*[^\s"',;)]+/gi, 'X-Figma-Token: ***')
    .replace(/\bfigd_[A-Za-z0-9_-]+/g, 'figd_***')
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***')
    .replace(/([?&](?:X-Amz-Signature|X-Amz-Security-Token|X-Amz-Credential|Signature|token|access_token)=)[^&\s"'<>)]+/gi, '$1***');
}

function inspectFigmaEnvStatus() {
  const hasFigmaToken = Boolean(String(process.env.FIGMA_TOKEN || '').trim());
  const hasAccessToken = Boolean(String(process.env.FIGMA_ACCESS_TOKEN || '').trim());
  const hasPAT = Boolean(String(process.env.FIGMA_PERSONAL_ACCESS_TOKEN || '').trim());
  const ready = hasFigmaToken || hasAccessToken || hasPAT;
  const sourceLabel = hasFigmaToken
    ? 'FIGMA_TOKEN'
    : hasAccessToken
      ? 'FIGMA_ACCESS_TOKEN'
      : hasPAT
        ? 'FIGMA_PERSONAL_ACCESS_TOKEN'
        : '未配置';
  const hasCustomBase = Boolean(String(process.env.FIGMA_API_BASE_URL || '').trim());
  return { ready, sourceLabel, hasCustomBase };
}

function normalizeNodeId(raw) {
  return String(raw || '')
    .trim()
    .replace(/-/g, ':');
}

function dedupeNodeIds(list) {
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const id = normalizeNodeId(raw);
    if (!id || /[\x00-\x1f\x7f]/.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * 解析 Figma 设计稿链接或文件 Key。
 * 支持 figma.com/(file|design|proto|board|slides)/<key>[/branch/<branchKey>]?node-id=12-34。
 */
export function parseFigmaUrl(raw) {
  const input = String(raw || '').trim();
  if (!input) {
    throw new Error('Figma 文件 Key 或链接不能为空');
  }

  if (/^https?:\/\//i.test(input)) {
    let parsed;
    try {
      parsed = new URL(input);
    } catch {
      throw new Error('Figma 链接格式无效');
    }
    if (parsed.username || parsed.password) {
      throw new Error('Figma 链接禁止包含 URL 凭据');
    }
    const host = parsed.hostname.toLowerCase();
    if (host !== 'figma.com' && !host.endsWith('.figma.com')) {
      throw new Error('仅支持官方 Figma 设计稿链接（figma.com）');
    }
    const segs = parsed.pathname.split('/').filter(Boolean);
    if (segs.length < 2 || !FIGMA_PATH_PREFIXES.has(segs[0].toLowerCase())) {
      throw new Error('无法从该 Figma 链接中解析 fileKey');
    }
    const fileType = segs[0].toLowerCase();
    // Figma 分支链接格式为 /design/<fileKey>/branch/<branchKey>/<title>，REST API 需使用 branchKey
    const rawKeySeg =
      segs.length >= 4 && segs[2].toLowerCase() === 'branch' && segs[3]
        ? segs[3]
        : segs[1];
    let fileKey;
    try {
      fileKey = decodeURIComponent(rawKeySeg).trim();
    } catch {
      throw new Error('Figma 链接中的 fileKey 包含无效编码');
    }
    if (!FIGMA_FILE_KEY_RE.test(fileKey)) {
      throw new Error('无法从该 Figma 链接中解析合法的 fileKey');
    }
    const rawNodeId = parsed.searchParams.get('node-id') || parsed.searchParams.get('node_id') || '';
    let decodedNodeId = rawNodeId;
    if (rawNodeId && /%[0-9A-Fa-f]{2}/.test(rawNodeId)) {
      try {
        decodedNodeId = decodeURIComponent(rawNodeId);
      } catch {
        decodedNodeId = rawNodeId;
      }
    }
    const nodeId = decodedNodeId ? normalizeNodeId(decodedNodeId) : null;
    return {
      fileKey,
      fileType,
      nodeId,
    };
  }

  if (!FIGMA_FILE_KEY_RE.test(input)) {
    throw new Error('Figma fileKey 格式无效');
  }
  return {
    fileKey: input,
    fileType: 'design',
    nodeId: null,
  };
}

function rgbaToHex(color, opacity = 1) {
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

function rgbaToCssColor(color, opacity = 1) {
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

function collectPaintColors(paints) {
  if (!Array.isArray(paints)) return [];
  const out = [];
  for (const paint of paints) {
    if (!paint || paint.visible === false) continue;
    if (paint.type === 'SOLID' && paint.color) {
      const hex = rgbaToHex(paint.color, paint.opacity ?? 1);
      if (hex) out.push(hex);
    } else if (paint.type && Array.isArray(paint.gradientStops)) {
      const stops = paint.gradientStops
        .slice(0, 3)
        .map((s) => rgbaToHex(s.color))
        .filter(Boolean);
      if (stops.length > 0) {
        out.push(`${paint.type}(${stops.join(' -> ')})`);
      }
    }
  }
  return out;
}

/**
 * 递归提取 Figma 节点布局、配色、排版字体、圆角与间距等 Design Tokens。
 */
export function extractDesignSummary(node, options = {}, depth = 0) {
  if (!node || typeof node !== 'object') return null;
  const maxDepth = Math.min(Math.max(Number(options.maxDepth) || 3, 1), 6);
  if (depth > maxDepth) return null;
  const counter = options._counter || { visited: 0 };
  if (counter.visited >= 1000) return null;
  counter.visited += 1;
  const tokenSets = options._tokenSets || {
    colors: new Set(),
    fonts: new Set(),
    radii: new Set(),
    spacings: new Set(),
  };

  const fills = collectPaintColors(node.fills);
  const strokes = collectPaintColors(node.strokes);
  for (const c of [...fills, ...strokes]) {
    tokenSets.colors.add(c);
  }
  if (node.backgroundColor) {
    const bgHex = rgbaToHex(node.backgroundColor);
    if (bgHex) tokenSets.colors.add(bgHex);
  }

  let typography = null;
  if (node.style && (node.style.fontFamily || node.style.fontSize)) {
    typography = {
      fontFamily: node.style.fontFamily || null,
      fontSize: node.style.fontSize || null,
      fontWeight: node.style.fontWeight || null,
      lineHeightPx: node.style.lineHeightPx ? Math.round(node.style.lineHeightPx * 10) / 10 : null,
      letterSpacing: node.style.letterSpacing || null,
    };
    const fontLabel = `${typography.fontFamily || 'sans'} ${typography.fontSize || '?'}px/${typography.fontWeight || 400}`;
    tokenSets.fonts.add(fontLabel);
  }

  if (typeof node.cornerRadius === 'number' && node.cornerRadius > 0) {
    tokenSets.radii.add(`${node.cornerRadius}px`);
  }

  let layout = null;
  if (node.layoutMode && node.layoutMode !== 'NONE') {
    layout = {
      mode: node.layoutMode,
      itemSpacing: node.itemSpacing ?? 0,
      paddingTop: node.paddingTop ?? 0,
      paddingRight: node.paddingRight ?? 0,
      paddingBottom: node.paddingBottom ?? 0,
      paddingLeft: node.paddingLeft ?? 0,
      primaryAxisAlign: node.primaryAxisAlignItems || null,
      counterAxisAlign: node.counterAxisAlignItems || null,
    };
    if (typeof layout.itemSpacing === 'number') {
      tokenSets.spacings.add(`${layout.itemSpacing}px`);
    }
    for (const p of [layout.paddingTop, layout.paddingRight, layout.paddingBottom, layout.paddingLeft]) {
      if (typeof p === 'number' && p > 0) {
        tokenSets.spacings.add(`${p}px`);
      }
    }
  }

  const bbox = node.absoluteBoundingBox
    ? {
        width: Math.round(node.absoluteBoundingBox.width),
        height: Math.round(node.absoluteBoundingBox.height),
      }
    : null;

  const summary = {
    id: node.id || null,
    name: node.name || '',
    type: node.type || 'UNKNOWN',
  };
  if (bbox) summary.size = bbox;
  if (node.characters) summary.text = String(node.characters).slice(0, 300);
  if (fills.length > 0) summary.fills = fills;
  if (strokes.length > 0) summary.strokes = strokes;
  if (typeof node.cornerRadius === 'number' && node.cornerRadius > 0) summary.cornerRadius = node.cornerRadius;
  if (typography) summary.typography = typography;
  if (layout) summary.layout = layout;

  if (Array.isArray(node.children) && node.children.length > 0 && depth < maxDepth && counter.visited < 1000) {
    summary.children = node.children
      .filter((ch) => ch && ch.visible !== false)
      .slice(0, 40)
      .map((ch) => extractDesignSummary(ch, { ...options, _tokenSets: tokenSets, _counter: counter }, depth + 1))
      .filter(Boolean);
    if (node.children.length > 40) {
      summary.truncatedChildrenCount = node.children.length - 40;
    }
  }

  if (depth === 0) {
    return {
      node: summary,
      tokens: {
        colors: [...tokenSets.colors].slice(0, 30),
        fonts: [...tokenSets.fonts].slice(0, 20),
        radii: [...tokenSets.radii].slice(0, 15),
        spacings: [...tokenSets.spacings].slice(0, 20),
      },
    };
  }
  return summary;
}

async function figmaRequest(method, apiPath, options = {}) {
  const token = resolveFigmaToken();
  if (!token) {
    throw new Error('缺少 Figma 访问令牌，请配置环境变量 FIGMA_TOKEN（或 FIGMA_ACCESS_TOKEN）');
  }
  const base = assertSafeHttpBaseUrl(process.env.FIGMA_API_BASE_URL || DEFAULT_BASE_URL, 'FIGMA_API_BASE_URL');
  const url = buildSafeHttpUrl(base, apiPath, 'FIGMA_API_BASE_URL');
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }
  }

  const headers = {
    'X-Figma-Token': token,
    Accept: 'application/json',
    'User-Agent': 'Reeve-Figma-Plugin/1.2',
  };
  let body;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json; charset=utf-8';
    body = JSON.stringify(options.body);
  }

  let res;
  try {
    res = await fetch(url.toString(), {
      method,
      headers,
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new Error(`Figma 网络请求失败：${sanitizeFigmaMessage(err?.message || err)}`);
  }

  const { parsed, parseError } = await readBoundedJsonWithMeta(res);
  if (!res.ok) {
    const rawMsg = parsed?.err || parsed?.message || res.statusText || '请求失败';
    const err = new Error(`Figma API 错误 (${res.status})：${sanitizeFigmaMessage(rawMsg)}`);
    err.status = res.status;
    err.body = parsed;
    throw err;
  }
  if (parseError) {
    throw new Error('Figma API 返回了非 JSON 响应，请检查网络代理或 FIGMA_API_BASE_URL 配置');
  }
  return parsed || {};
}

function buildFigmaPanelResult(state = {}) {
  const envStatus = inspectFigmaEnvStatus();
  const lastProbe = state?.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

  let badgeText = envStatus.ready ? '凭据就绪' : '待配置';
  let badgeTone = envStatus.ready ? 'accent' : 'warning';
  if (lastProbe) {
    if (lastProbe.ok) {
      badgeText = '已连通';
      badgeTone = 'success';
    } else {
      badgeText = '诊断异常';
      badgeTone = 'danger';
    }
  }

  const probeChildren = [];
  if (!lastProbe) {
    probeChildren.push({
      type: 'empty',
      title: envStatus.ready ? '尚未验证 Figma 账号连通性' : '未检测到 Figma 访问令牌',
      subtitle: envStatus.ready
        ? '点击上方「立即诊断 Figma 连通性」校验 Token 是否有效。'
        : '请在运行环境中设置 FIGMA_TOKEN（Personal Access Token）后再试。',
    });
  } else if (!lastProbe.ok) {
    probeChildren.push({
      type: 'text',
      text: `诊断未通过：${lastProbe.error || '未知错误'}`,
      size: 'sm',
      tone: 'danger',
    });
  } else {
    probeChildren.push({
      type: 'list_item',
      title: lastProbe.handle || '已认证 Figma 用户',
      subtitle: lastProbe.email || 'Figma Personal Access Token 有效',
      meta: '在线',
      tone: 'success',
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
            { type: 'text', text: 'Design Tokens · 节点树 · 切图导出', size: 'xs', tone: 'muted', grow: 1 },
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
              label: '鉴权环境变量',
              value: envStatus.ready ? '已就绪' : '未配置',
              meta: envStatus.ready ? `来源：${envStatus.sourceLabel}` : '需设 FIGMA_TOKEN',
              tone: envStatus.ready ? 'success' : 'warning',
            },
            {
              type: 'stat',
              grow: 1,
              label: '当前账号状态',
              value: lastProbe?.ok ? (lastProbe.handle || '已验证') : '—',
              meta: envStatus.hasCustomBase ? '自定义 API 端点' : '官方 REST v1',
              tone: lastProbe ? (lastProbe.ok ? 'accent' : 'danger') : 'neutral',
            },
          ],
        },
        {
          type: 'button',
          label: '立即诊断 Figma 连通性',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        {
          type: 'card',
          title: '最近诊断快照',
          subtitle: lastProbe?.checkedAt ? `检查时间：${lastProbe.checkedAt}` : '点击上方按钮发起只读账号验证',
          gap: 6,
          children: probeChildren,
        },
        {
          type: 'card',
          title: '快捷设计还原指令',
          subtitle: '一键填入对话输入框',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '解析 Figma 节点并提取 Design Tokens',
              variant: 'default',
              action: {
                type: 'insert_text',
                text: '请调用 Figma 插件的 get_node_design 解析这个设计稿链接的布局间距、配色、字体等 Design Tokens：',
              },
            },
            {
              type: 'button',
              label: '导出规范化 .reeve/design-tokens.json',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 Figma 插件的 export_design_tokens 从以下设计稿提取 Variables/Styles 并写入 .reeve/design-tokens.json：',
              },
            },
            {
              type: 'button',
              label: '下载 Frame 高清视觉 Diff 基线图',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 Figma 插件的 download_node_baseline 将以下节点的高清 PNG 保存至 .reeve/design-baselines/ 用于视觉对比：',
              },
            },
            {
              type: 'button',
              label: '导出组件 SVG/PNG 切图资源',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 Figma 插件的 export_node_images 将目标设计节点导出为 SVG/PNG 切图链接：',
              },
            },
            {
              type: 'button',
              label: '查看设计稿评论与评审意见',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 Figma 插件的 list_comments 读取当前设计稿的标注评论，整理需要调整的 UI 细节：',
              },
            },
          ],
        },
      ],
    },
  };
}

function formatCssNumber(num) {
  const n = Number(num);
  if (!Number.isFinite(n)) return '0';
  return String(Math.round(n * 100) / 100);
}

function slugifyTokenName(raw, fallback = 'token') {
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
function extractSemanticSlug(raw) {
  const slug = slugifyTokenName(raw, '');
  if (!slug || !/[a-z]/.test(slug)) return '';
  return slug;
}

function assertPngBytes(buf) {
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

function sanitizeBaselineFilename(raw, fallbackName) {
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

function resolveVariableValue(variable, modeId, variablesMap, collectionsMap, visited = new Set(), depth = 0) {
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

function extractTokensFromVariablesMeta(meta) {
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

function collectNodeDesignTokens(roots, styleMap = {}) {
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

function mergeTokenArrays(primaryArr, secondaryArr) {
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

export async function activate(context) {
  pluginContext = context || null;
}

export async function deactivate() {
  pluginContext = null;
}

export const tools = {
  async get_me() {
    const data = await figmaRequest('GET', '/me');
    return {
      id: data.id || null,
      handle: data.handle || '',
      email: data.email || null,
    };
  },

  async get_file_summary(args = {}) {
    const ref = parseFigmaUrl(args.fileKeyOrUrl);
    const depth = Math.min(Math.max(Number(args.depth) || 2, 1), 5);
    const data = await figmaRequest('GET', `/files/${encodeURIComponent(ref.fileKey)}`, {
      query: { depth },
    });
    const pages = Array.isArray(data?.document?.children)
      ? data.document.children.map((page) => ({
          id: page.id,
          name: page.name || '未命名画布',
          type: page.type,
          frames: Array.isArray(page.children)
            ? page.children.slice(0, 30).map((f) => ({
                id: f.id,
                name: f.name || '',
                type: f.type,
              }))
            : [],
        }))
      : [];
    return {
      fileKey: ref.fileKey,
      name: data.name || '未命名设计稿',
      lastModified: data.lastModified || null,
      version: data.version || null,
      nodeIdHint: ref.nodeId,
      pagesCount: pages.length,
      pages,
    };
  },

  async get_node_design(args = {}) {
    const ref = parseFigmaUrl(args.fileKeyOrUrl);
    const rawIds =
      Array.isArray(args.nodeIds) && args.nodeIds.length > 0
        ? dedupeNodeIds(args.nodeIds)
        : ref.nodeId
          ? dedupeNodeIds([ref.nodeId])
          : [];
    if (rawIds.length === 0) {
      throw new Error('请传入 nodeIds，或提供包含 ?node-id= 参数的 Figma 设计稿链接');
    }
    const maxDepth = Math.min(Math.max(Math.floor(Number(args.depth) || 3), 1), 5);
    const data = await figmaRequest('GET', `/files/${encodeURIComponent(ref.fileKey)}/nodes`, {
      query: {
        ids: rawIds.join(','),
        depth: maxDepth,
      },
    });
    const nodesMap = data?.nodes || {};
    const nodes = [];
    for (const id of rawIds) {
      const entry = nodesMap[id] || nodesMap[id.replace(/:/g, '-')];
      if (entry?.document) {
        nodes.push(extractDesignSummary(entry.document, { maxDepth }));
      }
    }
    return {
      fileKey: ref.fileKey,
      fileName: data.name || '',
      requestedIds: rawIds,
      count: nodes.length,
      nodes,
    };
  },

  async export_node_images(args = {}) {
    const ref = parseFigmaUrl(args.fileKeyOrUrl);
    const rawIds =
      Array.isArray(args.nodeIds) && args.nodeIds.length > 0
        ? dedupeNodeIds(args.nodeIds)
        : ref.nodeId
          ? dedupeNodeIds([ref.nodeId])
          : [];
    if (rawIds.length === 0) {
      throw new Error('请传入要导出的 nodeIds，或提供包含 ?node-id= 的 Figma 链接');
    }
    const format = String(args.format || 'png').trim().toLowerCase() || 'png';
    if (!ALLOWED_IMAGE_FORMATS.has(format)) {
      throw new Error('format 仅支持 png、svg、jpg 或 pdf');
    }
    const scale = Math.min(Math.max(Number(args.scale) || 2, 0.5), 4);
    const data = await figmaRequest('GET', `/images/${encodeURIComponent(ref.fileKey)}`, {
      query: {
        ids: rawIds.join(','),
        format,
        scale: format === 'svg' || format === 'pdf' ? undefined : scale,
      },
    });
    return {
      fileKey: ref.fileKey,
      format,
      images: data.images || {},
      err: data.err || null,
    };
  },

  async list_comments(args = {}) {
    const ref = parseFigmaUrl(args.fileKeyOrUrl);
    const data = await figmaRequest('GET', `/files/${encodeURIComponent(ref.fileKey)}/comments`);
    const comments = Array.isArray(data?.comments) ? data.comments : [];
    return {
      fileKey: ref.fileKey,
      count: comments.length,
      comments: comments.map((c) => ({
        id: c.id,
        message: c.message || '',
        author: c.user?.handle || null,
        createdAt: c.created_at || null,
        resolvedAt: c.resolved_at || null,
        parentId: c.parent_id || null,
        nodeId: c.client_meta?.node_id || null,
      })),
    };
  },

  async post_comment(args = {}) {
    const ref = parseFigmaUrl(args.fileKeyOrUrl);
    const message = String(args.message || '').trim();
    if (!message) {
      throw new Error('message 不能为空');
    }
    const body = { message };
    if (args.commentId) {
      body.comment_id = String(args.commentId).trim();
    }
    if (args.nodeId) {
      body.client_meta = {
        node_id: normalizeNodeId(args.nodeId),
        node_offset: { x: 0, y: 0 },
      };
    }
    const res = await figmaRequest('POST', `/files/${encodeURIComponent(ref.fileKey)}/comments`, {
      body,
    });
    return {
      ok: true,
      fileKey: ref.fileKey,
      id: res.id || null,
      message: res.message || message,
    };
  },

  async export_design_tokens(args = {}, ctx = {}) {
    const rootPath = projectRootFrom(ctx);
    const ref = parseFigmaUrl(args.fileKeyOrUrl);
    const mode = String(args.mode || 'merge').trim().toLowerCase() || 'merge';
    if (mode !== 'merge' && mode !== 'overwrite') {
      throw new Error('mode 仅支持 merge 或 overwrite');
    }
    const depth = Math.min(Math.max(Math.floor(Number(args.depth) || 4), 1), 5);
    const rawOutputPath = String(args.outputPath ?? '.reeve/design-tokens.json').trim() || '.reeve/design-tokens.json';
    if (!rawOutputPath.toLowerCase().endsWith('.json')) {
      throw new Error('outputPath 必须以 .json 结尾');
    }
    const targetPath = resolveInsideWorkspace(rootPath, rawOutputPath);
    if (existsSync(targetPath) && lstatSync(targetPath).isDirectory()) {
      throw new Error('outputPath 指向已存在的目录，无法写入 Token 文件');
    }

    let existingDoc = null;
    if (mode === 'merge' && existsSync(targetPath)) {
      const existingRaw = await readFile(targetPath, 'utf8');
      let parsedExisting;
      try {
        parsedExisting = JSON.parse(existingRaw);
      } catch {
        throw new Error('目标 Token 文件不是合法 JSON，merge 模式拒绝静默覆盖（请先修复或改用 overwrite）');
      }
      if (!parsedExisting || typeof parsedExisting !== 'object' || Array.isArray(parsedExisting)) {
        throw new Error('目标 Token 文件结构无效，merge 模式拒绝静默覆盖');
      }
      existingDoc = parsedExisting;
    }

    const sourcesUsed = { variables: false, styles: false, nodes: false };
    let variablesFallbackReason = null;
    let varTokens = { colors: [], typography: [], spacing: [], radii: [], shadows: [] };

    try {
      const varsRes = await figmaRequest('GET', `/files/${encodeURIComponent(ref.fileKey)}/variables/local`);
      if (varsRes?.meta && (varsRes.meta.variables || varsRes.meta.variableCollections)) {
        varTokens = extractTokensFromVariablesMeta(varsRes.meta);
        sourcesUsed.variables = true;
      }
    } catch (err) {
      if (err?.status === 403 || err?.status === 404 || err?.status === 400) {
        variablesFallbackReason = sanitizeFigmaMessage(err.message);
      } else {
        throw err;
      }
    }

    const styleMap = {};
    try {
      const stylesRes = await figmaRequest('GET', `/files/${encodeURIComponent(ref.fileKey)}/styles`);
      const styleList = Array.isArray(stylesRes?.meta?.styles) ? stylesRes.meta.styles : [];
      for (const s of styleList) {
        if (s?.node_id) {
          styleMap[s.node_id] = {
            name: s.name || '',
            styleType: s.style_type || '',
            description: s.description || '',
          };
        }
      }
      if (styleList.length > 0) {
        sourcesUsed.styles = true;
      }
    } catch (err) {
      if (err?.status !== 403 && err?.status !== 404 && err?.status !== 400) {
        throw err;
      }
    }

    const rawIds =
      Array.isArray(args.nodeIds) && args.nodeIds.length > 0
        ? dedupeNodeIds(args.nodeIds)
        : ref.nodeId
          ? dedupeNodeIds([ref.nodeId])
          : [];

    let fileName = '';
    const roots = [];
    const missingNodeIds = [];
    if (rawIds.length > 0) {
      const nodesRes = await figmaRequest('GET', `/files/${encodeURIComponent(ref.fileKey)}/nodes`, {
        query: { ids: rawIds.join(','), depth },
      });
      fileName = nodesRes?.name || '';
      const nodesMap = nodesRes?.nodes || {};
      for (const id of rawIds) {
        const entry = nodesMap[id] || nodesMap[id.replace(/:/g, '-')];
        if (entry?.document) {
          roots.push(entry.document);
        } else {
          missingNodeIds.push(id);
        }
      }
      sourcesUsed.nodes = true;
    } else {
      const fileRes = await figmaRequest('GET', `/files/${encodeURIComponent(ref.fileKey)}`, {
        query: { depth },
      });
      fileName = fileRes?.name || '';
      if (fileRes?.document) roots.push(fileRes.document);
      sourcesUsed.nodes = true;
    }

    const nodeTokens = collectNodeDesignTokens(roots, styleMap);
    const incoming = {
      colors: mergeTokenArrays(nodeTokens.colors, varTokens.colors),
      typography: mergeTokenArrays(nodeTokens.typography, varTokens.typography),
      spacing: mergeTokenArrays(nodeTokens.spacing, varTokens.spacing),
      radii: mergeTokenArrays(nodeTokens.radii, varTokens.radii),
      shadows: mergeTokenArrays(nodeTokens.shadows, varTokens.shadows),
    };

    const finalTokens =
      mode === 'merge' && existingDoc
        ? {
            colors: mergeTokenArrays(existingDoc.colors, incoming.colors),
            typography: mergeTokenArrays(existingDoc.typography, incoming.typography),
            spacing: mergeTokenArrays(existingDoc.spacing, incoming.spacing),
            radii: mergeTokenArrays(existingDoc.radii, incoming.radii),
            shadows: mergeTokenArrays(existingDoc.shadows, incoming.shadows),
          }
        : incoming;

    const doc = {
      schemaVersion: '1.0',
      name: String(args.name || '').trim() || existingDoc?.name || fileName || ref.fileKey,
      updatedAt: new Date().toISOString(),
      colors: finalTokens.colors,
      typography: finalTokens.typography,
      spacing: finalTokens.spacing,
      radii: finalTokens.radii,
      shadows: finalTokens.shadows,
    };

    const { realRoot, realDir } = await ensureDirInsideWorkspace(rootPath, path.dirname(targetPath));
    const safeTargetPath = path.join(realDir, path.basename(targetPath));
    await assertSafeWriteTarget(safeTargetPath, realRoot, '目标文件符号链接越界，拒绝写入');
    await writeFile(safeTargetPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');

    const relSlashPath = path.relative(realRoot, safeTargetPath).split(path.sep).join('/');
    return {
      ok: true,
      fileKey: ref.fileKey,
      path: relSlashPath,
      mode,
      sourcesUsed,
      variablesFallbackReason,
      ...(missingNodeIds.length > 0 ? { missingNodeIds } : {}),
      counts: {
        colors: doc.colors.length,
        typography: doc.typography.length,
        spacing: doc.spacing.length,
        radii: doc.radii.length,
        shadows: doc.shadows.length,
      },
    };
  },

  async download_node_baseline(args = {}, ctx = {}) {
    const rootPath = projectRootFrom(ctx);
    const ref = parseFigmaUrl(args.fileKeyOrUrl);
    const nodeId = normalizeNodeId(args.nodeId || ref.nodeId || '');
    if (!nodeId || /[\x00-\x1f\x7f]/.test(nodeId)) {
      throw new Error('请传入合法的 nodeId，或提供包含 ?node-id= 参数的 Figma 链接');
    }
    const scale = Math.min(Math.max(Number(args.scale) || 2, 0.5), 4);
    const outputDirArg = String(args.outputDir ?? '.reeve/design-baselines').trim() || '.reeve/design-baselines';
    const resolvedDir = resolveInsideWorkspace(rootPath, outputDirArg);
    if (existsSync(resolvedDir) && !lstatSync(resolvedDir).isDirectory()) {
      throw new Error('outputDir 已存在且不是目录，拒绝写入');
    }
    const defaultName = `${ref.fileKey}-${nodeId.replace(/:/g, '-')}.png`;
    const safeName = sanitizeBaselineFilename(args.filename, defaultName);

    const imgMeta = await figmaRequest('GET', `/images/${encodeURIComponent(ref.fileKey)}`, {
      query: {
        ids: nodeId,
        format: 'png',
        scale,
      },
    });
    const imgUrl = imgMeta?.images?.[nodeId] || imgMeta?.images?.[nodeId.replace(/:/g, '-')];
    if (!imgUrl || typeof imgUrl !== 'string') {
      throw new Error(`Figma 未返回节点 ${nodeId} 的 PNG 导出链接：${sanitizeFigmaMessage(imgMeta?.err || '空结果')}`);
    }

    // 仅当 FIGMA_API_BASE_URL 本身指向本机回环（本地联调/测试）时，才允许图片下载地址指向回环；生产环境严禁回环与内网 SSRF
    const apiBaseObj = new URL(assertSafeHttpBaseUrl(process.env.FIGMA_API_BASE_URL || DEFAULT_BASE_URL, 'FIGMA_API_BASE_URL'));
    const allowLoopbackDownload = isLoopbackHost(apiBaseObj.hostname);
    const safeImgUrl = assertSafeHttpUrl(imgUrl, 'Figma 图片下载链接', {
      allowLoopback: allowLoopbackDownload,
      blockPrivateNetwork: !allowLoopbackDownload,
    });
    let res;
    try {
      res = await fetch(safeImgUrl, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      throw new Error(`下载 Figma 基线图失败：${sanitizeFigmaMessage(err?.message || err)}`);
    }
    if (!res.ok) {
      throw new Error(`下载 Figma 基线图失败：HTTP ${res.status}`);
    }

    const buf = await readBoundedBytes(res, MAX_IMAGE_DOWNLOAD_BYTES);
    const { width, height } = assertPngBytes(buf);

    const { realRoot, realDir } = await ensureDirInsideWorkspace(rootPath, resolvedDir);
    const outPath = path.resolve(realDir, safeName);
    const relOut = path.relative(realDir, outPath);
    if (!relOut || relOut.startsWith('..') || path.isAbsolute(relOut)) {
      throw new Error('基线图片保存路径超出允许目录');
    }
    if (existsSync(outPath) && lstatSync(outPath).isDirectory()) {
      throw new Error('目标基线路径为已存在目录，拒绝覆盖');
    }
    await assertSafeWriteTarget(outPath, realRoot, '目标基线文件符号链接越界，拒绝写入');

    await writeFile(outPath, buf);
    const relSlashPath = path.relative(realRoot, outPath).split(path.sep).join('/');
    if (!relSlashPath || relSlashPath.includes('..')) {
      throw new Error('生成的基线相对路径不安全');
    }

    return {
      ok: true,
      fileKey: ref.fileKey,
      nodeId,
      path: relSlashPath,
      width,
      height,
      bytes: buf.length,
      scale,
    };
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      return buildFigmaPanelResult(state);
    },

    async action(handler, _payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        return buildFigmaPanelResult(prevState);
      }

      const checkedAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
      try {
        const me = await tools.get_me();
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            checkedAt,
            handle: me.handle,
            email: me.email,
          },
        };
        const rendered = buildFigmaPanelResult(nextState);
        return {
          ...rendered,
          toast: `Figma 连通成功，当前账号：${me.handle || '已认证'}`,
        };
      } catch (err) {
        const safeErr = sanitizeFigmaMessage(err?.message || err);
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: false,
            checkedAt,
            error: safeErr,
          },
        };
        const rendered = buildFigmaPanelResult(nextState);
        return {
          ...rendered,
          toast: `Figma 诊断未通过：${safeErr}`,
        };
      }
    },
  },
};
