import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

let pluginContext = null;

function projectRootFrom(ctx) {
  return ctx?.project?.rootPath || pluginContext?.project?.rootPath || '';
}

/** 对日志和异常文本中的常见 Bearer / Token / Key 进行脱敏。 */
export function redactSecretText(text) {
  return String(text || '')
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

/** 读取项目工作区下的 .vercel/project.json（若存在且未通过符号链接越界）。 */
export async function readLocalVercelConfig(rootPath) {
  if (!rootPath) return null;
  const cfgPath = resolveSafeWorkspaceReadFile(rootPath, '.vercel', 'project.json');
  if (!cfgPath) return null;
  try {
    const raw = await readFile(cfgPath, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      projectId: String(parsed?.projectId || '').trim(),
      orgId: String(parsed?.orgId || '').trim(),
      projectName: String(parsed?.projectName || '').trim(),
    };
  } catch {
    return null;
  }
}

/** 读取项目工作区下的 vercel.json 配置摘要（含 Cron Jobs 与路由规则，严格拦截越界符号链接）。 */
export async function readLocalVercelJson(rootPath) {
  if (!rootPath) return null;
  const cfgPath = resolveSafeWorkspaceReadFile(rootPath, 'vercel.json');
  if (!cfgPath) return null;
  try {
    const raw = await readFile(cfgPath, 'utf8');
    const parsed = JSON.parse(raw);
    const crons = Array.isArray(parsed?.crons)
      ? parsed.crons
          .filter((c) => c && typeof c === 'object')
          .map((c) => ({
            path: String(c.path || ''),
            schedule: String(c.schedule || ''),
          }))
      : [];
    return {
      framework: parsed?.framework || null,
      buildCommand: parsed?.buildCommand || null,
      outputDirectory: parsed?.outputDirectory || null,
      installCommand: parsed?.installCommand || null,
      regions: Array.isArray(parsed?.regions) ? parsed.regions : [],
      crons,
      rewritesCount: Array.isArray(parsed?.rewrites) ? parsed.rewrites.length : 0,
      redirectsCount: Array.isArray(parsed?.redirects) ? parsed.redirects.length : 0,
      headersCount: Array.isArray(parsed?.headers) ? parsed.headers.length : 0,
    };
  } catch {
    return null;
  }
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

function assertSafeHttpBaseUrl(rawUrl, label = 'VERCEL_API_BASE_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'VERCEL_API_BASE_URL') {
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

function resolveVercelToken() {
  return String(process.env.VERCEL_TOKEN || process.env.VERCEL_ACCESS_TOKEN || '').trim();
}

function resolveApiBaseUrl() {
  return assertSafeHttpBaseUrl(
    process.env.VERCEL_API_BASE_URL || 'https://api.vercel.com',
    'VERCEL_API_BASE_URL',
  );
}

async function resolveScope(args = {}, ctx = {}) {
  const local = await readLocalVercelConfig(projectRootFrom(ctx));
  const projectId = String(args.projectId || local?.projectId || '').trim();
  const teamId = String(
    args.teamId ||
      process.env.VERCEL_ORG_ID ||
      process.env.VERCEL_TEAM_ID ||
      (local?.orgId?.startsWith('team_') ? local.orgId : '') ||
      '',
  ).trim();
  return { projectId, teamId, localConfigFound: Boolean(local?.projectId) };
}

async function vercelRequest(args, method, apiPath, options = {}) {
  const token = resolveVercelToken();
  if (!token) {
    throw new Error('缺少 Vercel 访问令牌，请配置环境变量 VERCEL_TOKEN');
  }

  const baseUrl = resolveApiBaseUrl();
  const url = buildSafeHttpUrl(baseUrl, apiPath, 'VERCEL_API_BASE_URL');
  if (options.teamId) {
    url.searchParams.set('teamId', options.teamId);
  }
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
    'User-Agent': 'Reeve-Vercel-Plugin/1.2',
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
    throw new Error(`Vercel 网络请求失败：${redactSecretText(err?.message || err)}`);
  }
  const text = await readBoundedText(res);
  let parsed = null;
  if (text && text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      if (res.ok) {
        throw new Error(`Vercel API 返回了非 JSON 响应 (HTTP ${res.status})`);
      }
      parsed = null;
    }
  }
  if (!res.ok) {
    const errMsg =
      (parsed && typeof parsed === 'object' && (parsed.error?.message || parsed.message)) ||
      res.statusText ||
      '请求失败';
    throw new Error(`Vercel API 错误 (${res.status})：${redactSecretText(errMsg)}`);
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
  async list_projects(args = {}, ctx = {}) {
    const scope = await resolveScope(args, ctx);
    const data = await vercelRequest(args, 'GET', '/v9/projects', {
      teamId: scope.teamId,
      query: {
        search: args.search,
        limit: args.limit ?? 20,
      },
    });
    const projects = Array.isArray(data?.projects) ? data.projects : [];
    return {
      count: projects.length,
      projects: projects.map((p) => ({
        id: p.id,
        name: p.name,
        framework: p.framework || null,
        nodeVersion: p.nodeVersion || null,
        updatedAt: p.updatedAt || null,
        link: p.link ? { type: p.link.type, org: p.link.org, repo: p.link.repo } : null,
        latestProductionUrl: p.targets?.production?.url || null,
      })),
    };
  },

  async get_project(args = {}, ctx = {}) {
    const scope = await resolveScope(args, ctx);
    if (!scope.projectId) {
      throw new Error('未指定 projectId 且项目目录中不存在 .vercel/project.json');
    }
    const p = await vercelRequest(args, 'GET', `/v9/projects/${encodeURIComponent(scope.projectId)}`, {
      teamId: scope.teamId,
    });
    return {
      id: p.id,
      name: p.name,
      framework: p.framework || null,
      nodeVersion: p.nodeVersion || null,
      buildCommand: p.buildCommand || null,
      outputDirectory: p.outputDirectory || null,
      rootDirectory: p.rootDirectory || null,
      link: p.link ? { type: p.link.type, org: p.link.org, repo: p.link.repo } : null,
      alias: Array.isArray(p.alias) ? p.alias.map((a) => a.domain) : [],
      localConfigFound: scope.localConfigFound,
    };
  },

  async list_deployments(args = {}, ctx = {}) {
    const scope = await resolveScope(args, ctx);
    const data = await vercelRequest(args, 'GET', '/v6/deployments', {
      teamId: scope.teamId,
      query: {
        projectId: scope.projectId || undefined,
        target: args.target,
        state: args.state,
        limit: args.limit ?? 15,
      },
    });
    const deployments = Array.isArray(data?.deployments) ? data.deployments : [];
    return {
      projectId: scope.projectId || null,
      count: deployments.length,
      deployments: deployments.map((d) => ({
        uid: d.uid,
        name: d.name,
        url: d.url ? `https://${d.url}` : null,
        state: d.state || d.readyState,
        target: d.target || 'preview',
        createdAt: d.createdAt || d.created || null,
        creator: d.creator?.username || null,
        gitCommitSha: d.meta?.githubCommitSha || d.meta?.gitlabCommitSha || null,
        gitBranch: d.meta?.githubCommitRef || d.meta?.gitlabCommitRef || null,
        gitMessage: d.meta?.githubCommitMessage || d.meta?.gitlabCommitMessage || null,
      })),
    };
  },

  async get_deployment(args = {}, ctx = {}) {
    const deploymentId = String(args.deploymentId || '').trim();
    if (!deploymentId) throw new Error('deploymentId 不能为空');
    const scope = await resolveScope(args, ctx);
    const d = await vercelRequest(args, 'GET', `/v13/deployments/${encodeURIComponent(deploymentId)}`, {
      teamId: scope.teamId,
    });
    return {
      id: d.id || d.uid,
      name: d.name,
      url: d.url ? `https://${d.url}` : null,
      readyState: d.readyState || d.status,
      target: d.target || 'preview',
      createdAt: d.createdAt || null,
      buildingAt: d.buildingAt || null,
      ready: d.ready || null,
      errorCode: d.errorCode || null,
      errorMessage: d.errorMessage ? redactSecretText(d.errorMessage) : null,
      alias: Array.isArray(d.alias) ? d.alias : [],
      regions: Array.isArray(d.regions) ? d.regions : [],
      meta: d.meta || {},
    };
  },

  async get_deployment_events(args = {}, ctx = {}) {
    const deploymentId = String(args.deploymentId || '').trim();
    if (!deploymentId) throw new Error('deploymentId 不能为空');
    const scope = await resolveScope(args, ctx);
    const limit = Math.min(Math.max(Number(args.limit) || 120, 1), 500);
    const data = await vercelRequest(
      args,
      'GET',
      `/v3/deployments/${encodeURIComponent(deploymentId)}/events`,
      {
        teamId: scope.teamId,
        query: { limit },
      },
    );
    const events = Array.isArray(data) ? data : [];
    const lines = events.slice(0, limit).map((ev) => ({
      type: ev.type || 'log',
      created: ev.created || null,
      text: redactSecretText(ev.payload?.text || ev.text || ''),
    }));
    return {
      deploymentId,
      count: lines.length,
      events: lines,
    };
  },

  async list_env_vars(args = {}, ctx = {}) {
    const scope = await resolveScope(args, ctx);
    if (!scope.projectId) {
      throw new Error('未指定 projectId 且项目目录中不存在 .vercel/project.json');
    }
    const data = await vercelRequest(
      args,
      'GET',
      `/v9/projects/${encodeURIComponent(scope.projectId)}/env`,
      {
        teamId: scope.teamId,
      },
    );
    const envs = Array.isArray(data?.envs) ? data.envs : [];
    return {
      projectId: scope.projectId,
      count: envs.length,
      envs: envs.map((e) => ({
        id: e.id,
        key: e.key,
        type: e.type,
        target: Array.isArray(e.target) ? e.target : [],
        gitBranch: e.gitBranch || null,
        updatedAt: e.updatedAt || null,
        redacted: true,
      })),
    };
  },

  async trigger_redeploy(args = {}, ctx = {}) {
    const deploymentId = String(args.deploymentId || '').trim();
    if (!deploymentId) throw new Error('deploymentId 不能为空');
    const scope = await resolveScope(args, ctx);
    const payload = {
      deploymentId,
      name: args.name || undefined,
      target: args.target || undefined,
    };
    const res = await vercelRequest(args, 'POST', '/v13/deployments', {
      teamId: scope.teamId,
      body: payload,
    });
    return {
      ok: true,
      id: res.id || res.uid,
      name: res.name,
      url: res.url ? `https://${res.url}` : null,
      readyState: res.readyState || res.status || 'QUEUED',
      target: res.target || args.target || 'preview',
    };
  },

  async upsert_env_var(args = {}, ctx = {}) {
    const scope = await resolveScope(args, ctx);
    if (!scope.projectId) {
      throw new Error('未指定 projectId 且项目目录中不存在 .vercel/project.json');
    }
    const key = String(args.key || '').trim();
    if (!key) throw new Error('环境变量 key 不能为空');
    if (args.value === undefined || args.value === null) {
      throw new Error('环境变量 value 不能为空');
    }
    const target = Array.isArray(args.target) && args.target.length > 0 ? args.target : ['production', 'preview'];
    const type = args.type || 'encrypted';
    const body = {
      key,
      value: String(args.value),
      target,
      type,
    };
    if (args.gitBranch) {
      body.gitBranch = String(args.gitBranch);
    }
    const res = await vercelRequest(
      args,
      'POST',
      `/v10/projects/${encodeURIComponent(scope.projectId)}/env`,
      {
        teamId: scope.teamId,
        query: { upsert: 'true' },
        body,
      },
    );
    return {
      ok: true,
      projectId: scope.projectId,
      id: res.created?.id || res.id || null,
      key,
      target,
      type,
      redacted: true,
    };
  },

  async inspect_domains(args = {}, ctx = {}) {
    const scope = await resolveScope(args, ctx);
    if (!scope.projectId) {
      throw new Error('未指定 projectId 且项目目录中不存在 .vercel/project.json');
    }
    const data = await vercelRequest(
      args,
      'GET',
      `/v9/projects/${encodeURIComponent(scope.projectId)}/domains`,
      {
        teamId: scope.teamId,
        query: {
          limit: Math.min(Math.max(Number(args.limit) || 20, 1), 100),
        },
      },
    );
    let domains = Array.isArray(data?.domains) ? data.domains : [];
    const targetDomain = String(args.domain || '').trim().toLowerCase();
    if (targetDomain) {
      domains = domains.filter((d) => String(d.name || '').toLowerCase() === targetDomain);
    }

    const inspectConfig = args.checkDnsConfig !== false;
    const diagnosed = await Promise.all(
      domains.map(async (d, idx) => {
        const entry = {
          name: d.name,
          verified: Boolean(d.verified),
          redirect: d.redirect || null,
          redirectStatusCode: d.redirectStatusCode || null,
          gitBranch: d.gitBranch || null,
          verification: Array.isArray(d.verification) ? d.verification : [],
          dnsConfig: null,
          dnsConfigError: null,
        };
        if (inspectConfig && idx < 5 && d.name) {
          try {
            const cfg = await vercelRequest(
              args,
              'GET',
              `/v6/domains/${encodeURIComponent(d.name)}/config`,
              { teamId: scope.teamId },
            );
            entry.dnsConfig = {
              configuredBy: cfg?.configuredBy || null,
              misconfigured: Boolean(cfg?.misconfigured),
              acceptedChallenges: Array.isArray(cfg?.acceptedChallenges) ? cfg.acceptedChallenges : [],
              cnames: Array.isArray(cfg?.cnames) ? cfg.cnames : [],
              aValues: Array.isArray(cfg?.aValues) ? cfg.aValues : [],
            };
          } catch (err) {
            entry.dnsConfigError = redactSecretText(err?.message || String(err));
          }
        }
        return entry;
      }),
    );

    const misconfiguredCount = diagnosed.filter((d) => d.dnsConfig?.misconfigured).length;
    const unverifiedCount = diagnosed.filter((d) => !d.verified).length;
    return {
      projectId: scope.projectId,
      count: diagnosed.length,
      misconfiguredCount,
      unverifiedCount,
      domains: diagnosed,
    };
  },

  async rollback_or_promote_deployment(args = {}, ctx = {}) {
    const scope = await resolveScope(args, ctx);
    if (!scope.projectId) {
      throw new Error('未指定 projectId 且项目目录中不存在 .vercel/project.json');
    }
    const deploymentId = String(args.deploymentId || '').trim();
    if (!deploymentId) throw new Error('deploymentId 不能为空');
    const action = String(args.action || '').trim().toLowerCase();
    if (action !== 'rollback' && action !== 'promote') {
      throw new Error('action 必须为 rollback 或 promote');
    }

    const apiPath =
      action === 'rollback'
        ? `/v9/projects/${encodeURIComponent(scope.projectId)}/rollback/${encodeURIComponent(deploymentId)}`
        : `/v10/projects/${encodeURIComponent(scope.projectId)}/promote/${encodeURIComponent(deploymentId)}`;

    const query = {};
    if (action === 'rollback' && args.description) {
      query.description = String(args.description).slice(0, 200);
    }

    const res = await vercelRequest(args, 'POST', apiPath, {
      teamId: scope.teamId,
      query,
    });

    return {
      ok: true,
      action,
      projectId: scope.projectId,
      deploymentId,
      status: res?.status || 'triggered',
      jobId: res?.jobId || res?.id || null,
    };
  },

  async list_edge_configs(args = {}, ctx = {}) {
    const scope = await resolveScope(args, ctx);
    const data = await vercelRequest(args, 'GET', '/v1/edge-config', {
      teamId: scope.teamId,
    });
    const list = Array.isArray(data) ? data : Array.isArray(data?.edgeConfigs) ? data.edgeConfigs : [];
    return {
      teamId: scope.teamId || null,
      count: list.length,
      edgeConfigs: list.map((ec) => ({
        id: ec.id,
        slug: ec.slug,
        itemCount: ec.itemCount ?? null,
        sizeInBytes: ec.sizeInBytes ?? null,
        digest: ec.digest || null,
        updatedAt: ec.updatedAt || null,
        createdAt: ec.createdAt || null,
      })),
    };
  },

  async inspect_project_config(args = {}, ctx = {}) {
    const rootPath = projectRootFrom(ctx);
    const scope = await resolveScope(args, ctx);
    const localVercelJson = await readLocalVercelJson(rootPath);

    let remoteProject = null;
    let remoteError = null;
    if (scope.projectId && resolveVercelToken()) {
      try {
        const p = await vercelRequest(
          args,
          'GET',
          `/v9/projects/${encodeURIComponent(scope.projectId)}`,
          { teamId: scope.teamId },
        );
        const remoteCrons = Array.isArray(p?.crons?.definitions)
          ? p.crons.definitions.map((c) => ({
              path: c.path || '',
              schedule: c.schedule || '',
              host: c.host || null,
            }))
          : [];
        remoteProject = {
          id: p.id,
          name: p.name,
          framework: p.framework || null,
          nodeVersion: p.nodeVersion || null,
          buildCommand: p.buildCommand || null,
          outputDirectory: p.outputDirectory || null,
          rootDirectory: p.rootDirectory || null,
          serverlessFunctionRegion: p.serverlessFunctionRegion || null,
          autoExposeSystemEnvs: Boolean(p.autoExposeSystemEnvs),
          cronsEnabled: Boolean(p?.crons?.enabledAt) || remoteCrons.length > 0,
          cronsDisabledAt: p?.crons?.disabledAt || null,
          crons: remoteCrons,
        };
      } catch (err) {
        remoteError = redactSecretText(err?.message || String(err));
      }
    }

    return {
      projectId: scope.projectId || null,
      localProjectLinked: scope.localConfigFound,
      localVercelJson,
      remoteProject,
      remoteError,
      summary: {
        localCronCount: localVercelJson?.crons?.length || 0,
        remoteCronCount: remoteProject?.crons?.length || 0,
      },
    };
  },
};

function deploymentStateTone(state) {
  const upper = String(state || '').toUpperCase();
  if (upper === 'READY') return 'success';
  if (upper === 'ERROR' || upper === 'CANCELED') return 'danger';
  if (upper === 'BUILDING' || upper === 'INITIALIZING' || upper === 'QUEUED') return 'warning';
  return 'neutral';
}

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? ctx.state : {};
      const rootPath = projectRootFrom(ctx);
      const [local, localJson] = await Promise.all([
        readLocalVercelConfig(rootPath),
        readLocalVercelJson(rootPath),
      ]);
      const hasToken = Boolean(resolveVercelToken());
      const lastProbe = state.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

      let badgeText = '待授权';
      let badgeTone = 'warning';
      if (lastProbe?.ok) {
        if (lastProbe.errorCount > 0) {
          badgeText = `${lastProbe.errorCount} 异常`;
          badgeTone = 'danger';
        } else if (lastProbe.misconfiguredDomainCount > 0) {
          badgeText = `${lastProbe.misconfiguredDomainCount} 域名异常`;
          badgeTone = 'warning';
        } else {
          badgeText = '运行正常';
          badgeTone = 'success';
        }
      } else if (lastProbe?.error) {
        badgeText = '同步异常';
        badgeTone = 'danger';
      } else if (hasToken && local?.projectId) {
        badgeText = '已绑定';
        badgeTone = 'accent';
      } else if (hasToken) {
        badgeText = '已配令牌';
        badgeTone = 'neutral';
      }

      const projectLabel = local?.projectName || local?.projectId || '未绑定项目';
      const cronHint = localJson?.crons?.length ? ` · Cron×${localJson.crons.length}` : '';
      const projectMeta = local?.projectId
        ? `.vercel/project.json${local.orgId ? ` · ${local.orgId}` : ''}${cronHint}`
        : localJson
          ? `vercel.json${cronHint}`
          : '未检测到 .vercel/project.json';

      const deployments = Array.isArray(lastProbe?.deployments) ? lastProbe.deployments.slice(0, 6) : [];
      let listChildren;
      if (lastProbe?.error) {
        listChildren = [
          {
            type: 'text',
            text: `部署拉取失败：${redactSecretText(lastProbe.error)}`,
            size: 'sm',
            tone: 'danger',
          },
          {
            type: 'text',
            text: '请前往「插件详情页 → 账号授权与连接」通过 Vercel CLI 浏览器一键授权，或更新已托管 Access Token 并核对本地 .vercel/project.json 项目绑定。',
            size: 'xs',
            tone: 'muted',
          },
        ];
      } else if (lastProbe?.ok) {
        listChildren =
          deployments.length > 0
            ? deployments.map((d) => ({
                type: 'list_item',
                title: `${d.name || 'deployment'} · ${d.target === 'production' ? '生产' : '预览'}`,
                subtitle: `${d.gitBranch || '手动触发'}${d.gitCommitSha ? ` (${String(d.gitCommitSha).slice(0, 7)})` : ''}`,
                meta: String(d.state || 'UNKNOWN'),
                tone: deploymentStateTone(d.state),
                action: {
                  type: 'insert_text',
                  text: `请调用 vercel 插件查看部署 ${d.uid} 的详情与构建事件日志，检查是否存在异常。`,
                },
              }))
            : [
                {
                  type: 'empty',
                  title: '暂无最近部署记录',
                  subtitle: lastProbe.projectCount != null ? `当前账号共 ${lastProbe.projectCount} 个项目` : '尚未触发过云端部署',
                },
              ];
      } else if (!hasToken) {
        listChildren = [
          {
            type: 'empty',
            title: '尚未连接 Vercel 账号',
            subtitle:
              '前往「插件详情页 → 账号授权与连接」一键通过 Vercel CLI 浏览器授权，或加密托管 Access Token 后即可拉取部署概览（同时兼容 VERCEL_TOKEN 环境变量）。',
          },
        ];
      } else {
        listChildren = [
          {
            type: 'empty',
            title: '尚未拉取云端部署',
            subtitle: local?.projectId
              ? '已识别本地 .vercel 项目配置与令牌，点击上方按钮同步最近部署。'
              : '已识别令牌，点击上方按钮拉取账号最近的部署列表。',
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
                { type: 'text', text: '部署流水线 · 构建日志与环境概览', size: 'xs', tone: 'muted' },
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
                  label: '本地项目',
                  value: projectLabel,
                  meta: projectMeta,
                  tone: local?.projectId ? 'accent' : 'neutral',
                },
                {
                  type: 'stat',
                  label: '最近部署',
                  value: lastProbe?.ok ? `${lastProbe.count ?? 0} 条` : hasToken ? '待拉取' : '待授权',
                  meta: lastProbe?.ok
                    ? `异常 ${lastProbe.errorCount ?? 0} 条`
                    : hasToken
                      ? '授权凭据已就绪'
                      : '支持 Vercel CLI 浏览器一键授权',
                  tone: lastProbe?.errorCount > 0 ? 'danger' : hasToken ? 'success' : 'warning',
                },
              ],
            },
            {
              type: 'button',
              label: '拉取部署概览',
              variant: 'primary',
              action: { type: 'dispatch', handler: 'probe' },
            },
            {
              type: 'card',
              title: '最近部署记录',
              subtitle: '点击任意部署可快速填入日志排障指令',
              gap: 6,
              children: listChildren,
            },
            {
              type: 'card',
              title: '快捷排障指令',
              gap: 6,
              children: [
                {
                  type: 'button',
                  label: '诊断最新失败构建',
                  variant: 'default',
                  action: {
                    type: 'insert_text',
                    text: '请调用 vercel 插件查找最近状态为 ERROR 的部署，拉取构建事件日志定位报错根因并给出修复方案。',
                  },
                },
                {
                  type: 'button',
                  label: '核对项目环境变量键名',
                  variant: 'quiet',
                  action: {
                    type: 'insert_text',
                    text: '请调用 vercel 插件只读列出当前项目的环境变量键名与生效环境（保持脱敏），对比本地代码检查是否有遗漏。',
                  },
                },
                {
                  type: 'button',
                  label: '诊断域名 DNS/SSL 与 Cron 配置',
                  variant: 'quiet',
                  action: {
                    type: 'insert_text',
                    text: '请调用 vercel 插件执行 inspect_domains、inspect_project_config 与 list_edge_configs，排查域名 DNS/SSL 配置异常、Cron Jobs 与 Edge Config 概况。',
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
        const [depsRes, domainsRes] = await Promise.all([
          tools.list_deployments({ limit: 6, projectId: payload?.projectId }, ctx),
          tools.inspect_domains({ projectId: payload?.projectId, checkDnsConfig: true }, ctx).catch(() => null),
        ]);
        const list = Array.isArray(depsRes?.deployments) ? depsRes.deployments.slice(0, 6) : [];
        const errorCount = list.filter((d) => String(d.state || '').toUpperCase() === 'ERROR').length;
        const misconfiguredDomainCount = domainsRes?.misconfiguredCount ?? 0;

        nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            projectId: depsRes.projectId || null,
            count: depsRes.count ?? list.length,
            errorCount,
            domainCount: domainsRes?.count ?? 0,
            misconfiguredDomainCount,
            deployments: list,
            checkedAt: new Date().toISOString(),
          },
        };
        toast =
          errorCount > 0
            ? `已同步 ${list.length} 条部署，发现 ${errorCount} 条失败构建`
            : misconfiguredDomainCount > 0
              ? `已同步 ${list.length} 条部署，发现 ${misconfiguredDomainCount} 个域名 DNS/SSL 异常`
              : `已同步 ${list.length} 条最新 Vercel 部署`;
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
        toast = `Vercel 同步失败：${safeError}`;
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
