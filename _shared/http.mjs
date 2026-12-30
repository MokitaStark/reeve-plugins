/**
 * Reeve 官方插件公共 HTTP 与 SSRF 安全校验模块（零第三方依赖，兼容 Bun / Node.js ESM）。
 */
import dns from 'node:dns/promises';

export const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_HTTP_TIMEOUT_MS = 15000;

function normalizeHost(hostname) {
  return String(hostname || '')
    .trim()
    .toLowerCase()
    .replace(/\.$/, '')
    .replace(/^\[|\]$/g, '')
    .split('%')[0];
}

function parseIpv4Octets(host) {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const octets = m.slice(1).map(Number);
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return octets;
}

function parseHexEmbeddedIpv4(tail) {
  const v4 = parseIpv4Octets(tail);
  if (v4) return v4;
  const parts = tail.split(':').filter(Boolean);
  if (parts.length !== 2) return null;
  if (!parts.every((p) => /^[0-9a-f]{1,4}$/i.test(p))) return null;
  const hi = Number.parseInt(parts[0], 16);
  const lo = Number.parseInt(parts[1], 16);
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
}

function isIpv4BlockedMetadataOrLinkLocal(octets) {
  const [a, b] = octets;
  return a === 0 || (a === 169 && b === 254);
}

function isIpv4PrivateOrReserved(octets) {
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

function extractEmbeddedIpv4FromIpv6(h) {
  if (!h.includes(':')) return null;
  // IPv4-mapped (::ffff:...)
  if (h.startsWith('::ffff:')) {
    return parseHexEmbeddedIpv4(h.slice(7));
  }
  // NAT64 (64:ff9b::...)
  if (h.startsWith('64:ff9b::')) {
    return parseHexEmbeddedIpv4(h.slice(9));
  }
  // 6to4 (2002:xxxx:yyyy::...)
  const m6to4 = h.match(/^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4}):/i);
  if (m6to4) {
    const hi = Number.parseInt(m6to4[1], 16);
    const lo = Number.parseInt(m6to4[2], 16);
    return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
  }
  // IPv4-compatible (::a.b.c.d 或 ::a9fe:a9fe，排除 :: 与 ::1)
  if (h.startsWith('::') && h !== '::' && h !== '::1') {
    const rest = h.slice(2);
    const parsed = parseHexEmbeddedIpv4(rest);
    if (parsed) return parsed;
  }
  return null;
}

export function isLoopbackHost(hostname) {
  const h = normalizeHost(hostname);
  if (h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1' || h.endsWith('.localhost')) {
    return true;
  }
  const v4 = parseIpv4Octets(h);
  if (v4 && v4[0] === 127) return true;
  const emb = extractEmbeddedIpv4FromIpv6(h);
  if (emb && emb[0] === 127) return true;
  return false;
}

export function isBlockedMetadataOrLinkLocalHost(hostname) {
  const h = normalizeHost(hostname);
  if (!h) return true;
  if (
    h === '169.254.169.254' ||
    h === '100.100.100.200' ||
    h === 'metadata' ||
    h === 'metadata.google.internal' ||
    h === 'metadata.goog' ||
    h === 'metadata.azure.internal' ||
    h === 'instance-data' ||
    h === 'instance-data.ec2.internal' ||
    h === '0.0.0.0' ||
    h === '::' ||
    h === '0:0:0:0:0:0:0:0' ||
    h === 'fd00:ec2::254' ||
    h.endsWith('.metadata.google.internal')
  ) {
    return true;
  }
  const v4 = parseIpv4Octets(h);
  if (v4 && isIpv4BlockedMetadataOrLinkLocal(v4)) {
    return true;
  }
  if (/^fe[89ab][0-9a-f]:/i.test(h) || h.startsWith('::ffff:') || h.startsWith('64:ff9b::') || h.startsWith('2002:')) {
    const emb = extractEmbeddedIpv4FromIpv6(h);
    if (!emb || isIpv4BlockedMetadataOrLinkLocal(emb) || isIpv4PrivateOrReserved(emb)) {
      return true;
    }
  }
  const compat = extractEmbeddedIpv4FromIpv6(h);
  if (compat && (isIpv4BlockedMetadataOrLinkLocal(compat) || isIpv4PrivateOrReserved(compat))) {
    return true;
  }
  return false;
}

export const isBlockedMetadataOrLinkLocalIP = isBlockedMetadataOrLinkLocalHost;

export function isPrivateOrReservedNetworkHost(hostname) {
  const h = normalizeHost(hostname);
  if (isBlockedMetadataOrLinkLocalHost(h) || isLoopbackHost(h)) {
    return true;
  }
  const v4 = parseIpv4Octets(h);
  if (v4 && isIpv4PrivateOrReserved(v4)) {
    return true;
  }
  // 严格匹配 IPv6 ULA（fc00::/7），避免误杀 fc-assets.example.com 等合法域名。
  if (/^f[cd][0-9a-f]{2}:/i.test(h) || (h.includes(':') && /^(fc|fd):/i.test(h))) {
    return true;
  }
  return false;
}

export function assertSafeHttpUrl(rawUrl, label = 'URL', options = {}) {
  const allowLoopback = options.allowLoopback !== false;
  const blockPrivateNetwork = Boolean(options.blockPrivateNetwork);
  const input = String(rawUrl || '').trim();
  if (!input || /[\x00-\x1f\x7f\\]/.test(input)) {
    throw new Error(`${label} 格式无效`);
  }
  let u;
  try {
    u = new URL(input);
  } catch {
    throw new Error(`${label} 格式无效`);
  }
  if (u.username || u.password) {
    throw new Error(`${label} 禁止包含 URL 凭据`);
  }
  const host = normalizeHost(u.hostname);
  if (isBlockedMetadataOrLinkLocalHost(host)) {
    throw new Error(`${label} 禁止指向云厂商元数据地址或保留地址`);
  }
  const isLoopback = isLoopbackHost(host);
  if (!allowLoopback && isLoopback) {
    throw new Error(`${label} 禁止指向内网或本机保留地址`);
  }
  if (blockPrivateNetwork && isPrivateOrReservedNetworkHost(host) && !(allowLoopback && isLoopback)) {
    throw new Error(`${label} 禁止指向内网或本机保留地址`);
  }
  if (u.protocol === 'https:') {
    return u.toString();
  }
  if (u.protocol === 'http:' && allowLoopback && isLoopback) {
    return u.toString();
  }
  throw new Error(`${label} 仅支持 HTTPS（仅本机回环地址允许 HTTP）`);
}

/**
 * 解析目标主机 DNS 记录并逐一核查 IP，阻断通过公网域名指向内网/云元数据/回环的 DNS Rebinding。
 */
export async function assertSafeResolvedHost(rawUrl, label = 'URL', options = {}) {
  const safeUrl = assertSafeHttpUrl(rawUrl, label, options);
  const u = new URL(safeUrl);
  const host = normalizeHost(u.hostname);
  if (parseIpv4Octets(host) || host.includes(':')) {
    return safeUrl;
  }
  const allowLoopback = options.allowLoopback !== false;
  const blockPrivateNetwork = options.blockPrivateNetwork !== false;
  const lookupFn = options.lookupFn || ((h) => dns.lookup(h, { all: true, verbatim: true }));
  const records = await lookupFn(host);
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`${label} 无法解析目标主机：${host}`);
  }
  for (const rec of records) {
    const ip = normalizeHost(rec?.address);
    if (!ip) continue;
    if (isBlockedMetadataOrLinkLocalHost(ip)) {
      throw new Error(`${label} 解析命中元数据/保留地址：${host} -> ${ip}`);
    }
    const isLB = isLoopbackHost(ip);
    if (!allowLoopback && isLB) {
      throw new Error(`${label} 解析命中本机回环地址：${host} -> ${ip}`);
    }
    if (blockPrivateNetwork && isPrivateOrReservedNetworkHost(ip) && !(allowLoopback && isLB)) {
      throw new Error(`${label} 解析命中内网或保留地址：${host} -> ${ip}`);
    }
  }
  return safeUrl;
}

/**
 * 带 URL 安全校验、默认禁重定向（redirect: 'error'）与默认超时的统一 fetch 封装。
 */
export async function safeFetch(rawUrl, init = {}, options = {}) {
  const safeUrl = options.resolveDns
    ? await assertSafeResolvedHost(rawUrl, options.label || 'URL', options)
    : assertSafeHttpUrl(rawUrl, options.label || 'URL', options);
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_HTTP_TIMEOUT_MS;
  const signal = init.signal || AbortSignal.timeout(timeoutMs);
  const fetchImpl = options.fetchImpl || fetch;
  return await fetchImpl(safeUrl, {
    ...init,
    redirect: init.redirect || 'error',
    signal,
  });
}

export function assertSafeHttpBaseUrl(rawUrl, label = 'API Base URL', options = {}) {
  return assertSafeHttpUrl(rawUrl, label, options).replace(/\/+$/, '');
}

export function buildSafeHttpUrl(baseUrl, apiPath, label = 'API Base URL', options = {}) {
  const safeBase = assertSafeHttpBaseUrl(baseUrl, label, options);
  const raw = String(apiPath ?? '');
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

export async function readBoundedBytes(res, maxBytes = MAX_HTTP_RESPONSE_BYTES) {
  if (!res?.body || typeof res.body.getReader !== 'function') {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new Error(`响应体超过 ${maxBytes} 字节安全上限`);
    }
    return Buffer.from(ab);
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
  return Buffer.concat(chunks, total);
}

export async function readBoundedText(res, maxBytes = MAX_HTTP_RESPONSE_BYTES) {
  if (!res?.body || typeof res.body.getReader !== 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`响应体超过 ${maxBytes} 字节安全上限`);
    }
    return text;
  }
  const buf = await readBoundedBytes(res, maxBytes);
  return buf.toString('utf8');
}

export async function readBoundedJson(res, maxBytes = MAX_HTTP_RESPONSE_BYTES) {
  if (res?.status === 204) return null;
  const text = await readBoundedText(res, maxBytes);
  if (!text || !text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    if (res.ok) {
      throw new Error(`上游接口返回了非 JSON 响应 (HTTP ${res.status})`);
    }
    return null;
  }
}

export async function readBoundedJsonWithMeta(res, maxBytes = MAX_HTTP_RESPONSE_BYTES) {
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
