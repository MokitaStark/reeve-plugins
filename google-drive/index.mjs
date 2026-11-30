import {
  cleanupAuthResources,
  completeOAuthLogin,
  getGoogleAccessToken,
  inspectGoogleAuthStatus,
  logoutOAuth,
  sanitizeGoogleMessage,
  startOAuthLogin,
} from './auth.mjs';

const DEFAULT_DRIVE_BASE = 'https://www.googleapis.com/drive/v3';
const DEFAULT_DOCS_BASE = 'https://docs.googleapis.com/v1';
const DEFAULT_SHEETS_BASE = 'https://sheets.googleapis.com/v4';
const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;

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

function assertSafeHttpBaseUrl(rawUrl, label = 'API Base URL') {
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
    throw new Error(`${label} 禁止指向云厂商元数据地址或保留地址`);
  }
  if (u.protocol === 'https:') {
    return u.toString().replace(/\/+$/, '');
  }
  if (u.protocol === 'http:' && isLoopbackHost(host)) {
    return u.toString().replace(/\/+$/, '');
  }
  throw new Error(`${label} 仅支持 HTTPS（仅本机回环地址允许 HTTP）`);
}

function buildSafeHttpUrl(baseUrl, apiPath, label = 'API Base URL') {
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

function getApiBases() {
  return {
    drive: assertSafeHttpBaseUrl(process.env.GOOGLE_DRIVE_API_BASE_URL || DEFAULT_DRIVE_BASE, 'GOOGLE_DRIVE_API_BASE_URL'),
    docs: assertSafeHttpBaseUrl(process.env.GOOGLE_DOCS_API_BASE_URL || DEFAULT_DOCS_BASE, 'GOOGLE_DOCS_API_BASE_URL'),
    sheets: assertSafeHttpBaseUrl(process.env.GOOGLE_SHEETS_API_BASE_URL || DEFAULT_SHEETS_BASE, 'GOOGLE_SHEETS_API_BASE_URL'),
  };
}

/**
 * 解析 Google Drive / Docs / Sheets 链接或裸 fileId。
 */
export function parseGoogleDriveRef(raw) {
  const input = String(raw || '').trim();
  if (!input) {
    throw new Error('Google 文件 ID 或链接不能为空');
  }
  if (/^https?:\/\//i.test(input)) {
    let u;
    try {
      u = new URL(input);
    } catch {
      throw new Error('Google Drive 链接格式无效');
    }
    const host = u.hostname.toLowerCase();
    if (host !== 'docs.google.com' && host !== 'drive.google.com') {
      throw new Error('仅支持官方 docs.google.com 或 drive.google.com 链接');
    }
    const match = u.pathname.match(/\/d\/([A-Za-z0-9_-]+)/);
    if (match && match[1]) {
      return {
        fileId: decodeURIComponent(match[1]),
        kind: u.pathname.includes('/spreadsheets/')
          ? 'sheet'
          : u.pathname.includes('/document/')
            ? 'doc'
            : 'drive',
      };
    }
    const queryId = u.searchParams.get('id');
    if (queryId) {
      return { fileId: queryId, kind: 'drive' };
    }
    throw new Error('无法从该 Google 链接中提取文件 ID');
  }
  return {
    fileId: input,
    kind: 'raw',
  };
}

function paragraphElementsToText(elements) {
  if (!Array.isArray(elements)) return '';
  return elements
    .map((el) => {
      if (el?.textRun?.content) return el.textRun.content;
      if (el?.person?.personProperties?.email) return `@${el.person.personProperties.email}`;
      return '';
    })
    .join('');
}

function headingPrefix(namedStyleType) {
  const map = {
    TITLE: '# ',
    SUBTITLE: '## ',
    HEADING_1: '# ',
    HEADING_2: '## ',
    HEADING_3: '### ',
    HEADING_4: '#### ',
    HEADING_5: '##### ',
    HEADING_6: '###### ',
  };
  return map[String(namedStyleType || '').toUpperCase()] || '';
}

/** 将 Google Docs v1 JSON 结构转换为简洁 Markdown 与结束索引。 */
export function googleDocToMarkdown(doc = {}) {
  const title = String(doc?.title || '').trim();
  const content = Array.isArray(doc?.body?.content) ? doc.body.content : [];
  const blocks = [];
  let maxEndIndex = 1;

  for (const elem of content) {
    if (typeof elem?.endIndex === 'number' && elem.endIndex > maxEndIndex) {
      maxEndIndex = elem.endIndex;
    }
    if (elem?.paragraph) {
      const rawText = paragraphElementsToText(elem.paragraph.elements).replace(/\r?\n+$/, '');
      if (!rawText.trim()) continue;
      const prefix = headingPrefix(elem.paragraph.paragraphStyle?.namedStyleType);
      if (prefix) {
        blocks.push(`${prefix}${rawText.trim()}`);
      } else if (elem.paragraph.bullet) {
        blocks.push(`- ${rawText.trimStart()}`);
      } else {
        blocks.push(rawText);
      }
    } else if (elem?.table && Array.isArray(elem.table.tableRows)) {
      const rows = elem.table.tableRows.map((row) =>
        (row.tableCells || []).map((cell) =>
          (cell.content || [])
            .map((c) => (c.paragraph ? paragraphElementsToText(c.paragraph.elements).trim() : ''))
            .filter(Boolean)
            .join(' ')
            .replace(/\|/g, '\\|'),
        ),
      );
      if (rows.length > 0) {
        const cols = Math.max(...rows.map((r) => r.length), 1);
        const fmt = (r) => `| ${Array.from({ length: cols }, (_, i) => r[i] || '').join(' | ')} |`;
        const divider = `| ${Array.from({ length: cols }, () => '---').join(' | ')} |`;
        blocks.push([fmt(rows[0]), divider, ...rows.slice(1).map(fmt)].join('\n'));
      }
    }
  }

  return {
    title,
    endIndex: maxEndIndex,
    markdown: blocks.join('\n\n'),
  };
}

async function googleRequest(service, method, apiPath, options = {}, retried = false) {
  const auth = await getGoogleAccessToken({ forceRefresh: false });
  const bases = getApiBases();
  const baseUrl = bases[service];
  const url = buildSafeHttpUrl(baseUrl, apiPath, `GOOGLE_${service.toUpperCase()}_API_BASE_URL`);
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }
  }

  const headers = {
    Authorization: `Bearer ${auth.accessToken}`,
    Accept: 'application/json',
    'User-Agent': 'Reeve-GoogleDrive-Plugin/1.1',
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
    throw new Error(`Google API 网络请求失败：${sanitizeGoogleMessage(err?.message || err)}`);
  }

  const parsed = await readBoundedJson(res);
  if (res.status === 401 && !retried && auth.canRefresh) {
    await getGoogleAccessToken({ forceRefresh: true });
    return googleRequest(service, method, apiPath, options, true);
  }
  if (!res.ok) {
    const detail = parsed?.error?.message || parsed?.error_description || res.statusText || '请求失败';
    throw new Error(`Google API 错误 (${res.status})：${sanitizeGoogleMessage(detail)}`);
  }
  return parsed || {};
}

function stripSensitiveState(rawState) {
  const out = rawState && typeof rawState === 'object' ? { ...rawState } : {};
  out.oauthClientSecret = '';
  out.oauthCodeOrUrl = '';
  return out;
}

function readFieldInput(payload, prevState, key) {
  const v = payload?.[key] ?? payload?.state?.[key] ?? prevState?.[key] ?? '';
  return String(v).trim();
}

function formatMimeMeta(mimeType) {
  const m = String(mimeType || '').toLowerCase();
  if (m.includes('document')) return 'Docs';
  if (m.includes('spreadsheet')) return 'Sheets';
  if (m.includes('presentation')) return 'Slides';
  if (m.includes('folder')) return '文件夹';
  return '文件';
}

function buildGooglePanelResult(rawState = {}) {
  const state = stripSensitiveState(rawState);
  const auth = inspectGoogleAuthStatus();
  const lastProbe = state?.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

  let badgeText = auth.ready ? '凭据就绪' : auth.pendingOAuth ? '待授权回调' : '待配置';
  let badgeTone = auth.ready || auth.pendingOAuth ? 'accent' : 'warning';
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
      title: auth.ready ? '尚未验证 Google Drive 连通性' : '尚未完成 Google 授权',
      subtitle: auth.ready
        ? '点击「立即诊断云盘连通性」列举最近文档与表格。'
        : '配置 GOOGLE_ACCESS_TOKEN，或展开下方填入 OAuth Client ID / Secret 完成本地回调授权。',
    });
  } else if (!lastProbe.ok) {
    probeChildren.push({
      type: 'text',
      text: `诊断未通过：${lastProbe.error || '未知错误'}`,
      size: 'sm',
      tone: 'danger',
    });
  } else if (Array.isArray(lastProbe.files) && lastProbe.files.length > 0) {
    for (const f of lastProbe.files) {
      probeChildren.push({
        type: 'list_item',
        title: f.name || '未命名文件',
        subtitle: f.modifiedTime || 'Google 云盘条目',
        meta: formatMimeMeta(f.mimeType),
        tone: 'default',
      });
    }
  } else {
    probeChildren.push({
      type: 'empty',
      title: '连接正常，云盘暂无可见文件',
      subtitle: '可通过 create_doc 创建新文档或调整搜索条件。',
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
            { type: 'text', text: 'Drive v3 · Docs v1 · Sheets v4（OAuth 自动刷新）', size: 'xs', tone: 'muted', grow: 1 },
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
              label: 'OAuth 授权状态',
              value: auth.ready ? (auth.hasEnvToken ? '环境变量就绪' : 'OAuth 已授权') : '未配置',
              meta: auth.hasRefreshToken ? '支持 refresh_token 自动续期' : '需授权或设 GOOGLE_ACCESS_TOKEN',
              tone: auth.ready ? 'success' : 'warning',
            },
            {
              type: 'stat',
              grow: 1,
              label: '最近探测条目',
              value: lastProbe?.ok ? String(lastProbe.count ?? 0) : '—',
              meta: lastProbe?.checkedAt ? `检查于 ${lastProbe.checkedAt}` : '点击下方诊断连通性',
              tone: lastProbe ? (lastProbe.ok ? 'accent' : 'danger') : 'neutral',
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
              label: '立即诊断云盘连通性',
              variant: 'primary',
              action: { type: 'dispatch', handler: 'probe' },
            },
            {
              type: 'button',
              label: '刷新授权状态',
              variant: 'quiet',
              action: { type: 'dispatch', handler: 'refresh' },
            },
          ],
        },
        {
          type: 'collapsible',
          title: 'Google OAuth 2.0 授权设置（支持自动刷新）',
          gap: 8,
          children: [
            {
              type: 'input',
              field: 'oauthClientId',
              label: 'OAuth Client ID',
              placeholder: '填入 Google Cloud OAuth Client ID（已有环境变量可留空）',
            },
            {
              type: 'input',
              field: 'oauthClientSecret',
              label: 'OAuth Client Secret（仅本地 0600 落盘，不在界面状态留存）',
              placeholder: '填入 Google Cloud OAuth Client Secret',
            },
            {
              type: 'input',
              field: 'oauthRedirectUri',
              label: '自定义回调地址（留空默认监听 127.0.0.1:43822/callback）',
              placeholder: 'http://127.0.0.1:43822/callback',
            },
            {
              type: 'row',
              gap: 8,
              wrap: true,
              children: [
                {
                  type: 'button',
                  label: '发起 Google OAuth 授权',
                  variant: 'primary',
                  action: { type: 'dispatch', handler: 'oauth_login' },
                },
                {
                  type: 'button',
                  label: '退出并清除 OAuth 凭据',
                  variant: 'danger',
                  action: { type: 'dispatch', handler: 'logout' },
                },
              ],
            },
            {
              type: 'input',
              field: 'oauthCodeOrUrl',
              label: '手动授权码兜底',
              placeholder: '粘贴回跳 URL（含 code=...）或原始 code',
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
          subtitle: lastProbe?.checkedAt ? `检查时间：${lastProbe.checkedAt}` : '点击上方按钮浏览最近 Google 云盘文档',
          gap: 6,
          children: probeChildren,
        },
        {
          type: 'card',
          title: '快捷 Google Workspace 指令',
          subtitle: '一键填入对话输入框',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '检索并阅读 Google Docs 文档',
              variant: 'default',
              action: {
                type: 'insert_text',
                text: '请调用 Google Drive 插件的 search_files 搜索与当前需求相关的文档，再用 read_doc 读取正文总结核心要求。',
              },
            },
            {
              type: 'button',
              label: '读取或追加 Google Sheets 数据',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 Google Drive 插件的 read_sheet 读取目标表格范围并分析数据：',
              },
            },
          ],
        },
      ],
    },
  };
}

export async function activate() {}
export async function deactivate() {
  await cleanupAuthResources();
}

export const tools = {
  async auth_status() {
    return inspectGoogleAuthStatus();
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

  async logout() {
    await logoutOAuth();
    return {
      ok: true,
      ...inspectGoogleAuthStatus(),
    };
  },

  async search_files(args = {}) {
    const rawQuery = String(args.query || '').trim();
    const pageSize = Math.min(Math.max(Number(args.pageSize) || 20, 1), 100);
    let q = 'trashed = false';
    if (rawQuery) {
      const looksLikeDriveQuery = /\b(?:trashed\s*[!=]=|mimeType\s*(?:[!=]=|contains)|name\s*(?:[!=]=|contains)|fullText\s+contains|in\s+parents)\b/i.test(rawQuery);
      const escaped = rawQuery.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
      q = looksLikeDriveQuery ? rawQuery : `trashed = false and name contains '${escaped}'`;
    }
    const data = await googleRequest('drive', 'GET', '/files', {
      query: {
        q,
        pageSize,
        fields: 'files(id,name,mimeType,webViewLink,modifiedTime)',
      },
    });
    const files = Array.isArray(data?.files) ? data.files : [];
    return {
      count: files.length,
      files: files.map((f) => ({
        id: f.id,
        name: f.name || '',
        mimeType: f.mimeType || '',
        url: f.webViewLink || null,
        modifiedTime: f.modifiedTime || null,
      })),
    };
  },

  async read_doc(args = {}) {
    const ref = parseGoogleDriveRef(args.documentIdOrUrl);
    const data = await googleRequest('docs', 'GET', `/documents/${encodeURIComponent(ref.fileId)}`);
    const parsed = googleDocToMarkdown(data);
    return {
      documentId: data.documentId || ref.fileId,
      title: parsed.title || 'Untitled Document',
      revisionId: data.revisionId || null,
      endIndex: parsed.endIndex,
      markdown: parsed.markdown,
    };
  },

  async append_doc_text(args = {}) {
    const text = String(args.text || '');
    if (!text.trim()) throw new Error('text 不能为空');
    const ref = parseGoogleDriveRef(args.documentIdOrUrl);

    let insertIndex;
    if (typeof args.index === 'number' && Number.isFinite(args.index) && args.index >= 1) {
      insertIndex = Math.trunc(args.index);
    } else {
      const current = await googleRequest('docs', 'GET', `/documents/${encodeURIComponent(ref.fileId)}`);
      const parsed = googleDocToMarkdown(current);
      insertIndex = Math.max(parsed.endIndex - 1, 1);
    }

    const res = await googleRequest(
      'docs',
      'POST',
      `/documents/${encodeURIComponent(ref.fileId)}:batchUpdate`,
      {
        body: {
          requests: [
            {
              insertText: {
                text: `\n${text}`,
                location: { index: insertIndex },
              },
            },
          ],
        },
      },
    );
    return {
      ok: true,
      documentId: res.documentId || ref.fileId,
      insertIndex,
      appendedLength: text.length + 1,
    };
  },

  async read_sheet(args = {}) {
    const ref = parseGoogleDriveRef(args.spreadsheetIdOrUrl);
    const range = String(args.range || '').trim();
    if (!range) throw new Error('range 不能为空');
    const data = await googleRequest(
      'sheets',
      'GET',
      `/spreadsheets/${encodeURIComponent(ref.fileId)}/values/${encodeURIComponent(range)}`,
    );
    const values = Array.isArray(data?.values) ? data.values : [];
    return {
      spreadsheetId: ref.fileId,
      range: data.range || range,
      rowCount: values.length,
      values,
    };
  },

  async append_sheet_rows(args = {}) {
    const ref = parseGoogleDriveRef(args.spreadsheetIdOrUrl);
    const range = String(args.range || '').trim();
    if (!range || !Array.isArray(args.values) || args.values.length === 0) {
      throw new Error('range 与非空二维数组 values 均为必填');
    }
    const res = await googleRequest(
      'sheets',
      'POST',
      `/spreadsheets/${encodeURIComponent(ref.fileId)}/values/${encodeURIComponent(range)}:append`,
      {
        query: { valueInputOption: args.userEntered === true ? 'USER_ENTERED' : 'RAW' },
        body: { values: args.values },
      },
    );
    return {
      ok: true,
      spreadsheetId: ref.fileId,
      updatedRange: res?.updates?.updatedRange || range,
      updatedRows: res?.updates?.updatedRows ?? args.values.length,
    };
  },

  async create_doc(args = {}) {
    const title = String(args.title || '').trim();
    if (!title) throw new Error('title 不能为空');
    const data = await googleRequest('docs', 'POST', '/documents', {
      body: { title },
    });
    const docId = data.documentId || null;
    return {
      ok: true,
      documentId: docId,
      title: data.title || title,
      url: docId ? `https://docs.google.com/document/d/${docId}/edit` : null,
    };
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      return buildGooglePanelResult(state);
    },

    async action(handler, payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      const cleanState = stripSensitiveState(prevState);

      if (handler === 'refresh') {
        const rendered = buildGooglePanelResult(cleanState);
        return { ...rendered, toast: '已刷新 Google 授权状态' };
      }

      if (handler === 'oauth_login') {
        const clientId = readFieldInput(payload, prevState, 'oauthClientId');
        const clientSecret = readFieldInput(payload, prevState, 'oauthClientSecret');
        const redirectUri = readFieldInput(payload, prevState, 'oauthRedirectUri');
        const nextState = stripSensitiveState({
          ...cleanState,
          oauthClientId: clientId,
          oauthRedirectUri: redirectUri,
        });
        try {
          const started = await tools.start_oauth_login({ clientId, clientSecret, redirectUri });
          nextState.oauthRedirectUri = started.redirectUri;
          const rendered = buildGooglePanelResult(nextState);
          return {
            ...rendered,
            openUrl: started.authorizeUrl,
            toast: '已打开 Google OAuth 授权页并监听本地回调。',
          };
        } catch (err) {
          const rendered = buildGooglePanelResult(nextState);
          return {
            ...rendered,
            toast: `发起 Google OAuth 失败：${sanitizeGoogleMessage(err?.message || err)}`,
          };
        }
      }

      if (handler === 'oauth_complete') {
        const clientId = readFieldInput(payload, prevState, 'oauthClientId');
        const clientSecret = readFieldInput(payload, prevState, 'oauthClientSecret');
        const redirectUri = readFieldInput(payload, prevState, 'oauthRedirectUri');
        const codeOrUrl = readFieldInput(payload, prevState, 'oauthCodeOrUrl');
        const nextState = stripSensitiveState({
          ...cleanState,
          oauthClientId: clientId,
          oauthRedirectUri: redirectUri,
        });
        try {
          await tools.complete_oauth_login({ codeOrUrl, clientId, clientSecret, redirectUri });
          const rendered = buildGooglePanelResult(nextState);
          return {
            ...rendered,
            toast: 'Google OAuth 授权成功，支持自动刷新。',
          };
        } catch (err) {
          const rendered = buildGooglePanelResult(nextState);
          return {
            ...rendered,
            toast: `完成 Google 授权失败：${sanitizeGoogleMessage(err?.message || err)}`,
          };
        }
      }

      if (handler === 'logout') {
        await tools.logout();
        const rendered = buildGooglePanelResult(stripSensitiveState({ ...cleanState, lastProbe: null }));
        return { ...rendered, toast: '已退出并清除 Google OAuth 本地凭据' };
      }

      if (handler !== 'probe') {
        return buildGooglePanelResult(cleanState);
      }

      const checkedAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
      try {
        const res = await tools.search_files({ pageSize: 10 });
        const nextState = stripSensitiveState({
          ...cleanState,
          lastProbe: {
            ok: true,
            checkedAt,
            count: res.count,
            files: (res.files || []).slice(0, 5),
          },
        });
        const rendered = buildGooglePanelResult(nextState);
        return {
          ...rendered,
          toast: `Google Drive 连通成功，共发现 ${res.count} 个条目`,
        };
      } catch (err) {
        const safeErr = sanitizeGoogleMessage(err?.message || err);
        const nextState = stripSensitiveState({
          ...cleanState,
          lastProbe: { ok: false, checkedAt, error: safeErr },
        });
        const rendered = buildGooglePanelResult(nextState);
        return {
          ...rendered,
          toast: `Google Drive 诊断未通过：${safeErr}`,
        };
      }
    },
  },
};
