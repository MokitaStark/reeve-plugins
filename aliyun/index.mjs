import crypto from 'node:crypto';

const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;

const ALLOWED_ECS_STATUSES = new Set(['Running', 'Stopped', 'Starting', 'Stopping']);
const ALLOWED_CDN_STATUSES = new Set([
  'online',
  'offline',
  'configuring',
  'configure_failed',
  'checking',
  'check_failed',
]);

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

/** 校验阿里云 Endpoint URL，执行 SSRF 纵深拦截并强制 HTTPS（仅本机回环允许 HTTP）。 */
export function assertSafeHttpBaseUrl(rawUrl, label = 'ALIYUN_ENDPOINT_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'ALIYUN_ENDPOINT_URL') {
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

/** 严格脱敏阿里云 AccessKey、SecurityToken、ACS3 签名与敏感凭据片段。 */
export function sanitizeAliyunMessage(raw) {
  let msg = String(raw || '');
  const secrets = [
    process.env.ALIBABA_CLOUD_ACCESS_KEY_ID,
    process.env.ALIYUN_ACCESS_KEY_ID,
    process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET,
    process.env.ALIYUN_ACCESS_KEY_SECRET,
    process.env.ALIBABA_CLOUD_SECURITY_TOKEN,
    process.env.ALIYUN_SECURITY_TOKEN,
  ]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/\bACS3-HMAC-SHA256\s+[^\r\n]+/gi, 'ACS3-HMAC-SHA256 ***')
    .replace(/\bCredential=[^,\s]+/gi, 'Credential=***')
    .replace(/\bSignature=[A-Za-z0-9]+/gi, 'Signature=***')
    .replace(/\bLTAI[A-Za-z0-9]{12,30}\b/g, 'LTAI***')
    .replace(/((?:x-acs-security-token|token|secret|password|authorization|api[_-]?key)\s*[=:]\s*)[^\s'",;]+/gi, '$1***');
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data, 'utf8').digest('hex');
}

function encodeRfc3986(str) {
  return encodeURIComponent(String(str)).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function formatAcs3Date(now = new Date()) {
  return now.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function resolveRegion(args = {}) {
  const region = String(
    args.region || process.env.ALIBABA_CLOUD_REGION_ID || process.env.ALIYUN_REGION || 'cn-hangzhou',
  ).trim();
  if (!/^[a-z0-9-]+$/i.test(region)) {
    throw new Error('阿里云 region 格式无效');
  }
  return region;
}

function validateSafeIdentifier(rawValue, label, pattern) {
  const val = String(rawValue || '').trim();
  if (!val || !pattern.test(val)) {
    throw new Error(`${label} 格式非法`);
  }
  return val;
}

function resolveServiceEndpoint(service, region, extra = {}) {
  const envMap = {
    sts: ['ALIYUN_STS_ENDPOINT', 'ALIYUN_ENDPOINT_URL'],
    ecs: ['ALIYUN_ECS_ENDPOINT', 'ALIYUN_ENDPOINT_URL'],
    fc: ['ALIYUN_FC_ENDPOINT', 'ALIYUN_ENDPOINT_URL'],
    sls: ['ALIYUN_SLS_ENDPOINT', 'ALIYUN_ENDPOINT_URL'],
    dns: ['ALIYUN_DNS_ENDPOINT', 'ALIYUN_ENDPOINT_URL'],
    cdn: ['ALIYUN_CDN_ENDPOINT', 'ALIYUN_ENDPOINT_URL'],
  };
  for (const key of envMap[service] || ['ALIYUN_ENDPOINT_URL']) {
    const val = String(process.env[key] || '').trim();
    if (val) return assertSafeHttpBaseUrl(val, key);
  }
  switch (service) {
    case 'sts':
      return assertSafeHttpBaseUrl(`https://sts.${region}.aliyuncs.com`, 'ALIYUN_STS_ENDPOINT');
    case 'ecs':
      return assertSafeHttpBaseUrl(`https://ecs.${region}.aliyuncs.com`, 'ALIYUN_ECS_ENDPOINT');
    case 'fc': {
      const accountId = String(
        extra.accountId || process.env.ALIBABA_CLOUD_ACCOUNT_ID || process.env.ALIYUN_ACCOUNT_ID || '',
      ).trim();
      const host = accountId
        ? `${validateSafeIdentifier(accountId, 'accountId', /^[0-9]{6,32}$/)}.${region}.fc.aliyuncs.com`
        : `fcv3.${region}.aliyuncs.com`;
      return assertSafeHttpBaseUrl(`https://${host}`, 'ALIYUN_FC_ENDPOINT');
    }
    case 'sls': {
      const proj = validateSafeIdentifier(extra.project, 'SLS project', /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/i);
      return assertSafeHttpBaseUrl(`https://${proj}.${region}.log.aliyuncs.com`, 'ALIYUN_SLS_ENDPOINT');
    }
    case 'dns':
      return assertSafeHttpBaseUrl('https://alidns.aliyuncs.com', 'ALIYUN_DNS_ENDPOINT');
    case 'cdn':
      return assertSafeHttpBaseUrl('https://cdn.aliyuncs.com', 'ALIYUN_CDN_ENDPOINT');
    default:
      throw new Error(`未知阿里云服务：${service}`);
  }
}

function resolveAliyunConfig(args = {}, service = 'sts', extra = {}) {
  const accessKeyId = String(
    process.env.ALIBABA_CLOUD_ACCESS_KEY_ID || process.env.ALIYUN_ACCESS_KEY_ID || '',
  ).trim();
  const accessKeySecret = String(
    process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET || process.env.ALIYUN_ACCESS_KEY_SECRET || '',
  ).trim();
  const securityToken = String(
    process.env.ALIBABA_CLOUD_SECURITY_TOKEN || process.env.ALIYUN_SECURITY_TOKEN || '',
  ).trim();
  if (!accessKeyId || !accessKeySecret) {
    throw new Error(
      '缺少阿里云访问凭据，请配置 ALIBABA_CLOUD_ACCESS_KEY_ID 与 ALIBABA_CLOUD_ACCESS_KEY_SECRET',
    );
  }
  const region = resolveRegion(args);
  const endpoint = resolveServiceEndpoint(service, region, extra);
  return { accessKeyId, accessKeySecret, securityToken, region, endpoint };
}

/** 构造标准阿里云 OpenAPI V3（ACS3-HMAC-SHA256）签名请求头。 */
export function buildAcs3Headers(
  cfg,
  {
    action,
    version,
    method = 'POST',
    fullUrl,
    payload = '',
    contentType = '',
    now = new Date(),
    nonce = '',
  },
) {
  const u = new URL(fullUrl);
  const acsDate = formatAcs3Date(now);
  const sigNonce = String(nonce || crypto.randomBytes(16).toString('hex'));
  const payloadStr = typeof payload === 'string' ? payload : String(payload || '');
  const payloadHash = sha256Hex(payloadStr);

  const canonicalUri =
    u.pathname
      .split('/')
      .map((seg) => encodeRfc3986(decodeURIComponent(seg)))
      .join('/') || '/';

  const sortedParams = Array.from(u.searchParams.entries()).sort(([ak, av], [bk, bv]) => {
    if (ak !== bk) return ak < bk ? -1 : 1;
    return av < bv ? -1 : av > bv ? 1 : 0;
  });
  const canonicalQuery = sortedParams
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join('&');

  const signHeaders = new Map();
  signHeaders.set('host', u.host);
  signHeaders.set('x-acs-action', String(action));
  signHeaders.set('x-acs-content-sha256', payloadHash);
  signHeaders.set('x-acs-date', acsDate);
  signHeaders.set('x-acs-signature-nonce', sigNonce);
  signHeaders.set('x-acs-version', String(version));
  if (contentType) {
    signHeaders.set('content-type', String(contentType).trim());
  }
  if (cfg.securityToken) {
    signHeaders.set('x-acs-security-token', cfg.securityToken);
  }

  const sortedKeys = Array.from(signHeaders.keys()).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${signHeaders.get(k)}\n`).join('');
  const signedHeaders = sortedKeys.join(';');

  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const stringToSign = `ACS3-HMAC-SHA256\n${sha256Hex(canonicalRequest)}`;
  const signature = crypto
    .createHmac('sha256', cfg.accessKeySecret)
    .update(stringToSign, 'utf8')
    .digest('hex');

  const outHeaders = {
    Accept: 'application/json',
    'x-acs-action': String(action),
    'x-acs-version': String(version),
    'x-acs-date': acsDate,
    'x-acs-signature-nonce': sigNonce,
    'x-acs-content-sha256': payloadHash,
    Authorization: `ACS3-HMAC-SHA256 Credential=${cfg.accessKeyId},SignedHeaders=${signedHeaders},Signature=${signature}`,
  };
  if (contentType) {
    outHeaders['Content-Type'] = String(contentType).trim();
  }
  if (cfg.securityToken) {
    outHeaders['x-acs-security-token'] = cfg.securityToken;
  }
  return outHeaders;
}

async function aliyunRequest(
  cfg,
  { service, action, version, method = 'POST', pathPart = '/', query = {}, body },
) {
  const u = buildSafeHttpUrl(cfg.endpoint, pathPart, 'ALIYUN_ENDPOINT_URL');
  for (const [k, v] of Object.entries(query || {})) {
    if (v !== undefined && v !== null && v !== '') {
      u.searchParams.set(k, String(v));
    }
  }
  const hasBody = body !== undefined && method !== 'GET' && method !== 'HEAD';
  const payload = hasBody ? JSON.stringify(body) : '';
  const contentType = hasBody ? 'application/json; charset=utf-8' : '';

  const headers = buildAcs3Headers(cfg, {
    action,
    version,
    method,
    fullUrl: u.toString(),
    payload,
    contentType,
  });

  let res;
  try {
    res = await fetch(u.toString(), {
      method,
      headers,
      body: hasBody ? payload : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`阿里云 ${service.toUpperCase()} 网络请求失败：${sanitizeAliyunMessage(err?.message || err)}`);
  }

  const text = await readBoundedText(res);
  let parsed = null;
  if (text && text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      if (res.ok) {
        throw new Error(`阿里云 ${service.toUpperCase()} API 返回了非 JSON 响应 (HTTP ${res.status})`);
      }
      parsed = null;
    }
  }

  if (!res.ok) {
    const code = parsed?.Code || parsed?.errorCode || res.statusText || 'RequestFailed';
    const msg = parsed?.Message || parsed?.errorMessage || text.slice(0, 200) || '请求失败';
    throw new Error(
      `阿里云 ${service.toUpperCase()} API 错误 (${res.status} ${sanitizeAliyunMessage(code)})：${sanitizeAliyunMessage(msg)}`,
    );
  }

  if (parsed !== null && typeof parsed !== 'object') {
    throw new Error(`阿里云 ${service.toUpperCase()} API 返回了非法 JSON 结构 (HTTP ${res.status})`);
  }
  if (
    parsed &&
    !Array.isArray(parsed) &&
    typeof parsed.Code === 'string' &&
    parsed.Code !== '200' &&
    parsed.Code !== 'OK' &&
    parsed.Message
  ) {
    throw new Error(
      `阿里云 ${service.toUpperCase()} API 业务错误 (${sanitizeAliyunMessage(parsed.Code)})：${sanitizeAliyunMessage(parsed.Message)}`,
    );
  }
  return parsed ?? {};
}

function redactRecordFields(obj) {
  if (!obj || typeof obj !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    const val = typeof v === 'string' ? v : JSON.stringify(v);
    out[k] = sanitizeAliyunMessage(val).slice(0, 800);
  }
  return out;
}

export async function activate() {}
export async function deactivate() {}

export const tools = {
  async account_self_check(args = {}) {
    const cfg = resolveAliyunConfig(args, 'sts');
    const data = await aliyunRequest(cfg, {
      service: 'sts',
      action: 'GetCallerIdentity',
      version: '2015-04-01',
      method: 'POST',
      pathPart: '/',
    });
    return {
      region: cfg.region,
      accountId: data.AccountId || null,
      arn: data.Arn || null,
      principalId: data.PrincipalId || null,
      userId: data.UserId || null,
      roleId: data.RoleId || null,
      identityType: data.IdentityType || null,
      requestId: data.RequestId || null,
      usingSecurityToken: Boolean(cfg.securityToken),
    };
  },

  async describe_ecs_instances(args = {}) {
    const cfg = resolveAliyunConfig(args, 'ecs');
    const pageNumber = Math.min(Math.max(Number(args.pageNumber) || 1, 1), 1000);
    const pageSize = Math.min(Math.max(Number(args.pageSize) || 20, 1), 100);
    const query = {
      RegionId: cfg.region,
      PageNumber: pageNumber,
      PageSize: pageSize,
    };
    if (args.status) {
      const st = String(args.status).trim();
      if (!ALLOWED_ECS_STATUSES.has(st)) {
        throw new Error(`不支持的 ECS 状态过滤值：${st}`);
      }
      query.Status = st;
    }
    if (args.instanceName) {
      query.InstanceName = String(args.instanceName).trim();
    }
    if (Array.isArray(args.instanceIds) && args.instanceIds.length > 0) {
      const cleaned = args.instanceIds.map((id) =>
        validateSafeIdentifier(id, 'ECS instanceId', /^[a-z0-9-]+$/i),
      );
      query.InstanceIds = JSON.stringify(cleaned);
    }

    const data = await aliyunRequest(cfg, {
      service: 'ecs',
      action: 'DescribeInstances',
      version: '2014-05-26',
      method: 'POST',
      pathPart: '/',
      query,
    });
    const rawList = Array.isArray(data?.Instances?.Instance) ? data.Instances.Instance : [];
    return {
      region: cfg.region,
      totalCount: data.TotalCount ?? rawList.length,
      count: rawList.length,
      instances: rawList.map((inst) => {
        const vpcIps = inst?.VpcAttributes?.PrivateIpAddress?.IpAddress;
        const innerIps = inst?.InnerIpAddress?.IpAddress;
        const pubIps = inst?.PublicIpAddress?.IpAddress;
        return {
          instanceId: inst.InstanceId || null,
          instanceName: inst.InstanceName || null,
          status: inst.Status || null,
          instanceType: inst.InstanceType || null,
          zoneId: inst.ZoneId || null,
          cpu: inst.Cpu ?? null,
          memoryMB: inst.Memory ?? null,
          osName: inst.OSName || null,
          privateIp: (Array.isArray(vpcIps) && vpcIps[0]) || (Array.isArray(innerIps) && innerIps[0]) || null,
          publicIp: inst?.EipAddress?.IpAddress || (Array.isArray(pubIps) && pubIps[0]) || null,
          creationTime: inst.CreationTime || null,
          expiredTime: inst.ExpiredTime || null,
        };
      }),
    };
  },

  async list_fc_functions(args = {}) {
    const cfg = resolveAliyunConfig(args, 'fc', { accountId: args.accountId });
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
    const data = await aliyunRequest(cfg, {
      service: 'fc',
      action: 'ListFunctions',
      version: '2023-03-30',
      method: 'GET',
      pathPart: '/2023-03-30/functions',
      query: {
        prefix: args.prefix ? String(args.prefix).trim() : undefined,
        limit,
        nextToken: args.nextToken ? String(args.nextToken).trim() : undefined,
      },
    });
    const list = Array.isArray(data.functions) ? data.functions : [];
    return {
      region: cfg.region,
      count: list.length,
      nextToken: data.nextToken || null,
      functions: list.map((fn) => ({
        functionName: fn.functionName || null,
        functionId: fn.functionId || null,
        runtime: fn.runtime || null,
        handler: fn.handler || null,
        cpu: fn.cpu ?? null,
        memorySize: fn.memorySize ?? null,
        timeout: fn.timeout ?? null,
        state: fn.state || null,
        lastModifiedTime: fn.lastModifiedTime || null,
        description: fn.description || '',
      })),
    };
  },

  async query_sls_logs(args = {}) {
    const project = validateSafeIdentifier(args.project, 'SLS project', /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/i);
    const logstore = validateSafeIdentifier(args.logstore, 'SLS logstore', /^[a-z0-9][a-z0-9_-]{1,62}[a-z0-9]$/i);
    const cfg = resolveAliyunConfig(args, 'sls', { project });
    const nowSec = Math.floor(Date.now() / 1000);
    const to = Number.isFinite(Number(args.toEpochSec))
      ? Math.max(0, Math.floor(Number(args.toEpochSec)))
      : nowSec;
    const from = Number.isFinite(Number(args.fromEpochSec))
      ? Math.max(0, Math.floor(Number(args.fromEpochSec)))
      : Math.max(0, to - 900);
    const limit = Math.min(Math.max(Number(args.limit) || 30, 1), 100);
    const queryStr = String(args.query || '*').trim();

    const data = await aliyunRequest(cfg, {
      service: 'sls',
      action: 'GetLogs',
      version: '2020-12-30',
      method: 'GET',
      pathPart: `/logstores/${encodeURIComponent(logstore)}/logs`,
      query: {
        type: 'log',
        from,
        to,
        query: queryStr,
        line: limit,
        offset: 0,
        reverse: 'true',
      },
    });
    const rawLogs = Array.isArray(data)
      ? data
      : Array.isArray(data.logs)
        ? data.logs
        : Array.isArray(data.data)
          ? data.data
          : [];
    return {
      region: cfg.region,
      project,
      logstore,
      query: queryStr,
      fromEpochSec: from,
      toEpochSec: to,
      count: rawLogs.length,
      logs: rawLogs.map(redactRecordFields),
    };
  },

  async describe_dns_domains(args = {}) {
    const cfg = resolveAliyunConfig(args, 'dns');
    const pageSize = Math.min(Math.max(Number(args.pageSize) || 20, 1), 100);
    const domainName = String(args.domainName || '').trim();

    if (domainName) {
      const safeDomain = validateSafeIdentifier(domainName, 'domainName', /^[a-z0-9.-]{3,253}$/i);
      const data = await aliyunRequest(cfg, {
        service: 'dns',
        action: 'DescribeDomainRecords',
        version: '2015-01-09',
        method: 'POST',
        pathPart: '/',
        query: {
          DomainName: safeDomain,
          KeyWord: args.keyword ? String(args.keyword).trim() : undefined,
          TypeKeyWord: args.recordType ? String(args.recordType).trim().toUpperCase() : undefined,
          PageSize: pageSize,
        },
      });
      const list = Array.isArray(data?.DomainRecords?.Record) ? data.DomainRecords.Record : [];
      return {
        mode: 'records',
        domainName: safeDomain,
        totalCount: data.TotalCount ?? list.length,
        count: list.length,
        items: list.map((r) => ({
          recordId: r.RecordId || null,
          rr: r.RR || null,
          type: r.Type || null,
          value: r.Value || null,
          ttl: r.TTL ?? null,
          status: r.Status || null,
          line: r.Line || null,
        })),
      };
    }

    const data = await aliyunRequest(cfg, {
      service: 'dns',
      action: 'DescribeDomains',
      version: '2015-01-09',
      method: 'POST',
      pathPart: '/',
      query: {
        KeyWord: args.keyword ? String(args.keyword).trim() : undefined,
        PageSize: pageSize,
      },
    });
    const list = Array.isArray(data?.Domains?.Domain) ? data.Domains.Domain : [];
    return {
      mode: 'domains',
      domainName: null,
      totalCount: data.TotalCount ?? list.length,
      count: list.length,
      items: list.map((d) => ({
        domainId: d.DomainId || null,
        domainName: d.DomainName || null,
        recordCount: d.RecordCount ?? 0,
        versionCode: d.VersionCode || null,
        aliDomain: Boolean(d.AliDomain),
      })),
    };
  },

  async describe_cdn_domains(args = {}) {
    const cfg = resolveAliyunConfig(args, 'cdn');
    const pageSize = Math.min(Math.max(Number(args.pageSize) || 20, 1), 50);
    const query = { PageSize: pageSize };
    if (args.domainName) query.DomainName = String(args.domainName).trim();
    if (args.domainStatus) {
      const st = String(args.domainStatus).trim();
      if (!ALLOWED_CDN_STATUSES.has(st)) {
        throw new Error(`不支持的 CDN 域名状态：${st}`);
      }
      query.DomainStatus = st;
    }

    const data = await aliyunRequest(cfg, {
      service: 'cdn',
      action: 'DescribeUserDomains',
      version: '2018-05-10',
      method: 'POST',
      pathPart: '/',
      query,
    });
    const list = Array.isArray(data?.Domains?.PageData) ? data.Domains.PageData : [];
    return {
      totalCount: data.TotalCount ?? list.length,
      count: list.length,
      domains: list.map((d) => ({
        domainName: d.DomainName || null,
        cname: d.Cname || null,
        status: d.DomainStatus || null,
        cdnType: d.CdnType || null,
        sslProtocol: d.SslProtocol || null,
        coverage: d.Coverage || null,
        gmtModified: d.GmtModified || null,
      })),
    };
  },
};

function renderAliyunPanel(ctx = {}) {
  const state = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
  const hasCreds = Boolean(
    String(process.env.ALIBABA_CLOUD_ACCESS_KEY_ID || process.env.ALIYUN_ACCESS_KEY_ID || '').trim() &&
      String(process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET || process.env.ALIYUN_ACCESS_KEY_SECRET || '').trim(),
  );
  const region = String(
    process.env.ALIBABA_CLOUD_REGION_ID || process.env.ALIYUN_REGION || 'cn-hangzhou',
  ).trim();
  const probe = state.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

  let badgeText = hasCreds ? 'ACS3 就绪' : '待配置';
  let badgeTone = hasCreds ? 'accent' : 'warning';
  if (probe?.ok) {
    badgeText = probe.accountId ? `账号 ${String(probe.accountId).slice(-4)}` : '已连通';
    badgeTone = 'success';
  } else if (probe?.error) {
    badgeText = '探测异常';
    badgeTone = 'danger';
  }

  const listNodes = [];
  if (probe?.ok) {
    listNodes.push({
      type: 'list_item',
      title: probe.accountId || 'Aliyun Account',
      subtitle: probe.arn || 'STS 身份校验已通过',
      meta: probe.identityType || 'RAM',
      tone: 'success',
      action: {
        type: 'insert_text',
        text: `请调用 aliyun 插件检查地域 ${probe.region} 的 ECS 实例、FC 函数与 DNS/CDN 状态。`,
      },
    });
    for (const inst of (probe.instances || []).slice(0, 5)) {
      listNodes.push({
        type: 'list_item',
        title: inst.instanceName || inst.instanceId || 'ECS 实例',
        subtitle: `${inst.instanceId} · ${inst.instanceType || '-'} · ${inst.privateIp || '-'}`,
        meta: inst.status || 'ECS',
        tone: inst.status === 'Running' ? 'success' : 'warning',
        action: {
          type: 'insert_text',
          text: `请调用 aliyun 插件结合 SLS 日志排查 ECS 实例 "${inst.instanceId}"（${inst.instanceName || ''}）的近期状态与错误日志。`,
        },
      });
    }
  } else if (probe?.error) {
    listNodes.push({
      type: 'text',
      text: `探测失败：${sanitizeAliyunMessage(probe.error)}`,
      size: 'sm',
      tone: 'danger',
    });
  } else {
    listNodes.push({
      type: 'empty',
      title: hasCreds ? '点击执行阿里云账号与 ECS 自检' : '尚未配置阿里云 AccessKey',
      subtitle: '请设置 ALIBABA_CLOUD_ACCESS_KEY_ID 与 ALIBABA_CLOUD_ACCESS_KEY_SECRET。',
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
            { type: 'text', text: 'ACS3-HMAC-SHA256 · ECS / FC / SLS / DNS / CDN', size: 'xs', tone: 'muted' },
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
              label: '默认地域',
              value: region,
              meta: hasCreds ? 'ACS3 凭据就绪' : '缺少 AccessKey',
              tone: hasCreds ? 'accent' : 'warning',
            },
            {
              type: 'stat',
              label: 'ECS 实例',
              value: probe?.ok ? `${probe.ecsCount ?? 0}` : '—',
              meta: probe?.updatedAt || '点击自检',
              tone: probe?.ok ? 'success' : 'neutral',
            },
          ],
        },
        {
          type: 'button',
          label: '自检阿里云账号与 ECS 概览',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        {
          type: 'card',
          title: '账号与实例摘要',
          gap: 6,
          children: listNodes,
        },
        {
          type: 'card',
          title: '阿里云诊断快捷指令',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '排查 FC 函数与 SLS 报错日志',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请使用 aliyun 插件列出函数计算 FC 列表，并查询目标 SLS Logstore 最近 15 分钟的异常日志。',
              },
            },
            {
              type: 'button',
              label: '核对云解析 DNS 与 CDN 域名',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请使用 aliyun 插件调用 describe_dns_domains 与 describe_cdn_domains，核对域名解析记录与 CDN 加速在线状态。',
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
      return renderAliyunPanel(ctx);
    },
    async action(handler, _payload = {}, ctx = {}) {
      const nextState = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler === 'probe') {
        try {
          const identity = await tools.account_self_check({});
          const ecsRes = await tools.describe_ecs_instances({ pageSize: 10 }).catch(() => ({
            totalCount: 0,
            instances: [],
          }));
          nextState.lastProbe = {
            ok: true,
            region: identity.region,
            accountId: identity.accountId,
            arn: identity.arn,
            identityType: identity.identityType,
            ecsCount: ecsRes.totalCount ?? (ecsRes.instances || []).length,
            instances: (ecsRes.instances || []).slice(0, 5),
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderAliyunPanel({ ...ctx, state: nextState });
          return {
            ...rendered,
            toast: `阿里云自检通过（账号 ${identity.accountId || '已识别'}，ECS ${nextState.lastProbe.ecsCount} 台）`,
          };
        } catch (err) {
          const safeError = sanitizeAliyunMessage(err?.message || String(err));
          nextState.lastProbe = {
            ok: false,
            error: safeError,
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderAliyunPanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `阿里云自检失败：${safeError}` };
        }
      }
      return renderAliyunPanel({ ...ctx, state: nextState });
    },
  },
};
