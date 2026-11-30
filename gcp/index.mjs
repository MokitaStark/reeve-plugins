import { execFile } from 'node:child_process';

const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_CLI_BUFFER_BYTES = 2 * 1024 * 1024;

const ALLOWED_SEVERITIES = new Set([
  'DEBUG',
  'INFO',
  'NOTICE',
  'WARNING',
  'ERROR',
  'CRITICAL',
  'ALERT',
  'EMERGENCY',
]);

let customExecRunner = null;

/** 仅用于单测注入 mock gcloud 执行器。 */
export function setExecRunner(fn) {
  customExecRunner = typeof fn === 'function' ? fn : null;
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost');
}

function isBlockedMetadataOrLinkLocalHost(hostname) {
  const h = String(hostname || '')
    .toLowerCase()
    .replace(/\.$/, '')
    .replace(/^\[|\]$/g, '')
    .split('%')[0];
  if (!h) return true;
  if (
    h === '169.254.169.254' ||
    h === '100.100.100.200' ||
    h === 'metadata.google.internal' ||
    h === 'metadata.goog' ||
    h === 'metadata.azure.internal' ||
    h === 'instance-data' ||
    h === 'instance-data.ec2.internal' ||
    h === '0.0.0.0' ||
    h === '::' ||
    h === 'fd00:ec2::254'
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

/** 校验 GCP Endpoint URL，执行 SSRF 纵深拦截并强制 HTTPS（仅本机回环允许 HTTP）。 */
export function assertSafeHttpBaseUrl(rawUrl, label = 'GCP_API_BASE_URL') {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error(`${label} 格式无效`);
  }
  if (u.username || u.password) {
    throw new Error(`${label} 禁止包含 URL 凭据`);
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'GCP_API_BASE_URL') {
  const safeBase = assertSafeHttpBaseUrl(baseUrl, label);
  const raw = String(apiPath || '/');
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

/** 脱敏 GCP Access Token、Bearer 头、OAuth 令牌与私钥片段。 */
export function sanitizeGcpMessage(raw) {
  let msg = String(raw || '');
  const secrets = [process.env.GCP_ACCESS_TOKEN, process.env.GOOGLE_CLOUD_ACCESS_TOKEN]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***')
    .replace(/\bya29\.[A-Za-z0-9._-]+/g, 'ya29.***')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '***PRIVATE_KEY***')
    .replace(/((?:access_token|refresh_token|token|secret|password|api[_-]?key)\s*[=:]\s*)[^\s'",;]+/gi, '$1***');
}

function resolveAccessToken() {
  return String(process.env.GCP_ACCESS_TOKEN || process.env.GOOGLE_CLOUD_ACCESS_TOKEN || '').trim();
}

function assertSafeGcpToken(rawValue, fieldName) {
  const val = String(rawValue || '').trim();
  if (!val) throw new Error(`${fieldName} 不能为空`);
  if (val.startsWith('-') || /\s/.test(val) || /[\x00-\x1f\x7f]/.test(val)) {
    throw new Error(`${fieldName} 格式非法：禁止以 '-' 开头或包含空白/控制字符`);
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/.test(val) || val.includes('..') || val.includes('/')) {
    throw new Error(`${fieldName} 格式非法：包含不允许的特殊字符`);
  }
  return val;
}

function resolveEnvProject(args = {}) {
  const raw = String(
    args.project || process.env.GCP_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT || '',
  ).trim();
  return raw ? assertSafeGcpToken(raw, 'project') : '';
}

function resolveExecutionMode(args = {}) {
  const explicit = String(args.mode || 'auto').trim().toLowerCase();
  if (!['auto', 'rest', 'gcloud'].includes(explicit)) {
    throw new Error(`不支持的 mode：${explicit}（仅允许 auto / rest / gcloud）`);
  }
  if (explicit === 'rest') return 'rest';
  if (explicit === 'gcloud') return 'gcloud';
  return resolveAccessToken() ? 'rest' : 'gcloud';
}

function resolveServiceBaseUrl(service) {
  const defaults = {
    oauth: { env: 'GCP_OAUTH_BASE_URL', url: 'https://oauth2.googleapis.com' },
    crm: { env: 'GCP_CRM_BASE_URL', url: 'https://cloudresourcemanager.googleapis.com' },
    run: { env: 'GCP_RUN_BASE_URL', url: 'https://run.googleapis.com' },
    logging: { env: 'GCP_LOGGING_BASE_URL', url: 'https://logging.googleapis.com' },
    container: { env: 'GCP_CONTAINER_BASE_URL', url: 'https://container.googleapis.com' },
    compute: { env: 'GCP_COMPUTE_BASE_URL', url: 'https://compute.googleapis.com' },
  };
  const cfg = defaults[service];
  if (!cfg) throw new Error(`未知 GCP 服务：${service}`);
  const specific = String(process.env[cfg.env] || '').trim();
  if (specific) return assertSafeHttpBaseUrl(specific, cfg.env);
  const globalOverride = String(process.env.GCP_API_BASE_URL || '').trim();
  if (globalOverride) return assertSafeHttpBaseUrl(globalOverride, 'GCP_API_BASE_URL');
  return assertSafeHttpBaseUrl(cfg.url, cfg.env);
}

async function gcpRestRequest(service, method, apiPath, options = {}) {
  const token = resolveAccessToken();
  if (!token) {
    throw new Error('缺少 GCP Access Token，请配置 GCP_ACCESS_TOKEN 或改用 mode: "gcloud"');
  }
  const baseUrl = resolveServiceBaseUrl(service);
  const url = buildSafeHttpUrl(baseUrl, apiPath, 'GCP_API_BASE_URL');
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
    'User-Agent': 'Reeve-GCP-Plugin/1.0',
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
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`GCP REST 请求失败：${sanitizeGcpMessage(err?.message || err)}`);
  }

  const text = await readBoundedText(res);
  let parsed = null;
  if (text && text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      if (res.ok) {
        throw new Error(`GCP REST API 返回了非 JSON 响应 (HTTP ${res.status})`);
      }
      parsed = null;
    }
  }

  if (!res.ok) {
    const errObj = parsed?.error;
    const msg =
      (typeof errObj === 'object' ? errObj?.message : errObj) ||
      parsed?.error_description ||
      res.statusText ||
      text.slice(0, 200) ||
      '请求失败';
    throw new Error(`GCP API 错误 (${res.status})：${sanitizeGcpMessage(msg)}`);
  }

  if (parsed !== null && typeof parsed !== 'object') {
    throw new Error(`GCP REST API 返回了非法 JSON 结构 (HTTP ${res.status})`);
  }
  return parsed || {};
}

function runGcloud(args) {
  if (customExecRunner) {
    return customExecRunner('gcloud', args);
  }
  return new Promise((resolve, reject) => {
    execFile(
      'gcloud',
      args,
      { timeout: REQUEST_TIMEOUT_MS, maxBuffer: MAX_CLI_BUFFER_BYTES },
      (err, stdout, stderr) => {
        if (err) {
          const detail = String(stderr || err.message || 'gcloud 执行失败').trim();
          reject(new Error(`gcloud 执行失败：${sanitizeGcpMessage(detail)}`));
          return;
        }
        resolve(String(stdout || ''));
      },
    );
  });
}

async function runGcloudJson(args) {
  const raw = await runGcloud([...args, '--format=json']);
  const trimmed = String(raw || '').trim();
  if (!trimmed) return [];
  try {
    return JSON.parse(trimmed);
  } catch {
    throw new Error('gcloud 返回了非 JSON 输出，请检查本机 gcloud 版本与登录状态');
  }
}

async function resolveProjectForMode(args, mode) {
  const fromArgsOrEnv = resolveEnvProject(args);
  if (fromArgsOrEnv) return fromArgsOrEnv;
  if (mode === 'gcloud') {
    const cfg = await runGcloudJson(['config', 'list']);
    const p = String(cfg?.core?.project || '').trim();
    if (p) return assertSafeGcpToken(p, 'project');
  }
  throw new Error('缺少 GCP project 参数，请传入 project 或配置环境变量 GCP_PROJECT / GOOGLE_CLOUD_PROJECT');
}

function shortResourceName(fullName) {
  const s = String(fullName || '').trim();
  if (!s) return null;
  const parts = s.split('/');
  return parts[parts.length - 1] || s;
}

function buildLoggingFilter(rawFilter, rawSeverity) {
  const parts = [];
  const f = String(rawFilter || '').trim();
  if (f) {
    if (/[\x00-\x1f\x7f]/.test(f)) {
      throw new Error('logging filter 禁止包含控制字符');
    }
    // 防御 CLI 参数注入：若过滤表达式以 '-' 开头，则用括号安全包裹
    parts.push(f.startsWith('-') ? `(${f})` : f);
  }
  if (rawSeverity) {
    const sev = String(rawSeverity).trim().toUpperCase();
    if (!ALLOWED_SEVERITIES.has(sev)) {
      throw new Error(`不支持的日志严重级别：${sev}`);
    }
    parts.push(`severity>=${sev}`);
  }
  return parts.join(' AND ');
}

function normalizeLogEntry(entry) {
  let message = '';
  if (typeof entry?.textPayload === 'string') {
    message = entry.textPayload;
  } else if (entry?.jsonPayload && typeof entry.jsonPayload === 'object') {
    message = JSON.stringify(entry.jsonPayload);
  } else if (entry?.protoPayload && typeof entry.protoPayload === 'object') {
    message = JSON.stringify(entry.protoPayload);
  }
  return {
    insertId: entry?.insertId || null,
    timestamp: entry?.timestamp || entry?.receiveTimestamp || null,
    severity: entry?.severity || 'DEFAULT',
    logName: shortResourceName(entry?.logName),
    resourceType: entry?.resource?.type || null,
    message: sanitizeGcpMessage(message).slice(0, 1000),
  };
}

function normalizeCloudRunService(svc) {
  const isV2 = Boolean(svc?.uri || svc?.latestReadyRevision);
  if (isV2) {
    const readyCond = Array.isArray(svc.conditions)
      ? svc.conditions.find((c) => c.type === 'Ready') || svc.conditions[0]
      : null;
    const regionMatch = String(svc.name || '').match(/\/locations\/([^/]+)\//);
    return {
      name: shortResourceName(svc.name),
      region: regionMatch?.[1] || null,
      uri: svc.uri || null,
      latestReadyRevision: shortResourceName(svc.latestReadyRevision),
      latestCreatedRevision: shortResourceName(svc.latestCreatedRevision),
      updateTime: svc.updateTime || null,
      conditionStatus: svc.reconciling ? 'RECONCILING' : readyCond?.state || 'UNKNOWN',
    };
  }
  const readyCond = Array.isArray(svc?.status?.conditions)
    ? svc.status.conditions.find((c) => c.type === 'Ready') || svc.status.conditions[0]
    : null;
  return {
    name: svc?.metadata?.name || shortResourceName(svc?.name),
    region: svc?.metadata?.labels?.['cloud.googleapis.com/location'] || null,
    uri: svc?.status?.url || svc?.status?.address?.url || null,
    latestReadyRevision: svc?.status?.latestReadyRevisionName || null,
    latestCreatedRevision: svc?.status?.latestCreatedRevisionName || null,
    updateTime: svc?.metadata?.creationTimestamp || null,
    conditionStatus: readyCond?.status || 'UNKNOWN',
  };
}

function normalizeCloudRunRevision(rev) {
  const isV2 = Boolean(rev?.containers || rev?.service || rev?.createTime);
  if (isV2) {
    const readyCond = Array.isArray(rev.conditions)
      ? rev.conditions.find((c) => c.type === 'Ready') || rev.conditions[0]
      : null;
    return {
      name: shortResourceName(rev.name),
      service: shortResourceName(rev.service),
      image: rev.containers?.[0]?.image || null,
      ready: readyCond?.state === 'CONDITION_SUCCEEDED' || readyCond?.status === 'True',
      status: readyCond?.state || 'UNKNOWN',
      createTime: rev.createTime || null,
      logUri: rev.logUri || null,
    };
  }
  const readyCond = Array.isArray(rev?.status?.conditions)
    ? rev.status.conditions.find((c) => c.type === 'Ready') || rev.status.conditions[0]
    : null;
  return {
    name: rev?.metadata?.name || shortResourceName(rev?.name),
    service: rev?.metadata?.labels?.['serving.knative.dev/service'] || null,
    image: rev?.spec?.containers?.[0]?.image || null,
    ready: readyCond?.status === 'True',
    status: readyCond?.status || 'UNKNOWN',
    createTime: rev?.metadata?.creationTimestamp || null,
    logUri: rev?.status?.logUrl || null,
  };
}

function normalizeComputeInstance(inst) {
  const nic = Array.isArray(inst?.networkInterfaces) ? inst.networkInterfaces[0] : null;
  const externalIp = nic?.accessConfigs?.[0]?.natIP || null;
  return {
    id: inst?.id ? String(inst.id) : null,
    name: inst?.name || null,
    zone: shortResourceName(inst?.zone),
    machineType: shortResourceName(inst?.machineType),
    status: inst?.status || null,
    internalIp: nic?.networkIP || null,
    externalIp,
    creationTimestamp: inst?.creationTimestamp || null,
  };
}

export async function activate() {}
export async function deactivate() {
  customExecRunner = null;
}

export const tools = {
  async project_identity_check(args = {}) {
    const mode = resolveExecutionMode(args);
    if (mode === 'rest') {
      const tokenInfo = await gcpRestRequest('oauth', 'GET', '/tokeninfo');
      const projectId = resolveEnvProject(args);
      let projectMeta = null;
      if (projectId) {
        const proj = await gcpRestRequest('crm', 'GET', `/v3/projects/${encodeURIComponent(projectId)}`);
        projectMeta = {
          projectId: proj.projectId || projectId,
          displayName: proj.displayName || null,
          state: proj.state || null,
          projectNumber: proj.name ? shortResourceName(proj.name) : null,
        };
      }
      return {
        source: 'rest',
        account: tokenInfo.email || tokenInfo.azp || null,
        expiresInSec: tokenInfo.expires_in ? Number(tokenInfo.expires_in) : null,
        scopeCount: tokenInfo.scope ? String(tokenInfo.scope).split(/\s+/).filter(Boolean).length : 0,
        project: projectMeta,
        defaultRegion: String(process.env.GCP_REGION || process.env.GOOGLE_CLOUD_REGION || 'us-central1').trim(),
      };
    }

    const [cfg, authList] = await Promise.all([
      runGcloudJson(['config', 'list']),
      runGcloudJson(['auth', 'list', '--filter=status:ACTIVE']).catch(() => []),
    ]);
    const activeAccounts = Array.isArray(authList) ? authList : [];
    const activeAccount = activeAccounts[0]?.account || cfg?.core?.account || null;
    const projectId = resolveEnvProject(args) || cfg?.core?.project || null;
    return {
      source: 'gcloud',
      account: activeAccount,
      project: projectId ? { projectId, displayName: null, state: 'ACTIVE' } : null,
      defaultRegion: cfg?.compute?.region || cfg?.run?.region || String(process.env.GCP_REGION || 'us-central1').trim(),
      defaultZone: cfg?.compute?.zone || String(process.env.GCP_ZONE || '').trim() || null,
    };
  },

  async list_cloud_run_services(args = {}) {
    const mode = resolveExecutionMode(args);
    const project = await resolveProjectForMode(args, mode);
    const region = args.region ? assertSafeGcpToken(args.region, 'region') : '';

    if (mode === 'rest') {
      const loc = region || '-';
      const data = await gcpRestRequest(
        'run',
        'GET',
        `/v2/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(loc)}/services`,
      );
      const services = (Array.isArray(data.services) ? data.services : []).map(normalizeCloudRunService);
      return { source: 'rest', project, region: loc, count: services.length, services };
    }

    const cliArgs = ['run', 'services', 'list', '--project', project];
    if (region) cliArgs.push('--region', region);
    const raw = await runGcloudJson(cliArgs);
    const services = (Array.isArray(raw) ? raw : []).map(normalizeCloudRunService);
    return { source: 'gcloud', project, region: region || 'all', count: services.length, services };
  },

  async list_cloud_run_revisions(args = {}) {
    const mode = resolveExecutionMode(args);
    const project = await resolveProjectForMode(args, mode);
    const rawRegion = String(
      args.region || process.env.GCP_REGION || process.env.GOOGLE_CLOUD_REGION || 'us-central1',
    ).trim();
    const region = assertSafeGcpToken(rawRegion, 'region');
    const service = args.service ? assertSafeGcpToken(args.service, 'service') : '';
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);

    if (mode === 'rest') {
      const svcSeg = service || '-';
      const data = await gcpRestRequest(
        'run',
        'GET',
        `/v2/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(region)}/services/${encodeURIComponent(svcSeg)}/revisions`,
        { query: { pageSize: limit } },
      );
      const revisions = (Array.isArray(data.revisions) ? data.revisions : []).map(normalizeCloudRunRevision);
      return { source: 'rest', project, region, service: service || null, count: revisions.length, revisions };
    }

    const cliArgs = ['run', 'revisions', 'list', '--project', project, '--region', region, '--limit', String(limit)];
    if (service) cliArgs.push('--service', service);
    const raw = await runGcloudJson(cliArgs);
    const revisions = (Array.isArray(raw) ? raw : []).map(normalizeCloudRunRevision);
    return { source: 'gcloud', project, region, service: service || null, count: revisions.length, revisions };
  },

  async query_cloud_logging(args = {}) {
    const mode = resolveExecutionMode(args);
    const project = await resolveProjectForMode(args, mode);
    const limit = Math.min(Math.max(Number(args.limit) || 25, 1), 100);
    const filter = buildLoggingFilter(args.filter, args.severity);

    if (mode === 'rest') {
      const body = {
        resourceNames: [`projects/${project}`],
        orderBy: 'timestamp desc',
        pageSize: limit,
      };
      if (filter) body.filter = filter;
      const data = await gcpRestRequest('logging', 'POST', '/v2/entries:list', { body });
      const entries = (Array.isArray(data.entries) ? data.entries : []).map(normalizeLogEntry);
      return {
        source: 'rest',
        project,
        filter,
        count: entries.length,
        nextPageToken: data.nextPageToken || null,
        entries,
      };
    }

    const cliArgs = ['logging', 'read', filter || 'timestamp>="1970-01-01T00:00:00Z"', '--project', project, '--limit', String(limit)];
    const raw = await runGcloudJson(cliArgs);
    const entries = (Array.isArray(raw) ? raw : []).map(normalizeLogEntry);
    return {
      source: 'gcloud',
      project,
      filter,
      count: entries.length,
      nextPageToken: null,
      entries,
    };
  },

  async list_gke_clusters(args = {}) {
    const mode = resolveExecutionMode(args);
    const project = await resolveProjectForMode(args, mode);
    const location = args.location ? assertSafeGcpToken(args.location, 'location') : '';

    if (mode === 'rest') {
      const loc = location || '-';
      const data = await gcpRestRequest(
        'container',
        'GET',
        `/v1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(loc)}/clusters`,
      );
      const list = Array.isArray(data.clusters) ? data.clusters : [];
      return {
        source: 'rest',
        project,
        location: loc,
        count: list.length,
        clusters: list.map((c) => ({
          name: c.name || null,
          location: c.location || c.zone || null,
          status: c.status || null,
          currentMasterVersion: c.currentMasterVersion || null,
          currentNodeCount: c.currentNodeCount ?? null,
          endpoint: c.endpoint || null,
          autopilot: Boolean(c.autopilot?.enabled),
        })),
      };
    }

    const cliArgs = ['container', 'clusters', 'list', '--project', project];
    if (location) {
      const isZone = /^[a-z]+-[a-z0-9]+-[a-z]$/.test(location);
      cliArgs.push(isZone ? '--zone' : '--region', location);
    }
    const raw = await runGcloudJson(cliArgs);
    const list = Array.isArray(raw) ? raw : [];
    return {
      source: 'gcloud',
      project,
      location: location || 'all',
      count: list.length,
      clusters: list.map((c) => ({
        name: c.name || null,
        location: c.location || c.zone || null,
        status: c.status || null,
        currentMasterVersion: c.currentMasterVersion || null,
        currentNodeCount: c.currentNodeCount ?? null,
        endpoint: c.endpoint || null,
        autopilot: Boolean(c.autopilot?.enabled),
      })),
    };
  },

  async list_compute_instances(args = {}) {
    const mode = resolveExecutionMode(args);
    const project = await resolveProjectForMode(args, mode);
    const zone = args.zone ? assertSafeGcpToken(args.zone, 'zone') : '';
    const limit = Math.min(Math.max(Number(args.limit) || 30, 1), 100);

    if (mode === 'rest') {
      if (zone) {
        const data = await gcpRestRequest(
          'compute',
          'GET',
          `/compute/v1/projects/${encodeURIComponent(project)}/zones/${encodeURIComponent(zone)}/instances`,
          { query: { maxResults: limit } },
        );
        const instances = (Array.isArray(data.items) ? data.items : []).map(normalizeComputeInstance);
        return { source: 'rest', project, zone, count: instances.length, instances };
      }

      const data = await gcpRestRequest(
        'compute',
        'GET',
        `/compute/v1/projects/${encodeURIComponent(project)}/aggregated/instances`,
        { query: { maxResults: limit } },
      );
      const collected = [];
      const itemsMap = data?.items && typeof data.items === 'object' ? data.items : {};
      for (const scope of Object.values(itemsMap)) {
        if (Array.isArray(scope?.instances)) {
          for (const inst of scope.instances) {
            collected.push(normalizeComputeInstance(inst));
            if (collected.length >= limit) break;
          }
        }
        if (collected.length >= limit) break;
      }
      return { source: 'rest', project, zone: 'all', count: collected.length, instances: collected };
    }

    const cliArgs = ['compute', 'instances', 'list', '--project', project, '--limit', String(limit)];
    if (zone) cliArgs.push('--zones', zone);
    const raw = await runGcloudJson(cliArgs);
    const instances = (Array.isArray(raw) ? raw : []).map(normalizeComputeInstance);
    return { source: 'gcloud', project, zone: zone || 'all', count: instances.length, instances };
  },
};

function renderGcpPanel(ctx = {}) {
  const state = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
  const hasToken = Boolean(resolveAccessToken());
  const envProject = String(
    process.env.GCP_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT || '',
  ).trim();
  const probe = state.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

  let badgeText = hasToken ? 'REST 就绪' : 'gcloud 回退';
  let badgeTone = hasToken ? 'accent' : 'neutral';
  if (probe?.ok) {
    badgeText = probe.source === 'rest' ? 'REST 已连通' : 'CLI 已连通';
    badgeTone = 'success';
  } else if (probe?.error) {
    badgeText = '探测异常';
    badgeTone = 'danger';
  }

  const listNodes = [];
  if (probe?.ok) {
    listNodes.push({
      type: 'list_item',
      title: probe.projectId || '未指定默认项目',
      subtitle: probe.account || '活跃身份已验证',
      meta: probe.source === 'rest' ? 'REST API' : 'gcloud CLI',
      tone: 'success',
      action: {
        type: 'insert_text',
        text: `请调用 gcp 插件排查项目 "${probe.projectId || ''}" 的 Cloud Run 服务、GKE 集群与近期 ERROR 日志。`,
      },
    });
    for (const svc of (probe.services || []).slice(0, 5)) {
      listNodes.push({
        type: 'list_item',
        title: svc.name || '未命名服务',
        subtitle: svc.uri || svc.region || 'Cloud Run',
        meta: svc.region || 'Run',
        tone: 'accent',
        action: {
          type: 'insert_text',
          text: `请调用 gcp 插件的 list_cloud_run_revisions 与 query_cloud_logging 检查 Cloud Run 服务 "${svc.name}" 的修订版与异常日志。`,
        },
      });
    }
  } else if (probe?.error) {
    listNodes.push({
      type: 'text',
      text: `探测失败：${sanitizeGcpMessage(probe.error)}`,
      size: 'sm',
      tone: 'danger',
    });
  } else {
    listNodes.push({
      type: 'empty',
      title: hasToken ? '已检测到 GCP_ACCESS_TOKEN' : '将通过本机 gcloud CLI 探测',
      subtitle: '点击上方按钮自检 GCP 账号、默认项目与 Cloud Run 服务概览。',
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
            { type: 'text', text: 'GCP REST + gcloud · Run / Logging / GKE / GCE', size: 'xs', tone: 'muted' },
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
              label: '默认项目',
              value: probe?.projectId || envProject || '自动发现',
              meta: hasToken ? 'Bearer Token 模式' : 'gcloud CLI 模式',
              tone: probe?.ok ? 'success' : hasToken ? 'accent' : 'neutral',
            },
            {
              type: 'stat',
              label: 'Cloud Run',
              value: probe?.ok ? `${probe.serviceCount ?? 0}` : '—',
              meta: probe?.updatedAt || '点击自检',
            },
          ],
        },
        {
          type: 'button',
          label: '自检 GCP 身份与 Cloud Run',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        {
          type: 'card',
          title: '项目与服务摘要',
          gap: 6,
          children: listNodes,
        },
        {
          type: 'card',
          title: 'GCP 诊断快捷指令',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '检索 Cloud Logging ERROR 日志',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请使用 gcp 插件调用 query_cloud_logging（severity 设为 ERROR）排查近期异常日志与根因。',
              },
            },
            {
              type: 'button',
              label: '巡检 GKE 集群与 GCE 实例',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请使用 gcp 插件调用 list_gke_clusters 与 list_compute_instances，汇总集群健康状态与虚拟机实例列表。',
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
      return renderGcpPanel(ctx);
    },
    async action(handler, _payload = {}, ctx = {}) {
      const nextState = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler === 'probe') {
        try {
          const idRes = await tools.project_identity_check({});
          const projectId = idRes?.project?.projectId || '';
          const runRes = projectId
            ? await tools.list_cloud_run_services({ project: projectId }).catch(() => ({ count: 0, services: [] }))
            : { count: 0, services: [] };
          nextState.lastProbe = {
            ok: true,
            source: idRes.source,
            account: idRes.account,
            projectId,
            serviceCount: runRes.count ?? 0,
            services: (runRes.services || []).slice(0, 5),
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderGcpPanel({ ...ctx, state: nextState });
          return {
            ...rendered,
            toast: `GCP 自检通过（${idRes.source} · 项目 ${projectId || '未设置'}）`,
          };
        } catch (err) {
          const safeError = sanitizeGcpMessage(err?.message || String(err));
          nextState.lastProbe = {
            ok: false,
            error: safeError,
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderGcpPanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `GCP 自检失败：${safeError}` };
        }
      }
      return renderGcpPanel({ ...ctx, state: nextState });
    },
  },
};
