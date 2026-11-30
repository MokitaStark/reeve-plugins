import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

let pluginContext = null;

const DEFAULT_RAILWAY_API_URL = 'https://backboard.railway.com/graphql/v2';
const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const HTTP_TIMEOUT_MS = 15_000;

function projectRootFrom(ctx) {
  return ctx?.project?.rootPath || pluginContext?.project?.rootPath || '';
}

function resolveRailwayToken() {
  return String(process.env.RAILWAY_TOKEN || process.env.RAILWAY_API_TOKEN || '').trim();
}

/** 对日志、异常和响应文本中的常见令牌与敏感键值进行脱敏。 */
export function redactSecretText(text) {
  let msg = String(text ?? '');
  const envSecrets = [process.env.RAILWAY_TOKEN, process.env.RAILWAY_API_TOKEN]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of envSecrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]+/gi, '$1***')
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)([^@\s/]+)(@)/gi, '$1***$3')
    .replace(
      /((?:railway[_-]?token|project[_-]?token|access[_-]?token|auth[_-]?token|token|api[_-]?key|secret|password)\s*[=:]\s*)[^\s'",;)}\]]+/gi,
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

/** 校验并规范化 Railway GraphQL 端点地址，阻断 SSRF、凭据内嵌与非法协议。 */
export function assertSafeRailwayUrl(rawUrl, label = 'RAILWAY_API_URL') {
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
  const pathOnly = u.pathname || '/';
  let decoded;
  try {
    decoded = decodeURIComponent(pathOnly);
  } catch {
    throw new Error(`${label} 路径包含无效编码`);
  }
  const hasTraversal = (p) => p.split('/').some((seg) => seg === '..' || seg === '.');
  if (hasTraversal(pathOnly) || hasTraversal(decoded)) {
    throw new Error(`${label} 禁止包含目录穿越段`);
  }
  if (u.protocol === 'https:') {
    return u.toString();
  }
  if (u.protocol === 'http:' && isLoopbackHost(host)) {
    return u.toString();
  }
  throw new Error(`${label} 仅支持 HTTPS（仅本机回环地址允许 HTTP）`);
}

function resolveApiUrl() {
  return assertSafeRailwayUrl(process.env.RAILWAY_API_URL || DEFAULT_RAILWAY_API_URL, 'RAILWAY_API_URL');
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

function parseTomlStringValue(raw) {
  const trimmed = stripTomlInlineComment(raw);
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseRailwayToml(rawText) {
  const sections = { _root: {} };
  let current = '_root';
  for (const line of String(rawText || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const sectionMatch = trimmed.match(/^\[([^\]]+)\]$/);
    if (sectionMatch) {
      current = sectionMatch[1].trim();
      if (!sections[current]) sections[current] = {};
      continue;
    }
    const kvMatch = trimmed.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
    if (!kvMatch) continue;
    sections[current][kvMatch[1].trim()] = parseTomlStringValue(kvMatch[2]);
  }
  const root = sections._root || {};
  const build = sections.build || {};
  const deploy = sections.deploy || {};
  return {
    source: 'railway.toml',
    projectId: String(root.projectId || root.project_id || '').trim(),
    environmentId: String(root.environmentId || root.environment_id || '').trim(),
    serviceId: String(root.serviceId || root.service_id || '').trim(),
    builder: String(build.builder || '').trim(),
    buildCommand: String(build.buildCommand || build.build_command || '').trim(),
    startCommand: String(deploy.startCommand || deploy.start_command || '').trim(),
    healthcheckPath: String(deploy.healthcheckPath || deploy.healthcheck_path || '').trim(),
    restartPolicyType: String(deploy.restartPolicyType || deploy.restart_policy_type || '').trim(),
  };
}

/** 只读探测项目根目录下的 railway.json / railway.toml 配置线索（阻断越界/悬空符号链接）。 */
export async function readLocalRailwayConfig(rootPath) {
  if (!rootPath) return null;

  const jsonPath = resolveSafeWorkspaceReadFile(rootPath, 'railway.json');
  if (jsonPath) {
    try {
      const raw = await readFile(jsonPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return {
          source: 'railway.json',
          projectId: String(parsed.projectId || parsed.project_id || '').trim(),
          environmentId: String(parsed.environmentId || parsed.environment_id || '').trim(),
          serviceId: String(parsed.serviceId || parsed.service_id || '').trim(),
          builder: String(parsed.build?.builder || '').trim(),
          buildCommand: String(parsed.build?.buildCommand || '').trim(),
          startCommand: String(parsed.deploy?.startCommand || '').trim(),
          healthcheckPath: String(parsed.deploy?.healthcheckPath || '').trim(),
          restartPolicyType: String(parsed.deploy?.restartPolicyType || '').trim(),
        };
      }
    } catch {
      // 忽略损坏的 railway.json 并尝试回退到 railway.toml
    }
  }

  const tomlPath = resolveSafeWorkspaceReadFile(rootPath, 'railway.toml');
  if (tomlPath) {
    try {
      const raw = await readFile(tomlPath, 'utf8');
      return parseRailwayToml(raw);
    } catch {
      return null;
    }
  }

  return null;
}

async function resolveScope(args = {}, ctx = {}) {
  const local = await readLocalRailwayConfig(projectRootFrom(ctx));
  const projectId = String(args.projectId || process.env.RAILWAY_PROJECT_ID || local?.projectId || '').trim();
  const environmentId = String(
    args.environmentId || process.env.RAILWAY_ENVIRONMENT_ID || local?.environmentId || '',
  ).trim();
  const serviceId = String(args.serviceId || process.env.RAILWAY_SERVICE_ID || local?.serviceId || '').trim();
  return {
    projectId,
    environmentId,
    serviceId,
    localConfig: local,
    localConfigFound: Boolean(local),
  };
}

/** 执行 Railway GraphQL 请求，统一处理 SSRF、超时、有界读取、非 JSON 校验与 GraphQL errors 脱敏。 */
async function railwayGraphQL(query, variables = {}) {
  const token = resolveRailwayToken();
  if (!token) {
    throw new Error('缺少 Railway 访问令牌，请配置环境变量 RAILWAY_TOKEN 或 RAILWAY_API_TOKEN');
  }
  const apiUrl = resolveApiUrl();

  let res;
  try {
    res = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'Reeve-Railway-Plugin/1.0',
      },
      body: JSON.stringify({ query, variables }),
      redirect: 'error',
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`Railway 网络请求失败：${redactSecretText(err?.message || err)}`);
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
        throw new Error(`Railway API 返回了非 JSON 响应 (HTTP ${res.status})`);
      }
      parsed = null;
    }
  }

  if (!res.ok) {
    const gqlErr = Array.isArray(parsed?.errors) && parsed.errors[0]?.message ? parsed.errors[0].message : '';
    const errMsg = gqlErr || parsed?.message || res.statusText || '请求失败';
    throw new Error(`Railway API 错误 (${res.status})：${redactSecretText(errMsg)}`);
  }

  if (parsed === null) {
    return null;
  }

  if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
    const joined = parsed.errors
      .map((e) => (e && typeof e === 'object' ? e.message || JSON.stringify(e) : String(e)))
      .filter(Boolean)
      .join('；');
    throw new Error(`Railway GraphQL 错误：${redactSecretText(joined || '未知查询错误')}`);
  }

  return parsed.data ?? null;
}

function unwrapEdges(conn) {
  if (!conn) return [];
  if (Array.isArray(conn)) return conn;
  if (Array.isArray(conn.edges)) {
    return conn.edges.map((e) => e?.node).filter(Boolean);
  }
  if (Array.isArray(conn.nodes)) {
    return conn.nodes.filter(Boolean);
  }
  return [];
}

function sanitizeDeploymentMeta(meta) {
  if (!meta || typeof meta !== 'object') return {};
  const result = {};
  for (const [key, val] of Object.entries(meta)) {
    if (typeof val === 'string') {
      result[key] = redactSecretText(val);
    } else if (typeof val === 'number' || typeof val === 'boolean' || val === null) {
      result[key] = val;
    }
  }
  return result;
}

const QUERY_LIST_PROJECTS = `
query ListProjects($first: Int) {
  projects(first: $first) {
    edges {
      node {
        id
        name
        description
        createdAt
        updatedAt
        environments {
          edges {
            node {
              id
              name
            }
          }
        }
        services {
          edges {
            node {
              id
              name
            }
          }
        }
      }
    }
  }
}
`;

const QUERY_LIST_SERVICES = `
query ListServices($projectId: String!) {
  project(id: $projectId) {
    id
    name
    environments {
      edges {
        node {
          id
          name
        }
      }
    }
    services {
      edges {
        node {
          id
          name
          updatedAt
          serviceInstances {
            edges {
              node {
                environmentId
                latestDeployment {
                  id
                  status
                  createdAt
                  staticUrl
                  url
                }
              }
            }
          }
          deployments(first: 1) {
            edges {
              node {
                id
                status
                createdAt
                staticUrl
                url
                environmentId
              }
            }
          }
        }
      }
    }
  }
}
`;

const QUERY_LIST_DEPLOYMENTS = `
query ListDeployments($first: Int, $input: DeploymentListInput!) {
  deployments(first: $first, input: $input) {
    edges {
      node {
        id
        status
        createdAt
        updatedAt
        staticUrl
        url
        environmentId
        serviceId
        meta
      }
    }
  }
}
`;

const QUERY_BUILD_LOGS = `
query BuildLogs($deploymentId: String!, $limit: Int, $filter: String) {
  buildLogs(deploymentId: $deploymentId, limit: $limit, filter: $filter) {
    message
    severity
    timestamp
  }
}
`;

const QUERY_DEPLOYMENT_LOGS = `
query DeploymentLogs($deploymentId: String!, $limit: Int, $filter: String) {
  deploymentLogs(deploymentId: $deploymentId, limit: $limit, filter: $filter) {
    message
    severity
    timestamp
  }
}
`;

const QUERY_LIST_VARIABLES = `
query ListVariables($projectId: String!, $environmentId: String!, $serviceId: String) {
  variables(projectId: $projectId, environmentId: $environmentId, serviceId: $serviceId)
}
`;

const MUTATION_DEPLOYMENT_REDEPLOY = `
mutation DeploymentRedeploy($id: String!, $usePreviousImageTag: Boolean) {
  deploymentRedeploy(id: $id, usePreviousImageTag: $usePreviousImageTag) {
    id
    status
    createdAt
    staticUrl
    url
    environmentId
    serviceId
  }
}
`;

const MUTATION_SERVICE_INSTANCE_REDEPLOY = `
mutation ServiceInstanceRedeploy($environmentId: String!, $serviceId: String!) {
  serviceInstanceRedeploy(environmentId: $environmentId, serviceId: $serviceId)
}
`;

export async function activate(context) {
  pluginContext = context || null;
}

export async function deactivate() {
  pluginContext = null;
}

export const tools = {
  async list_projects(args = {}) {
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
    const search = String(args.search || '').trim().toLowerCase();
    const data = await railwayGraphQL(QUERY_LIST_PROJECTS, { first: limit });
    const rawProjects = unwrapEdges(data?.projects || data?.me?.projects);
    const filtered = search
      ? rawProjects.filter((p) => {
          const hay = `${p?.name || ''} ${p?.description || ''}`.toLowerCase();
          return hay.includes(search);
        })
      : rawProjects;

    return {
      count: filtered.length,
      projects: filtered.slice(0, limit).map((p) => ({
        id: p.id,
        name: p.name,
        description: p.description || null,
        createdAt: p.createdAt || null,
        updatedAt: p.updatedAt || null,
        environments: unwrapEdges(p.environments).map((env) => ({
          id: env.id,
          name: env.name,
        })),
        services: unwrapEdges(p.services).map((svc) => ({
          id: svc.id,
          name: svc.name,
        })),
      })),
    };
  },

  async list_services(args = {}, ctx = {}) {
    const scope = await resolveScope(args, ctx);
    if (!scope.projectId) {
      throw new Error('缺少 projectId，请显式传入或在环境变量 RAILWAY_PROJECT_ID / 本地配置中指定');
    }
    const data = await railwayGraphQL(QUERY_LIST_SERVICES, { projectId: scope.projectId });
    const project = data?.project;
    if (!project) {
      throw new Error(`未找到 Railway 项目：${scope.projectId}`);
    }
    const envFilter = String(args.environmentId || '').trim();
    const rawServices = unwrapEdges(project.services);

    return {
      projectId: project.id || scope.projectId,
      projectName: project.name || null,
      environments: unwrapEdges(project.environments).map((env) => ({
        id: env.id,
        name: env.name,
      })),
      count: rawServices.length,
      services: rawServices.map((svc) => {
        const instances = unwrapEdges(svc.serviceInstances);
        const matchedInstance = envFilter
          ? instances.find((inst) => inst.environmentId === envFilter)
          : instances.find((inst) => inst.latestDeployment) || instances[0];
        const fallbackDep = unwrapEdges(svc.deployments)[0] || null;
        const latest = matchedInstance?.latestDeployment || fallbackDep || null;
        return {
          id: svc.id,
          name: svc.name,
          updatedAt: svc.updatedAt || null,
          latestDeployment: latest
            ? {
                id: latest.id,
                status: latest.status || null,
                environmentId: matchedInstance?.environmentId || latest.environmentId || null,
                url: latest.url || (latest.staticUrl ? `https://${latest.staticUrl}` : null),
                createdAt: latest.createdAt || null,
              }
            : null,
        };
      }),
    };
  },

  async list_deployments(args = {}, ctx = {}) {
    const scope = await resolveScope(args, ctx);
    const limit = Math.min(Math.max(Number(args.limit) || 15, 1), 100);
    const input = {};
    if (scope.projectId) input.projectId = scope.projectId;
    if (args.serviceId) input.serviceId = String(args.serviceId).trim();
    if (args.environmentId) input.environmentId = String(args.environmentId).trim();
    if (args.status) input.status = String(args.status).trim();

    const data = await railwayGraphQL(QUERY_LIST_DEPLOYMENTS, { first: limit, input });
    const deployments = unwrapEdges(data?.deployments);
    return {
      projectId: input.projectId || null,
      serviceId: input.serviceId || null,
      environmentId: input.environmentId || null,
      count: deployments.length,
      deployments: deployments.slice(0, limit).map((d) => ({
        id: d.id,
        status: d.status || null,
        createdAt: d.createdAt || null,
        updatedAt: d.updatedAt || null,
        url: d.url || (d.staticUrl ? `https://${d.staticUrl}` : null),
        environmentId: d.environmentId || null,
        serviceId: d.serviceId || null,
        meta: sanitizeDeploymentMeta(d.meta),
      })),
    };
  },

  async get_deployment_logs(args = {}) {
    const deploymentId = String(args.deploymentId || '').trim();
    if (!deploymentId) {
      throw new Error('deploymentId 不能为空');
    }
    const logType = args.type === 'build' ? 'build' : 'deploy';
    const limit = Math.min(Math.max(Number(args.limit) || 120, 1), 500);
    const filter = args.filter ? String(args.filter).trim() : undefined;

    const query = logType === 'build' ? QUERY_BUILD_LOGS : QUERY_DEPLOYMENT_LOGS;
    const data = await railwayGraphQL(query, { deploymentId, limit, filter });
    const rawLogs = logType === 'build' ? data?.buildLogs : data?.deploymentLogs;
    const entries = Array.isArray(rawLogs) ? rawLogs : [];

    return {
      deploymentId,
      logType,
      count: entries.length,
      logs: entries.slice(0, limit).map((entry) => ({
        timestamp: entry?.timestamp || null,
        severity: entry?.severity || 'info',
        message: redactSecretText(entry?.message || ''),
      })),
    };
  },

  async list_variables(args = {}, ctx = {}) {
    const scope = await resolveScope(args, ctx);
    if (!scope.projectId) {
      throw new Error('缺少 projectId，请显式传入或在环境变量 RAILWAY_PROJECT_ID / 本地配置中指定');
    }
    if (!scope.environmentId) {
      throw new Error('缺少 environmentId，请显式传入或在环境变量 RAILWAY_ENVIRONMENT_ID / 本地配置中指定');
    }
    const serviceId = String(args.serviceId || '').trim() || undefined;
    const data = await railwayGraphQL(QUERY_LIST_VARIABLES, {
      projectId: scope.projectId,
      environmentId: scope.environmentId,
      serviceId,
    });
    const varsObj = data?.variables && typeof data.variables === 'object' ? data.variables : {};
    const keys = Object.keys(varsObj).sort();

    return {
      projectId: scope.projectId,
      environmentId: scope.environmentId,
      serviceId: serviceId || null,
      count: keys.length,
      redacted: true,
      variables: keys.map((key) => ({
        key,
        redacted: true,
      })),
    };
  },

  async trigger_redeploy(args = {}, ctx = {}) {
    const deploymentId = String(args.deploymentId || '').trim();
    const serviceId = String(args.serviceId || '').trim();
    const scope = await resolveScope(args, ctx);

    if (deploymentId) {
      const variables = { id: deploymentId };
      if (typeof args.usePreviousImageTag === 'boolean') {
        variables.usePreviousImageTag = args.usePreviousImageTag;
      }
      const data = await railwayGraphQL(MUTATION_DEPLOYMENT_REDEPLOY, variables);
      const dep = data?.deploymentRedeploy || null;
      return {
        ok: true,
        mode: 'deployment',
        deploymentId: dep?.id || deploymentId,
        serviceId: dep?.serviceId || null,
        environmentId: dep?.environmentId || null,
        status: dep?.status || 'QUEUED',
        createdAt: dep?.createdAt || null,
        url: dep?.url || (dep?.staticUrl ? `https://${dep.staticUrl}` : null),
      };
    }

    if (serviceId) {
      const environmentId = String(args.environmentId || scope.environmentId || '').trim();
      if (!environmentId) {
        throw new Error('使用 serviceId 触发重部署时必须提供 environmentId 或配置 RAILWAY_ENVIRONMENT_ID');
      }
      const data = await railwayGraphQL(MUTATION_SERVICE_INSTANCE_REDEPLOY, {
        environmentId,
        serviceId,
      });
      return {
        ok: data?.serviceInstanceRedeploy !== false,
        mode: 'service',
        deploymentId: null,
        serviceId,
        environmentId,
        status: data?.serviceInstanceRedeploy === false ? 'REJECTED' : 'QUEUED',
        createdAt: null,
        url: null,
      };
    }

    throw new Error('必须提供 deploymentId，或同时提供 serviceId 与 environmentId');
  },
};

function deploymentTone(status) {
  const upper = String(status || '').toUpperCase();
  if (upper === 'SUCCESS') return 'success';
  if (upper === 'FAILED' || upper === 'CRASHED') return 'danger';
  if (upper === 'BUILDING' || upper === 'DEPLOYING' || upper === 'INITIALIZING' || upper === 'QUEUED') {
    return 'warning';
  }
  return 'neutral';
}

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? ctx.state : {};
      const local = await readLocalRailwayConfig(projectRootFrom(ctx));
      const hasToken = Boolean(resolveRailwayToken());
      const lastProbe = state.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

      let badgeText = '待配令牌';
      let badgeTone = 'warning';
      if (lastProbe?.ok) {
        badgeText = lastProbe.errorCount > 0 ? `${lastProbe.errorCount} 异常` : '运行正常';
        badgeTone = lastProbe.errorCount > 0 ? 'danger' : 'success';
      } else if (lastProbe?.error) {
        badgeText = '同步异常';
        badgeTone = 'danger';
      } else if (hasToken && local) {
        badgeText = '已识别配置';
        badgeTone = 'accent';
      } else if (hasToken) {
        badgeText = '已配令牌';
        badgeTone = 'neutral';
      }

      const localValue = local
        ? local.builder || local.projectId || '已检测到配置'
        : '无本地配置';
      const localMeta = local
        ? `${local.source}${local.healthcheckPath ? ` · ${local.healthcheckPath}` : ''}`
        : '未检测到 railway.json / railway.toml';

      const deployments = Array.isArray(lastProbe?.deployments) ? lastProbe.deployments.slice(0, 6) : [];
      const projects = Array.isArray(lastProbe?.projects) ? lastProbe.projects.slice(0, 6) : [];

      let listChildren;
      if (lastProbe?.error) {
        listChildren = [
          {
            type: 'text',
            text: `状态拉取失败：${redactSecretText(lastProbe.error)}`,
            size: 'sm',
            tone: 'danger',
          },
          {
            type: 'text',
            text: '请确认环境变量 RAILWAY_TOKEN 或 RAILWAY_API_TOKEN 有效且具备项目访问权限。',
            size: 'xs',
            tone: 'muted',
          },
        ];
      } else if (lastProbe?.ok) {
        if (deployments.length > 0) {
          listChildren = deployments.map((d) => ({
            type: 'list_item',
            title: `${d.serviceId || 'service'} · ${d.id.slice(0, 8)}`,
            subtitle: d.url || `环境 ${d.environmentId || '默认'}`,
            meta: String(d.status || 'UNKNOWN'),
            tone: deploymentTone(d.status),
            action: {
              type: 'insert_text',
              text: `请调用 railway 插件拉取部署 ${d.id} 的构建日志与运行日志，排查当前状态 ${d.status}。`,
            },
          }));
        } else if (projects.length > 0) {
          listChildren = projects.map((p) => ({
            type: 'list_item',
            title: p.name || p.id,
            subtitle: `服务 ${p.services?.length ?? 0} 个 · 环境 ${p.environments?.length ?? 0} 个`,
            meta: '项目',
            tone: 'accent',
            action: {
              type: 'insert_text',
              text: `请调用 railway 插件查看项目 ${p.id}（${p.name}）下的服务列表与最近部署记录。`,
            },
          }));
        } else {
          listChildren = [
            {
              type: 'empty',
              title: '暂无项目或部署记录',
              subtitle: '当前令牌可访问的 Railway 项目列表为空。',
            },
          ];
        }
      } else if (!hasToken) {
        listChildren = [
          {
            type: 'empty',
            title: '尚未配置 RAILWAY_TOKEN',
            subtitle: '请在环境变量中设置 RAILWAY_TOKEN 或 RAILWAY_API_TOKEN 后点击上方按钮同步概览。',
          },
        ];
      } else {
        listChildren = [
          {
            type: 'empty',
            title: '尚未同步 Railway 云端状态',
            subtitle: local
              ? `已识别本地 ${local.source} 与访问令牌，点击上方按钮拉取项目与最近部署。`
              : '已识别访问令牌，点击上方按钮拉取项目与最近部署。',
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
                { type: 'text', text: 'GraphQL v2 · 项目与部署日志监控', size: 'xs', tone: 'muted' },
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
                  label: '本地配置',
                  value: localValue,
                  meta: localMeta,
                  tone: local ? 'accent' : 'neutral',
                },
                {
                  type: 'stat',
                  label: '项目 / 部署',
                  value: lastProbe?.ok
                    ? `${lastProbe.projectCount ?? 0} / ${lastProbe.deploymentCount ?? 0}`
                    : hasToken
                      ? '待同步'
                      : '缺令牌',
                  meta: lastProbe?.ok
                    ? `异常 ${lastProbe.errorCount ?? 0} 条`
                    : hasToken
                      ? '访问令牌已就绪'
                      : '需配置 RAILWAY_TOKEN',
                  tone: lastProbe?.errorCount > 0 ? 'danger' : hasToken ? 'success' : 'warning',
                },
              ],
            },
            {
              type: 'button',
              label: '拉取云端概览',
              variant: 'primary',
              action: { type: 'dispatch', handler: 'probe' },
            },
            {
              type: 'card',
              title: '最近部署与项目摘要',
              subtitle: '点击条目可快速生成日志排查或服务巡检指令',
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
                  label: '排查失败部署日志',
                  variant: 'default',
                  action: {
                    type: 'insert_text',
                    text: '请调用 railway 插件检查最近失败或崩溃的部署，分别提取构建日志与运行日志定位原因。',
                  },
                },
                {
                  type: 'button',
                  label: '核对环境变量键名（脱敏）',
                  variant: 'quiet',
                  action: {
                    type: 'insert_text',
                    text: '请调用 railway 插件只读列出目标环境下的环境变量键名（保持脱敏），核对服务所需配置是否完整。',
                  },
                },
                {
                  type: 'button',
                  label: '查看全部项目与服务状态',
                  variant: 'quiet',
                  action: {
                    type: 'insert_text',
                    text: '请调用 railway 插件列出所有项目及核心服务的最新部署状态。',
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
        const projectsRes = await tools.list_projects({ limit: 6 }, ctx);
        const projects = Array.isArray(projectsRes?.projects) ? projectsRes.projects.slice(0, 6) : [];
        const scope = await resolveScope(payload || {}, ctx);
        const targetProjectId = payload?.projectId || scope.projectId || projects[0]?.id || '';
        let deployments = [];
        if (targetProjectId) {
          const depsRes = await tools
            .list_deployments({ projectId: targetProjectId, limit: 6 }, ctx)
            .catch(() => ({ deployments: [] }));
          deployments = Array.isArray(depsRes?.deployments) ? depsRes.deployments.slice(0, 6) : [];
        }
        const errorCount = deployments.filter((d) => {
          const st = String(d.status || '').toUpperCase();
          return st === 'FAILED' || st === 'CRASHED';
        }).length;

        nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            projectId: targetProjectId || null,
            projectCount: projectsRes?.count ?? projects.length,
            projects,
            deploymentCount: deployments.length,
            deployments,
            errorCount,
            checkedAt: new Date().toISOString(),
          },
        };
        toast =
          errorCount > 0
            ? `已同步 ${projects.length} 个项目与 ${deployments.length} 条部署，发现 ${errorCount} 条异常`
            : `已同步 ${projects.length} 个项目与 ${deployments.length} 条最新 Railway 部署`;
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
        toast = `Railway 同步失败：${safeError}`;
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
