import {
  cleanupAuthResources,
  completeOAuthLogin,
  getApiBase,
  getOpenApiAuthHeaders,
  inspectOpenApiAuthStatus,
  logoutOAuth,
  sanitizeTencentDocsMessage,
  startOAuthLogin,
} from './auth.mjs';
import {
  cleanupBrowserResources,
  clearBrowserProfile,
  inspectBrowserAuthStatus,
  readDocViaBrowser,
  startBrowserLogin,
  verifyBrowserSession,
} from './browser.mjs';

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
const BARE_ENCODED_ID_RE = /^D[A-Za-z0-9_-]{15,}$/;
const MAX_BATCH_REQUESTS = 30;
const EXPORT_POLL_ATTEMPTS = 3;
const EXPORT_POLL_DELAY_MS = 150;
const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;

function buildSafeTencentDocsUrl(baseUrl, apiPath) {
  const safeBase = String(baseUrl || '').trim().replace(/\/+$/, '');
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

async function readBoundedJson(res, maxBytes = MAX_HTTP_RESPONSE_BYTES) {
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 解析腾讯文档引用（完整 docs.qq.com URL、内部 fileID 或 URL 中的 encodedID）。
 * 返回结构：{ kind: 'file_id' | 'encoded_id', fileId?: string, encodedId?: string, docType?: string }
 */
export function parseTencentDocsRef(raw) {
  const input = String(raw || '').trim();
  if (!input) {
    throw new Error('文档标识或链接不能为空');
  }

  if (/^https?:\/\//i.test(input)) {
    let parsedUrl;
    try {
      parsedUrl = new URL(input);
    } catch {
      throw new Error('腾讯文档链接格式无效');
    }
    const host = parsedUrl.hostname.toLowerCase();
    if (host !== 'docs.qq.com' && !host.endsWith('.docs.qq.com')) {
      throw new Error('仅支持官方腾讯文档链接（docs.qq.com）');
    }
    const segments = parsedUrl.pathname.split('/').filter(Boolean);
    if (segments.length >= 2 && DOC_PATH_TYPES.has(segments[0].toLowerCase())) {
      return {
        kind: 'encoded_id',
        encodedId: decodeURIComponent(segments[1]),
        docType: segments[0].toLowerCase(),
      };
    }
    if (
      segments.length >= 3 &&
      segments[0].toLowerCase() === 'form' &&
      (segments[1].toLowerCase() === 'page' || segments[1].toLowerCase() === 'edit')
    ) {
      return {
        kind: 'encoded_id',
        encodedId: decodeURIComponent(segments[2]),
        docType: 'form',
      };
    }
    throw new Error('无法从该腾讯文档链接中识别文档 ID');
  }

  if (input.includes('$')) {
    return {
      kind: 'file_id',
      fileId: input,
    };
  }

  if (BARE_ENCODED_ID_RE.test(input)) {
    return {
      kind: 'encoded_id',
      encodedId: input,
    };
  }

  return {
    kind: 'file_id',
    fileId: input,
  };
}

function collectRunText(elements) {
  if (!Array.isArray(elements)) return '';
  return elements
    .map((el) => {
      if (!el || typeof el !== 'object') return '';
      if (typeof el.text === 'string') return el.text;
      if (el.textRun && typeof el.textRun.content === 'string') return el.textRun.content;
      if (el.textRun && typeof el.textRun.text === 'string') return el.textRun.text;
      if (el.mentionUser) return `@${el.mentionUser.name || el.mentionUser.userId || '成员'}`;
      if (el.link && typeof el.link.text === 'string') {
        return el.link.url ? `[${el.link.text}](${el.link.url})` : el.link.text;
      }
      if (el.equation && typeof el.equation.content === 'string') return el.equation.content;
      if (el.inlineObject && el.inlineObject.title) return `[${el.inlineObject.title}]`;
      return '';
    })
    .join('');
}

function normalizeHeadingLevel(rawLevel) {
  if (typeof rawLevel === 'number' && Number.isFinite(rawLevel)) {
    return Math.min(Math.max(Math.trunc(rawLevel), 1), 6);
  }
  const text = String(rawLevel || '').toUpperCase();
  const match = text.match(/(\d+)/);
  if (match) {
    return Math.min(Math.max(Number(match[1]), 1), 6);
  }
  return 0;
}

function tableToMarkdown(table) {
  const rows = Array.isArray(table?.tableRows)
    ? table.tableRows
    : Array.isArray(table?.rows)
      ? table.rows
      : [];
  if (rows.length === 0) return '';
  const matrix = rows.map((row) => {
    const cells = Array.isArray(row?.tableCells)
      ? row.tableCells
      : Array.isArray(row?.cells)
        ? row.cells
        : [];
    return cells.map((cell) => {
      if (typeof cell === 'string') return cell.replace(/\|/g, '\\|').trim();
      if (Array.isArray(cell?.paragraphs)) {
        return cell.paragraphs
          .map((p) => paragraphToLine(p))
          .filter(Boolean)
          .join(' ')
          .replace(/\|/g, '\\|')
          .trim();
      }
      if (Array.isArray(cell?.content)) {
        return collectRunText(cell.content).replace(/\|/g, '\\|').trim();
      }
      return collectRunText(cell?.elements).replace(/\|/g, '\\|').trim();
    });
  });
  const colCount = Math.max(...matrix.map((r) => r.length), 1);
  const padRow = (r) => Array.from({ length: colCount }, (_, i) => r[i] || '').join(' | ');
  const header = `| ${padRow(matrix[0])} |`;
  const divider = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`;
  const body = matrix.slice(1).map((r) => `| ${padRow(r)} |`);
  return [header, divider, ...body].join('\n');
}

function paragraphToLine(paragraph) {
  if (!paragraph || typeof paragraph !== 'object') return '';
  if (paragraph.table) {
    return tableToMarkdown(paragraph.table);
  }
  const text = collectRunText(paragraph.elements || paragraph.runs || paragraph.contents)
    .replace(/\r?\n+$/, '');
  if (!text.trim()) return '';

  const style = paragraph.paragraphStyle || paragraph.style || {};
  const namedStyle = String(style.namedStyleType || style.heading || paragraph.heading || '');
  const headingLevel = normalizeHeadingLevel(style.headingLevel || namedStyle);
  if (headingLevel > 0) {
    return `${'#'.repeat(headingLevel)} ${text.trim()}`;
  }

  const bullet = paragraph.bullet || style.bullet;
  if (bullet) {
    const ordered = bullet.type === 'ORDERED' || bullet.listType === 'ORDERED' || bullet.ordered === true;
    const prefix = ordered ? '1. ' : '- ';
    return `${prefix}${text.trimStart()}`;
  }

  if (style.isQuote || paragraph.type === 'quote') {
    return `> ${text.trimStart()}`;
  }

  return text;
}

function findMaxEndIndex(node, currentMax = 0) {
  if (!node || typeof node !== 'object') return currentMax;
  if (Array.isArray(node)) {
    let best = currentMax;
    for (const item of node) {
      best = findMaxEndIndex(item, best);
    }
    return best;
  }
  let best = currentMax;
  if (typeof node.endIndex === 'number' && Number.isFinite(node.endIndex) && node.endIndex > best) {
    best = node.endIndex;
  }
  for (const [key, val] of Object.entries(node)) {
    if (key === 'endIndex') continue;
    if (val && typeof val === 'object') {
      best = findMaxEndIndex(val, best);
    }
  }
  return best;
}

/**
 * 将腾讯文档 Doc v3 JSON 结构转换为简洁 Markdown 与结束索引。
 * 返回值：{ title: string, markdown: string, endIndex: number }
 */
export function docToMarkdown(docPayload = {}) {
  const doc = docPayload?.document && typeof docPayload.document === 'object' ? docPayload.document : docPayload;
  const title = String(doc?.title || docPayload?.title || '').trim();
  const paragraphs = Array.isArray(doc?.body?.paragraphs)
    ? doc.body.paragraphs
    : Array.isArray(doc?.paragraphs)
      ? doc.paragraphs
      : Array.isArray(doc?.body?.content)
        ? doc.body.content
        : Array.isArray(doc?.content)
          ? doc.content
          : [];

  const blocks = [];
  for (const item of paragraphs) {
    if (!item || typeof item !== 'object') continue;
    if (item.paragraph) {
      const line = paragraphToLine(item.paragraph);
      if (line) blocks.push(line);
      continue;
    }
    if (item.table) {
      const tableMd = tableToMarkdown(item.table);
      if (tableMd) blocks.push(tableMd);
      continue;
    }
    const line = paragraphToLine(item);
    if (line) blocks.push(line);
  }

  const endIndex = findMaxEndIndex(doc, 0);
  return {
    title,
    markdown: blocks.join('\n\n'),
    endIndex,
  };
}

function isTokenExpiredResponse(httpStatus, parsed) {
  if (httpStatus === 401) return true;
  const bizRet = typeof parsed?.ret === 'number' ? parsed.ret : null;
  const bizCode = typeof parsed?.code === 'number' ? parsed.code : null;
  if (bizRet === 401 || bizCode === 401) return true;
  const msg = String(parsed?.msg || parsed?.message || '').toLowerCase();
  return /token.*(?:expired|invalid)|unauthorized|令牌.*(?:过期|失效)/.test(msg);
}

/** 向腾讯文档开放平台发起请求，支持 OAuth 令牌临期或 401 自动刷新重试。 */
async function tencentDocsRequest(method, apiPath, options = {}, retried = false) {
  const auth = await getOpenApiAuthHeaders({ forceRefresh: false });
  const headers = {
    ...auth.headers,
    Accept: 'application/json',
    'User-Agent': 'Reeve-TencentDocs-Plugin/1.2',
  };

  const url = buildSafeTencentDocsUrl(getApiBase(), apiPath);
  if (options.query && typeof options.query === 'object') {
    for (const [key, value] of Object.entries(options.query)) {
      if (value !== undefined && value !== null && value !== '') {
        url.searchParams.set(key, String(value));
      }
    }
  }

  let body;
  if (options.form && typeof options.form === 'object') {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(options.form)) {
      if (value !== undefined && value !== null && value !== '') {
        params.set(key, String(value));
      }
    }
    body = params.toString();
  } else if (options.json !== undefined) {
    headers['Content-Type'] = 'application/json; charset=utf-8';
    body = JSON.stringify(options.json);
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
    throw new Error(`腾讯文档网络请求失败：${sanitizeTencentDocsMessage(err?.message || err)}`);
  }

  const parsed = await readBoundedJson(res);
  if (!retried && auth.canRefresh && isTokenExpiredResponse(res.status, parsed)) {
    await getOpenApiAuthHeaders({ forceRefresh: true });
    return tencentDocsRequest(method, apiPath, options, true);
  }

  const bizRet = typeof parsed?.ret === 'number' ? parsed.ret : null;
  const bizCode = typeof parsed?.code === 'number' ? parsed.code : null;
  if (!res.ok || (bizRet !== null && bizRet !== 0) || (bizCode !== null && bizCode !== 0)) {
    const rawDetail = parsed?.msg || parsed?.message || res.statusText || '请求失败';
    const safeDetail = sanitizeTencentDocsMessage(rawDetail);
    const codeLabel = bizRet !== null && bizRet !== 0 ? `ret=${bizRet}` : bizCode !== null && bizCode !== 0 ? `code=${bizCode}` : String(res.status);
    throw new Error(`腾讯文档 API 错误 (${codeLabel})：${safeDetail}`);
  }

  if (parsed && typeof parsed === 'object' && parsed.data !== undefined) {
    return parsed.data;
  }
  return parsed || {};
}

async function resolveFileId(fileIdOrUrl) {
  const ref = parseTencentDocsRef(fileIdOrUrl);
  if (ref.kind === 'file_id') {
    return ref.fileId;
  }
  const data = await tencentDocsRequest('GET', '/openapi/drive/v2/util/converter', {
    query: {
      type: 2,
      value: ref.encodedId,
    },
  });
  const fileId = String(data?.fileID || data?.fileId || '').trim();
  if (!fileId) {
    throw new Error(`未能将链接标识 ${ref.encodedId} 转换为有效的 fileID`);
  }
  return fileId;
}

function normalizeFileEntry(item = {}) {
  return {
    fileId: item.ID || item.fileID || item.fileId || item.id || null,
    title: item.title || item.name || '未命名文档',
    type: item.type || item.fileType || item.docType || 'unknown',
    url: item.url || null,
    ownerName: item.ownerName || item.creatorName || item.owner || null,
    mtime: item.mtime || item.modifyTime || item.lastModifiedTime || null,
  };
}

function formatFileTypeMeta(rawType) {
  const map = {
    doc: '文档',
    sheet: '表格',
    slide: '幻灯片',
    smartsheet: '智能表',
    folder: '文件夹',
    mind: '思维导图',
    flowchart: '流程图',
    pdf: 'PDF',
  };
  const key = String(rawType || '').toLowerCase();
  return map[key] || (rawType ? String(rawType) : '文档');
}

function resolveReadMode(requestedMode) {
  const mode = String(requestedMode || 'auto').trim().toLowerCase() || 'auto';
  const openApi = inspectOpenApiAuthStatus();
  const browser = inspectBrowserAuthStatus();

  if (mode === 'openapi') {
    if (!openApi.ready) {
      throw new Error('未检测到腾讯文档开放平台授权凭据，请先调用 start_oauth_login 或配置环境变量，或将 mode 设为 "browser" 改用扫码登录模式');
    }
    return 'openapi';
  }
  if (mode === 'browser') {
    if (!browser.chromeAvailable) {
      throw new Error('未在本机检测到 Chrome/Chromium，无法使用浏览器模式');
    }
    return 'browser';
  }
  if (mode !== 'auto') {
    throw new Error(`不支持的 mode 参数：${mode}（可选 auto / openapi / browser）`);
  }

  if (openApi.ready) {
    return 'openapi';
  }
  if (browser.chromeAvailable && browser.profileInitialized) {
    return 'browser';
  }
  throw new Error(
    '尚未授权腾讯文档：请先调用 browser_login 打开独立浏览器完成微信/QQ 扫码登录，或在右侧栏通过 OAuth 2.0 授权开放平台应用。',
  );
}

function ensureOpenApiReadyForWriteOrSearch(capabilityLabel) {
  const openApi = inspectOpenApiAuthStatus();
  if (openApi.ready) return;
  const browser = inspectBrowserAuthStatus();
  if (browser.profileInitialized) {
    throw new Error(
      `当前仅启用了浏览器扫码登录态（只读模式），「${capabilityLabel}」需要腾讯文档开放平台 OAuth 授权。若只需阅读已知链接的文档内容，请直接传入链接调用 get_doc_content。`,
    );
  }
  throw new Error(
    `「${capabilityLabel}」需要腾讯文档开放平台授权，请先调用 start_oauth_login 完成 OAuth 授权（或配置环境变量）。`,
  );
}

function stripSensitiveFormState(state) {
  const out = state && typeof state === 'object' ? { ...state } : {};
  out.oauthClientSecret = '';
  out.oauthCodeOrUrl = '';
  return out;
}

function summarizeCombinedAuthStatus() {
  const openApi = inspectOpenApiAuthStatus();
  const browser = inspectBrowserAuthStatus();
  const activeMode = openApi.ready
    ? 'openapi'
    : browser.profileInitialized && browser.chromeAvailable
      ? 'browser'
      : 'none';
  return {
    activeMode,
    openApi,
    browser,
  };
}

/** 构建腾讯文档右侧栏声明式视图节点树（双模式授权 + 诊断 + 快捷指令）。 */
function buildTencentDocsPanelResult(rawState = {}) {
  const state = stripSensitiveFormState(rawState);
  const { activeMode, openApi, browser } = summarizeCombinedAuthStatus();
  const lastProbe = state?.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

  let badgeText = '待配置';
  let badgeTone = 'warning';
  if (openApi.ready || browser.loggedIn || browser.profileInitialized) {
    badgeText = '凭据就绪';
    badgeTone = 'accent';
  } else if (openApi.pendingOAuth) {
    badgeText = '待回调授权';
    badgeTone = 'accent';
  } else if (browser.loginWindowOpen) {
    badgeText = '等待扫码';
    badgeTone = 'accent';
  }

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
    let emptyTitle = '尚未授权腾讯文档';
    let emptySub = '个人用户可直接点击上方「微信/QQ 浏览器扫码登录」免开发配置读取文档；团队开发者也可展开下方 OAuth 2.0 授权。';
    if (activeMode === 'openapi') {
      emptyTitle = '开放平台凭据已就绪';
      emptySub = '点击「立即诊断云盘连通性」验证目录访问并刷新最近文档列表。';
    } else if (activeMode === 'browser') {
      emptyTitle = browser.loggedIn ? '浏览器扫码登录态已就绪' : '已初始化独立浏览器会话';
      emptySub = '点击「立即诊断云盘连通性」检查 docs.qq.com 登录态与近期文档（只读）。';
    }
    probeChildren.push({
      type: 'empty',
      title: emptyTitle,
      subtitle: emptySub,
    });
  } else if (!lastProbe.ok) {
    probeChildren.push({
      type: 'text',
      text: `诊断未通过：${lastProbe.error || '未知错误'}`,
      size: 'sm',
      tone: 'danger',
    });
  } else if (Array.isArray(lastProbe.files) && lastProbe.files.length > 0) {
    for (const file of lastProbe.files) {
      probeChildren.push({
        type: 'list_item',
        title: file.title || '未命名文档',
        subtitle: file.ownerName ? `创建者：${file.ownerName}` : (file.url || '腾讯文档条目'),
        meta: formatFileTypeMeta(file.type),
        tone: 'default',
      });
    }
  } else {
    probeChildren.push({
      type: 'empty',
      title: '连接正常，暂未提取到可见条目',
      subtitle: '可直接将腾讯文档链接发给助手调用 get_doc_content 读取正文。',
    });
  }

  const openApiStatValue = openApi.ready
    ? openApi.source === 'oauth'
      ? 'OAuth 已授权'
      : '环境变量就绪'
    : openApi.pendingOAuth
      ? '待确认回调'
      : '未配置';
  const openApiStatMeta = openApi.ready
    ? openApi.source === 'oauth'
      ? openApi.hasRefreshToken
        ? '支持自动刷新（完整读写）'
        : 'OAuth 令牌（完整读写）'
      : '环境变量鉴权（完整读写）'
    : '支持读写与检索（需开放平台应用）';

  const browserStatValue = !browser.chromeAvailable
    ? '未检测到 Chrome'
    : browser.loginWindowOpen
      ? '扫码窗口已打开'
      : browser.loggedIn
        ? '已扫码登录'
        : browser.profileInitialized
          ? '会话待验证'
          : '未登录';
  const browserStatMeta = !browser.chromeAvailable
    ? '可设 CHROME_PATH 启用'
    : '免开放平台应用（只读打开链接）';

  const children = [
    {
      type: 'row',
      gap: 8,
      align: 'center',
      children: [
        { type: 'text', text: 'OAuth 2.0 自动刷新 · 微信/QQ 浏览器扫码', size: 'xs', tone: 'muted', grow: 1 },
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
          label: '开放平台 OpenAPI',
          value: openApiStatValue,
          meta: openApiStatMeta,
          tone: openApi.ready ? 'success' : openApi.pendingOAuth ? 'accent' : 'neutral',
        },
        {
          type: 'stat',
          grow: 1,
          label: '浏览器扫码登录态',
          value: browserStatValue,
          meta: browserStatMeta,
          tone: browser.loggedIn ? 'success' : browser.profileInitialized ? 'accent' : 'neutral',
        },
      ],
    },
    {
      type: 'row',
      gap: 8,
      wrap: true,
      children: [
        {
          type: 'button',
          label: '微信/QQ 浏览器扫码登录',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'browser_login' },
        },
        {
          type: 'button',
          label: '立即诊断云盘连通性',
          variant: 'default',
          action: { type: 'dispatch', handler: 'probe' },
        },
        {
          type: 'button',
          label: '刷新状态',
          variant: 'quiet',
          action: { type: 'dispatch', handler: 'refresh' },
        },
      ],
    },
  ];

  if (openApi.pendingOAuth) {
    children.push({
      type: 'card',
      title: '等待开放平台 OAuth 授权回调',
      subtitle: openApi.pendingOAuth.loopbackListening
        ? `本地回调监听中：${openApi.pendingOAuth.redirectUri}`
        : `完成授权后请将回调地址或 code 填入下方输入框：${openApi.pendingOAuth.redirectUri}`,
      tone: 'accent',
      gap: 6,
      children: [
        {
          type: 'text',
          text: '若浏览器未自动打开授权页，请在下方展开区点击「保存并前往授权」或粘贴回调 URL。',
          size: 'xs',
          tone: 'muted',
        },
      ],
    });
  }

  children.push(
    {
      type: 'collapsible',
      title: '开放平台 OAuth 2.0 授权设置（完整读写 + 自动刷新）',
      gap: 8,
      children: [
        {
          type: 'input',
          field: 'oauthClientId',
          label: '应用 Client-Id',
          placeholder: '填入腾讯文档开放平台应用的 Client-Id（已有环境变量可留空）',
        },
        {
          type: 'input',
          field: 'oauthClientSecret',
          label: '应用 Client-Secret（仅本次换票与本地 0600 落盘，不在界面留存）',
          placeholder: '填入开放平台应用的 Client-Secret',
        },
        {
          type: 'input',
          field: 'oauthRedirectUri',
          label: '自定义回调地址 redirect_uri（留空则自动监听 127.0.0.1 回调）',
          placeholder: '默认 http://127.0.0.1:43821/callback',
        },
        {
          type: 'row',
          gap: 8,
          wrap: true,
          children: [
            {
              type: 'button',
              label: 'OAuth 开放平台授权',
              variant: 'primary',
              action: { type: 'dispatch', handler: 'oauth_login' },
            },
            {
              type: 'button',
              label: '清除 OAuth 凭据',
              variant: 'danger',
              action: {
                type: 'dispatch',
                handler: 'logout',
                payload: { clearOAuth: true, clearBrowser: false },
              },
            },
            {
              type: 'button',
              label: '清除浏览器登录态',
              variant: 'quiet',
              action: {
                type: 'dispatch',
                handler: 'logout',
                payload: { clearOAuth: false, clearBrowser: true },
              },
            },
          ],
        },
        {
          type: 'input',
          field: 'oauthCodeOrUrl',
          label: '手动授权码兜底（非本地回调域名时粘贴 code 或完整回调链接）',
          placeholder: '粘贴授权后的回调 URL（含 code=...）或原始 code',
        },
        {
          type: 'button',
          label: '提交授权码完成登录',
          variant: 'default',
          action: { type: 'dispatch', handler: 'oauth_complete' },
        },
      ],
    },
    {
      type: 'card',
      title: '最近诊断快照',
      subtitle: lastProbe?.checkedAt
        ? `检查时间：${lastProbe.checkedAt}（模式：${lastProbe.mode === 'browser' ? '浏览器扫码' : 'OpenAPI'}）`
        : '点击上方「立即诊断云盘连通性」检查授权是否有效',
      gap: 6,
      children: probeChildren,
    },
    {
      type: 'card',
      title: '快捷文档指令',
      subtitle: '一键填入对话输入框',
      gap: 6,
      children: [
        {
          type: 'button',
          label: '检索并读取腾讯文档正文',
          variant: 'default',
          action: {
            type: 'insert_text',
            text: '请先检查腾讯文档插件授权状态（auth_status），再读取我指定的腾讯文档链接或检索相关文档正文，提炼核心要点。',
          },
        },
        {
          type: 'button',
          label: '用已登录浏览器打开文档链接',
          variant: 'quiet',
          action: {
            type: 'insert_text',
            text: '请使用腾讯文档插件（mode="browser"）通过浏览器登录态打开这个 docs.qq.com 链接并提取正文 Markdown：',
          },
        },
        {
          type: 'button',
          label: '将研发结论沉淀到腾讯文档',
          variant: 'quiet',
          action: {
            type: 'insert_text',
            text: '请整理本次设计结论与待办列表，经我确认后调用 append_doc_text 追加到目标文档或用 create_document 新建归档。',
          },
        },
      ],
    },
  );

  return {
    badgeText,
    state,
    view: {
      type: 'column',
      gap: 10,
      children,
    },
  };
}

export async function activate() {}

export async function deactivate() {
  await cleanupAuthResources();
  await cleanupBrowserResources();
}

export const tools = {
  async auth_status() {
    const summary = summarizeCombinedAuthStatus();
    const hints = [];
    if (summary.activeMode === 'none') {
      hints.push('若无开放平台应用，可调用 browser_login 打开独立浏览器完成微信/QQ 扫码登录（只读打开链接）。');
      hints.push('若已有开放平台 Client-Id / Client-Secret，可调用 start_oauth_login 完成 OAuth 授权（支持自动刷新与完整读写）。');
    } else if (summary.activeMode === 'browser' && !summary.openApi.ready) {
      hints.push('当前处于浏览器扫码只读模式，可直接向 get_doc_content / get_file_metadata 传入 docs.qq.com 链接。');
    }
    return {
      ...summary,
      hints,
    };
  },

  async start_oauth_login(args = {}) {
    return startOAuthLogin({
      clientId: args.clientId,
      clientSecret: args.clientSecret,
      redirectUri: args.redirectUri,
      scope: args.scope,
    });
  },

  async complete_oauth_login(args = {}) {
    return completeOAuthLogin({
      codeOrUrl: args.codeOrUrl,
      clientId: args.clientId,
      clientSecret: args.clientSecret,
      redirectUri: args.redirectUri,
    });
  },

  async browser_login(args = {}) {
    return startBrowserLogin({
      url: args.url,
    });
  },

  async logout(args = {}) {
    const clearOAuth = args.clearOAuth !== false;
    const clearBrowser = Boolean(args.clearBrowser);
    if (clearOAuth) {
      await logoutOAuth();
    }
    if (clearBrowser) {
      await clearBrowserProfile();
    }
    return {
      ok: true,
      clearedOAuth: clearOAuth,
      clearedBrowser: clearBrowser,
      ...summarizeCombinedAuthStatus(),
    };
  },

  async list_folder(args = {}) {
    const resolvedMode = resolveReadMode(args.mode);
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 50);

    if (resolvedMode === 'browser') {
      return verifyBrowserSession({ limit });
    }

    const folderId = String(args.folderId || '/').trim() || '/';
    const data = await tencentDocsRequest('GET', `/openapi/drive/v2/folders/${encodeURIComponent(folderId)}`, {
      query: {
        listType: args.listType || 'all',
        sortType: args.sortType || 'browse',
        limit,
      },
    });
    const rawList = Array.isArray(data?.list) ? data.list : Array.isArray(data?.files) ? data.files : [];
    const files = rawList.slice(0, limit).map(normalizeFileEntry);
    return {
      authMode: 'openapi',
      folderId,
      count: files.length,
      files,
    };
  },

  async search_files(args = {}) {
    ensureOpenApiReadyForWriteOrSearch('云盘关键字搜索');
    const keyword = String(args.keyword || '').trim();
    if (!keyword) {
      throw new Error('keyword 不能为空');
    }
    const start = Math.max(Number(args.start) || 0, 0);
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 50);
    const data = await tencentDocsRequest('GET', '/openapi/drive/v2/search', {
      query: {
        searchName: keyword,
        start,
        limit,
      },
    });
    const rawList = Array.isArray(data?.list) ? data.list : Array.isArray(data?.files) ? data.files : [];
    const files = rawList.slice(0, limit).map(normalizeFileEntry);
    return {
      authMode: 'openapi',
      keyword,
      count: files.length,
      files,
    };
  },

  async get_file_metadata(args = {}) {
    const resolvedMode = resolveReadMode(args.mode);
    if (resolvedMode === 'browser') {
      const doc = await readDocViaBrowser(args.fileIdOrUrl);
      return {
        authMode: 'browser',
        fileId: doc.fileId,
        title: doc.title,
        type: doc.type,
        url: doc.url,
        ownerName: null,
        mtime: null,
        rawType: doc.type,
        ctime: null,
        isFolder: false,
      };
    }

    const fileId = await resolveFileId(args.fileIdOrUrl);
    const data = await tencentDocsRequest('GET', `/openapi/drive/v2/files/${encodeURIComponent(fileId)}/metadata`);
    const meta = data?.fileInfo || data?.metadata || data;
    return {
      authMode: 'openapi',
      ...normalizeFileEntry({ ...meta, ID: meta?.ID || meta?.fileID || fileId }),
      rawType: meta?.type || null,
      ctime: meta?.ctime || meta?.createTime || null,
      isFolder: Boolean(meta?.isFolder || meta?.type === 'folder'),
    };
  },

  async get_doc_content(args = {}) {
    const resolvedMode = resolveReadMode(args.mode);
    if (resolvedMode === 'browser') {
      const doc = await readDocViaBrowser(args.fileIdOrUrl);
      return {
        authMode: 'browser',
        fileId: doc.fileId,
        title: doc.title || '未命名文档',
        version: null,
        endIndex: null,
        url: doc.url,
        markdown: doc.markdown,
      };
    }

    const fileId = await resolveFileId(args.fileIdOrUrl);
    const data = await tencentDocsRequest('GET', `/openapi/doc/v3/${encodeURIComponent(fileId)}`);
    const parsed = docToMarkdown(data);
    return {
      authMode: 'openapi',
      fileId,
      title: parsed.title || '未命名文档',
      version: typeof data?.version === 'number' ? data.version : null,
      endIndex: parsed.endIndex,
      markdown: parsed.markdown,
    };
  },

  async export_file(args = {}) {
    ensureOpenApiReadyForWriteOrSearch('异步导出文档');
    const fileId = await resolveFileId(args.fileIdOrUrl);
    const exportType = String(args.exportType || 'docx').trim().toLowerCase() || 'docx';
    let operationId = String(args.operationId || '').trim();

    if (!operationId) {
      const startRes = await tencentDocsRequest('POST', `/openapi/drive/v2/files/${encodeURIComponent(fileId)}/async-export`, {
        form: {
          exportType,
        },
      });
      operationId = String(startRes?.operationID || startRes?.operationId || '').trim();
      if (!operationId) {
        throw new Error('腾讯文档异步导出未返回有效的 operationID');
      }
    }

    let progress = null;
    for (let attempt = 0; attempt < EXPORT_POLL_ATTEMPTS; attempt++) {
      progress = await tencentDocsRequest('GET', `/openapi/drive/v2/files/${encodeURIComponent(fileId)}/export-progress`, {
        query: {
          operationID: operationId,
        },
      });
      const statusText = String(progress?.status ?? '').toLowerCase();
      const finished = Boolean(progress?.url) || progress?.progress === 100 || statusText === 'done' || statusText === 'success' || statusText === 'completed' || statusText === '2';
      const failed = statusText === 'failed' || statusText === 'error' || statusText === '3';
      if (finished || failed) {
        break;
      }
      if (attempt < EXPORT_POLL_ATTEMPTS - 1) {
        await sleep(EXPORT_POLL_DELAY_MS);
      }
    }

    return {
      authMode: 'openapi',
      fileId,
      operationId,
      exportType,
      status: progress?.status ?? null,
      progress: progress?.progress ?? null,
      downloadUrl: progress?.url || null,
    };
  },

  async create_document(args = {}) {
    ensureOpenApiReadyForWriteOrSearch('新建在线文档');
    const title = String(args.title || '').trim();
    if (!title) {
      throw new Error('title 不能为空');
    }
    const type = String(args.type || 'doc').trim() || 'doc';
    const form = {
      title,
      type,
    };
    const folderId = String(args.folderId || '').trim();
    if (folderId) {
      form.folderID = folderId;
    }
    const data = await tencentDocsRequest('POST', '/openapi/drive/v2/files', { form });
    return {
      authMode: 'openapi',
      ok: true,
      ...normalizeFileEntry({
        ...data,
        title: data?.title || title,
        type: data?.type || type,
      }),
    };
  },

  async append_doc_text(args = {}) {
    ensureOpenApiReadyForWriteOrSearch('向文档追加文本');
    const text = String(args.text || '');
    if (!text.trim()) {
      throw new Error('text 不能为空');
    }
    const fileId = await resolveFileId(args.fileIdOrUrl);
    const current = await tencentDocsRequest('GET', `/openapi/doc/v3/${encodeURIComponent(fileId)}`);
    const parsedDoc = docToMarkdown(current);
    const version = typeof current?.version === 'number' ? current.version : 0;

    let insertIndex;
    if (typeof args.index === 'number' && Number.isFinite(args.index) && args.index >= 0) {
      insertIndex = Math.trunc(args.index);
    } else {
      insertIndex = parsedDoc.endIndex > 0 ? Math.max(parsedDoc.endIndex - 1, 0) : 0;
    }

    const lines = text.split(/\r?\n/);
    const chunks = [];
    for (let i = 0; i < lines.length; i++) {
      chunks.push(`\n${lines[i]}`);
    }
    const combinedText = chunks.join('');
    const requests = [
      {
        insertText: {
          text: combinedText,
          location: {
            index: insertIndex,
          },
        },
      },
    ];
    if (requests.length > MAX_BATCH_REQUESTS) {
      throw new Error(`单次 batchUpdate 请求数不得超过 ${MAX_BATCH_REQUESTS}`);
    }

    const updateRes = await tencentDocsRequest('POST', `/openapi/doc/v3/${encodeURIComponent(fileId)}:batchUpdate`, {
      json: {
        version,
        requests,
      },
    });

    return {
      authMode: 'openapi',
      ok: true,
      fileId,
      previousVersion: version,
      newVersion: typeof updateRes?.version === 'number' ? updateRes.version : version + 1,
      insertIndex,
      appendedLength: combinedText.length,
    };
  },
};

function readFieldInput(payload, prevState, key) {
  const fromPayload = payload && typeof payload === 'object' ? payload[key] : undefined;
  const fromPayloadState = payload?.state && typeof payload.state === 'object' ? payload.state[key] : undefined;
  const fromPrevState = prevState && typeof prevState === 'object' ? prevState[key] : undefined;
  return String(fromPayload ?? fromPayloadState ?? fromPrevState ?? '').trim();
}

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      return buildTencentDocsPanelResult(state);
    },

    async action(handler, payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      const cleanState = stripSensitiveFormState(prevState);

      if (handler === 'refresh') {
        const rendered = buildTencentDocsPanelResult(cleanState);
        return {
          ...rendered,
          toast: '已刷新腾讯文档授权状态',
        };
      }

      if (handler === 'browser_login') {
        try {
          const res = await tools.browser_login({
            url: payload?.url,
          });
          const rendered = buildTencentDocsPanelResult(cleanState);
          return {
            ...rendered,
            toast: res.message,
          };
        } catch (err) {
          const safeErr = sanitizeTencentDocsMessage(err?.message || err);
          const rendered = buildTencentDocsPanelResult(cleanState);
          return {
            ...rendered,
            toast: `启动登录浏览器失败：${safeErr}`,
          };
        }
      }

      if (handler === 'oauth_login') {
        const clientId = readFieldInput(payload, prevState, 'oauthClientId');
        const clientSecret = readFieldInput(payload, prevState, 'oauthClientSecret');
        const redirectUri = readFieldInput(payload, prevState, 'oauthRedirectUri');
        const nextState = stripSensitiveFormState({
          ...cleanState,
          oauthClientId: clientId,
          oauthRedirectUri: redirectUri,
        });
        try {
          const started = await tools.start_oauth_login({
            clientId,
            clientSecret,
            redirectUri,
          });
          nextState.oauthRedirectUri = started.redirectUri;
          const rendered = buildTencentDocsPanelResult(nextState);
          return {
            ...rendered,
            openUrl: started.authorizeUrl,
            toast: started.loopbackListening
              ? '已生成授权链接并启动本地回调监听，请在浏览器中完成确认。'
              : '已打开腾讯文档授权页，完成后请将回调 URL 或 code 填入下方提交。',
          };
        } catch (err) {
          const safeErr = sanitizeTencentDocsMessage(err?.message || err);
          const rendered = buildTencentDocsPanelResult(nextState);
          return {
            ...rendered,
            toast: `发起 OAuth 授权失败：${safeErr}`,
          };
        }
      }

      if (handler === 'oauth_complete') {
        const clientId = readFieldInput(payload, prevState, 'oauthClientId');
        const clientSecret = readFieldInput(payload, prevState, 'oauthClientSecret');
        const redirectUri = readFieldInput(payload, prevState, 'oauthRedirectUri');
        const codeOrUrl = readFieldInput(payload, prevState, 'oauthCodeOrUrl');
        const nextState = stripSensitiveFormState({
          ...cleanState,
          oauthClientId: clientId,
          oauthRedirectUri: redirectUri,
        });
        try {
          await tools.complete_oauth_login({
            codeOrUrl,
            clientId,
            clientSecret,
            redirectUri,
          });
          const rendered = buildTencentDocsPanelResult(nextState);
          return {
            ...rendered,
            toast: '腾讯文档开放平台 OAuth 授权成功，已保存并支持自动刷新。',
          };
        } catch (err) {
          const safeErr = sanitizeTencentDocsMessage(err?.message || err);
          const rendered = buildTencentDocsPanelResult(nextState);
          return {
            ...rendered,
            toast: `完成 OAuth 授权失败：${safeErr}`,
          };
        }
      }

      if (handler === 'logout') {
        const clearOAuth = payload?.clearOAuth !== false;
        const clearBrowser = Boolean(payload?.clearBrowser);
        await tools.logout({ clearOAuth, clearBrowser });
        const nextState = stripSensitiveFormState({
          ...cleanState,
          lastProbe: null,
        });
        const rendered = buildTencentDocsPanelResult(nextState);
        return {
          ...rendered,
          toast: clearBrowser && !clearOAuth
            ? '已清空腾讯文档独立浏览器登录态'
            : clearBrowser && clearOAuth
              ? '已退出 OAuth 并清空浏览器登录态'
              : '已退出并清除开放平台 OAuth 凭据',
        };
      }

      if (handler !== 'probe') {
        return buildTencentDocsPanelResult(cleanState);
      }

      const checkedAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
      try {
        const res = await tools.list_folder({ limit: 10, mode: payload?.mode || 'auto' });
        const nextState = stripSensitiveFormState({
          ...cleanState,
          lastProbe: {
            ok: true,
            mode: res.authMode || 'openapi',
            checkedAt,
            count: res.count,
            files: (res.files || []).slice(0, 5).map((f) => ({
              title: f.title,
              type: f.type,
              ownerName: f.ownerName,
              url: f.url || null,
            })),
          },
        });
        const rendered = buildTencentDocsPanelResult(nextState);
        const modeLabel = res.authMode === 'browser' ? '浏览器登录态' : '开放平台 OpenAPI';
        return {
          ...rendered,
          toast: `腾讯文档（${modeLabel}）连通成功，共发现 ${res.count} 个条目`,
        };
      } catch (err) {
        const safeErr = sanitizeTencentDocsMessage(err?.message || err);
        const nextState = stripSensitiveFormState({
          ...cleanState,
          lastProbe: {
            ok: false,
            checkedAt,
            error: safeErr,
          },
        });
        const rendered = buildTencentDocsPanelResult(nextState);
        return {
          ...rendered,
          toast: `腾讯文档诊断未通过：${safeErr}`,
        };
      }
    },
  },
};
