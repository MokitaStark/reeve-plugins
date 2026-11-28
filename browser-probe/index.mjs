import { execFile, spawn } from 'node:child_process';
import dns from 'node:dns/promises';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const MAX_PROBE_BODY_BYTES = 2 * 1024 * 1024;
const MAX_PROBE_REDIRECTS = 5;

let pluginContext = null;

function projectRootFrom(ctx) {
  return ctx?.project?.rootPath || pluginContext?.project?.rootPath || '';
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

async function assertSafeProbeUrl(raw) {
  const u = new URL(String(raw || '').trim());
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('仅支持 http:// 或 https:// URL');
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

async function readBoundedText(response, maxBytes = MAX_PROBE_BODY_BYTES) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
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
    const wsUrl = await new Promise((resolve, reject) => {
      let stderrBuf = '';
      const timer = setTimeout(() => reject(new Error('CDP 启动超时')), Math.min(3000, timeoutMs));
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
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP 超时: ${method}`)); }, 6000);
      pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
    const waitEvent = (method, sessionId, ms = 6000) => new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), ms);
      waiters.push({ method, sessionId, resolve, timer });
    });
    let blockedErr = null;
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
    await send('Page.enable', {}, sessionId);
    if (options.screenshot?.width && options.screenshot?.height) {
      await send('Emulation.setDeviceMetricsOverride', {
        width: options.screenshot.width,
        height: options.screenshot.height,
        deviceScaleFactor: 1,
        mobile: false,
      }, sessionId);
    }
    await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sessionId);
    const loadWait = waitEvent('Page.loadEventFired', sessionId, Math.max(timeoutMs - 3000, 4000));
    await send('Page.navigate', { url: targetUrl }, sessionId);
    await loadWait;
    if (blockedErr) throw blockedErr;
    if (options.screenshot) {
      const shotRes = await send('Page.captureScreenshot', { format: 'png' }, sessionId);
      if (blockedErr) throw blockedErr;
      if (!shotRes?.data) {
        throw new Error('Chrome 截图未能返回有效图像数据');
      }
      return {
        pngBuffer: Buffer.from(shotRes.data, 'base64'),
      };
    }
    const evalRes = await send('Runtime.evaluate', {
      returnByValue: true,
      expression: '({ title: String(document.title || ""), domLength: document.documentElement ? String(document.documentElement.outerHTML || "").length : 0 })',
    }, sessionId);
    const val = evalRes?.result?.value || {};
    return {
      renderedTitle: String(val.title || '').trim(),
      domLength: Number(val.domLength) || 0,
    };
  } finally {
    try { ws?.close(); } catch {}
    terminate();
    try { rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

function extractTitle(html) {
  const m = String(html || '').match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? m[1].replace(/\s+/g, ' ').trim() : '';
}

function extractErrors(text) {
  const lines = String(text || '').split(/\r?\n/).filter(Boolean);
  return lines.filter((l) => /ERROR|Uncaught|ReferenceError|TypeError|404|500/i.test(l)).slice(0, 20);
}

export async function activate(context) {
  pluginContext = context || null;
}

export async function deactivate() {
  pluginContext = null;
}

export const tools = {
  async probe_page(args = {}) {
    const initialUrl = await assertSafeProbeUrl(args.url);
    const timeoutMs = Math.min(Math.max(Number(args.timeoutMs) || 10_000, 1000), 30_000);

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
    const title = extractTitle(html);

    const chrome = findChromeBinary();
    let domSummary = null;
    const consoleWarnings = [];
    if (chrome) {
      try {
        const cdpInfo = await runChromeInspectViaCDP(chrome, currentUrl, timeoutMs);
        domSummary = {
          mode: 'headless-chrome',
          renderedTitle: cdpInfo.renderedTitle || title,
          domLength: cdpInfo.domLength,
        };
      } catch (err) {
        if (String(err?.message || '').includes('云元数据') || String(err?.message || '').includes('链路本地')) {
          throw err;
        }
        domSummary = { mode: 'http-fallback' };
      }
    }

    return {
      url: initialUrl,
      finalUrl: currentUrl,
      status: res.status,
      ok: res.ok,
      contentType: res.headers.get('content-type') || null,
      title: domSummary?.renderedTitle || title,
      htmlLength: html.length,
      probeMode: domSummary?.mode || 'http-fetch',
      consoleWarnings,
    };
  },

  async capture_screenshot(args = {}, ctx = {}) {
    const targetUrl = await assertSafeProbeUrl(args.url);
    const rootPath = projectRootFrom(ctx);
    if (!rootPath) throw new Error('缺少项目工作区路径 context.project.rootPath');

    const chrome = findChromeBinary();
    if (!chrome) {
      throw new Error('未在本机检测到 Chrome/Chromium 可执行文件，可通过环境变量 CHROME_PATH 指定');
    }

    const rootResolved = await realpath(path.resolve(rootPath));
    const dir = path.resolve(rootResolved, '.reeve', 'screenshots');
    await mkdir(dir, { recursive: true });
    const realDir = await realpath(dir);
    if (realDir !== rootResolved && !realDir.startsWith(rootResolved + path.sep)) {
      throw new Error('截图目录符号链接越界，拒绝保存');
    }
    const rawName = path.basename(String(args.filename || `shot-${Date.now()}.png`)).replace(/[<>:"/\\|?*\x00-\x1f]/g, '-');
    if (!rawName || rawName === '.' || rawName === '..') {
      throw new Error('截图文件名无效');
    }
    const safeName = rawName.endsWith('.png') ? rawName : `${rawName}.png`;
    const outPath = path.resolve(realDir, safeName);
    const relOut = path.relative(realDir, outPath);
    if (!relOut || relOut.startsWith('..') || path.isAbsolute(relOut)) {
      throw new Error('截图保存路径超出允许目录');
    }

    const width = Math.min(Math.max(Number(args.width) || 1280, 320), 3840);
    const height = Math.min(Math.max(Number(args.height) || 800, 240), 2160);
    const timeoutMs = Math.min(Math.max(Number(args.timeoutMs) || 15_000, 3000), 30_000);

    // 经 CDP Fetch.enable 逐跳拦截跳转与子资源（iframe/script/img），防止 headless Chrome 截图绕过 SSRF 检查。
    const { pngBuffer } = await runChromeInspectViaCDP(chrome, targetUrl, timeoutMs, {
      screenshot: { width, height },
    });
    await writeFile(outPath, pngBuffer);

    return {
      ok: true,
      url: targetUrl,
      path: path.relative(rootResolved, outPath),
      viewport: { width, height },
    };
  },
};

function renderBrowserProbePanel(ctx = {}) {
  const state = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
  const chromePath = findChromeBinary();
  const hasChrome = Boolean(chromePath);
  const probe = state.lastProbe || null;
  const targetUrl = String(state.targetUrl || 'http://127.0.0.1:3000');

  const probeChildren = [];
  if (probe) {
    if (probe.ok) {
      probeChildren.push({
        type: 'list_item',
        title: `${probe.status} · ${probe.title || '（无标题）'}`,
        subtitle: probe.finalUrl || probe.url,
        meta: probe.probeMode,
        tone: 'success',
      });
      for (const warn of (probe.consoleWarnings || []).slice(0, 4)) {
        probeChildren.push({
          type: 'list_item',
          title: String(warn).slice(0, 120),
          meta: '异常',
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
      subtitle: '输入目标 URL 后点击「立即探测」查看响应状态与渲染标题',
    });
  }

  return {
    badgeText: probe?.ok ? String(probe.status) : hasChrome ? 'Chrome' : 'HTTP',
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
                { type: 'text', text: '无头 Chromium · HTTP 与控制台探针', size: 'xs', tone: 'muted' },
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
              meta: hasChrome ? '支持截图与 DOM' : '纯 HTTP 解析',
            },
            {
              type: 'stat',
              label: '最近状态',
              value: probe ? (probe.ok ? `${probe.status}` : '失败') : '待探测',
              meta: probe?.updatedAt || '未运行',
              tone: probe ? (probe.ok ? 'success' : 'danger') : 'muted',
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
          type: 'button',
          label: '立即探测页面',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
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
              label: '探测页面与控制台报错',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: `请调用 browser-probe 探测 ${targetUrl} 的 HTTP 状态、页面标题与控制台异常并给出排查结论。`,
              },
            },
            {
              type: 'button',
              label: '保存页面无头截图留档',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: `请使用 browser-probe 的 capture_screenshot 工具将 ${targetUrl} 截图保存到工作区并检查关键布局。`,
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
          const res = await tools.probe_page({ url: targetUrl, timeoutMs: 8000 });
          nextState.lastProbe = {
            ok: Boolean(res.ok),
            status: res.status,
            title: res.title || '',
            url: res.url,
            finalUrl: res.finalUrl,
            probeMode: res.probeMode,
            consoleWarnings: res.consoleWarnings || [],
            error: res.ok ? '' : `HTTP ${res.status}`,
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderBrowserProbePanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `探测完成：HTTP ${res.status}` };
        } catch (err) {
          nextState.lastProbe = {
            ok: false,
            error: err?.message || String(err),
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderBrowserProbePanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `探测失败：${nextState.lastProbe.error}` };
        }
      }
      return renderBrowserProbePanel({ ...ctx, state: nextState });
    },
  },
};
