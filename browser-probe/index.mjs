import { spawn } from 'node:child_process';
import dns from 'node:dns/promises';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { lstat, mkdir, realpath, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const MAX_PROBE_BODY_BYTES = 2 * 1024 * 1024;
const MAX_PROBE_REDIRECTS = 5;
const MAX_CONSOLE_ITEMS = 30;
const MAX_EXCEPTION_ITEMS = 20;
const MAX_FAILED_REQUESTS = 20;

let pluginContext = null;

function projectRootFrom(ctx) {
  return ctx?.project?.rootPath || pluginContext?.project?.rootPath || '';
}

export function redactProbeText(raw) {
  return String(raw || '')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi, '$1 ***')
    .replace(/\b(Authorization|Cookie|Set-Cookie|X-API-Key|X-Auth-Token)\s*[:=]\s*[^\s"',;)]+/gi, '$1: ***')
    .replace(/([?&](?:api_?key|token|secret|password|auth|access_token)=)[^&\s"'#]+/gi, '$1***')
    .replace(/\b((?:api_?key|token|secret|password|passwd)\s*[:=]\s*)[^\s"',;)]+/gi, '$1***');
}

export function extractHtmlMeta(html) {
  const src = String(html || '');
  const titleMatch = src.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '';

  const descMatch =
    src.match(/<meta\s+[^>]*name\s*=\s*["']description["'][^>]*content\s*=\s*["']([^"']*)["'][^>]*>/i) ||
    src.match(/<meta\s+[^>]*content\s*=\s*["']([^"']*)["'][^>]*name\s*=\s*["']description["'][^>]*>/i);
  const metaDescription = descMatch ? descMatch[1].replace(/\s+/g, ' ').trim().slice(0, 300) : '';

  const h1Match = src.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const h1 = h1Match ? h1Match[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) : '';

  return { title, metaDescription, h1 };
}

export function formatCdpRemoteArgs(args = []) {
  if (!Array.isArray(args)) return '';
  return args
    .map((arg) => {
      if (!arg || typeof arg !== 'object') return String(arg ?? '');
      if (arg.value !== undefined) {
        return typeof arg.value === 'string' ? arg.value : JSON.stringify(arg.value);
      }
      if (arg.description) return String(arg.description);
      if (arg.unserializableValue) return String(arg.unserializableValue);
      return `[${arg.type || 'object'}]`;
    })
    .filter(Boolean)
    .join(' ')
    .slice(0, 500);
}

function isBlockedMetadataOrLinkLocalIP(rawIp) {
  const cleaned = String(rawIp || '').trim().toLowerCase().split('%')[0];
  if (!cleaned) return true;
  if (cleaned.startsWith('::ffff:')) {
    const tail = cleaned.slice('::ffff:'.length);
    if (net.isIPv4(tail)) {
      return isBlockedMetadataOrLinkLocalIP(tail);
    }
    const hexParts = tail.split(':');
    if (hexParts.length === 2 && /^[0-9a-f]{1,4}$/.test(hexParts[0]) && /^[0-9a-f]{1,4}$/.test(hexParts[1])) {
      const hi = parseInt(hexParts[0], 16);
      const lo = parseInt(hexParts[1], 16);
      const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isBlockedMetadataOrLinkLocalIP(ipv4);
    }
  }
  if (net.isIPv4(cleaned)) {
    return cleaned.startsWith('169.254.') || cleaned.startsWith('0.') || cleaned === '100.100.100.200';
  }
  if (net.isIPv6(cleaned)) {
    return cleaned === '::' || cleaned === 'fd00:ec2::254' || /^fe[89ab][0-9a-f]:/.test(cleaned);
  }
  return false;
}

export async function assertSafeProbeUrl(raw) {
  let u;
  try {
    u = new URL(String(raw || '').trim());
  } catch {
    throw new Error('目标 URL 格式无效，请提供完整的 http:// 或 https:// 地址');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('仅支持 http:// 或 https:// URL');
  }
  if (u.username || u.password) {
    throw new Error('出于安全限制，探测 URL 禁止内嵌凭据');
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === '169.254.169.254' ||
    host === '100.100.100.200' ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog' ||
    host === 'metadata.azure.internal' ||
    host === 'instance-data' ||
    host === 'instance-data.ec2.internal' ||
    isBlockedMetadataOrLinkLocalIP(host)
  ) {
    throw new Error(`出于安全限制，禁止探测云元数据或链路本地保留地址：${host}`);
  }
  if (!net.isIP(host) && host !== 'localhost' && !host.endsWith('.localhost')) {
    const records = await dns.lookup(host, { all: true }).catch(() => null);
    if (!Array.isArray(records) || records.length === 0) {
      throw new Error(`无法解析目标主机地址（${host}），已按安全策略拒绝探测`);
    }
    for (const rec of records) {
      if (isBlockedMetadataOrLinkLocalIP(rec.address)) {
        throw new Error(`出于安全限制，域名 ${host} 解析到受禁的云元数据或链路本地地址`);
      }
    }
  }
  return u.toString();
}

function isSubPath(baseReal, targetReal) {
  const rel = path.relative(baseReal, targetReal);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export async function resolveSafeScreenshotPath(rootPath, filename) {
  if (!rootPath) throw new Error('缺少项目工作区路径 context.project.rootPath');
  const rootResolved = await realpath(path.resolve(rootPath));

  // 逐级检查 .reeve 与 .reeve/screenshots 防止预置符号链接目录越界
  let cur = rootResolved;
  for (const seg of ['.reeve', 'screenshots']) {
    cur = path.join(cur, seg);
    try {
      const st = await lstat(cur);
      if (st.isSymbolicLink()) {
        throw new Error('截图目录符号链接越界，拒绝保存');
      }
      if (!st.isDirectory()) {
        throw new Error(`路径 ${seg} 不是有效目录，无法保存截图`);
      }
    } catch (err) {
      if (err?.code === 'ENOENT') {
        await mkdir(cur);
      } else {
        throw err;
      }
    }
    const curReal = await realpath(cur);
    if (!isSubPath(rootResolved, curReal)) {
      throw new Error('截图目录符号链接越界，拒绝保存');
    }
  }

  const realDir = await realpath(cur);
  const rawBase = path.basename(String(filename || `shot-${Date.now()}.png`).trim())
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '-')
    .replace(/^\.+/, '');
  if (!rawBase || rawBase === '.' || rawBase === '..') {
    throw new Error('截图文件名无效');
  }
  const safeName = rawBase.toLowerCase().endsWith('.png') ? rawBase : `${rawBase}.png`;
  const outPath = path.resolve(realDir, safeName);
  const relOut = path.relative(realDir, outPath);
  if (!relOut || relOut === '..' || relOut.startsWith(`..${path.sep}`) || path.isAbsolute(relOut)) {
    throw new Error('截图保存路径超出允许目录');
  }

  // 若目标文件已存在，拒绝覆盖符号链接或非常规文件
  try {
    const outStat = await lstat(outPath);
    if (outStat.isSymbolicLink()) {
      throw new Error('不允许覆盖截图目录内的符号链接文件');
    }
    if (!outStat.isFile()) {
      throw new Error('目标截图路径不是普通文件');
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw err;
    }
  }

  return { rootResolved, realDir, outPath, relativePath: path.relative(rootResolved, outPath) };
}

async function readBoundedText(response, maxBytes = MAX_PROBE_BODY_BYTES) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      if (total + chunk.length > maxBytes) {
        const remain = maxBytes - total;
        if (remain > 0) chunks.push(chunk.subarray(0, remain));
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(chunk);
      total += chunk.length;
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

function chromeBaseArgs() {
  const args = ['--headless=new', '--disable-gpu'];
  if (process.env.REEVE_ALLOW_CHROME_NO_SANDBOX === '1') {
    args.push('--no-sandbox');
  }
  return args;
}

export function findChromeBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    process.env.PROGRAMFILES ? `${process.env.PROGRAMFILES}\\Google\\Chrome\\Application\\chrome.exe` : '',
    process.env['PROGRAMFILES(X86)'] ? `${process.env['PROGRAMFILES(X86)']}\\Google\\Chrome\\Application\\chrome.exe` : '',
    process.env.LOCALAPPDATA ? `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe` : '',
    process.env.PROGRAMFILES ? `${process.env.PROGRAMFILES}\\Microsoft\\Edge\\Application\\msedge.exe` : '',
    process.env['PROGRAMFILES(X86)'] ? `${process.env['PROGRAMFILES(X86)']}\\Microsoft\\Edge\\Application\\msedge.exe` : '',
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return '';
}

async function runChromeInspectViaCDP(chromeBin, targetUrl, timeoutMs = 12_000, options = {}) {
  if (typeof globalThis.WebSocket !== 'function') {
    throw new Error('当前运行时不支持 WebSocket');
  }
  const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'reeve-probe-chrome-'));
  const child = spawn(
    chromeBin,
    [...chromeBaseArgs(), `--user-data-dir=${userDataDir}`, '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', 'about:blank'],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let ws = null;
  const terminate = () => {
    try {
      if (child.exitCode === null && !child.killed) {
        child.kill('SIGTERM');
        const forceTimer = setTimeout(() => {
          try {
            if (child.exitCode === null) child.kill('SIGKILL');
          } catch {}
        }, 800);
        if (typeof forceTimer.unref === 'function') forceTimer.unref();
      }
    } catch {}
  };
  try {
    const startupBudget = Math.min(Math.max(4000, timeoutMs), 8000);
    const wsUrl = await new Promise((resolve, reject) => {
      let stderrBuf = '';
      const timer = setTimeout(() => reject(new Error('CDP 启动超时')), startupBudget);
      const onData = (chunk) => {
        if (stderrBuf.length < 16_384) {
          stderrBuf += String(chunk || '').slice(0, 16_384 - stderrBuf.length);
        }
        const m = stderrBuf.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/[^\s]+)/i);
        if (m) {
          clearTimeout(timer);
          child.stderr?.off('data', onData);
          resolve(m[1]);
        }
      };
      child.stderr?.on('data', onData);
      child.once('exit', () => {
        clearTimeout(timer);
        reject(new Error('Chrome 提前退出'));
      });
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    ws = new globalThis.WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP 连接超时')), 3000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP 连接失败')); });
    });

    let nextId = 1;
    const pending = new Map();
    const waiters = [];
    const send = (method, params = {}, sessionId = undefined) => new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP 超时: ${method}`)); }, Math.min(Math.max(6000, timeoutMs), 15000));
      pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
    const waitEvent = (method, sessionId, ms = 6000) => new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), ms);
      waiters.push({ method, sessionId, resolve, timer });
    });

    let blockedErr = null;
    const consoleErrors = [];
    const pageExceptions = [];
    const failedRequests = [];
    const requestMetaById = new Map();

    const pushConsole = (entry) => {
      if (consoleErrors.length < MAX_CONSOLE_ITEMS) {
        consoleErrors.push(entry);
      }
    };
    const pushException = (entry) => {
      if (pageExceptions.length < MAX_EXCEPTION_ITEMS) {
        pageExceptions.push(entry);
      }
    };
    const pushFailedReq = (entry) => {
      if (failedRequests.length < MAX_FAILED_REQUESTS) {
        failedRequests.push(entry);
      }
    };

    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(String(ev.data || '')); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(msg.error.message || 'CDP 调用失败'));
        else entry.resolve(msg.result || {});
        return;
      }

      if (msg.method === 'Fetch.requestPaused') {
        const reqUrl = String(msg.params?.request?.url || '');
        const requestId = msg.params?.requestId;
        const sid = msg.sessionId;
        const allowedSpecial = !String(msg.params?.resourceType || '').toLowerCase().includes('document') &&
          (/^(?:data|blob):/i.test(reqUrl) || reqUrl === 'about:blank');
        if (allowedSpecial) {
          send('Fetch.continueRequest', { requestId }, sid).catch(() => {});
        } else {
          assertSafeProbeUrl(reqUrl)
            .then(() => send('Fetch.continueRequest', { requestId }, sid).catch(() => {}))
            .catch((err) => {
              if (!blockedErr) blockedErr = err;
              send('Fetch.failRequest', { requestId, errorReason: 'AccessDenied' }, sid).catch(() => {});
            });
        }
        return;
      }

      if (msg.method === 'Runtime.consoleAPICalled') {
        const cType = String(msg.params?.type || '').toLowerCase();
        if (cType === 'error' || cType === 'warning' || cType === 'assert') {
          const text = redactProbeText(formatCdpRemoteArgs(msg.params?.args));
          if (text) {
            pushConsole({ level: cType, text });
          }
        }
      } else if (msg.method === 'Log.entryAdded') {
        const entry = msg.params?.entry;
        const level = String(entry?.level || '').toLowerCase();
        if (level === 'error' || level === 'warning') {
          const text = redactProbeText(entry?.text || '');
          if (text) {
            pushConsole({
              level,
              source: String(entry?.source || ''),
              text: text.slice(0, 500),
            });
          }
        }
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const det = msg.params?.exceptionDetails;
        const text = redactProbeText(
          det?.exception?.description || det?.text || 'Uncaught JavaScript Exception',
        ).slice(0, 500);
        pushException({
          text,
          url: det?.url ? redactProbeText(det.url) : '',
          line: Number.isInteger(det?.lineNumber) ? det.lineNumber + 1 : undefined,
          column: Number.isInteger(det?.columnNumber) ? det.columnNumber + 1 : undefined,
        });
      } else if (msg.method === 'Network.requestWillBeSent') {
        const reqId = msg.params?.requestId;
        if (reqId && requestMetaById.size < 500) {
          requestMetaById.set(reqId, {
            url: redactProbeText(msg.params?.request?.url || ''),
            method: String(msg.params?.request?.method || 'GET'),
            resourceType: String(msg.params?.type || ''),
          });
        }
      } else if (msg.method === 'Network.responseReceived') {
        const status = Number(msg.params?.response?.status || 0);
        if (status >= 400) {
          const reqId = msg.params?.requestId;
          const meta = requestMetaById.get(reqId);
          pushFailedReq({
            url: redactProbeText(msg.params?.response?.url || meta?.url || ''),
            method: meta?.method || 'GET',
            resourceType: String(msg.params?.type || meta?.resourceType || ''),
            status,
            reason: String(msg.params?.response?.statusText || `HTTP ${status}`),
          });
        }
      } else if (msg.method === 'Network.loadingFailed') {
        const reqId = msg.params?.requestId;
        const meta = requestMetaById.get(reqId);
        if (!msg.params?.canceled) {
          pushFailedReq({
            url: meta?.url || '',
            method: meta?.method || 'GET',
            resourceType: String(msg.params?.type || meta?.resourceType || ''),
            status: 0,
            reason: String(msg.params?.errorText || 'net::ERR_FAILED'),
          });
        }
      }

      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i];
        if (w.method === msg.method && (!w.sessionId || w.sessionId === msg.sessionId)) {
          clearTimeout(w.timer);
          waiters.splice(i, 1);
          w.resolve(msg.params || {});
        }
      }
    });

    const created = await send('Target.createTarget', { url: 'about:blank' });
    const attached = await send('Target.attachToTarget', { targetId: created.targetId, flatten: true });
    const sessionId = attached.sessionId;
    await Promise.all([
      send('Page.enable', {}, sessionId),
      send('Runtime.enable', {}, sessionId),
      send('Log.enable', {}, sessionId).catch(() => {}),
      send('Network.enable', {}, sessionId).catch(() => {}),
    ]);
    if (options.screenshot?.width && options.screenshot?.height) {
      await send('Emulation.setDeviceMetricsOverride', {
        width: options.screenshot.width,
        height: options.screenshot.height,
        deviceScaleFactor: options.screenshot.deviceScaleFactor || 1,
        mobile: false,
      }, sessionId);
    }
    await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sessionId);
    const loadWait = waitEvent('Page.loadEventFired', sessionId, Math.max(timeoutMs - 3000, 4000));
    await send('Page.navigate', { url: targetUrl }, sessionId);
    await loadWait;

    const settleMs = Math.max(0, Math.min(Number(options.waitMs ?? (options.screenshot ? 200 : 120)), 10_000));
    if (settleMs > 0) {
      await new Promise((r) => setTimeout(r, settleMs));
    }
    if (blockedErr) throw blockedErr;

    if (options.screenshot) {
      const shotParams = {
        format: 'png',
        ...(options.screenshot.fullPage ? { captureBeyondViewport: true } : {}),
      };
      const shotRes = await send('Page.captureScreenshot', shotParams, sessionId);
      if (blockedErr) throw blockedErr;
      if (!shotRes?.data) {
        throw new Error('Chrome 截图未能返回有效图像数据');
      }
      return {
        pngBuffer: Buffer.from(shotRes.data, 'base64'),
        consoleErrors,
        pageExceptions,
        failedRequests,
      };
    }

    const selectorExpr = typeof options.selector === 'string' && options.selector.trim()
      ? JSON.stringify(options.selector.trim())
      : '""';
    const evalRes = await send('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        const metaDesc = document.querySelector('meta[name="description"]')?.getAttribute('content') || '';
        const h1 = document.querySelector('h1')?.textContent || '';
        const sel = ${selectorExpr};
        let selectorMatched = null;
        if (sel) {
          try { selectorMatched = Boolean(document.querySelector(sel)); } catch { selectorMatched = false; }
        }
        return {
          title: String(document.title || ''),
          domLength: document.documentElement ? String(document.documentElement.outerHTML || '').length : 0,
          metaDescription: String(metaDesc).replace(/\\s+/g, ' ').trim().slice(0, 300),
          h1: String(h1).replace(/\\s+/g, ' ').trim().slice(0, 200),
          scriptCount: document.scripts ? document.scripts.length : 0,
          imageCount: document.images ? document.images.length : 0,
          selectorMatched,
        };
      })()`,
    }, sessionId);
    const val = evalRes?.result?.value || {};
    return {
      renderedTitle: String(val.title || '').trim(),
      domLength: Number(val.domLength) || 0,
      metaDescription: String(val.metaDescription || ''),
      h1: String(val.h1 || ''),
      scriptCount: Number(val.scriptCount) || 0,
      imageCount: Number(val.imageCount) || 0,
      ...(typeof val.selectorMatched === 'boolean' ? { selectorMatched: val.selectorMatched } : {}),
      consoleErrors,
      pageExceptions,
      failedRequests,
    };
  } finally {
    try { ws?.close(); } catch {}
    terminate();
    try { rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

function isPlainConfigObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function clampIntConfig(raw, fallback, min, max) {
  if (
    raw === null ||
    raw === undefined ||
    typeof raw === 'boolean' ||
    typeof raw === 'object' ||
    (typeof raw === 'string' && raw.trim() === '')
  ) {
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), min), max);
}

/** 合并 ctx.config / activate(ctx.config) 与默认视口及超时配置。 */
export function resolvePluginConfig(ctx) {
  const baseCfg = isPlainConfigObject(pluginContext?.config) ? pluginContext.config : {};
  const callCfg = isPlainConfigObject(ctx?.config) ? ctx.config : {};
  const raw = { ...baseCfg, ...callCfg };
  return {
    defaultViewportWidth: clampIntConfig(raw.defaultViewportWidth, 1280, 320, 3840),
    defaultViewportHeight: clampIntConfig(raw.defaultViewportHeight, 800, 320, 2160),
    defaultTimeoutMs: clampIntConfig(raw.defaultTimeoutMs, 15_000, 3_000, 60_000),
    defaultFullPage: typeof raw.defaultFullPage === 'boolean' ? raw.defaultFullPage : false,
  };
}

export async function activate(context) {
  pluginContext = context || null;
}

export async function deactivate() {
  pluginContext = null;
}

export const tools = {
  async probe_page(args = {}, ctx = {}) {
    const startedAt = Date.now();
    const initialUrl = await assertSafeProbeUrl(args.url);
    const cfg = resolvePluginConfig(ctx);
    const timeoutMs =
      args.timeoutMs !== undefined && args.timeoutMs !== null
        ? clampIntConfig(args.timeoutMs, cfg.defaultTimeoutMs, 1_000, 60_000)
        : cfg.defaultTimeoutMs;
    const waitMs = args.waitMs !== undefined ? Math.min(Math.max(Number(args.waitMs) || 0, 0), 10_000) : undefined;
    const selector = typeof args.selector === 'string' ? args.selector.trim() : '';

    let currentUrl = initialUrl;
    let res;
    for (let hop = 0; hop <= MAX_PROBE_REDIRECTS; hop += 1) {
      res = await fetch(currentUrl, {
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      const isRedirect = res.status >= 300 && res.status < 400;
      const loc = res.headers.get('location');
      if (!isRedirect || !loc) {
        break;
      }
      await res.body?.cancel?.().catch(() => {});
      if (hop === MAX_PROBE_REDIRECTS) {
        throw new Error('页面探测重定向次数超出上限');
      }
      const nextRaw = new URL(loc, currentUrl).toString();
      currentUrl = await assertSafeProbeUrl(nextRaw);
    }

    const html = await readBoundedText(res, MAX_PROBE_BODY_BYTES);
    const htmlMeta = extractHtmlMeta(html);

    const chrome = findChromeBinary();
    let domSummary = null;
    let fallbackReason = '';
    let consoleErrors = [];
    let pageExceptions = [];
    let failedRequests = [];

    if (chrome) {
      try {
        const cdpInfo = await runChromeInspectViaCDP(chrome, currentUrl, timeoutMs, {
          waitMs,
          selector,
        });
        domSummary = {
          mode: 'headless-chrome',
          renderedTitle: cdpInfo.renderedTitle || htmlMeta.title,
          domLength: cdpInfo.domLength,
          metaDescription: cdpInfo.metaDescription || htmlMeta.metaDescription,
          h1: cdpInfo.h1 || htmlMeta.h1,
          scriptCount: cdpInfo.scriptCount,
          imageCount: cdpInfo.imageCount,
          ...(typeof cdpInfo.selectorMatched === 'boolean' ? { selectorMatched: cdpInfo.selectorMatched } : {}),
        };
        consoleErrors = cdpInfo.consoleErrors || [];
        pageExceptions = cdpInfo.pageExceptions || [];
        failedRequests = cdpInfo.failedRequests || [];
      } catch (err) {
        const msg = String(err?.message || err);
        if (msg.includes('云元数据') || msg.includes('链路本地')) {
          throw err;
        }
        fallbackReason = redactProbeText(msg).slice(0, 200);
        domSummary = { mode: 'http-fallback' };
      }
    }

    const consoleWarnings = [
      ...pageExceptions.map((e) => `[Exception] ${e.text}`),
      ...consoleErrors.map((e) => `[${e.level}] ${e.text}`),
    ].slice(0, 25);

    return {
      url: initialUrl,
      finalUrl: currentUrl,
      status: res.status,
      ok: res.ok,
      loadTimeMs: Date.now() - startedAt,
      contentType: res.headers.get('content-type') || null,
      title: domSummary?.renderedTitle || htmlMeta.title,
      metaDescription: domSummary?.metaDescription ?? htmlMeta.metaDescription,
      h1: domSummary?.h1 ?? htmlMeta.h1,
      htmlLength: html.length,
      ...(domSummary?.domLength ? { domLength: domSummary.domLength } : {}),
      ...(domSummary?.scriptCount !== undefined ? { scriptCount: domSummary.scriptCount, imageCount: domSummary.imageCount } : {}),
      ...(typeof domSummary?.selectorMatched === 'boolean' ? { selector, selectorMatched: domSummary.selectorMatched } : {}),
      probeMode: domSummary?.mode || 'http-fetch',
      ...(fallbackReason ? { fallbackReason } : {}),
      consoleWarnings,
      consoleErrors,
      pageExceptions,
      failedRequests,
    };
  },

  async capture_screenshot(args = {}, ctx = {}) {
    const targetUrl = await assertSafeProbeUrl(args.url);
    const rootPath = projectRootFrom(ctx);
    const safeOut = await resolveSafeScreenshotPath(rootPath, args.filename);

    const chrome = findChromeBinary();
    if (!chrome) {
      throw new Error('未在本机检测到 Chrome/Chromium 可执行文件，可通过环境变量 CHROME_PATH 指定');
    }

    const cfg = resolvePluginConfig(ctx);
    const width =
      args.width !== undefined && args.width !== null
        ? clampIntConfig(args.width, cfg.defaultViewportWidth, 320, 3840)
        : cfg.defaultViewportWidth;
    const height =
      args.height !== undefined && args.height !== null
        ? clampIntConfig(args.height, cfg.defaultViewportHeight, 240, 2160)
        : cfg.defaultViewportHeight;
    const deviceScaleFactor = Math.min(Math.max(Number(args.deviceScaleFactor) || 1, 1), 3);
    const fullPage =
      args.fullPage !== undefined && args.fullPage !== null
        ? Boolean(args.fullPage)
        : cfg.defaultFullPage;
    const waitMs = Math.min(Math.max(Number(args.waitMs ?? 200) || 0, 0), 10_000);
    const timeoutMs =
      args.timeoutMs !== undefined && args.timeoutMs !== null
        ? clampIntConfig(args.timeoutMs, cfg.defaultTimeoutMs, 3_000, 60_000)
        : cfg.defaultTimeoutMs;

    // 经 CDP Fetch.enable 逐跳拦截跳转与子资源（iframe/script/img），防止 headless Chrome 截图绕过 SSRF 检查。
    const shot = await runChromeInspectViaCDP(chrome, targetUrl, timeoutMs, {
      waitMs,
      screenshot: { width, height, deviceScaleFactor, fullPage },
    });
    await writeFile(safeOut.outPath, shot.pngBuffer);

    return {
      ok: true,
      url: targetUrl,
      path: safeOut.relativePath,
      bytes: shot.pngBuffer.length,
      viewport: { width, height, deviceScaleFactor, fullPage },
      consoleErrorsCount: (shot.consoleErrors || []).length,
      pageExceptionsCount: (shot.pageExceptions || []).length,
      failedRequestsCount: (shot.failedRequests || []).length,
    };
  },
};

function renderBrowserProbePanel(ctx = {}) {
  const state = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
  const chromePath = findChromeBinary();
  const hasChrome = Boolean(chromePath);
  const probe = state.lastProbe || null;
  const lastShot = state.lastScreenshot || null;
  const targetUrl = String(state.targetUrl || 'http://127.0.0.1:3000');

  const probeChildren = [];
  if (probe) {
    if (probe.ok) {
      const issueCount =
        (probe.consoleErrors?.length || 0) +
        (probe.pageExceptions?.length || 0) +
        (probe.failedRequests?.length || 0);
      probeChildren.push({
        type: 'list_item',
        title: `${probe.status} · ${probe.title || '（无标题）'}`,
        subtitle: `${probe.finalUrl || probe.url}${probe.loadTimeMs ? ` · ${probe.loadTimeMs}ms` : ''}`,
        meta: issueCount > 0 ? `${issueCount} 异常` : probe.probeMode,
        tone: issueCount > 0 ? 'warning' : 'success',
      });
      if (probe.h1 || probe.metaDescription) {
        probeChildren.push({
          type: 'text',
          text: [probe.h1 ? `H1: ${probe.h1}` : '', probe.metaDescription ? `Meta: ${probe.metaDescription}` : '']
            .filter(Boolean)
            .join(' | '),
          size: 'xs',
          tone: 'muted',
          wrap: true,
        });
      }
      for (const exc of (probe.pageExceptions || []).slice(0, 3)) {
        probeChildren.push({
          type: 'list_item',
          title: String(exc.text || '').slice(0, 120),
          subtitle: exc.url ? `${exc.url}${exc.line ? `:${exc.line}` : ''}` : '未捕获页面异常',
          meta: 'JS 异常',
          tone: 'danger',
        });
      }
      for (const warn of (probe.consoleErrors || []).slice(0, 3)) {
        probeChildren.push({
          type: 'list_item',
          title: String(warn.text || warn).slice(0, 120),
          meta: warn.level === 'warning' ? '警告' : 'Console',
          tone: warn.level === 'warning' ? 'warning' : 'danger',
        });
      }
      for (const req of (probe.failedRequests || []).slice(0, 3)) {
        probeChildren.push({
          type: 'list_item',
          title: `${req.status || 'ERR'} · ${req.method || 'GET'} ${String(req.url || '').slice(0, 80)}`,
          subtitle: req.reason || '资源加载失败',
          meta: req.resourceType || '网络',
          tone: 'warning',
        });
      }
    } else {
      probeChildren.push({
        type: 'text',
        text: `探测失败：${probe.error}`,
        size: 'sm',
        tone: 'danger',
      });
    }
  } else {
    probeChildren.push({
      type: 'empty',
      title: '尚未执行页面探测',
      subtitle: '输入目标 URL 后点击「立即探测」查看响应状态、Console 报错与失败请求',
    });
  }

  if (lastShot?.path) {
    probeChildren.push({
      type: 'list_item',
      title: `最近截图：${lastShot.path}`,
      subtitle: `${lastShot.width}×${lastShot.height} · ${Math.max(1, Math.round((lastShot.bytes || 0) / 1024))} KB`,
      meta: lastShot.updatedAt || 'PNG',
      tone: 'accent',
    });
  }

  const totalErrs = probe?.ok
    ? (probe.consoleErrors?.length || 0) + (probe.pageExceptions?.length || 0) + (probe.failedRequests?.length || 0)
    : 0;

  return {
    badgeText: probe?.ok ? (totalErrs > 0 ? `${totalErrs} 异常` : String(probe.status)) : hasChrome ? 'Chrome' : 'HTTP',
    state: { ...state, targetUrl },
    view: {
      type: 'column',
      gap: 10,
      children: [
        {
          type: 'row',
          justify: 'between',
          align: 'center',
          children: [
            {
              type: 'row',
              gap: 8,
              align: 'center',
              children: [
                { type: 'text', text: '无头 Chromium · Console / 网络 / 截图探针', size: 'xs', tone: 'muted' },
              ],
            },
            {
              type: 'badge',
              text: hasChrome ? '无头渲染就绪' : 'HTTP 降级模式',
              tone: hasChrome ? 'success' : 'accent',
            },
          ],
        },
        {
          type: 'row',
          gap: 8,
          children: [
            {
              type: 'stat',
              grow: 1,
              label: '渲染引擎',
              value: hasChrome ? 'Chromium' : 'Fetch',
              meta: hasChrome ? 'Console + 网络 + 截图' : '纯 HTTP 解析',
            },
            {
              type: 'stat',
              label: '最近探测',
              value: probe ? (probe.ok ? `${probe.status}` : '失败') : '待探测',
              meta: probe?.ok ? (totalErrs > 0 ? `${totalErrs} 条前端异常` : `${probe.loadTimeMs || 0}ms`) : (probe?.updatedAt || '未运行'),
              tone: probe ? (probe.ok ? (totalErrs > 0 ? 'warning' : 'success') : 'danger') : 'muted',
            },
          ],
        },
        {
          type: 'input',
          field: 'targetUrl',
          label: '探测地址',
          placeholder: 'http://127.0.0.1:3000',
          value: targetUrl,
          action: { type: 'dispatch', handler: 'probe' },
        },
        {
          type: 'row',
          gap: 8,
          wrap: true,
          children: [
            {
              type: 'button',
              label: '立即探测页面',
              variant: 'primary',
              action: { type: 'dispatch', handler: 'probe' },
            },
            ...(hasChrome
              ? [
                  {
                    type: 'button',
                    label: '保存页面截图',
                    variant: 'default',
                    action: { type: 'dispatch', handler: 'screenshot' },
                  },
                ]
              : []),
          ],
        },
        ...probeChildren,
        { type: 'divider' },
        {
          type: 'card',
          title: 'AI 联调快捷指令',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '探测页面、控制台与失败请求',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: `请调用 browser-probe 探测 ${targetUrl} 的 HTTP 状态、页面标题、Console 报错、未捕获异常与失败网络请求，并给出排查结论。`,
              },
            },
            {
              type: 'button',
              label: '保存全页无头截图留档',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: `请使用 browser-probe 的 capture_screenshot 工具（fullPage: true）将 ${targetUrl} 截图保存到工作区并检查关键布局。`,
              },
            },
          ],
        },
      ],
    },
  };
}

export const slots = {
  panel: {
    async render(ctx = {}) {
      return renderBrowserProbePanel(ctx);
    },
    async action(handler, payload = {}, ctx = {}) {
      const prev = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      const submittedUrl = payload?.field === 'targetUrl' ? payload.value : payload?.targetUrl;
      const targetUrl = String(submittedUrl || prev.targetUrl || 'http://127.0.0.1:3000').trim();
      const nextState = { ...prev, targetUrl };
      if (handler === 'probe') {
        try {
          const res = await tools.probe_page({ url: targetUrl }, ctx);
          nextState.lastProbe = {
            ok: Boolean(res.ok),
            status: res.status,
            title: res.title || '',
            h1: res.h1 || '',
            metaDescription: res.metaDescription || '',
            loadTimeMs: res.loadTimeMs || 0,
            url: res.url,
            finalUrl: res.finalUrl,
            probeMode: res.probeMode,
            consoleWarnings: res.consoleWarnings || [],
            consoleErrors: res.consoleErrors || [],
            pageExceptions: res.pageExceptions || [],
            failedRequests: res.failedRequests || [],
            error: res.ok ? '' : `HTTP ${res.status}`,
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderBrowserProbePanel({ ...ctx, state: nextState });
          const errTotal =
            nextState.lastProbe.consoleErrors.length +
            nextState.lastProbe.pageExceptions.length +
            nextState.lastProbe.failedRequests.length;
          return {
            ...rendered,
            toast: errTotal > 0 ? `探测完成：HTTP ${res.status}（发现 ${errTotal} 条异常）` : `探测完成：HTTP ${res.status}`,
          };
        } catch (err) {
          nextState.lastProbe = {
            ok: false,
            error: redactProbeText(err?.message || String(err)),
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderBrowserProbePanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `探测失败：${nextState.lastProbe.error}` };
        }
      }
      if (handler === 'screenshot') {
        try {
          const shotArgs = { url: targetUrl };
          if (payload?.fullPage !== undefined && payload?.fullPage !== null) {
            shotArgs.fullPage = Boolean(payload.fullPage);
          }
          const shot = await tools.capture_screenshot(shotArgs, ctx);
          nextState.lastScreenshot = {
            path: shot.path,
            bytes: shot.bytes,
            width: shot.viewport.width,
            height: shot.viewport.height,
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderBrowserProbePanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `截图已保存：${shot.path}` };
        } catch (err) {
          const msg = redactProbeText(err?.message || String(err));
          const rendered = renderBrowserProbePanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `截图失败：${msg}` };
        }
      }
      return renderBrowserProbePanel({ ...ctx, state: nextState });
    },
  },
};
