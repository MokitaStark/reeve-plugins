import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

let pluginContext = null;

function projectRootFrom(ctx) {
  return ctx?.project?.rootPath || pluginContext?.project?.rootPath || '';
}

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

function assertSafeHttpBaseUrl(rawUrl, label = 'SENTRY_BASE_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'SENTRY_BASE_URL') {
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

function redactText(text) {
  let msg = String(text || '');
  const token = String(process.env.SENTRY_AUTH_TOKEN || '').trim();
  if (token.length >= 4) {
    msg = msg.split(token).join('***');
  }
  return msg
    .replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]+/gi, '$1***')
    .replace(/((?:token|api[_-]?key|secret|password)\s*[=:]\s*)[^\s'",;]+/gi, '$1***');
}

function resolveSafeWorkspaceReadFile(rootPath, ...relSegments) {
  const base = path.resolve(rootPath);
  const realRoot = existsSync(base) ? realpathSync(base) : base;
  const candidate = path.resolve(base, ...relSegments);
  const rel = path.relative(base, candidate);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  let st;
  try {
    st = lstatSync(candidate);
  } catch {
    return null;
  }
  if (st.isSymbolicLink()) {
    try {
      const realTarget = realpathSync(candidate);
      const relReal = path.relative(realRoot, realTarget);
      if (relReal.startsWith('..') || path.isAbsolute(relReal)) return null;
      return realTarget;
    } catch {
      return null;
    }
  }
  if (!st.isFile()) return null;
  try {
    const realTarget = realpathSync(candidate);
    const relReal = path.relative(realRoot, realTarget);
    if (relReal.startsWith('..') || path.isAbsolute(relReal)) return null;
    return realTarget;
  } catch {
    return null;
  }
}

async function readLocalSentryHints(rootPath) {
  const hints = { org: '', project: '' };
  if (!rootPath) return hints;
  for (const file of ['.sentryclirc', '.env.local', '.env']) {
    try {
      const safePath = resolveSafeWorkspaceReadFile(rootPath, file);
      if (!safePath) continue;
      const content = await readFile(safePath, 'utf8');
      const orgM = content.match(/^\s*(?:org|SENTRY_ORG)\s*=\s*["']?([^\s"'\r\n]+)["']?/m);
      const projM = content.match(/^\s*(?:project|SENTRY_PROJECT)\s*=\s*["']?([^\s"'\r\n]+)["']?/m);
      if (orgM?.[1] && !hints.org) hints.org = orgM[1].trim();
      if (projM?.[1] && !hints.project) hints.project = projM[1].trim();
    } catch {
      // 忽略不存在的文件
    }
  }
  return hints;
}

/** 规范化 Sentry API 基址，对缺失 `/api/0` 的自定义自建地址自动安全补齐 `/api/0`。 */
export function resolveSentryBaseUrl(rawUrl = process.env.SENTRY_BASE_URL) {
  const safe = assertSafeHttpBaseUrl(rawUrl || 'https://sentry.io/api/0', 'SENTRY_BASE_URL');
  const parsed = new URL(safe);
  if (!/\/api\/\d+(?:\/|$)/i.test(parsed.pathname)) {
    return `${safe}/api/0`;
  }
  return safe;
}

async function sentryRequest(_args, method, apiPath, options = {}) {
  const token = String(process.env.SENTRY_AUTH_TOKEN || '').trim();
  if (!token) {
    throw new Error('缺少 Sentry 访问令牌，请配置环境变量 SENTRY_AUTH_TOKEN');
  }
  const base = resolveSentryBaseUrl(process.env.SENTRY_BASE_URL);
  const url = buildSafeHttpUrl(base, apiPath, 'SENTRY_BASE_URL');
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
  }
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'User-Agent': 'Reeve-Sentry-Plugin/1.0',
  };
  let body;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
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
    throw new Error(`Sentry 网络请求失败：${redactText(err?.message || err)}`);
  }
  const text = await readBoundedText(res);
  let parsed = null;
  if (text && text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      if (res.ok) {
        throw new Error(`Sentry API 返回了非 JSON 响应 (HTTP ${res.status})`);
      }
      parsed = null;
    }
  }
  if (!res.ok) {
    const msg = (parsed && typeof parsed === 'object' && (parsed.detail || parsed.message)) || res.statusText;
    throw new Error(`Sentry API 错误 (${res.status})：${redactText(msg)}`);
  }
  return parsed;
}

function extractFrames(eventData) {
  const entries = Array.isArray(eventData?.entries) ? eventData.entries : [];
  const exEntry = entries.find((e) => e.type === 'exception');
  const values = exEntry?.data?.values || [];
  const frames = [];
  for (const val of values) {
    const rawFrames = val?.stacktrace?.frames || [];
    for (const f of rawFrames.slice(-15)) {
      frames.push({
        exceptionType: val.type || null,
        filename: f.filename || f.absPath || null,
        function: f.function || null,
        lineNo: f.lineNo ?? null,
        colNo: f.colNo ?? null,
        inApp: Boolean(f.inApp),
      });
    }
  }
  return frames;
}

export async function activate(context) {
  pluginContext = context || null;
}

export async function deactivate() {
  pluginContext = null;
}

export const tools = {
  async list_projects(args = {}, ctx = {}) {
    const hints = await readLocalSentryHints(projectRootFrom(ctx));
    const org = String(args.org || process.env.SENTRY_ORG || hints.org || '').trim();
    const apiPath = org ? `/organizations/${encodeURIComponent(org)}/projects/` : '/projects/';
    const data = await sentryRequest(args, 'GET', apiPath, { hintUrl: hints.url });
    const list = Array.isArray(data) ? data : [];
    return {
      org: org || null,
      count: list.length,
      projects: list.map((p) => ({
        id: p.id,
        slug: p.slug,
        name: p.name,
        platform: p.platform || null,
        organization: p.organization?.slug || org || null,
      })),
    };
  },

  async list_issues(args = {}, ctx = {}) {
    const hints = await readLocalSentryHints(projectRootFrom(ctx));
    const org = String(args.org || process.env.SENTRY_ORG || hints.org || '').trim();
    const project = String(args.project || process.env.SENTRY_PROJECT || hints.project || '').trim();
    if (!org) throw new Error('缺少 Sentry 组织 slug（org 或 SENTRY_ORG）');
    const apiPath = project
      ? `/projects/${encodeURIComponent(org)}/${encodeURIComponent(project)}/issues/`
      : `/organizations/${encodeURIComponent(org)}/issues/`;
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
    const data = await sentryRequest(args, 'GET', apiPath, {
      hintUrl: hints.url,
      query: {
        query: args.query ?? 'is:unresolved',
        limit,
      },
    });
    const list = Array.isArray(data) ? data : [];
    return {
      org,
      project: project || null,
      count: list.length,
      issues: list.map((i) => ({
        id: i.id,
        shortId: i.shortId,
        title: redactText(i.title),
        culprit: i.culprit || null,
        level: i.level || null,
        status: i.status || null,
        count: i.count || '0',
        userCount: i.userCount ?? 0,
        lastSeen: i.lastSeen || null,
        permalink: i.permalink || null,
      })),
    };
  },

  async get_issue_details(args = {}, ctx = {}) {
    const issueId = String(args.issueId || '').trim();
    if (!issueId) throw new Error('issueId 不能为空');
    const hints = await readLocalSentryHints(projectRootFrom(ctx));
    const [issue, latest] = await Promise.all([
      sentryRequest(args, 'GET', `/issues/${encodeURIComponent(issueId)}/`, { hintUrl: hints.url }),
      sentryRequest(args, 'GET', `/issues/${encodeURIComponent(issueId)}/events/latest/`, {
        hintUrl: hints.url,
      }).catch(() => null),
    ]);
    return {
      id: issue.id,
      shortId: issue.shortId,
      title: redactText(issue.title),
      status: issue.status,
      level: issue.level,
      culprit: issue.culprit || null,
      count: issue.count,
      userCount: issue.userCount ?? 0,
      firstSeen: issue.firstSeen || null,
      lastSeen: issue.lastSeen || null,
      permalink: issue.permalink || null,
      latestEventId: latest?.eventID || latest?.id || null,
      stackFrames: latest ? extractFrames(latest) : [],
    };
  },

  async list_releases(args = {}, ctx = {}) {
    const hints = await readLocalSentryHints(projectRootFrom(ctx));
    const org = String(args.org || process.env.SENTRY_ORG || hints.org || '').trim();
    if (!org) throw new Error('缺少 Sentry 组织 slug（org 或 SENTRY_ORG）');
    const project = String(args.project || process.env.SENTRY_PROJECT || hints.project || '').trim();
    const limit = Math.min(Math.max(Number(args.limit) || 15, 1), 50);
    const data = await sentryRequest(
      args,
      'GET',
      `/organizations/${encodeURIComponent(org)}/releases/`,
      {
        hintUrl: hints.url,
        query: { project: project || undefined, per_page: limit },
      },
    );
    const list = Array.isArray(data) ? data : [];
    return {
      org,
      count: list.length,
      releases: list.map((r) => ({
        version: r.version,
        shortVersion: r.shortVersion || r.version,
        dateCreated: r.dateCreated || null,
        newGroups: r.newGroups ?? 0,
      })),
    };
  },

  async update_issue_status(args = {}, ctx = {}) {
    const issueId = String(args.issueId || '').trim();
    if (!issueId) throw new Error('issueId 不能为空');
    const hints = await readLocalSentryHints(projectRootFrom(ctx));
    const res = await sentryRequest(args, 'PUT', `/issues/${encodeURIComponent(issueId)}/`, {
      hintUrl: hints.url,
      body: { status: args.status },
    });
    return {
      ok: true,
      id: res.id || issueId,
      status: res.status || args.status,
    };
  },
};

async function inspectLocalSentry(rootPath) {
  let hasCliRc = false;
  if (rootPath) {
    try {
      const info = await stat(path.join(path.resolve(rootPath), '.sentryclirc'));
      hasCliRc = info.isFile();
    } catch {
      hasCliRc = false;
    }
  }
  const hints = await readLocalSentryHints(rootPath);
  const org = String(process.env.SENTRY_ORG || hints.org || '').trim();
  const project = String(process.env.SENTRY_PROJECT || hints.project || '').trim();
  const hasToken = Boolean(String(process.env.SENTRY_AUTH_TOKEN || '').trim());
  return {
    hasCliRc,
    org,
    project,
    hasToken,
  };
}

function issueLevelTone(level) {
  const normalized = String(level || '').toLowerCase();
  if (normalized === 'fatal' || normalized === 'error') return 'danger';
  if (normalized === 'warning') return 'warning';
  return 'accent';
}

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? ctx.state : {};
      const local = await inspectLocalSentry(projectRootFrom(ctx));
      const lastProbe = state.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

      let badgeText = '待配令牌';
      let badgeTone = 'warning';
      if (lastProbe?.ok) {
        if (lastProbe.issueCount > 0) {
          badgeText = `${lastProbe.issueCount} 异常`;
          badgeTone = 'danger';
        } else {
          badgeText = '零未决异常';
          badgeTone = 'success';
        }
      } else if (lastProbe?.error) {
        badgeText = '同步异常';
        badgeTone = 'danger';
      } else if (local.hasToken && (local.org || local.hasCliRc)) {
        badgeText = '监控就绪';
        badgeTone = 'accent';
      } else if (local.hasToken) {
        badgeText = '已配令牌';
        badgeTone = 'neutral';
      }

      const targetLabel = local.project
        ? `${local.org ? `${local.org}/` : ''}${local.project}`
        : local.org || (local.hasCliRc ? '已识别配置' : '未指定项目');
      const targetMeta = local.hasCliRc ? '已检测到 .sentryclirc' : local.org ? '来自环境变量 / .env' : '可配置 .sentryclirc 或 SENTRY_ORG';

      const issues = Array.isArray(lastProbe?.issues) ? lastProbe.issues.slice(0, 6) : [];
      const projects = Array.isArray(lastProbe?.projects) ? lastProbe.projects.slice(0, 6) : [];

      let listChildren;
      if (lastProbe?.error) {
        listChildren = [
          {
            type: 'text',
            text: `监控同步失败：${redactText(lastProbe.error)}`,
            size: 'sm',
            tone: 'danger',
          },
          {
            type: 'text',
            text: '请确认已配置环境变量 SENTRY_AUTH_TOKEN，并检查 SENTRY_ORG 或本地 .sentryclirc。',
            size: 'xs',
            tone: 'muted',
          },
        ];
      } else if (lastProbe?.ok) {
        if (issues.length > 0) {
          listChildren = issues.map((iss) => ({
            type: 'list_item',
            title: `${iss.shortId ? `[${iss.shortId}] ` : ''}${redactText(iss.title)}`,
            subtitle: `${iss.culprit || '线上异常'} · 影响 ${iss.userCount ?? 0} 人`,
            meta: `${iss.count || 0} 次`,
            tone: issueLevelTone(iss.level),
            action: {
              type: 'insert_text',
              text: `请调用 sentry 插件获取 Issue ${iss.id}（${iss.shortId || iss.title}）的详细事件堆栈帧，并在当前项目源码中定位修复方案。`,
            },
          }));
        } else if (projects.length > 0 && !lastProbe.queriedIssues) {
          listChildren = projects.map((proj) => ({
            type: 'list_item',
            title: proj.name || proj.slug,
            subtitle: `${proj.organization ? `${proj.organization}/` : ''}${proj.slug}`,
            meta: proj.platform || '项目',
            tone: 'accent',
            action: {
              type: 'insert_text',
              text: `请调用 sentry 插件检索组织 ${proj.organization || ''} 下项目 ${proj.slug} 的未解决异常 Issue。`,
            },
          }));
        } else {
          listChildren = [
            {
              type: 'empty',
              title: '当前暂无未解决异常',
              subtitle: lastProbe.project ? `项目 ${lastProbe.org}/${lastProbe.project} 运行平稳` : '未检索到待处理的线上报错',
            },
          ];
        }
      } else if (!local.hasToken) {
        listChildren = [
          {
            type: 'empty',
            title: '尚未配置 SENTRY_AUTH_TOKEN',
            subtitle: '请在环境变量中设置 SENTRY_AUTH_TOKEN 后点击上方按钮拉取线上异常。',
          },
        ];
      } else {
        listChildren = [
          {
            type: 'empty',
            title: '尚未同步线上监控',
            subtitle: '已识别 Sentry 访问令牌，点击上方按钮拉取最新未解决 Issue 或项目列表。',
          },
        ];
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
                { type: 'text', text: '异常聚合 · 堆栈帧与版本追踪', size: 'xs', tone: 'muted' },
                { type: 'spacer', grow: 1 },
                { type: 'badge', text: badgeText, tone: badgeTone },
              ],
            },
            {
              type: 'row',
              gap: 8,
              children: [
                {
                  type: 'stat',
              grow: 1,
                  label: '监控目标',
                  value: targetLabel,
                  meta: targetMeta,
                  tone: local.org || local.hasCliRc ? 'accent' : 'neutral',
                },
                {
                  type: 'stat',
                  grow: 1,
                  label: '未解决 Issue',
                  value: lastProbe?.ok
                    ? lastProbe.queriedIssues
                      ? `${lastProbe.issueCount ?? 0} 条`
                      : `${lastProbe.projectCount ?? 0} 项目`
                    : local.hasToken
                      ? '待拉取'
                      : '缺令牌',
                  meta: local.hasToken ? 'SENTRY_AUTH_TOKEN 已配置' : '需配置 SENTRY_AUTH_TOKEN',
                  tone: lastProbe?.issueCount > 0 ? 'danger' : local.hasToken ? 'success' : 'warning',
                },
              ],
            },
            {
              type: 'button',
              label: '拉取异常监控概览',
              variant: 'primary',
              action: { type: 'dispatch', handler: 'probe' },
            },
            {
              type: 'card',
              title: '未解决报错与项目摘要',
              subtitle: '点击异常条目可一键填入堆栈定位指令',
              gap: 6,
              children: listChildren,
            },
            {
              type: 'card',
              title: '高频排障指令',
              gap: 6,
              children: [
                {
                  type: 'button',
                  label: '提取高频报错堆栈定位根因',
                  variant: 'default',
                  action: {
                    type: 'insert_text',
                    text: '请调用 sentry 插件列出当前项目触发频次最高的未解决 Issue，提取最新 Event 堆栈帧并在代码库中定位根因。',
                  },
                },
                {
                  type: 'button',
                  label: '对比最近 Release 新增报错',
                  variant: 'quiet',
                  action: {
                    type: 'insert_text',
                    text: '请调用 sentry 插件查看最近的 Release 版本列表与新增异常统计，排查是否有新发版引入的回归缺陷。',
                  },
                },
                {
                  type: 'button',
                  label: '列出组织下全部监控项目',
                  variant: 'quiet',
                  action: {
                    type: 'insert_text',
                    text: '请调用 sentry 插件列出当前组织下的全部监控项目及其技术栈标识。',
                  },
                },
              ],
            },
          ],
        },
      };
    },

    async action(handler, payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? ctx.state : {};
      if (handler !== 'probe') {
        const rendered = await slots.panel.render({ ...ctx, state: prevState });
        return { state: prevState, view: rendered.view, badgeText: rendered.badgeText };
      }

      let nextState;
      let toast;
      try {
        const local = await inspectLocalSentry(projectRootFrom(ctx));
        const org = String(payload?.org || local.org || '').trim();
        const project = String(payload?.project || local.project || '').trim();

        let projects = [];
        let targetOrg = org;
        let targetProject = project;

        if (!targetOrg) {
          const projRes = await tools.list_projects({}, ctx);
          projects = Array.isArray(projRes?.projects) ? projRes.projects : [];
          if (projects[0]?.organization) {
            targetOrg = projects[0].organization;
            if (!targetProject && projects[0]?.slug) {
              targetProject = projects[0].slug;
            }
          }
        }

        let issues = [];
        let queriedIssues = false;
        if (targetOrg) {
          const issRes = await tools
            .list_issues({ org: targetOrg, project: targetProject || undefined, limit: 6 }, ctx)
            .catch(() => null);
          if (issRes && Array.isArray(issRes.issues)) {
            issues = issRes.issues.slice(0, 6);
            queriedIssues = true;
          }
        }

        nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            org: targetOrg || null,
            project: targetProject || null,
            queriedIssues,
            issueCount: issues.length,
            issues,
            projectCount: projects.length,
            projects: projects.slice(0, 6),
            checkedAt: new Date().toISOString(),
          },
        };
        toast = queriedIssues
          ? `已同步 Sentry 监控（未解决异常 ${issues.length} 条）`
          : `已同步 Sentry 项目列表（共 ${projects.length} 个项目）`;
      } catch (err) {
        const safeError = redactText(err?.message || String(err));
        nextState = {
          ...prevState,
          lastProbe: {
            ok: false,
            error: safeError,
            checkedAt: new Date().toISOString(),
          },
        };
        toast = `Sentry 同步失败：${safeError}`;
      }

      const rendered = await slots.panel.render({ ...ctx, state: nextState });
      return {
        state: nextState,
        view: rendered.view,
        badgeText: rendered.badgeText,
        toast,
      };
    },
  },
};
