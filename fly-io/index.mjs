import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

let pluginContext = null;

const DEFAULT_FLY_API_BASE_URL = 'https://api.machines.dev';
const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const HTTP_TIMEOUT_MS = 15_000;

function projectRootFrom(ctx) {
  return ctx?.project?.rootPath || pluginContext?.project?.rootPath || '';
}

function resolveFlyToken() {
  return String(process.env.FLY_API_TOKEN || '').trim();
}

/** 对日志、事件与异常文本中的 Fly 令牌、Bearer 凭据及常见密钥进行脱敏。 */
export function redactSecretText(text) {
  let msg = String(text ?? '');
  const envToken = resolveFlyToken();
  if (envToken.length >= 4) {
    msg = msg.split(envToken).join('***');
  }
  return msg
    .replace(/((?:Bearer|FlyV1)\s+)[A-Za-z0-9._\-+/=,]+/gi, '$1***')
    .replace(/\b(?:fo1|fm1|fm2)_[A-Za-z0-9._\-+/=]+/g, '***')
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)([^@\s/]+)(@)/gi, '$1***$3')
    .replace(
      /((?:fly[_-]?api[_-]?token|access[_-]?token|auth[_-]?token|token|api[_-]?key|secret|password)\s*[=:]\s*)[^\s'",;)}\]]+/gi,
      '$1***',
    );
}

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

/** 校验并规范化 Fly.io Machines API 基础地址，阻断 SSRF、URL 凭据与非法协议。 */
export function assertSafeHttpBaseUrl(rawUrl, label = 'FLY_API_BASE_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'FLY_API_BASE_URL') {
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

function resolveApiBaseUrl() {
  return assertSafeHttpBaseUrl(process.env.FLY_API_BASE_URL || DEFAULT_FLY_API_BASE_URL, 'FLY_API_BASE_URL');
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
      const targetStat = lstatSync(realTarget);
      if (!targetStat.isFile()) return null;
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

function stripTomlInlineComment(value) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === '\\') {
      escaped = true;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
    } else if (!inDouble && ch === "'") {
      inSingle = !inSingle;
    } else if (!inSingle && !inDouble && ch === '#') {
      return value.slice(0, i).trim();
    }
  }
  return value.trim();
}

function parseTomlScalar(raw) {
  const cleaned = stripTomlInlineComment(raw);
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    return cleaned.slice(1, -1).trim();
  }
  if (cleaned === 'true') return true;
  if (cleaned === 'false') return false;
  if (/^-?\d+$/.test(cleaned)) return Number(cleaned);
  return cleaned;
}

function parseFlyToml(rawText) {
  const sections = { _root: {} };
  let current = '_root';

  for (const line of String(rawText || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const arraySection = trimmed.match(/^\[\[([^\]]+)\]\]$/);
    if (arraySection) {
      const name = arraySection[1].trim();
      current = `[[${name}]]`;
      if (!sections[current]) sections[current] = {};
      continue;
    }

    const sectionMatch = trimmed.match(/^\[([^\]]+)\]$/);
    if (sectionMatch) {
      current = sectionMatch[1].trim();
      if (!sections[current]) sections[current] = {};
      continue;
    }

    const kvMatch = trimmed.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
    if (!kvMatch) continue;
    const key = kvMatch[1].trim();
    const val = parseTomlScalar(kvMatch[2]);
    if (sections[current][key] === undefined) {
      sections[current][key] = val;
    }
  }

  const root = sections._root || {};
  const httpService = sections.http_service || {};
  const build = sections.build || {};
  const firstService = sections['[[services]]'] || {};

  const rawPort = httpService.internal_port ?? firstService.internal_port ?? null;
  const internalPort = typeof rawPort === 'number' && Number.isFinite(rawPort) ? rawPort : null;

  return {
    source: 'fly.toml',
    app: typeof root.app === 'string' ? root.app.trim() : '',
    primaryRegion: typeof root.primary_region === 'string' ? root.primary_region.trim() : '',
    killSignal: typeof root.kill_signal === 'string' ? root.kill_signal.trim() : '',
    internalPort,
    httpService: {
      internalPort,
      forceHttps: typeof httpService.force_https === 'boolean' ? httpService.force_https : null,
      autoStopMachines:
        httpService.auto_stop_machines !== undefined ? httpService.auto_stop_machines : null,
      autoStartMachines:
        typeof httpService.auto_start_machines === 'boolean' ? httpService.auto_start_machines : null,
      minMachinesRunning:
        typeof httpService.min_machines_running === 'number' ? httpService.min_machines_running : null,
    },
    build: {
      image: typeof build.image === 'string' ? build.image.trim() : '',
      dockerfile: typeof build.dockerfile === 'string' ? build.dockerfile.trim() : '',
    },
  };
}

/** 只读探测项目根目录 fly.toml（经 lstatSync + realpathSync 阻断越界/悬空符号链接）。 */
export async function readLocalFlyConfig(rootPath) {
  if (!rootPath) return null;
  const cfgPath = resolveSafeWorkspaceReadFile(rootPath, 'fly.toml');
  if (!cfgPath) return null;
  try {
    const raw = await readFile(cfgPath, 'utf8');
    return parseFlyToml(raw);
  } catch {
    return null;
  }
}

async function resolveAppName(args = {}, ctx = {}) {
  const explicit = String(args.appName || '').trim();
  if (explicit) {
    return { appName: explicit, localConfigUsed: false };
  }
  const local = await readLocalFlyConfig(projectRootFrom(ctx));
  if (local?.app) {
    return { appName: local.app, localConfigUsed: true };
  }
  throw new Error('未指定 appName，且项目目录中未检测到有效的 fly.toml（app 字段）');
}

function buildAuthHeader(token) {
  if (/^(?:Bearer|FlyV1)\s+/i.test(token)) {
    return token;
  }
  return `Bearer ${token}`;
}

async function flyRequest(method, apiPath, options = {}) {
  const token = resolveFlyToken();
  if (!token) {
    throw new Error('缺少 Fly.io 访问令牌，请配置环境变量 FLY_API_TOKEN');
  }
  const url = buildSafeHttpUrl(resolveApiBaseUrl(), apiPath, 'FLY_API_BASE_URL');
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }
  }

  const headers = {
    Authorization: buildAuthHeader(token),
    Accept: 'application/json',
    'User-Agent': 'Reeve-Fly-Plugin/1.0',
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
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`Fly.io 网络请求失败：${redactSecretText(err?.message || err)}`);
  }

  if (res.status === 204) {
    return null;
  }

  const text = await readBoundedText(res);
  let parsed = null;
  if (text && text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      if (res.ok) {
        throw new Error(`Fly.io API 返回了非 JSON 响应 (HTTP ${res.status})`);
      }
      parsed = null;
    }
  }

  if (!res.ok) {
    const errMsg =
      (parsed && typeof parsed === 'object' && (parsed.error || parsed.message || parsed.detail)) ||
      res.statusText ||
      '请求失败';
    throw new Error(`Fly.io API 错误 (${res.status})：${redactSecretText(errMsg)}`);
  }

  return parsed;
}

function summarizeMachine(m) {
  const checks = Array.isArray(m?.checks)
    ? m.checks.map((c) => ({
        name: c?.name || null,
        status: c?.status || null,
        output: c?.output ? redactSecretText(c.output) : null,
        updatedAt: c?.updated_at || null,
      }))
    : [];
  const guest = m?.config?.guest || {};
  return {
    id: m?.id || null,
    name: m?.name || null,
    state: m?.state || null,
    region: m?.region || null,
    instanceId: m?.instance_id || null,
    privateIp: m?.private_ip || null,
    image: m?.config?.image || m?.image_ref?.repository || null,
    cpus: guest.cpus ?? null,
    memoryMb: guest.memory_mb ?? null,
    cpuKind: guest.cpu_kind || null,
    createdAt: m?.created_at || null,
    updatedAt: m?.updated_at || null,
    checks,
  };
}

export async function activate(context) {
  pluginContext = context || null;
}

export async function deactivate() {
  pluginContext = null;
}

export const tools = {
  async inspect_local_config(_args = {}, ctx = {}) {
    const local = await readLocalFlyConfig(projectRootFrom(ctx));
    let apiBaseUrl = DEFAULT_FLY_API_BASE_URL;
    let apiBaseUrlValid = true;
    let apiBaseUrlError = null;
    try {
      apiBaseUrl = resolveApiBaseUrl();
    } catch (err) {
      apiBaseUrlValid = false;
      apiBaseUrl = '';
      apiBaseUrlError = redactSecretText(err?.message || err);
    }
    return {
      localConfigFound: Boolean(local),
      config: local,
      tokenConfigured: Boolean(resolveFlyToken()),
      orgSlug: String(process.env.FLY_ORG || '').trim() || null,
      apiBaseUrl,
      apiBaseUrlValid,
      apiBaseUrlError,
    };
  },

  async list_apps(args = {}) {
    const orgSlug = String(args.orgSlug || process.env.FLY_ORG || '').trim();
    if (!orgSlug) {
      throw new Error('缺少 orgSlug，请显式传入组织名称（如 personal）或配置环境变量 FLY_ORG');
    }
    const data = await flyRequest('GET', '/v1/apps', {
      query: { org_slug: orgSlug },
    });
    const rawApps = Array.isArray(data?.apps) ? data.apps : Array.isArray(data) ? data : [];
    return {
      orgSlug,
      totalApps: typeof data?.total_apps === 'number' ? data.total_apps : rawApps.length,
      count: rawApps.length,
      apps: rawApps.map((app) => ({
        id: app?.id || null,
        name: app?.name || null,
        status: app?.status || null,
        machineCount: app?.machine_count ?? null,
        network: app?.network || null,
        organization: app?.organization?.slug || app?.organization || orgSlug,
      })),
    };
  },

  async list_machines(args = {}, ctx = {}) {
    const { appName, localConfigUsed } = await resolveAppName(args, ctx);
    const data = await flyRequest('GET', `/v1/apps/${encodeURIComponent(appName)}/machines`, {
      query: {
        region: args.region,
        include_deleted: typeof args.includeDeleted === 'boolean' ? String(args.includeDeleted) : undefined,
        summary: typeof args.summary === 'boolean' ? String(args.summary) : undefined,
      },
    });
    const rawList = Array.isArray(data) ? data : Array.isArray(data?.machines) ? data.machines : [];
    const machines = rawList.map(summarizeMachine);
    const regions = [...new Set(machines.map((m) => m.region).filter(Boolean))].sort();
    return {
      appName,
      localConfigUsed,
      count: machines.length,
      regions,
      machines,
    };
  },

  async get_machine(args = {}, ctx = {}) {
    const machineId = String(args.machineId || '').trim();
    if (!machineId) {
      throw new Error('machineId 不能为空');
    }
    const { appName } = await resolveAppName(args, ctx);
    const m = await flyRequest(
      'GET',
      `/v1/apps/${encodeURIComponent(appName)}/machines/${encodeURIComponent(machineId)}`,
    );
    if (!m || typeof m !== 'object') {
      throw new Error(`未找到 Machine：${machineId}`);
    }
    const summary = summarizeMachine(m);
    const rawEnv = m.config?.env && typeof m.config.env === 'object' ? m.config.env : {};
    const envKeys = Object.keys(rawEnv).sort();
    const rawEvents = Array.isArray(m.events) ? m.events : [];
    const events = rawEvents.slice(0, 20).map((ev) => ({
      id: ev?.id || null,
      type: ev?.type || null,
      status: ev?.status || null,
      source: ev?.source || null,
      timestamp: ev?.timestamp || null,
      exitCode: ev?.request?.exit_event?.exit_code ?? null,
      message: ev?.request?.exit_event?.oom_killed
        ? 'OOMKilled'
        : ev?.request?.message
          ? redactSecretText(ev.request.message)
          : null,
    }));

    return {
      appName,
      ...summary,
      guest: {
        cpus: summary.cpus,
        memoryMb: summary.memoryMb,
        cpuKind: summary.cpuKind,
      },
      envKeys,
      envRedacted: true,
      events,
    };
  },

  async list_secrets(args = {}, ctx = {}) {
    const { appName } = await resolveAppName(args, ctx);
    const data = await flyRequest('GET', `/v1/apps/${encodeURIComponent(appName)}/secrets`);
    const rawList = Array.isArray(data) ? data : Array.isArray(data?.secrets) ? data.secrets : [];
    const secrets = rawList
      .map((s) => ({
        name: String(s?.name || s?.label || '').trim(),
        type: s?.type || null,
        digest: s?.digest || null,
        createdAt: s?.created_at || s?.createdAt || null,
        redacted: true,
      }))
      .filter((s) => s.name)
      .sort((a, b) => a.name.localeCompare(b.name));

    return {
      appName,
      count: secrets.length,
      redacted: true,
      secrets,
    };
  },

  async control_machine(args = {}, ctx = {}) {
    const machineId = String(args.machineId || '').trim();
    if (!machineId) {
      throw new Error('machineId 不能为空');
    }
    const action = String(args.action || '').trim().toLowerCase();
    if (!['restart', 'start', 'stop'].includes(action)) {
      throw new Error('action 仅支持 restart、start 或 stop');
    }
    const { appName } = await resolveAppName(args, ctx);

    const query = {};
    let body;
    if (action === 'restart') {
      if (args.timeout) query.timeout = String(args.timeout).trim();
      if (args.signal) query.signal = String(args.signal).trim();
      if (typeof args.forceStop === 'boolean') query.force_stop = String(args.forceStop);
    } else if (action === 'stop') {
      const stopBody = {};
      if (args.timeout) stopBody.timeout = String(args.timeout).trim();
      if (args.signal) stopBody.signal = String(args.signal).trim();
      if (Object.keys(stopBody).length > 0) body = stopBody;
    }

    const res = await flyRequest(
      'POST',
      `/v1/apps/${encodeURIComponent(appName)}/machines/${encodeURIComponent(machineId)}/${action}`,
      { query, body },
    );
    const ok = res?.ok !== false;
    return {
      ok,
      appName,
      machineId,
      action,
      status: ok ? 'accepted' : 'failed',
    };
  },
};

function machineStateTone(state) {
  const lower = String(state || '').toLowerCase();
  if (lower === 'started') return 'success';
  if (lower === 'failed' || lower === 'destroyed' || lower === 'destroying') return 'danger';
  if (lower === 'starting' || lower === 'stopping' || lower === 'replacing' || lower === 'created') {
    return 'warning';
  }
  return 'neutral';
}

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? ctx.state : {};
      const local = await readLocalFlyConfig(projectRootFrom(ctx));
      const hasToken = Boolean(resolveFlyToken());
      const orgSlug = String(process.env.FLY_ORG || '').trim();
      const lastProbe = state.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

      let badgeText = '待配令牌';
      let badgeTone = 'warning';
      if (lastProbe?.ok) {
        badgeText =
          lastProbe.unhealthyCount > 0
            ? `${lastProbe.unhealthyCount} 异常`
            : lastProbe.machineCount !== undefined
              ? `${lastProbe.startedCount ?? 0}/${lastProbe.machineCount} 运行`
              : `${lastProbe.appCount ?? 0} 应用`;
        badgeTone = lastProbe.unhealthyCount > 0 ? 'danger' : 'success';
      } else if (lastProbe?.error) {
        badgeText = '同步异常';
        badgeTone = 'danger';
      } else if (hasToken && local?.app) {
        badgeText = '已绑定';
        badgeTone = 'accent';
      } else if (hasToken) {
        badgeText = '已配令牌';
        badgeTone = 'neutral';
      }

      const appValue = local?.app || '未绑定 App';
      const appMeta = local
        ? `fly.toml${local.primaryRegion ? ` · ${local.primaryRegion}` : ''}${local.internalPort ? ` · :${local.internalPort}` : ''}`
        : '未检测到本地 fly.toml';

      const machines = Array.isArray(lastProbe?.machines) ? lastProbe.machines.slice(0, 6) : [];
      const apps = Array.isArray(lastProbe?.apps) ? lastProbe.apps.slice(0, 6) : [];

      let listChildren;
      if (lastProbe?.error) {
        listChildren = [
          {
            type: 'text',
            text: `Machines 拉取失败：${redactSecretText(lastProbe.error)}`,
            size: 'sm',
            tone: 'danger',
          },
          {
            type: 'text',
            text: '请确认环境变量 FLY_API_TOKEN 有效，并在项目根目录配置 fly.toml 或设置 FLY_ORG。',
            size: 'xs',
            tone: 'muted',
          },
        ];
      } else if (lastProbe?.ok) {
        if (machines.length > 0) {
          listChildren = machines.map((m) => ({
            type: 'list_item',
            title: `${m.name || m.id} · ${m.region || 'global'}`,
            subtitle: `${m.image || 'machine'}${m.memoryMb ? ` · ${m.memoryMb}MB` : ''}`,
            meta: String(m.state || 'unknown'),
            tone: machineStateTone(m.state),
            action: {
              type: 'insert_text',
              text: `请调用 fly-io 插件查看应用 ${lastProbe.appName} 的 Machine ${m.id} 详情、健康检查与最近事件日志。`,
            },
          }));
        } else if (apps.length > 0) {
          listChildren = apps.map((app) => ({
            type: 'list_item',
            title: app.name || app.id,
            subtitle: `组织 ${app.organization || orgSlug || 'default'} · ${app.machineCount ?? 0} 台机器`,
            meta: String(app.status || 'deployed'),
            tone: 'accent',
            action: {
              type: 'insert_text',
              text: `请调用 fly-io 插件列出应用 ${app.name} 下的 Machines 状态与健康检查情况。`,
            },
          }));
        } else {
          listChildren = [
            {
              type: 'empty',
              title: '暂无运行中的 Machines',
              subtitle: lastProbe.appName ? `应用 ${lastProbe.appName} 当前无可用机器实例` : '当前组织下无应用',
            },
          ];
        }
      } else if (!hasToken) {
        listChildren = [
          {
            type: 'empty',
            title: '尚未配置 FLY_API_TOKEN',
            subtitle: '请在环境变量中设置 FLY_API_TOKEN 后点击上方按钮同步 Machines 概览。',
          },
        ];
      } else {
        listChildren = [
          {
            type: 'empty',
            title: '尚未同步 Fly.io 状态',
            subtitle: local?.app
              ? `已识别 fly.toml（${local.app}）与令牌，点击上方按钮拉取 Machines 列表。`
              : '已识别令牌，点击上方按钮同步组织应用或指定 App 的 Machines 状态。',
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
                { type: 'text', text: 'Machines API · 全球边缘容器巡检', size: 'xs', tone: 'muted' },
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
                  label: '本地 App',
                  value: appValue,
                  meta: appMeta,
                  tone: local?.app ? 'accent' : 'neutral',
                },
                {
                  type: 'stat',
                  label: 'Machines / 区域',
                  value: lastProbe?.ok
                    ? lastProbe.machineCount !== undefined
                      ? `${lastProbe.machineCount} 台 / ${lastProbe.regions?.length ?? 0} 区`
                      : `${lastProbe.appCount ?? 0} 应用`
                    : hasToken
                      ? '待同步'
                      : '缺令牌',
                  meta: lastProbe?.ok
                    ? `异常 ${lastProbe.unhealthyCount ?? 0} 台`
                    : hasToken
                      ? 'FLY_API_TOKEN 已就绪'
                      : '需配置 FLY_API_TOKEN',
                  tone: lastProbe?.unhealthyCount > 0 ? 'danger' : hasToken ? 'success' : 'warning',
                },
              ],
            },
            {
              type: 'button',
              label: '拉取 Machines 概览',
              variant: 'primary',
              action: { type: 'dispatch', handler: 'probe' },
            },
            {
              type: 'card',
              title: 'Machines 与应用摘要',
              subtitle: '点击条目可快速生成单机健康检查与事件诊断指令',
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
                  label: '巡检所有 Machines 与健康状态',
                  variant: 'default',
                  action: {
                    type: 'insert_text',
                    text: '请调用 fly-io 插件列出当前应用的所有 Machines，并深入查看异常或非 started 实例的健康检查与最近事件。',
                  },
                },
                {
                  type: 'button',
                  label: '核对 App Secrets 键名（脱敏）',
                  variant: 'quiet',
                  action: {
                    type: 'insert_text',
                    text: '请调用 fly-io 插件只读列出当前应用的 Secrets 键名与摘要哈希（保持脱敏），检查关键密钥是否齐全。',
                  },
                },
                {
                  type: 'button',
                  label: '检查本地 fly.toml 配置',
                  variant: 'quiet',
                  action: {
                    type: 'insert_text',
                    text: '请调用 fly-io 插件读取本地 fly.toml 配置（应用名、主区域、内部端口与自动启停策略）并评估配置合理性。',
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
        const local = await readLocalFlyConfig(projectRootFrom(ctx));
        const appName = String(payload?.appName || local?.app || '').trim();
        const orgSlug = String(payload?.orgSlug || process.env.FLY_ORG || '').trim();

        if (appName) {
          const machinesRes = await tools.list_machines({ appName }, ctx);
          const list = Array.isArray(machinesRes?.machines) ? machinesRes.machines : [];
          const startedCount = list.filter((m) => String(m.state || '').toLowerCase() === 'started').length;
          const unhealthyCount = list.filter((m) => {
            const st = String(m.state || '').toLowerCase();
            const failedCheck = Array.isArray(m.checks) && m.checks.some((c) => c.status && c.status !== 'passing');
            return st === 'failed' || failedCheck;
          }).length;

          nextState = {
            ...prevState,
            lastProbe: {
              ok: true,
              appName,
              machineCount: list.length,
              startedCount,
              unhealthyCount,
              regions: machinesRes.regions || [],
              machines: list.slice(0, 6),
              checkedAt: new Date().toISOString(),
            },
          };
          toast =
            unhealthyCount > 0
              ? `已同步 ${appName} 共 ${list.length} 台机器，发现 ${unhealthyCount} 台健康异常`
              : `已同步 ${appName} 共 ${list.length} 台 Machines（${startedCount} 台运行中）`;
        } else if (orgSlug) {
          const appsRes = await tools.list_apps({ orgSlug }, ctx);
          const apps = Array.isArray(appsRes?.apps) ? appsRes.apps.slice(0, 6) : [];
          nextState = {
            ...prevState,
            lastProbe: {
              ok: true,
              orgSlug,
              appCount: appsRes.count ?? apps.length,
              unhealthyCount: 0,
              apps,
              checkedAt: new Date().toISOString(),
            },
          };
          toast = `已同步组织 ${orgSlug} 下的 ${appsRes.count ?? apps.length} 个 Fly 应用`;
        } else {
          throw new Error('缺少本地 fly.toml（app）且未配置环境变量 FLY_ORG，无法确定拉取范围');
        }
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
        toast = `Fly.io 同步失败：${safeError}`;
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
