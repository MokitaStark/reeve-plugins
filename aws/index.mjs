import crypto from 'node:crypto';

const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;

const ALLOWED_EC2_STATES = new Set([
  'pending',
  'running',
  'shutting-down',
  'terminated',
  'stopping',
  'stopped',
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

/** 校验基础 Endpoint URL，执行 SSRF 纵深拦截并强制 HTTPS（仅本机回环允许 HTTP）。 */
export function assertSafeHttpBaseUrl(rawUrl, label = 'AWS_ENDPOINT_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'AWS_ENDPOINT_URL') {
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

/** 严格脱敏 AWS 凭据、签名头、Session Token 及常见密钥模式。 */
export function sanitizeAwsMessage(raw) {
  let msg = String(raw || '');
  const secrets = [
    process.env.AWS_ACCESS_KEY_ID,
    process.env.AWS_SECRET_ACCESS_KEY,
    process.env.AWS_SESSION_TOKEN,
  ]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/\bAWS4-HMAC-SHA256\s+[^\r\n]+/gi, 'AWS4-HMAC-SHA256 ***')
    .replace(/\bCredential=[^,\s]+/gi, 'Credential=***')
    .replace(/\bSignature=[A-Za-z0-9]+/gi, 'Signature=***')
    .replace(/\bX-Amz-Security-Token[=:]\s*[^\s&'"]+/gi, 'X-Amz-Security-Token=***')
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '***')
    .replace(/((?:token|secret|password|authorization|api[_-]?key)\s*[=:]\s*)[^\s'",;]+/gi, '$1***');
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data, 'utf8').digest('hex');
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function encodeRfc3986(str) {
  return encodeURIComponent(String(str)).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function formatAmzDates(now = new Date()) {
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

function deriveSigningKey(secret, dateStamp, region, service) {
  const kDate = hmac(`AWS4${secret}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, 'aws4_request');
}

function resolveRegion(args = {}) {
  const region = String(
    args.region || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1',
  ).trim();
  if (!/^[a-z0-9-]+$/i.test(region)) {
    throw new Error('AWS region 格式无效');
  }
  return region;
}

function resolveServiceEndpoint(service, region) {
  const envMap = {
    sts: ['AWS_ENDPOINT_URL_STS', 'AWS_ENDPOINT_URL'],
    lambda: ['AWS_ENDPOINT_URL_LAMBDA', 'AWS_ENDPOINT_URL'],
    logs: ['AWS_ENDPOINT_URL_LOGS', 'AWS_ENDPOINT_URL'],
    ecs: ['AWS_ENDPOINT_URL_ECS', 'AWS_ENDPOINT_URL'],
    ec2: ['AWS_ENDPOINT_URL_EC2', 'AWS_ENDPOINT_URL'],
  };
  const keys = envMap[service] || ['AWS_ENDPOINT_URL'];
  for (const key of keys) {
    const val = String(process.env[key] || '').trim();
    if (val) {
      return assertSafeHttpBaseUrl(val, key);
    }
  }
  return assertSafeHttpBaseUrl(`https://${service}.${region}.amazonaws.com`, `AWS_${service.toUpperCase()}_ENDPOINT`);
}

function resolveAwsConfig(args = {}, service = 'sts') {
  const accessKeyId = String(process.env.AWS_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = String(process.env.AWS_SECRET_ACCESS_KEY || '').trim();
  const sessionToken = String(process.env.AWS_SESSION_TOKEN || '').trim();
  if (!accessKeyId || !secretAccessKey) {
    throw new Error('缺少 AWS 凭据，请配置环境变量 AWS_ACCESS_KEY_ID 与 AWS_SECRET_ACCESS_KEY');
  }
  const region = resolveRegion(args);
  const endpoint = resolveServiceEndpoint(service, region);
  return { accessKeyId, secretAccessKey, sessionToken, region, endpoint };
}

/** 构造标准 AWS SigV4 签名请求头（支持 STS / Lambda / Logs / ECS / EC2 及可选 Session Token）。 */
export function buildAwsSigV4Headers(
  cfg,
  { service, method = 'GET', fullUrl, payload = '', extraHeaders = {}, now = new Date() },
) {
  const u = new URL(fullUrl);
  const { amzDate, dateStamp } = formatAmzDates(now);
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

  const headerMap = new Map();
  headerMap.set('host', u.host);
  headerMap.set('x-amz-content-sha256', payloadHash);
  headerMap.set('x-amz-date', amzDate);
  if (cfg.sessionToken) {
    headerMap.set('x-amz-security-token', cfg.sessionToken);
  }
  for (const [k, v] of Object.entries(extraHeaders || {})) {
    if (v === undefined || v === null || v === '') continue;
    const lk = String(k).trim().toLowerCase();
    if (!lk || lk === 'authorization') continue;
    headerMap.set(lk, String(v).trim().replace(/\s+/g, ' '));
  }

  const sortedHeaderKeys = Array.from(headerMap.keys()).sort();
  const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${headerMap.get(k)}\n`).join('');
  const signedHeaders = sortedHeaderKeys.join(';');

  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const scope = `${dateStamp}/${cfg.region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = deriveSigningKey(cfg.secretAccessKey, dateStamp, cfg.region, service);
  const signature = crypto.createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex');

  const outHeaders = {
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash,
    Authorization: `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  if (cfg.sessionToken) {
    outHeaders['x-amz-security-token'] = cfg.sessionToken;
  }
  for (const [k, v] of Object.entries(extraHeaders || {})) {
    if (v !== undefined && v !== null && v !== '') {
      outHeaders[k] = String(v);
    }
  }
  return outHeaders;
}

function escapeXmlTagRegExp(tag) {
  return String(tag || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractXmlBlocks(xml, tag) {
  const safeTag = escapeXmlTagRegExp(tag);
  const re = new RegExp(`<${safeTag}(?:\\s[^>]*)?>([\\s\\S]*?)</${safeTag}>`, 'g');
  const out = [];
  let m;
  let guard = 0;
  while ((m = re.exec(xml)) !== null && guard < 2000) {
    out.push(m[1]);
    guard += 1;
  }
  return out;
}

function firstXmlTag(xml, tag) {
  const safeTag = escapeXmlTagRegExp(tag);
  const m = String(xml || '').match(new RegExp(`<${safeTag}(?:\\s[^>]*)?>([\\s\\S]*?)</${safeTag}>`));
  return m ? decodeXmlEntities(m[1].trim()) : null;
}

function assertValidAwsXml(text, expectedRootTag, status) {
  const trimmed = String(text || '').trim();
  if (!trimmed || !trimmed.startsWith('<') || /^<!doctype\s+html/i.test(trimmed) || /^<html[\s>]/i.test(trimmed)) {
    throw new Error(`AWS XML API 返回了非法 XML 载荷 (HTTP ${status})`);
  }
  const safeRoot = escapeXmlTagRegExp(expectedRootTag);
  const rootOpen = new RegExp(`<${safeRoot}(?:\\s[^>]*)?>`);
  const rootClose = new RegExp(`</${safeRoot}>`);
  if (!rootOpen.test(trimmed) || !rootClose.test(trimmed)) {
    throw new Error(`AWS XML API 返回了非法 XML 载荷：缺少预期节点 ${expectedRootTag} (HTTP ${status})`);
  }
  return trimmed;
}

async function awsJsonRequest(cfg, { service, method = 'POST', pathPart = '/', query = {}, body, target }) {
  const u = buildSafeHttpUrl(cfg.endpoint, pathPart, 'AWS_ENDPOINT_URL');
  for (const [k, v] of Object.entries(query || {})) {
    if (v !== undefined && v !== null && v !== '') {
      u.searchParams.set(k, String(v));
    }
  }
  const payload = body !== undefined ? JSON.stringify(body) : '';
  const extraHeaders = {
    Accept: 'application/json',
  };
  if (target) {
    extraHeaders['Content-Type'] = 'application/x-amz-json-1.1';
    extraHeaders['X-Amz-Target'] = target;
  } else if (body !== undefined) {
    extraHeaders['Content-Type'] = 'application/json';
  }

  const headers = buildAwsSigV4Headers(cfg, {
    service,
    method,
    fullUrl: u.toString(),
    payload,
    extraHeaders,
  });

  let res;
  try {
    res = await fetch(u.toString(), {
      method,
      headers,
      body: method === 'GET' || method === 'HEAD' ? undefined : payload,
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`AWS ${service.toUpperCase()} 网络请求失败：${sanitizeAwsMessage(err?.message || err)}`);
  }

  const text = await readBoundedText(res);
  let parsed = null;
  if (text && text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      if (res.ok) {
        throw new Error(`AWS ${service.toUpperCase()} API 返回了非 JSON 响应 (HTTP ${res.status})`);
      }
      parsed = null;
    }
  }

  if (!res.ok) {
    const errType =
      parsed?.__type ||
      parsed?.code ||
      parsed?.Code ||
      res.headers.get('x-amzn-errortype') ||
      res.statusText ||
      'RequestFailed';
    const errMsg = parsed?.message || parsed?.Message || text.slice(0, 200) || '请求失败';
    throw new Error(
      `AWS ${service.toUpperCase()} API 错误 (${res.status} ${sanitizeAwsMessage(errType)})：${sanitizeAwsMessage(errMsg)}`,
    );
  }

  if (parsed !== null && typeof parsed !== 'object') {
    throw new Error(`AWS ${service.toUpperCase()} API 返回了非法 JSON 结构 (HTTP ${res.status})`);
  }
  return parsed || {};
}

async function awsQueryXmlRequest(cfg, { service, formParams, expectedRootTag }) {
  const u = buildSafeHttpUrl(cfg.endpoint, '/', 'AWS_ENDPOINT_URL');
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(formParams || {})) {
    if (v !== undefined && v !== null && v !== '') {
      params.set(k, String(v));
    }
  }
  const payload = params.toString();
  const headers = buildAwsSigV4Headers(cfg, {
    service,
    method: 'POST',
    fullUrl: u.toString(),
    payload,
    extraHeaders: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
      Accept: 'application/xml',
    },
  });

  let res;
  try {
    res = await fetch(u.toString(), {
      method: 'POST',
      headers,
      body: payload,
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`AWS ${service.toUpperCase()} 网络请求失败：${sanitizeAwsMessage(err?.message || err)}`);
  }

  const text = await readBoundedText(res);
  if (!res.ok) {
    const code = firstXmlTag(text, 'Code') || res.statusText || 'RequestFailed';
    const msg = firstXmlTag(text, 'Message') || text.slice(0, 200) || '请求失败';
    throw new Error(
      `AWS ${service.toUpperCase()} API 错误 (${res.status} ${sanitizeAwsMessage(code)})：${sanitizeAwsMessage(msg)}`,
    );
  }

  return assertValidAwsXml(text, expectedRootTag, res.status);
}

function validateLambdaName(rawName) {
  const name = String(rawName || '').trim();
  if (!name || /[\x00-\x1f\x7f\s?#\\]/.test(name) || name.includes('..') || name.includes('/')) {
    throw new Error('functionName 格式非法');
  }
  return name;
}

function validateEc2InstanceIds(rawIds) {
  if (!Array.isArray(rawIds)) return [];
  const out = [];
  for (const raw of rawIds) {
    const id = String(raw || '').trim();
    if (!id) continue;
    if (!/^i-[0-9a-f]{8,17}$/i.test(id)) {
      throw new Error(`EC2 实例 ID 格式非法：${id}`);
    }
    out.push(id);
  }
  return out;
}

function parseEc2InstancesXml(xml) {
  const reservations = extractXmlBlocks(xml, 'reservationSet').length
    ? extractXmlBlocks(xml, 'reservationSet')
    : [xml];
  const instances = [];

  for (const rBlock of reservations) {
    const instanceSets = extractXmlBlocks(rBlock, 'instancesSet');
    const targets = instanceSets.length > 0 ? instanceSets : [rBlock];
    for (const setBlock of targets) {
      let idx = 0;
      let guard = 0;
      while (idx < setBlock.length && guard < 1000) {
        const start = setBlock.indexOf('<item>', idx);
        if (start < 0) break;
        let depth = 0;
        let pos = start;
        let end = -1;
        while (pos < setBlock.length) {
          const nextOpen = setBlock.indexOf('<item>', pos);
          const nextClose = setBlock.indexOf('</item>', pos);
          if (nextClose < 0) break;
          if (nextOpen >= 0 && nextOpen < nextClose) {
            depth += 1;
            pos = nextOpen + 6;
          } else {
            depth -= 1;
            pos = nextClose + 7;
            if (depth === 0) {
              end = pos;
              break;
            }
          }
        }
        if (end < 0) break;
        const itemXml = setBlock.slice(start + 6, end - 7);
        idx = end;
        guard += 1;

        const instanceId = firstXmlTag(itemXml, 'instanceId');
        if (!instanceId) continue;

        const stateBlock = firstXmlTag(itemXml, 'instanceState') || '';
        const placementBlock = firstXmlTag(itemXml, 'placement') || '';
        const tagSetBlock = firstXmlTag(itemXml, 'tagSet') || '';
        let nameTag = null;
        if (tagSetBlock) {
          const tagItems = extractXmlBlocks(tagSetBlock, 'item');
          for (const ti of tagItems) {
            if (firstXmlTag(ti, 'key') === 'Name') {
              nameTag = firstXmlTag(ti, 'value');
              break;
            }
          }
        }
        instances.push({
          instanceId,
          name: nameTag,
          instanceType: firstXmlTag(itemXml, 'instanceType'),
          state: firstXmlTag(stateBlock, 'name') || null,
          availabilityZone: firstXmlTag(placementBlock, 'availabilityZone') || null,
          privateIpAddress: firstXmlTag(itemXml, 'privateIpAddress') || null,
          publicIpAddress: firstXmlTag(itemXml, 'ipAddress') || null,
          launchTime: firstXmlTag(itemXml, 'launchTime') || null,
          vpcId: firstXmlTag(itemXml, 'vpcId') || null,
        });
      }
    }
  }
  return instances;
}

export async function activate() {}
export async function deactivate() {}

export const tools = {
  async get_caller_identity(args = {}) {
    const cfg = resolveAwsConfig(args, 'sts');
    const xml = await awsQueryXmlRequest(cfg, {
      service: 'sts',
      formParams: {
        Action: 'GetCallerIdentity',
        Version: '2011-06-15',
      },
      expectedRootTag: 'GetCallerIdentityResponse',
    });
    const resultBlock = firstXmlTag(xml, 'GetCallerIdentityResult');
    if (!resultBlock) {
      throw new Error('AWS STS 返回了非法 XML 载荷：缺少 GetCallerIdentityResult');
    }
    const account = firstXmlTag(resultBlock, 'Account');
    const arn = firstXmlTag(resultBlock, 'Arn');
    const userId = firstXmlTag(resultBlock, 'UserId');
    if (!account && !arn) {
      throw new Error('AWS STS 返回了非法 XML 载荷：缺少身份字段');
    }
    return {
      region: cfg.region,
      account,
      arn,
      userId,
      requestId: firstXmlTag(xml, 'RequestId'),
      usingSessionToken: Boolean(cfg.sessionToken),
    };
  },

  async list_lambda_functions(args = {}) {
    const cfg = resolveAwsConfig(args, 'lambda');
    const maxItems = Math.min(Math.max(Number(args.maxItems) || 20, 1), 50);
    const data = await awsJsonRequest(cfg, {
      service: 'lambda',
      method: 'GET',
      pathPart: '/2015-03-31/functions',
      query: {
        MaxItems: maxItems,
        Marker: args.marker ? String(args.marker).trim() : undefined,
      },
    });
    const list = Array.isArray(data.Functions) ? data.Functions : [];
    return {
      region: cfg.region,
      count: list.length,
      nextMarker: data.NextMarker || null,
      functions: list.map((fn) => ({
        functionName: fn.FunctionName || null,
        functionArn: fn.FunctionArn || null,
        runtime: fn.Runtime || null,
        handler: fn.Handler || null,
        memorySize: fn.MemorySize ?? null,
        timeout: fn.Timeout ?? null,
        state: fn.State || null,
        lastModified: fn.LastModified || null,
        description: fn.Description || '',
      })),
    };
  },

  async get_lambda_config(args = {}) {
    const cfg = resolveAwsConfig(args, 'lambda');
    const functionName = validateLambdaName(args.functionName);
    const data = await awsJsonRequest(cfg, {
      service: 'lambda',
      method: 'GET',
      pathPart: `/2015-03-31/functions/${encodeURIComponent(functionName)}/configuration`,
    });
    const envVars = data?.Environment?.Variables;
    const envVarKeys = envVars && typeof envVars === 'object' ? Object.keys(envVars).sort() : [];
    const layers = Array.isArray(data.Layers) ? data.Layers.map((l) => l.Arn).filter(Boolean) : [];
    return {
      region: cfg.region,
      functionName: data.FunctionName || functionName,
      functionArn: data.FunctionArn || null,
      runtime: data.Runtime || null,
      handler: data.Handler || null,
      role: data.Role || null,
      memorySize: data.MemorySize ?? null,
      timeout: data.Timeout ?? null,
      codeSize: data.CodeSize ?? null,
      state: data.State || null,
      lastUpdateStatus: data.LastUpdateStatus || null,
      lastModified: data.LastModified || null,
      architectures: Array.isArray(data.Architectures) ? data.Architectures : [],
      vpcId: data?.VpcConfig?.VpcId || null,
      layerCount: layers.length,
      layers,
      envVarCount: envVarKeys.length,
      envVarKeys,
      envValuesRedacted: true,
    };
  },

  async list_log_groups(args = {}) {
    const cfg = resolveAwsConfig(args, 'logs');
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 50);
    const body = { limit };
    if (args.prefix) body.logGroupNamePrefix = String(args.prefix).trim();
    if (args.nextToken) body.nextToken = String(args.nextToken).trim();

    const data = await awsJsonRequest(cfg, {
      service: 'logs',
      method: 'POST',
      pathPart: '/',
      target: 'Logs_20140328.DescribeLogGroups',
      body,
    });
    const groups = Array.isArray(data.logGroups) ? data.logGroups : [];
    return {
      region: cfg.region,
      count: groups.length,
      nextToken: data.nextToken || null,
      logGroups: groups.map((g) => ({
        logGroupName: g.logGroupName || null,
        arn: g.arn || null,
        storedBytes: g.storedBytes ?? 0,
        retentionInDays: g.retentionInDays ?? null,
        creationTime: g.creationTime ? new Date(g.creationTime).toISOString() : null,
      })),
    };
  },

  async filter_log_events(args = {}) {
    const cfg = resolveAwsConfig(args, 'logs');
    const logGroupName = String(args.logGroupName || '').trim();
    if (!logGroupName) throw new Error('logGroupName 不能为空');
    const limit = Math.min(Math.max(Number(args.limit) || 30, 1), 100);
    const nowMs = Date.now();
    const startTime = Number.isFinite(Number(args.startTimeMs))
      ? Math.max(0, Math.floor(Number(args.startTimeMs)))
      : nowMs - 15 * 60 * 1000;

    const body = {
      logGroupName,
      startTime,
      limit,
    };
    if (args.endTimeMs !== undefined && Number.isFinite(Number(args.endTimeMs))) {
      body.endTime = Math.max(startTime, Math.floor(Number(args.endTimeMs)));
    }
    if (args.filterPattern) {
      body.filterPattern = String(args.filterPattern).trim();
    }

    const data = await awsJsonRequest(cfg, {
      service: 'logs',
      method: 'POST',
      pathPart: '/',
      target: 'Logs_20140328.FilterLogEvents',
      body,
    });
    const events = Array.isArray(data.events) ? data.events : [];
    return {
      region: cfg.region,
      logGroupName,
      filterPattern: body.filterPattern || '',
      count: events.length,
      nextToken: data.nextToken || null,
      events: events.map((ev) => ({
        eventId: ev.eventId || null,
        logStreamName: ev.logStreamName || null,
        timestamp: ev.timestamp ? new Date(ev.timestamp).toISOString() : null,
        message: sanitizeAwsMessage(ev.message || '').trim(),
      })),
    };
  },

  async list_ecs_overview(args = {}) {
    const cfg = resolveAwsConfig(args, 'ecs');
    const includeServices = args.includeServices !== false;
    const explicitCluster = String(args.cluster || '').trim();

    let clusterArns = [];
    if (explicitCluster) {
      clusterArns = [explicitCluster];
    } else {
      const listRes = await awsJsonRequest(cfg, {
        service: 'ecs',
        method: 'POST',
        pathPart: '/',
        target: 'AmazonEC2ContainerServiceV20141113.ListClusters',
        body: { maxResults: 20 },
      });
      clusterArns = Array.isArray(listRes.clusterArns) ? listRes.clusterArns.slice(0, 20) : [];
    }

    let clusters = [];
    if (clusterArns.length > 0) {
      const descRes = await awsJsonRequest(cfg, {
        service: 'ecs',
        method: 'POST',
        pathPart: '/',
        target: 'AmazonEC2ContainerServiceV20141113.DescribeClusters',
        body: { clusters: clusterArns },
      });
      clusters = (Array.isArray(descRes.clusters) ? descRes.clusters : []).map((c) => ({
        clusterName: c.clusterName || null,
        clusterArn: c.clusterArn || null,
        status: c.status || null,
        registeredContainerInstancesCount: c.registeredContainerInstancesCount ?? 0,
        runningTasksCount: c.runningTasksCount ?? 0,
        pendingTasksCount: c.pendingTasksCount ?? 0,
        activeServicesCount: c.activeServicesCount ?? 0,
      }));
    }

    const inspectedCluster = explicitCluster || clusters[0]?.clusterName || clusters[0]?.clusterArn || null;
    let services = [];
    if (includeServices && inspectedCluster) {
      const svcListRes = await awsJsonRequest(cfg, {
        service: 'ecs',
        method: 'POST',
        pathPart: '/',
        target: 'AmazonEC2ContainerServiceV20141113.ListServices',
        body: { cluster: inspectedCluster, maxResults: 10 },
      });
      const svcArns = Array.isArray(svcListRes.serviceArns) ? svcListRes.serviceArns.slice(0, 10) : [];
      if (svcArns.length > 0) {
        const svcDescRes = await awsJsonRequest(cfg, {
          service: 'ecs',
          method: 'POST',
          pathPart: '/',
          target: 'AmazonEC2ContainerServiceV20141113.DescribeServices',
          body: { cluster: inspectedCluster, services: svcArns },
        });
        services = (Array.isArray(svcDescRes.services) ? svcDescRes.services : []).map((s) => ({
          serviceName: s.serviceName || null,
          status: s.status || null,
          launchType: s.launchType || null,
          desiredCount: s.desiredCount ?? 0,
          runningCount: s.runningCount ?? 0,
          pendingCount: s.pendingCount ?? 0,
          taskDefinition: s.taskDefinition || null,
        }));
      }
    }

    return {
      region: cfg.region,
      clusterCount: clusters.length,
      clusters,
      inspectedCluster,
      serviceCount: services.length,
      services,
    };
  },

  async describe_ec2_instances(args = {}) {
    const cfg = resolveAwsConfig(args, 'ec2');
    const instanceIds = validateEc2InstanceIds(args.instanceIds);
    const formParams = {
      Action: 'DescribeInstances',
      Version: '2016-11-15',
    };
    if (instanceIds.length > 0) {
      instanceIds.forEach((id, i) => {
        formParams[`InstanceId.${i + 1}`] = id;
      });
    } else {
      const maxResults = Math.min(Math.max(Number(args.maxResults) || 20, 5), 100);
      formParams.MaxResults = String(maxResults);
    }
    if (args.state) {
      const st = String(args.state).trim();
      if (!ALLOWED_EC2_STATES.has(st)) {
        throw new Error(`不支持的 EC2 状态过滤值：${st}`);
      }
      formParams['Filter.1.Name'] = 'instance-state-name';
      formParams['Filter.1.Value.1'] = st;
    }

    const xml = await awsQueryXmlRequest(cfg, {
      service: 'ec2',
      formParams,
      expectedRootTag: 'DescribeInstancesResponse',
    });
    const instances = parseEc2InstancesXml(xml);
    return {
      region: cfg.region,
      count: instances.length,
      instances,
    };
  },
};

function renderAwsPanel(ctx = {}) {
  const state = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
  const hasCreds = Boolean(
    String(process.env.AWS_ACCESS_KEY_ID || '').trim() &&
      String(process.env.AWS_SECRET_ACCESS_KEY || '').trim(),
  );
  const region = String(process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1').trim();
  const probe = state.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

  let badgeText = hasCreds ? 'SigV4 就绪' : '待配置';
  let badgeTone = hasCreds ? 'accent' : 'warning';
  if (probe?.ok) {
    badgeText = probe.account ? `账号 ${probe.account.slice(-4)}` : '已连通';
    badgeTone = 'success';
  } else if (probe?.error) {
    badgeText = '探测异常';
    badgeTone = 'danger';
  }

  const listNodes = [];
  if (probe?.ok) {
    if (probe.arn) {
      listNodes.push({
        type: 'list_item',
        title: probe.account || 'AWS Account',
        subtitle: probe.arn,
        meta: probe.usingSessionToken ? 'STS 临时凭据' : 'IAM 凭据',
        tone: 'success',
        action: {
          type: 'insert_text',
          text: `请调用 aws 插件排查区域 ${probe.region} 下的 Lambda 函数、ECS 集群与 EC2 实例状态。`,
        },
      });
    }
    for (const fn of (probe.functions || []).slice(0, 5)) {
      listNodes.push({
        type: 'list_item',
        title: fn.functionName || '未命名函数',
        subtitle: `${fn.runtime || 'unknown'} · ${fn.memorySize || '-'} MB · ${fn.timeout || '-'}s`,
        meta: 'Lambda',
        tone: 'accent',
        action: {
          type: 'insert_text',
          text: `请调用 aws 插件的 get_lambda_config 查看函数 "${fn.functionName}" 的配置，并结合 filter_log_events 检查最近日志异常。`,
        },
      });
    }
    if ((probe.functions || []).length === 0) {
      listNodes.push({
        type: 'empty',
        title: 'STS 身份校验已通过',
        subtitle: `当前区域 ${probe.region} 未发现 Lambda 函数，可使用下方快捷指令排查日志、ECS 与 EC2。`,
      });
    }
  } else if (probe?.error) {
    listNodes.push({
      type: 'text',
      text: `探测失败：${sanitizeAwsMessage(probe.error)}`,
      size: 'sm',
      tone: 'danger',
    });
  } else {
    listNodes.push({
      type: 'empty',
      title: hasCreds ? '点击执行 STS 身份与服务自检' : '尚未配置 AWS 访问凭据',
      subtitle: '请配置 AWS_ACCESS_KEY_ID 与 AWS_SECRET_ACCESS_KEY（可选 AWS_SESSION_TOKEN / AWS_REGION）。',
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
            { type: 'text', text: 'AWS SigV4 · STS / Lambda / Logs / ECS / EC2', size: 'xs', tone: 'muted' },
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
              label: '目标 Region',
              value: region,
              meta: hasCreds ? '凭据环境变量已就绪' : '缺少 AWS_ACCESS_KEY_ID',
              tone: hasCreds ? 'accent' : 'warning',
            },
            {
              type: 'stat',
              label: 'Lambda 数',
              value: probe?.ok ? `${probe.lambdaCount ?? 0}` : '—',
              meta: probe?.updatedAt || '点击自检',
              tone: probe?.ok ? 'success' : 'neutral',
            },
          ],
        },
        {
          type: 'button',
          label: '自检 STS 身份与 Lambda 概览',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        {
          type: 'card',
          title: '账号与资源摘要',
          gap: 6,
          children: listNodes,
        },
        {
          type: 'card',
          title: 'AWS 诊断快捷指令',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '检索 CloudWatch 错误日志',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请使用 aws 插件先列出 CloudWatch Logs 日志组，再按 ERROR 过滤最近 15 分钟的异常日志事件。',
              },
            },
            {
              type: 'button',
              label: '巡检 ECS 集群与 EC2 实例',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请使用 aws 插件调用 list_ecs_overview 与 describe_ec2_instances，汇总异常副本数与非运行态实例。',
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
      return renderAwsPanel(ctx);
    },
    async action(handler, _payload = {}, ctx = {}) {
      const nextState = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler === 'probe') {
        try {
          const identity = await tools.get_caller_identity({});
          const lambdaRes = await tools.list_lambda_functions({ maxItems: 10 }).catch(() => ({
            count: 0,
            functions: [],
          }));
          nextState.lastProbe = {
            ok: true,
            region: identity.region,
            account: identity.account,
            arn: identity.arn,
            usingSessionToken: identity.usingSessionToken,
            lambdaCount: lambdaRes.count ?? 0,
            functions: (lambdaRes.functions || []).slice(0, 5),
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderAwsPanel({ ...ctx, state: nextState });
          return {
            ...rendered,
            toast: `AWS STS 自检通过（账号 ${identity.account || '已识别'}，Lambda ${nextState.lastProbe.lambdaCount} 个）`,
          };
        } catch (err) {
          const safeError = sanitizeAwsMessage(err?.message || String(err));
          nextState.lastProbe = {
            ok: false,
            error: safeError,
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderAwsPanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `AWS 自检失败：${safeError}` };
        }
      }
      return renderAwsPanel({ ...ctx, state: nextState });
    },
  },
};
