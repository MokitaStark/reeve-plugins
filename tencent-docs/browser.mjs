import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_DESKTOP_URL = 'https://docs.qq.com/desktop/';
const DOC_PATH_TYPES = new Set([
  'doc',
  'sheet',
  'slide',
  'aio',
  'smartsheet',
  'mind',
  'flowchart',
  'pdf',
]);
const SESSION_META_FILE = 'reeve-session-meta.json';
const CDP_DISCOVERY_WAIT_MS = 2500;
const SPA_SETTLE_DELAY_MS = 1200;
const MAX_CDP_STDERR_BYTES = 16 * 1024;
const MAX_CDP_HTML_BYTES = 4 * 1024 * 1024;

function resolveSpaSettleDelayMs() {
  const raw = Number(process.env.TENCENT_DOCS_SPA_SETTLE_MS);
  if (Number.isFinite(raw) && raw >= 0 && raw <= 5000) return raw;
  return SPA_SETTLE_DELAY_MS;
}

let activeLoginChild = null;
const activeHeadlessChildren = new Set();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function getBrowserProfileDir() {
  const override = String(process.env.TENCENT_DOCS_BROWSER_PROFILE_DIR || '').trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), '.reeve', 'profiles', 'tencent-docs');
}

export function findChromeBinary() {
  const candidates = [
    process.env.TENCENT_DOCS_CHROME_PATH,
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ]
    .map((v) => String(v || '').trim())
    .filter(Boolean);

  for (const bin of candidates) {
    if (fs.existsSync(bin)) {
      return bin;
    }
  }
  return '';
}

/** 仅允许官方腾讯文档域名的 https 链接，拒绝任何第三方外站与非安全协议。 */
export function assertTencentDocsUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('腾讯文档 URL 格式无效');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    (host !== 'docs.qq.com' && !host.endsWith('.docs.qq.com'))
  ) {
    throw new Error('出于安全限制，浏览器模式仅允许访问 https://docs.qq.com 官方文档地址');
  }
  return parsed.toString();
}

export function resolveTencentDocsBrowserUrl(fileIdOrUrl) {
  const raw = String(fileIdOrUrl || '').trim();
  if (!raw) {
    throw new Error('文档链接或 ID 不能为空');
  }
  if (/^https?:\/\//i.test(raw)) {
    return assertTencentDocsUrl(raw);
  }
  if (raw.includes('$')) {
    throw new Error('浏览器登录模式需要完整的 docs.qq.com 文档链接或 D 开头页面 ID，暂无法直接用内部 fileID 打开');
  }
  if (/^D[A-Za-z0-9_-]{15,}$/.test(raw)) {
    return `https://docs.qq.com/doc/${encodeURIComponent(raw)}`;
  }
  throw new Error('浏览器登录模式仅支持传入 https://docs.qq.com/... 链接或 D 开头页面 ID');
}

function assertNotSymlinkPath(targetPath, label) {
  let st = null;
  try {
    st = fs.lstatSync(targetPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`${label}禁止使用符号链接路径`);
  }
}

function getSessionMetaPath() {
  return path.join(getBrowserProfileDir(), SESSION_META_FILE);
}

function readSessionMeta() {
  const metaPath = getSessionMetaPath();
  try {
    assertNotSymlinkPath(path.dirname(metaPath), '浏览器会话目录');
    assertNotSymlinkPath(metaPath, '浏览器会话元数据文件');
  } catch {
    return null;
  }
  if (!fs.existsSync(metaPath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeSessionMeta(patch) {
  const profileDir = getBrowserProfileDir();
  const metaPath = getSessionMetaPath();
  assertNotSymlinkPath(profileDir, '浏览器会话目录');
  assertNotSymlinkPath(metaPath, '浏览器会话元数据文件');
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  assertNotSymlinkPath(profileDir, '浏览器会话目录');
  const realProfileDir = fs.realpathSync(profileDir);
  const safeMetaPath = path.join(realProfileDir, SESSION_META_FILE);
  assertNotSymlinkPath(safeMetaPath, '浏览器会话元数据文件');
  try {
    fs.chmodSync(realProfileDir, 0o700);
  } catch {
    // 忽略平台权限差异
  }
  const prev = readSessionMeta() || {};
  const next = {
    ...prev,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(safeMetaPath, `${JSON.stringify(next, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  return next;
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function hasLiveSingletonLock(profileDir) {
  const lockPath = path.join(profileDir, 'SingletonLock');
  let target = '';
  try {
    target = fs.readlinkSync(lockPath);
  } catch {
    if (!fs.existsSync(lockPath)) {
      return false;
    }
    return true;
  }
  const match = String(target).match(/-(\d+)$/);
  if (!match) return true;
  const pid = Number(match[1]);
  return isProcessAlive(pid);
}

function isProfileLocked(profileDir) {
  if (activeLoginChild && !activeLoginChild.killed && activeLoginChild.exitCode === null) {
    return true;
  }
  return hasLiveSingletonLock(profileDir);
}

/** 仅执行非阻塞本地文件/进程探测，适合面板首屏渲染。 */
export function inspectBrowserAuthStatus() {
  const chromeBin = findChromeBinary();
  const profileDir = getBrowserProfileDir();
  const meta = readSessionMeta();
  const profileExists = fs.existsSync(profileDir);
  const loginWindowOpen = Boolean(activeLoginChild && !activeLoginChild.killed && activeLoginChild.exitCode === null);
  const profileInitialized = Boolean(
    profileExists &&
      (meta !== null ||
        fs.existsSync(path.join(profileDir, 'Default')) ||
        fs.existsSync(path.join(profileDir, 'Local State'))),
  );

  return {
    chromeAvailable: Boolean(chromeBin),
    profileInitialized,
    loggedIn: Boolean(meta?.loggedIn),
    loginWindowOpen,
    lastVerifiedAt: meta?.lastVerifiedAt || null,
    lastLoginOpenedAt: meta?.lastLoginOpenedAt || null,
    lastTitle: meta?.lastTitle || null,
  };
}

function decodeHtmlEntities(text) {
  return String(text || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function stripHtmlTags(html) {
  return decodeHtmlEntities(String(html || '').replace(/<[^>]+>/g, ' '))
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\r?\n[ \t]+/g, '\n')
    .trim();
}

export function detectBrowserAuthIssue(title, text, finalUrl) {
  const safeUrl = String(finalUrl || '').toLowerCase();
  const combined = `${title || ''}\n${text || ''}`;

  if (safeUrl.includes('/login') || safeUrl.includes('passport.qq.com') || safeUrl.includes('graph.qq.com') || safeUrl.includes('open.weixin.qq.com')) {
    return { kind: 'login_required', message: '腾讯文档需要登录，请先点击「微信/QQ 浏览器扫码登录」并完成扫码后再重试' };
  }

  const loginPatterns = [
    /微信扫码登录|QQ扫码登录|微信\/QQ扫码/,
    /请登录腾讯文档|登录后即可查看|登录后继续访问/,
    /立即登录.*腾讯文档/,
  ];
  const shortContent = String(text || '').trim().length < 400;
  if (shortContent && loginPatterns.some((re) => re.test(combined))) {
    return { kind: 'login_required', message: '检测到腾讯文档登录拦截页，请先完成微信/QQ 浏览器扫码登录（完成后关闭登录窗口）再读取' };
  }
  if (/登录腾讯文档\s*[-–|]/.test(String(title || '')) && shortContent) {
    return { kind: 'login_required', message: '腾讯文档登录态未就绪或已失效，请重新完成微信/QQ 扫码登录' };
  }

  if (/无权限访问|暂无访问权限|向作者申请权限|文档已被删除|页面不存在/.test(combined) && String(text || '').trim().length < 600) {
    return { kind: 'no_permission', message: '当前扫码账号暂无该腾讯文档的访问权限或文档已删除' };
  }

  return null;
}

function extractLinksFromHtml(html) {
  const results = [];
  const seen = new Set();
  const anchorRe = /<a\b[^>]*href\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = anchorRe.exec(String(html || ''))) !== null) {
    const rawHref = match[1] || match[2] || '';
    const rawText = stripHtmlTags(match[3] || '');
    if (!rawHref) continue;
    let absUrl;
    try {
      absUrl = new URL(rawHref, 'https://docs.qq.com').toString();
      absUrl = assertTencentDocsUrl(absUrl);
    } catch {
      continue;
    }
    const u = new URL(absUrl);
    const segs = u.pathname.split('/').filter(Boolean);
    if (segs.length < 2) continue;
    const typeSeg = segs[0].toLowerCase();
    const idSeg = segs[1];
    if (!DOC_PATH_TYPES.has(typeSeg) || !/^D[A-Za-z0-9_-]{8,}$/.test(idSeg)) {
      continue;
    }
    const key = `${typeSeg}:${idSeg}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({
      fileId: idSeg,
      title: rawText || '未命名文档',
      type: typeSeg,
      url: absUrl,
      ownerName: null,
      mtime: null,
    });
    if (results.length >= 50) break;
  }
  return results;
}

/** 从 DOM/HTML 字符串提取腾讯文档标题、正文 Markdown 与文档链接列表。 */
export function extractDocFromHtml(html, targetUrl = DEFAULT_DESKTOP_URL) {
  const source = String(html || '');
  const titleMatch = source.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const pageTitle = titleMatch ? stripHtmlTags(titleMatch[1]) : '';
  const links = extractLinksFromHtml(source);

  let cleaned = source
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '\n')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '\n')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, '\n')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, '\n');

  const bodyMatch = cleaned.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  if (bodyMatch) {
    cleaned = bodyMatch[1];
  }

  cleaned = cleaned
    .replace(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi, (_, inner) => `\n# ${stripHtmlTags(inner)}\n\n`)
    .replace(/<h2\b[^>]*>([\s\S]*?)<\/h2>/gi, (_, inner) => `\n## ${stripHtmlTags(inner)}\n\n`)
    .replace(/<h3\b[^>]*>([\s\S]*?)<\/h3>/gi, (_, inner) => `\n### ${stripHtmlTags(inner)}\n\n`)
    .replace(/<h[4-6]\b[^>]*>([\s\S]*?)<\/h[4-6]>/gi, (_, inner) => `\n#### ${stripHtmlTags(inner)}\n\n`)
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_, inner) => `\n- ${stripHtmlTags(inner)}`)
    .replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, inner) => `\n> ${stripHtmlTags(inner)}\n`)
    .replace(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi, (_, rowHtml) => {
      const cells = [];
      const cellRe = /<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi;
      let cellMatch;
      while ((cellMatch = cellRe.exec(rowHtml)) !== null) {
        cells.push(stripHtmlTags(cellMatch[1]).replace(/\|/g, '\\|'));
      }
      return cells.length > 0 ? `\n| ${cells.join(' | ')} |` : '\n';
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|section|article|header|main)>/gi, '\n\n');

  const textLines = decodeHtmlEntities(cleaned.replace(/<[^>]+>/g, ''))
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line.length > 0);

  const dedupedLines = [];
  for (const line of textLines) {
    if (dedupedLines[dedupedLines.length - 1] !== line) {
      dedupedLines.push(line);
    }
  }

  const markdown = dedupedLines.join('\n\n');
  const cleanTitle = pageTitle.replace(/\s*[-–|]\s*腾讯文档\s*$/, '').trim() || pageTitle || '未命名文档';
  const authIssue = detectBrowserAuthIssue(pageTitle, markdown, targetUrl);

  return {
    title: cleanTitle,
    rawTitle: pageTitle,
    finalUrl: targetUrl,
    markdown,
    links,
    authIssue,
  };
}

function isDisallowedBrowserHost(rawHost) {
  const host = String(rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'metadata' ||
    host.startsWith('metadata.') ||
    host === 'instance-data' ||
    host.startsWith('instance-data.') ||
    host.endsWith('.internal') ||
    host.endsWith('.local')
  ) {
    return true;
  }
  if (/^(?:\d+|0x[0-9a-f]+)$/i.test(host)) return true;
  const parts = host.split('.');
  if (parts.length === 4 && parts.every((p) => /^0\d+$/.test(p) || /^0x[0-9a-f]+$/i.test(p) || /^\d+$/.test(p))) {
    if (parts.some((p) => /^0\d+$/.test(p) || /^0x/i.test(p))) return true;
  }
  const ipVer = net.isIP(host);
  if (ipVer === 4) {
    const nums = host.split('.').map(Number);
    const [a, b] = nums;
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
    return false;
  }
  if (ipVer === 6) {
    if (host === '::' || host === '::1') return true;
    if (host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) return true;
    const mappedV4 = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mappedV4) return isDisallowedBrowserHost(mappedV4[1]);
    if (host.startsWith('::ffff:')) return true;
  }
  return false;
}

export function assertSafeCdpRequestUrl(rawUrl, resourceType = '') {
  const trimmed = String(rawUrl || '').trim();
  const isDoc = String(resourceType || '').toLowerCase() === 'document';
  if (!isDoc && (/^data:/i.test(trimmed) || /^blob:/i.test(trimmed) || trimmed === 'about:blank')) {
    return trimmed;
  }
  if (isDoc) {
    return assertTencentDocsUrl(trimmed);
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('CDP 子资源 URL 无效');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || isDisallowedBrowserHost(parsed.hostname)) {
    throw new Error(`出于安全限制，拦截非法的浏览器网络请求：${trimmed.slice(0, 120)}`);
  }
  return parsed.toString();
}

function chromeHeadlessBaseArgs(profileDir) {
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    `--user-data-dir=${profileDir}`,
  ];
  if (process.env.REEVE_ALLOW_CHROME_NO_SANDBOX === '1') {
    args.push('--no-sandbox');
  }
  return args;
}

function terminateChildSafely(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    child.kill('SIGTERM');
  } catch {
    return;
  }
  const killTimer = setTimeout(() => {
    try {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
    } catch {
      // 忽略
    }
  }, 500);
  if (typeof killTimer.unref === 'function') {
    killTimer.unref();
  }
}

class SimpleCDPClient {
  constructor(wsUrl) {
    this.ws = new globalThis.WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.eventWaiters = [];
    this.eventHandlers = [];
  }

  async connect(timeoutMs = 3000) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), timeoutMs);
      this.ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      this.ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('CDP WebSocket 连接失败'));
      });
    });

    this.ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(String(event.data || ''));
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(msg.error.message || 'CDP 调用失败'));
        } else {
          entry.resolve(msg.result || {});
        }
      } else if (msg.method) {
        for (const h of this.eventHandlers) {
          if (h.method === msg.method && (!h.sessionId || h.sessionId === msg.sessionId)) {
            try {
              h.fn(msg.params || {});
            } catch {
              // 忽略事件监听器内部异常
            }
          }
        }
        const remain = [];
        for (const w of this.eventWaiters) {
          if (w.method === msg.method && (!w.sessionId || w.sessionId === msg.sessionId)) {
            clearTimeout(w.timer);
            w.resolve(msg.params || {});
          } else {
            remain.push(w);
          }
        }
        this.eventWaiters = remain;
      }
    });
  }

  onEvent(method, sessionId, fn) {
    const entry = { method, sessionId, fn };
    this.eventHandlers.push(entry);
    return () => {
      this.eventHandlers = this.eventHandlers.filter((e) => e !== entry);
    };
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = 8000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 调用超时: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
      this.ws.send(JSON.stringify(payload));
    });
  }

  waitForEvent(method, sessionId = undefined, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`等待页面事件超时: ${method}`)), timeoutMs);
      this.eventWaiters.push({ method, sessionId, resolve, reject, timer });
    });
  }

  close() {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
    }
    this.pending.clear();
    try {
      this.ws.close();
    } catch {
      // 忽略
    }
  }
}

async function runViaCDP(chromeBin, profileDir, targetUrl, timeoutMs) {
  if (typeof globalThis.WebSocket !== 'function') {
    throw new Error('当前运行时不支持 WebSocket，跳过 CDP');
  }

  const args = [
    ...chromeHeadlessBaseArgs(profileDir),
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    'about:blank',
  ];

  const child = spawn(chromeBin, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  activeHeadlessChildren.add(child);
  let client = null;

  try {
    const wsUrl = await new Promise((resolve, reject) => {
      let stderrBuf = '';
      const timer = setTimeout(() => {
        reject(new Error('未能在限时内监听到 DevTools CDP 端口'));
      }, Math.min(CDP_DISCOVERY_WAIT_MS, timeoutMs));

      const onData = (chunk) => {
        if (stderrBuf.length < MAX_CDP_STDERR_BYTES) {
          stderrBuf += String(chunk || '').slice(0, MAX_CDP_STDERR_BYTES - stderrBuf.length);
        }
        const m = stderrBuf.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/[^\s]+)/i);
        if (m) {
          clearTimeout(timer);
          cleanup();
          resolve(m[1]);
        }
      };
      const onExit = (code) => {
        clearTimeout(timer);
        cleanup();
        reject(new Error(`无头 Chrome 提前退出 (${code ?? 'null'})`));
      };
      const onError = (err) => {
        clearTimeout(timer);
        cleanup();
        reject(err);
      };
      function cleanup() {
        child.stderr?.off('data', onData);
        child.off('exit', onExit);
        child.off('error', onError);
      }

      child.stderr?.on('data', onData);
      child.once('exit', onExit);
      child.once('error', onError);
    });

    client = new SimpleCDPClient(wsUrl);
    await client.connect(3000);
    const created = await client.send('Target.createTarget', { url: 'about:blank' });
    const attached = await client.send('Target.attachToTarget', {
      targetId: created.targetId,
      flatten: true,
    });
    const sessionId = attached.sessionId;
    await client.send('Page.enable', {}, sessionId);

    // 启用 CDP Fetch 拦截所有导航/子资源及重定向，阻止 SSRF 跳往内网或非官方文档域名
    let blockedNavError = null;
    client.onEvent('Fetch.requestPaused', sessionId, (params) => {
      const requestId = params?.requestId;
      const reqUrl = String(params?.request?.url || '');
      const resourceType = String(params?.resourceType || '');
      try {
        assertSafeCdpRequestUrl(reqUrl, resourceType);
        client.send('Fetch.continueRequest', { requestId }, sessionId).catch(() => {});
      } catch (err) {
        if (resourceType.toLowerCase() === 'document' && !blockedNavError) {
          blockedNavError = err instanceof Error ? err : new Error(String(err));
        }
        client
          .send('Fetch.failRequest', { requestId, errorReason: 'AccessDenied' }, sessionId)
          .catch(() => {});
      }
    });
    await client.send(
      'Fetch.enable',
      { patterns: [{ urlPattern: '*', requestStage: 'Request' }] },
      sessionId,
    );

    const loadPromise = client.waitForEvent('Page.loadEventFired', sessionId, Math.max(timeoutMs - 3000, 5000));
    await client.send('Page.navigate', { url: targetUrl }, sessionId);
    await loadPromise.catch(() => {});
    if (blockedNavError) {
      throw blockedNavError;
    }
    await sleep(resolveSpaSettleDelayMs());
    if (blockedNavError) {
      throw blockedNavError;
    }

    const evalRes = await client.send(
      'Runtime.evaluate',
      {
        returnByValue: true,
        expression: `(() => {
          const rawHtml = document.documentElement ? String(document.documentElement.outerHTML || '') : '';
          return {
            url: String(location.href || ''),
            title: String(document.title || ''),
            htmlLen: rawHtml.length,
            html: rawHtml.slice(0, ${MAX_CDP_HTML_BYTES + 1})
          };
        })()`,
      },
      sessionId,
    );

    const val = evalRes?.result?.value;
    if (!val || !val.html) {
      throw new Error('CDP 页面快照为空');
    }
    if ((Number(val.htmlLen) || val.html.length) > MAX_CDP_HTML_BYTES) {
      throw new Error('浏览器页面快照体积超过 4 MiB 安全上限，已拒绝读取');
    }
    const finalUrl = assertTencentDocsUrl(val.url || targetUrl);
    return {
      html: val.html,
      finalUrl,
      rawTitle: val.title || '',
    };
  } finally {
    if (client) client.close();
    activeHeadlessChildren.delete(child);
    terminateChildSafely(child);
  }
}

async function fetchRenderedTencentDocsPage(targetUrl, options = {}) {
  const safeUrl = assertTencentDocsUrl(targetUrl);
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    throw new Error('未在本机检测到 Chrome/Chromium 可执行文件，可通过环境变量 TENCENT_DOCS_CHROME_PATH 或 CHROME_PATH 指定');
  }

  const profileDir = getBrowserProfileDir();
  if (isProfileLocked(profileDir)) {
    throw new Error('腾讯文档登录浏览器窗口当前处于打开状态（会话文件锁定中），请完成扫码登录并关闭登录窗口后再读取');
  }

  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const timeoutMs = Math.min(Math.max(Number(options.timeoutMs) || 20_000, 3000), 25_000);
  const cdpRes = await runViaCDP(chromeBin, profileDir, safeUrl, timeoutMs);
  const html = cdpRes.html;
  const finalUrl = cdpRes.finalUrl || safeUrl;

  const parsed = extractDocFromHtml(html, finalUrl);
  if (parsed.authIssue) {
    if (parsed.authIssue.kind === 'login_required') {
      writeSessionMeta({
        loggedIn: false,
        lastVerifiedAt: new Date().toISOString(),
        lastTitle: parsed.title,
      });
    }
    throw new Error(parsed.authIssue.message);
  }

  writeSessionMeta({
    loggedIn: true,
    lastVerifiedAt: new Date().toISOString(),
    lastTitle: parsed.title,
  });

  return parsed;
}

/** 启动独立持久化浏览器窗口供用户使用微信/QQ 扫码登录 docs.qq.com。 */
export async function startBrowserLogin(options = {}) {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    throw new Error('未在本机检测到 Chrome/Chromium 可执行文件，请安装 Chrome 或设置 CHROME_PATH');
  }

  const rawTarget = String(options.url || '').trim();
  const targetUrl = rawTarget ? assertTencentDocsUrl(rawTarget) : DEFAULT_DESKTOP_URL;
  const profileDir = getBrowserProfileDir();

  if (isProfileLocked(profileDir)) {
    return {
      ok: true,
      status: 'already_open',
      url: targetUrl,
      message: '腾讯文档独立登录窗口已在运行，请在弹出的浏览器中完成微信/QQ 扫码登录，完成后关闭该浏览器窗口即可开始读取文档。',
    };
  }

  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  writeSessionMeta({
    lastLoginOpenedAt: new Date().toISOString(),
  });

  const child = spawn(
    chromeBin,
    [
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      targetUrl,
    ],
    {
      detached: true,
      stdio: 'ignore',
    },
  );
  activeLoginChild = child;
  child.once('exit', () => {
    if (activeLoginChild === child) {
      activeLoginChild = null;
    }
    try {
      if (fs.existsSync(profileDir)) {
        writeSessionMeta({
          loggedIn: true,
          lastLoginClosedAt: new Date().toISOString(),
        });
      }
    } catch {
      // 忽略退出竞态
    }
  });
  child.unref();

  return {
    ok: true,
    status: 'launched',
    url: targetUrl,
    message: '已打开独立 Chrome 窗口加载 docs.qq.com，请用微信/QQ 扫码登录；登录成功看见文档列表后关闭该窗口，即可在 Reeve 直接读取文档。',
  };
}

/** 通过浏览器登录态打开并提取在线文档内容。 */
export async function readDocViaBrowser(fileIdOrUrl, options = {}) {
  const targetUrl = resolveTencentDocsBrowserUrl(fileIdOrUrl);
  const page = await fetchRenderedTencentDocsPage(targetUrl, options);
  const segs = new URL(targetUrl).pathname.split('/').filter(Boolean);
  const encodedId = segs.length >= 2 ? segs[1] : null;
  const rawType = segs.length >= 1 ? segs[0].toLowerCase() : 'doc';

  return {
    authMode: 'browser',
    fileId: encodedId,
    title: page.title,
    type: rawType === 'form' ? 'form' : rawType,
    url: page.finalUrl || targetUrl,
    markdown: page.markdown,
  };
}

/** 通过浏览器登录态访问 docs.qq.com 桌面页验证会话并提取可见近期文档列表。 */
export async function verifyBrowserSession(options = {}) {
  const page = await fetchRenderedTencentDocsPage(DEFAULT_DESKTOP_URL, options);
  const limit = Math.min(Math.max(Number(options.limit) || 20, 1), 50);
  const files = page.links.slice(0, limit);
  return {
    authMode: 'browser',
    ok: true,
    folderId: '/',
    count: files.length,
    files,
    title: page.title,
  };
}

function isSafeBrowserProfileDir(profileDir) {
  const resolved = path.resolve(String(profileDir || '').trim());
  const parsed = path.parse(resolved);
  const home = path.resolve(os.homedir());
  const tmp = path.resolve(os.tmpdir());
  const reeveRoot = path.join(home, '.reeve');
  const profilesRoot = path.join(reeveRoot, 'profiles');
  if (!resolved || resolved === parsed.root || resolved === home || resolved === tmp || resolved === reeveRoot || resolved === profilesRoot) {
    return false;
  }
  if (resolved.startsWith(profilesRoot + path.sep)) return true;
  if (resolved.startsWith(tmp + path.sep)) return true;
  const base = path.basename(resolved).toLowerCase();
  return (base === 'tencent-docs' || base === 'chrome-profile') && resolved.split(path.sep).filter(Boolean).length >= 2;
}

export async function clearBrowserProfile() {
  if (activeLoginChild && !activeLoginChild.killed && activeLoginChild.exitCode === null) {
    terminateChildSafely(activeLoginChild);
    activeLoginChild = null;
  }
  const profileDir = getBrowserProfileDir();
  if (!isSafeBrowserProfileDir(profileDir)) {
    throw new Error('拒绝清理不受信任的浏览器 Profile 目录路径');
  }
  if (fs.existsSync(profileDir)) {
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
  return { ok: true };
}

export async function cleanupBrowserResources() {
  for (const child of activeHeadlessChildren) {
    terminateChildSafely(child);
  }
  activeHeadlessChildren.clear();
  activeLoginChild = null;
}
