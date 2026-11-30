import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

let pluginContext = null;

const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_RENDER_API_BASE_URL = 'https://api.render.com/v1';
const ALLOWED_CLEAR_CACHE_VALUES = new Set(['clear', 'do_not_clear']);

function projectRootFrom(ctx) {
  return ctx?.project?.rootPath || pluginContext?.project?.rootPath || '';
}

function resolveRenderToken() {
  return String(process.env.RENDER_API_KEY || process.env.RENDER_TOKEN || '').trim();
}

/** 对日志、提交信息与异常文本中的凭据、Bearer 令牌与 Render API Key 进行脱敏。 */
export function redactSecretText(text) {
  let out = String(text || '');
  const runtimeSecrets = [process.env.RENDER_API_KEY, process.env.RENDER_TOKEN]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of runtimeSecrets) {
    out = out.split(sec).join('***');
  }
  return out
    .replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]+/gi, '$1***')
    .replace(/\brnd_[A-Za-z0-9._-]{4,}\b/g, 'rnd_***')
    .replace(/((?:api[_-]?key|auth[_-]?token|access[_-]?token|token|secret|password)\s*[=:]\s*)[^\s'",;]+/gi, '$1***');
}

function resolveSafeWorkspaceReadFile(rootPath, ...relSegments) {
  if (!rootPath) return null;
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
      const targetSt = lstatSync(realTarget);
      if (!targetSt.isFile()) return null;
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

function stripYamlInlineComment(rawValue) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < rawValue.length; i += 1) {
    const ch = rawValue[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '#' && (i === 0 || /\s/.test(rawValue[i - 1]))) {
      return rawValue.slice(0, i).trim();
    }
  }
  return rawValue.trim();
}

function parseYamlScalarValue(rawValue) {
  const cleaned = stripYamlInlineComment(rawValue);
  if (!cleaned) return '';
  if (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) {
    try {
      return JSON.parse(cleaned);
    } catch {
      return cleaned.slice(1, -1);
    }
  }
  if (cleaned.startsWith("'") && cleaned.endsWith("'") && cleaned.length >= 2) {
    return cleaned.slice(1, -1);
  }
  return cleaned;
}

function applyServiceField(service, key, rawVal) {
  const normalizedKey = String(key || '').trim();
  const val = parseYamlScalarValue(rawVal);
  if (
    normalizedKey === 'name' ||
    normalizedKey === 'type' ||
    normalizedKey === 'env' ||
    normalizedKey === 'runtime' ||
    normalizedKey === 'region' ||
    normalizedKey === 'branch'
  ) {
    service[normalizedKey] = val;
  }
}

/** 轻量解析 render.yaml 中 services 列表项的 name/type/env/runtime/region/branch 字段。 */
export function parseRenderBlueprintYaml(rawText) {
  const services = [];
  const lines = String(rawText || '').split(/\r?\n/);

  let inServices = false;
  let listItemIndent = null;
  let propIndent = null;
  let currentService = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const expanded = rawLine.replace(/\t/g, '  ');
    const indent = expanded.length - expanded.trimStart().length;

    if (indent === 0) {
      if (/^services\s*:\s*(?:#.*)?$/.test(trimmed)) {
        inServices = true;
        listItemIndent = null;
        propIndent = null;
        currentService = null;
        continue;
      }
      if (!/^-(?:\s|$)/.test(trimmed)) {
        inServices = false;
        currentService = null;
        continue;
      }
    }

    if (!inServices) continue;

    const listMatch = expanded.match(/^(\s*)-\s*(.*)$/);
    if (listMatch && (listItemIndent === null || indent <= listItemIndent)) {
      listItemIndent = indent;
      propIndent = null;
      currentService = {
        name: '',
        type: '',
        env: '',
        runtime: '',
        region: '',
        branch: '',
      };
      services.push(currentService);

      const inlineBody = listMatch[2].trim();
      if (inlineBody && !inlineBody.startsWith('#')) {
        const kv = inlineBody.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
        if (kv) {
          applyServiceField(currentService, kv[1], kv[2]);
        }
      }
      continue;
    }

    if (!currentService || listItemIndent === null) continue;
    if (indent <= listItemIndent) continue;

    if (propIndent === null && !trimmed.startsWith('-')) {
      propIndent = indent;
    }

    if (propIndent !== null && indent === propIndent && !trimmed.startsWith('-')) {
      const kv = trimmed.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
      if (kv) {
        applyServiceField(currentService, kv[1], kv[2]);
      }
    }
  }

  return services.filter(
    (s) => s.name || s.type || s.env || s.runtime || s.region || s.branch,
  );
}

/** 读取项目工作区根目录的 render.yaml（严格拦截越界与悬空符号链接）。 */
export async function readLocalRenderBlueprint(rootPath) {
  if (!rootPath) return null;
  const blueprintPath = resolveSafeWorkspaceReadFile(rootPath, 'render.yaml');
  if (!blueprintPath) return null;
  try {
    const raw = await readFile(blueprintPath, 'utf8');
    const services = parseRenderBlueprintYaml(raw);
    return {
      source: 'render.yaml',
      serviceCount: services.length,
      services,
    };
  } catch {
    return null;
  }
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost');
}

function isBlockedMetadataOrLinkLocalHost(hostname) {
  const h = String(hostname || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .split('%')[0]
    .replace(/\.+$/, '');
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

function assertSafeHttpBaseUrl(rawUrl, label = 'RENDER_API_BASE_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'RENDER_API_BASE_URL') {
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

function resolveApiBaseUrl() {
  return assertSafeHttpBaseUrl(
    process.env.RENDER_API_BASE_URL || DEFAULT_RENDER_API_BASE_URL,
    'RENDER_API_BASE_URL',
  );
}

async function renderRequest(method, apiPath, options = {}) {
  const token = resolveRenderToken();
  if (!token) {
    throw new Error('缺少 Render 访问令牌，请配置环境变量 RENDER_API_KEY（或 RENDER_TOKEN）');
  }

  const baseUrl = resolveApiBaseUrl();
  const url = buildSafeHttpUrl(baseUrl, apiPath, 'RENDER_API_BASE_URL');
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }
  }

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'User-Agent': 'Reeve-Render-Plugin/1.0',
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
    throw new Error(`Render 网络请求失败：${redactSecretText(err?.message || err)}`);
  }

  const text = await readBoundedText(res);
  if (res.status === 204 || !text || !text.trim()) {
    if (!res.ok) {
      throw new Error(`Render API 错误 (${res.status})：${redactSecretText(res.statusText || '请求失败')}`);
    }
    return null;
  }

  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    if (res.ok) {
      throw new Error(`Render API 返回了非 JSON 响应 (HTTP ${res.status})`);
    }
    parsed = null;
  }

  if (!res.ok) {
    const errMsg =
      (parsed && typeof parsed === 'object' && (parsed.message || parsed.error || parsed.id)) ||
      res.statusText ||
      '请求失败';
    throw new Error(`Render API 错误 (${res.status})：${redactSecretText(errMsg)}`);
  }

  return parsed;
}

export async function activate(context) {
  pluginContext = context || null;
}

export async function deactivate() {
  pluginContext = null;
}

export const tools = {
  async inspect_blueprint(_args = {}, ctx = {}) {
    const blueprint = await readLocalRenderBlueprint(projectRootFrom(ctx));
    const hasApiKey = Boolean(String(process.env.RENDER_API_KEY || '').trim());
    const hasToken = Boolean(String(process.env.RENDER_TOKEN || '').trim());
    return {
      blueprintFound: Boolean(blueprint),
      source: blueprint?.source || null,
      serviceCount: blueprint?.serviceCount || 0,
      services: blueprint?.services || [],
      tokenConfigured: hasApiKey || hasToken,
      tokenSource: hasApiKey ? 'RENDER_API_KEY' : hasToken ? 'RENDER_TOKEN' : null,
    };
  },

  async list_services(args = {}) {
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
    const data = await renderRequest('GET', '/services', {
      query: {
        type: args.type,
        name: args.name,
        limit,
      },
    });
    const rows = Array.isArray(data) ? data : [];
    return {
      count: rows.length,
      services: rows.map((row) => {
        const s = row?.service && typeof row.service === 'object' ? row.service : row;
        const details = s?.serviceDetails && typeof s.serviceDetails === 'object' ? s.serviceDetails : {};
        return {
          id: s?.id || null,
          name: s?.name || null,
          type: s?.type || null,
          slug: s?.slug || null,
          branch: s?.branch || null,
          runtime: details.runtime || details.env || s?.runtime || s?.env || null,
          region: details.region || s?.region || null,
          url: details.url || s?.url || null,
          suspended: s?.suspended || 'not_suspended',
          updatedAt: s?.updatedAt || null,
        };
      }),
    };
  },

  async list_deploys(args = {}) {
    const serviceId = String(args.serviceId || '').trim();
    if (!serviceId) {
      throw new Error('serviceId 不能为空');
    }
    const limit = Math.min(Math.max(Number(args.limit) || 15, 1), 100);
    const data = await renderRequest(
      'GET',
      `/services/${encodeURIComponent(serviceId)}/deploys`,
      { query: { limit } },
    );
    const rows = Array.isArray(data) ? data : [];
    return {
      serviceId,
      count: rows.length,
      deploys: rows.map((row) => {
        const d = row?.deploy && typeof row.deploy === 'object' ? row.deploy : row;
        return {
          id: d?.id || null,
          status: d?.status || null,
          trigger: d?.trigger || null,
          commitId: d?.commit?.id || null,
          commitMessage: d?.commit?.message ? redactSecretText(d.commit.message) : null,
          createdAt: d?.createdAt || null,
          updatedAt: d?.updatedAt || null,
          finishedAt: d?.finishedAt || null,
        };
      }),
    };
  },

  async list_env_vars(args = {}) {
    const serviceId = String(args.serviceId || '').trim();
    if (!serviceId) {
      throw new Error('serviceId 不能为空');
    }
    const limit = Math.min(Math.max(Number(args.limit) || 100, 1), 100);
    const data = await renderRequest(
      'GET',
      `/services/${encodeURIComponent(serviceId)}/env-vars`,
      { query: { limit } },
    );
    const rows = Array.isArray(data) ? data : [];
    return {
      serviceId,
      count: rows.length,
      envVars: rows
        .map((row) => {
          const item = row?.envVar && typeof row.envVar === 'object' ? row.envVar : row;
          const key = String(item?.key || '').trim();
          if (!key) return null;
          return {
            key,
            redacted: true,
          };
        })
        .filter(Boolean),
    };
  },

  async trigger_deploy(args = {}) {
    const serviceId = String(args.serviceId || '').trim();
    if (!serviceId) {
      throw new Error('serviceId 不能为空');
    }
    let clearCache;
    if (args.clearCache !== undefined && args.clearCache !== null && args.clearCache !== '') {
      const normalized = String(args.clearCache).trim();
      if (!ALLOWED_CLEAR_CACHE_VALUES.has(normalized)) {
        throw new Error('clearCache 仅支持 "clear" 或 "do_not_clear"');
      }
      clearCache = normalized;
    }

    const payload = clearCache ? { clearCache } : {};
    const res = await renderRequest(
      'POST',
      `/services/${encodeURIComponent(serviceId)}/deploys`,
      { body: payload },
    );
    const deploy = res?.deploy && typeof res.deploy === 'object' ? res.deploy : res;
    return {
      ok: true,
      serviceId,
      deployId: deploy?.id || null,
      status: deploy?.status || 'created',
      trigger: deploy?.trigger || 'api',
      clearCache: clearCache || 'do_not_clear',
      createdAt: deploy?.createdAt || null,
    };
  },
};

function serviceTone(service) {
  if (service?.suspended && service.suspended !== 'not_suspended') return 'warning';
  return 'success';
}

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? ctx.state : {};
      const blueprint = await readLocalRenderBlueprint(projectRootFrom(ctx));
      const hasToken = Boolean(resolveRenderToken());
      const lastProbe = state.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

      let badgeText = '待配令牌';
      let badgeTone = 'warning';
      if (lastProbe?.ok) {
        badgeText = `${lastProbe.count ?? 0} 服务`;
        badgeTone = lastProbe.suspendedCount > 0 ? 'warning' : 'success';
      } else if (lastProbe?.error) {
        badgeText = '同步异常';
        badgeTone = 'danger';
      } else if (hasToken && blueprint) {
        badgeText = '蓝图就绪';
        badgeTone = 'accent';
      } else if (hasToken) {
        badgeText = '已配令牌';
        badgeTone = 'neutral';
      }

      const blueprintValue = blueprint ? `${blueprint.serviceCount} 个蓝图服务` : '无 render.yaml';
      const firstBlueprint = blueprint?.services?.[0] || null;
      const blueprintMeta = firstBlueprint
        ? `${firstBlueprint.name || firstBlueprint.type || 'service'}${firstBlueprint.region ? ` · ${firstBlueprint.region}` : ''}${firstBlueprint.branch ? ` · ${firstBlueprint.branch}` : ''}`
        : blueprint
          ? '已识别 render.yaml'
          : '项目根目录未检测到 render.yaml';

      const services = Array.isArray(lastProbe?.services) ? lastProbe.services.slice(0, 6) : [];

      let listChildren;
      if (lastProbe?.error) {
        listChildren = [
          {
            type: 'text',
            text: `Render 同步失败：${redactSecretText(lastProbe.error)}`,
            size: 'sm',
            tone: 'danger',
          },
          {
            type: 'text',
            text: '请确认环境变量 RENDER_API_KEY（或 RENDER_TOKEN）有效且具备服务读取权限。',
            size: 'xs',
            tone: 'muted',
          },
        ];
      } else if (lastProbe?.ok) {
        listChildren =
          services.length > 0
            ? services.map((s) => ({
                type: 'list_item',
                title: `${s.name || s.id} · ${s.type || 'service'}`,
                subtitle: `${s.runtime || 'custom'}${s.region ? ` · ${s.region}` : ''}${s.branch ? ` · ${s.branch}` : ''}`,
                meta: s.suspended && s.suspended !== 'not_suspended' ? '已暂停' : '运行中',
                tone: serviceTone(s),
                action: {
                  type: 'insert_text',
                  text: `请调用 render 插件查看服务 ${s.id} 的最近部署历史与环境变量键名（保持脱敏）。`,
                },
              }))
            : [
                {
                  type: 'empty',
                  title: '暂无云端 Render 服务',
                  subtitle: '当前账号下尚未查询到服务实例。',
                },
              ];
      } else if (!hasToken) {
        listChildren = [
          {
            type: 'empty',
            title: '尚未配置 RENDER_API_KEY',
            subtitle: '请在环境变量中设置 RENDER_API_KEY（或 RENDER_TOKEN）后点击上方按钮拉取服务概览。',
          },
        ];
      } else {
        listChildren = [
          {
            type: 'empty',
            title: '尚未同步 Render 服务',
            subtitle: blueprint
              ? '已识别本地 render.yaml 与访问令牌，点击上方按钮同步云端服务列表。'
              : '已识别访问令牌，点击上方按钮同步 Render 云端服务列表。',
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
                { type: 'text', text: 'render.yaml 蓝图 · 云服务与部署', size: 'xs', tone: 'muted' },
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
                  label: '本地蓝图',
                  value: blueprintValue,
                  meta: blueprintMeta,
                  tone: blueprint ? 'accent' : 'neutral',
                },
                {
                  type: 'stat',
                  label: '云端服务',
                  value: lastProbe?.ok ? `${lastProbe.count ?? 0} 个` : hasToken ? '待拉取' : '缺令牌',
                  meta: lastProbe?.ok
                    ? `暂停 ${lastProbe.suspendedCount ?? 0} 个`
                    : hasToken
                      ? '访问令牌已配置'
                      : '需配置 RENDER_API_KEY',
                  tone: lastProbe?.suspendedCount > 0 ? 'warning' : hasToken ? 'success' : 'warning',
                },
              ],
            },
            {
              type: 'button',
              label: '拉取云端服务概览',
              variant: 'primary',
              action: { type: 'dispatch', handler: 'probe' },
            },
            {
              type: 'card',
              title: '云端服务摘要',
              subtitle: '点击服务条目可快速填入部署与环境变量巡检指令',
              gap: 6,
              children: listChildren,
            },
            {
              type: 'card',
              title: '快捷运维指令',
              gap: 6,
              children: [
                {
                  type: 'button',
                  label: '核对 render.yaml 与云端服务',
                  variant: 'default',
                  action: {
                    type: 'insert_text',
                    text: '请调用 render 插件解析本地 render.yaml 蓝图并对比云端服务列表，核对区域、运行时与分支配置差异。',
                  },
                },
                {
                  type: 'button',
                  label: '排查服务最近部署状态',
                  variant: 'quiet',
                  action: {
                    type: 'insert_text',
                    text: '请调用 render 插件查看目标服务的最近部署历史与提交摘要，定位失败或卡住的部署。',
                  },
                },
                {
                  type: 'button',
                  label: '核对环境变量键名（脱敏）',
                  variant: 'quiet',
                  action: {
                    type: 'insert_text',
                    text: '请调用 render 插件只读列出目标服务的环境变量键名列表（保持脱敏），确认关键配置键是否齐全。',
                  },
                },
              ],
            },
          ],
        },
      };
    },

    async action(handler, _payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? ctx.state : {};
      if (handler !== 'probe') {
        const rendered = await slots.panel.render({ ...ctx, state: prevState });
        return { state: prevState, view: rendered.view, badgeText: rendered.badgeText };
      }

      let nextState;
      let toast;
      try {
        const servicesRes = await tools.list_services({ limit: 6 }, ctx);
        const list = Array.isArray(servicesRes?.services) ? servicesRes.services.slice(0, 6) : [];
        const suspendedCount = list.filter((s) => s.suspended && s.suspended !== 'not_suspended').length;

        nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            count: servicesRes.count ?? list.length,
            suspendedCount,
            services: list,
            checkedAt: new Date().toISOString(),
          },
        };
        toast =
          suspendedCount > 0
            ? `已同步 ${list.length} 个 Render 服务（其中 ${suspendedCount} 个已暂停）`
            : `已同步 ${list.length} 个 Render 云服务`;
      } catch (err) {
        const safeError = redactSecretText(err?.message || String(err));
        nextState = {
          ...prevState,
          lastProbe: {
            ok: false,
            error: safeError,
            checkedAt: new Date().toISOString(),
          },
        };
        toast = `Render 同步失败：${safeError}`;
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
