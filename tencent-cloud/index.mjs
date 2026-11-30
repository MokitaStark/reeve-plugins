import crypto from 'node:crypto';

const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;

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

/** 校验腾讯云 Endpoint URL，执行 SSRF 纵深拦截并强制 HTTPS（仅本机回环允许 HTTP）。 */
export function assertSafeHttpBaseUrl(rawUrl, label = 'TENCENTCLOUD_ENDPOINT_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath = '/', label = 'TENCENTCLOUD_ENDPOINT_URL') {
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

/** 严格脱敏腾讯云 SecretId、SecretKey、临时 Token 与 TC3 签名。 */
export function sanitizeTencentMessage(raw) {
  let msg = String(raw || '');
  const secrets = [
    process.env.TENCENTCLOUD_SECRET_ID,
    process.env.QCLOUD_SECRET_ID,
    process.env.TENCENTCLOUD_SECRET_KEY,
    process.env.QCLOUD_SECRET_KEY,
    process.env.TENCENTCLOUD_TOKEN,
    process.env.QCLOUD_TOKEN,
  ]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/\bTC3-HMAC-SHA256\s+[^\r\n]+/gi, 'TC3-HMAC-SHA256 ***')
    .replace(/\bCredential=[^,\s]+/gi, 'Credential=***')
    .replace(/\bSignature=[A-Za-z0-9]+/gi, 'Signature=***')
    .replace(/\bAKID[A-Za-z0-9]{12,40}\b/g, 'AKID***')
    .replace(/((?:x-tc-token|token|secret|password|authorization|api[_-]?key)\s*[=:]\s*)[^\s'",;]+/gi, '$1***');
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data, 'utf8').digest('hex');
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function hmacHex(key, data) {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest('hex');
}

function resolveRegion(args = {}) {
  const region = String(
    args.region || process.env.TENCENTCLOUD_REGION || process.env.QCLOUD_REGION || 'ap-guangzhou',
  ).trim();
  if (!/^[a-z0-9-]+$/i.test(region)) {
    throw new Error('腾讯云 region 格式无效');
  }
  return region;
}

function resolveServiceEndpoint(service) {
  const envMap = {
    sts: ['TENCENTCLOUD_STS_ENDPOINT', 'TENCENTCLOUD_ENDPOINT_URL'],
    scf: ['TENCENTCLOUD_SCF_ENDPOINT', 'TENCENTCLOUD_ENDPOINT_URL'],
    cls: ['TENCENTCLOUD_CLS_ENDPOINT', 'TENCENTCLOUD_ENDPOINT_URL'],
    cvm: ['TENCENTCLOUD_CVM_ENDPOINT', 'TENCENTCLOUD_ENDPOINT_URL'],
    dnspod: ['TENCENTCLOUD_DNSPOD_ENDPOINT', 'TENCENTCLOUD_ENDPOINT_URL'],
  };
  for (const key of envMap[service] || ['TENCENTCLOUD_ENDPOINT_URL']) {
    const val = String(process.env[key] || '').trim();
    if (val) return assertSafeHttpBaseUrl(val, key);
  }
  return assertSafeHttpBaseUrl(`https://${service}.tencentcloudapi.com`, `TENCENTCLOUD_${service.toUpperCase()}_ENDPOINT`);
}

function resolveTencentConfig(args = {}, service = 'sts') {
  const secretId = String(process.env.TENCENTCLOUD_SECRET_ID || process.env.QCLOUD_SECRET_ID || '').trim();
  const secretKey = String(process.env.TENCENTCLOUD_SECRET_KEY || process.env.QCLOUD_SECRET_KEY || '').trim();
  const token = String(process.env.TENCENTCLOUD_TOKEN || process.env.QCLOUD_TOKEN || '').trim();
  if (!secretId || !secretKey) {
    throw new Error('缺少腾讯云访问凭据，请配置 TENCENTCLOUD_SECRET_ID 与 TENCENTCLOUD_SECRET_KEY');
  }
  const region = resolveRegion(args);
  const endpoint = resolveServiceEndpoint(service);
  return { secretId, secretKey, token, region, endpoint };
}

/** 构造标准腾讯云 API 3.0（TC3-HMAC-SHA256）签名请求头。 */
export function buildTc3Headers(
  cfg,
  { service, action, version, region = '', fullUrl, payload = '{}', timestampSec = Math.floor(Date.now() / 1000) },
) {
  const u = new URL(fullUrl);
  const contentType = 'application/json; charset=utf-8';
  const hostLower = u.host.toLowerCase();
  const actionLower = String(action).toLowerCase();
  const payloadStr = typeof payload === 'string' ? payload : JSON.stringify(payload || {});
  const hashedPayload = sha256Hex(payloadStr);

  const canonicalHeaders =
    `content-type:${contentType}\n` +
    `host:${hostLower}\n` +
    `x-tc-action:${actionLower}\n`;
  const signedHeaders = 'content-type;host;x-tc-action';

  const canonicalRequest = [
    'POST',
    u.pathname || '/',
    '',
    canonicalHeaders,
    signedHeaders,
    hashedPayload,
  ].join('\n');

  const ts = Math.floor(Number(timestampSec));
  const date = new Date(ts * 1000).toISOString().slice(0, 10);
  const credentialScope = `${date}/${service}/tc3_request`;
  const stringToSign = [
    'TC3-HMAC-SHA256',
    String(ts),
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const secretDate = hmac(`TC3${cfg.secretKey}`, date);
  const secretService = hmac(secretDate, service);
  const secretSigning = hmac(secretService, 'tc3_request');
  const signature = hmacHex(secretSigning, stringToSign);

  const headers = {
    'Content-Type': contentType,
    Accept: 'application/json',
    'X-TC-Action': String(action),
    'X-TC-Version': String(version),
    'X-TC-Timestamp': String(ts),
    Authorization: `TC3-HMAC-SHA256 Credential=${cfg.secretId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  if (region) {
    headers['X-TC-Region'] = String(region);
  }
  if (cfg.token) {
    headers['X-TC-Token'] = cfg.token;
  }
  return headers;
}

async function tc3Request(cfg, { service, action, version, region = '', body = {} }) {
  const u = buildSafeHttpUrl(cfg.endpoint, '/', 'TENCENTCLOUD_ENDPOINT_URL');
  const payload = JSON.stringify(body || {});
  const headers = buildTc3Headers(cfg, {
    service,
    action,
    version,
    region,
    fullUrl: u.toString(),
    payload,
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
    throw new Error(`腾讯云 ${service.toUpperCase()} 网络请求失败：${sanitizeTencentMessage(err?.message || err)}`);
  }

  const text = await readBoundedText(res);
  let parsed = null;
  if (text && text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      if (res.ok) {
        throw new Error(`腾讯云 ${service.toUpperCase()} API 返回了非 JSON 响应 (HTTP ${res.status})`);
      }
      parsed = null;
    }
  }

  if (!res.ok) {
    const errObj = parsed?.Response?.Error || parsed?.Error || null;
    const code = errObj?.Code || res.statusText || 'RequestFailed';
    const msg = errObj?.Message || text.slice(0, 200) || '请求失败';
    throw new Error(
      `腾讯云 ${service.toUpperCase()} API 错误 (${res.status} ${sanitizeTencentMessage(code)})：${sanitizeTencentMessage(msg)}`,
    );
  }

  if (!parsed || typeof parsed !== 'object' || !parsed.Response || typeof parsed.Response !== 'object') {
    throw new Error(`腾讯云 ${service.toUpperCase()} API 返回了非法响应结构 (HTTP ${res.status})`);
  }

  if (parsed.Response.Error) {
    const code = parsed.Response.Error.Code || 'ApiError';
    const msg = parsed.Response.Error.Message || '请求失败';
    throw new Error(
      `腾讯云 ${service.toUpperCase()} API 业务错误 (${sanitizeTencentMessage(code)})：${sanitizeTencentMessage(msg)}`,
    );
  }

  return parsed.Response;
}

function validateSafeIdentifier(rawValue, label, pattern) {
  const val = String(rawValue || '').trim();
  if (!val || !pattern.test(val)) {
    throw new Error(`${label} 格式非法`);
  }
  return val;
}

export async function activate() {}
export async function deactivate() {}

export const tools = {
  async account_self_check(args = {}) {
    const cfg = resolveTencentConfig(args, 'sts');
    const resp = await tc3Request(cfg, {
      service: 'sts',
      action: 'GetCallerIdentity',
      version: '2018-08-13',
      region: cfg.region,
      body: {},
    });
    return {
      region: cfg.region,
      accountId: resp.AccountId || null,
      arn: resp.Arn || null,
      userId: resp.UserId || null,
      principalId: resp.PrincipalId || null,
      type: resp.Type || null,
      requestId: resp.RequestId || null,
      usingToken: Boolean(cfg.token),
    };
  },

  async list_scf_functions(args = {}) {
    const cfg = resolveTencentConfig(args, 'scf');
    const namespace = String(args.namespace || 'default').trim();
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
    const offset = Math.min(Math.max(Number(args.offset) || 0, 0), 10000);
    const body = { Namespace: namespace, Limit: limit, Offset: offset };
    if (args.searchKey) body.SearchKey = String(args.searchKey).trim();

    const resp = await tc3Request(cfg, {
      service: 'scf',
      action: 'ListFunctions',
      version: '2018-04-16',
      region: cfg.region,
      body,
    });
    const list = Array.isArray(resp.Functions) ? resp.Functions : [];
    return {
      region: cfg.region,
      namespace,
      totalCount: resp.TotalCount ?? list.length,
      count: list.length,
      functions: list.map((fn) => ({
        functionName: fn.FunctionName || null,
        functionId: fn.FunctionId || null,
        runtime: fn.Runtime || null,
        status: fn.Status || null,
        type: fn.Type || null,
        description: fn.Description || '',
        modTime: fn.ModTime || null,
      })),
    };
  },

  async search_cls_logs(args = {}) {
    const cfg = resolveTencentConfig(args, 'cls');
    const topicId = validateSafeIdentifier(args.topicId, 'topicId', /^[a-z0-9-]{4,128}$/i);
    const nowMs = Date.now();
    const toMs = Number.isFinite(Number(args.toMs)) ? Math.max(0, Math.floor(Number(args.toMs))) : nowMs;
    const fromMs = Number.isFinite(Number(args.fromMs))
      ? Math.max(0, Math.floor(Number(args.fromMs)))
      : Math.max(0, toMs - 15 * 60 * 1000);
    const limit = Math.min(Math.max(Number(args.limit) || 30, 1), 100);
    const sort = args.sort === 'asc' ? 'asc' : 'desc';
    const query = String(args.query || '').trim();

    const resp = await tc3Request(cfg, {
      service: 'cls',
      action: 'SearchLog',
      version: '2020-10-16',
      region: cfg.region,
      body: {
        TopicId: topicId,
        From: fromMs,
        To: toMs,
        Query: query,
        Limit: limit,
        Sort: sort,
      },
    });
    const rawResults = Array.isArray(resp.Results) ? resp.Results : [];
    return {
      region: cfg.region,
      topicId,
      query,
      fromMs,
      toMs,
      listOver: Boolean(resp.ListOver),
      count: rawResults.length,
      results: rawResults.map((item) => ({
        timestamp: item.Time ? new Date(Number(item.Time)).toISOString() : null,
        topicName: item.TopicName || null,
        source: item.Source || null,
        filename: item.FileName || null,
        logJson: sanitizeTencentMessage(item.LogJson || '').slice(0, 1200),
      })),
    };
  },

  async describe_cvm_instances(args = {}) {
    const cfg = resolveTencentConfig(args, 'cvm');
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
    const offset = Math.min(Math.max(Number(args.offset) || 0, 0), 10000);
    const body = { Limit: limit, Offset: offset };

    if (Array.isArray(args.instanceIds) && args.instanceIds.length > 0) {
      body.InstanceIds = args.instanceIds.map((id) =>
        validateSafeIdentifier(id, 'CVM instanceId', /^[a-z0-9-]+$/i),
      );
    } else {
      const filters = [];
      if (args.zone) {
        filters.push({ Name: 'zone', Values: [validateSafeIdentifier(args.zone, 'zone', /^[a-z0-9-]+$/i)] });
      }
      if (args.instanceName) {
        filters.push({ Name: 'instance-name', Values: [String(args.instanceName).trim()] });
      }
      if (filters.length > 0) body.Filters = filters;
    }

    const resp = await tc3Request(cfg, {
      service: 'cvm',
      action: 'DescribeInstances',
      version: '2017-03-12',
      region: cfg.region,
      body,
    });
    const list = Array.isArray(resp.InstanceSet) ? resp.InstanceSet : [];
    return {
      region: cfg.region,
      totalCount: resp.TotalCount ?? list.length,
      count: list.length,
      instances: list.map((inst) => ({
        instanceId: inst.InstanceId || null,
        instanceName: inst.InstanceName || null,
        instanceState: inst.InstanceState || null,
        instanceType: inst.InstanceType || null,
        zone: inst?.Placement?.Zone || null,
        cpu: inst.CPU ?? null,
        memoryGB: inst.Memory ?? null,
        osName: inst.OsName || null,
        privateIpAddresses: Array.isArray(inst.PrivateIpAddresses) ? inst.PrivateIpAddresses : [],
        publicIpAddresses: Array.isArray(inst.PublicIpAddresses) ? inst.PublicIpAddresses : [],
        createdTime: inst.CreatedTime || null,
        expiredTime: inst.ExpiredTime || null,
      })),
    };
  },

  async diagnose_dnspod_records(args = {}) {
    const cfg = resolveTencentConfig(args, 'dnspod');
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
    const offset = Math.min(Math.max(Number(args.offset) || 0, 0), 10000);
    const domain = String(args.domain || '').trim();

    if (domain) {
      const safeDomain = validateSafeIdentifier(domain, 'domain', /^[a-z0-9.-]{3,253}$/i);
      const body = { Domain: safeDomain, Limit: limit, Offset: offset };
      if (args.subdomain) body.Subdomain = String(args.subdomain).trim();
      if (args.recordType) body.RecordType = String(args.recordType).trim().toUpperCase();
      if (args.keyword) body.Keyword = String(args.keyword).trim();

      const resp = await tc3Request(cfg, {
        service: 'dnspod',
        action: 'DescribeRecordList',
        version: '2021-03-23',
        region: '',
        body,
      });
      const list = Array.isArray(resp.RecordList) ? resp.RecordList : [];
      return {
        mode: 'records',
        domain: safeDomain,
        totalCount: resp?.RecordCountInfo?.TotalCount ?? list.length,
        count: list.length,
        items: list.map((r) => ({
          recordId: r.RecordId ?? null,
          name: r.Name || null,
          type: r.Type || null,
          value: r.Value || null,
          ttl: r.TTL ?? null,
          line: r.Line || null,
          status: r.Status || null,
          updatedOn: r.UpdatedOn || null,
        })),
      };
    }

    const body = { Limit: limit, Offset: offset };
    if (args.keyword) body.Keyword = String(args.keyword).trim();
    const resp = await tc3Request(cfg, {
      service: 'dnspod',
      action: 'DescribeDomainList',
      version: '2021-03-23',
      region: '',
      body,
    });
    const list = Array.isArray(resp.DomainList) ? resp.DomainList : [];
    return {
      mode: 'domains',
      domain: null,
      totalCount: resp?.DomainCountInfo?.AllTotal ?? list.length,
      count: list.length,
      items: list.map((d) => ({
        domainId: d.DomainId ?? null,
        name: d.Name || null,
        status: d.Status || null,
        dnsStatus: d.DNSStatus || null,
        grade: d.Grade || null,
        recordCount: d.RecordCount ?? 0,
      })),
    };
  },
};

function renderTencentPanel(ctx = {}) {
  const state = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
  const hasCreds = Boolean(
    String(process.env.TENCENTCLOUD_SECRET_ID || process.env.QCLOUD_SECRET_ID || '').trim() &&
      String(process.env.TENCENTCLOUD_SECRET_KEY || process.env.QCLOUD_SECRET_KEY || '').trim(),
  );
  const region = String(process.env.TENCENTCLOUD_REGION || process.env.QCLOUD_REGION || 'ap-guangzhou').trim();
  const probe = state.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

  let badgeText = hasCreds ? 'TC3 就绪' : '待配置';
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
      title: probe.accountId || 'Tencent Cloud Account',
      subtitle: probe.arn || 'STS 身份校验通过',
      meta: probe.type || 'CAM',
      tone: 'success',
      action: {
        type: 'insert_text',
        text: `请调用 tencent-cloud 插件排查地域 ${probe.region} 的 SCF 云函数、CVM 云服务器与 DNSPod 解析记录。`,
      },
    });
    for (const inst of (probe.instances || []).slice(0, 5)) {
      listNodes.push({
        type: 'list_item',
        title: inst.instanceName || inst.instanceId || 'CVM 实例',
        subtitle: `${inst.instanceId} · ${inst.instanceType || '-'} · ${inst.privateIpAddresses?.[0] || '-'}`,
        meta: inst.instanceState || 'CVM',
        tone: inst.instanceState === 'RUNNING' ? 'success' : 'warning',
        action: {
          type: 'insert_text',
          text: `请调用 tencent-cloud 插件结合 CLS 日志排查 CVM 实例 "${inst.instanceId}" 的运行状态与异常日志。`,
        },
      });
    }
  } else if (probe?.error) {
    listNodes.push({
      type: 'text',
      text: `探测失败：${sanitizeTencentMessage(probe.error)}`,
      size: 'sm',
      tone: 'danger',
    });
  } else {
    listNodes.push({
      type: 'empty',
      title: hasCreds ? '点击执行腾讯云账号与 CVM 自检' : '尚未配置腾讯云 SecretId / SecretKey',
      subtitle: '请设置 TENCENTCLOUD_SECRET_ID 与 TENCENTCLOUD_SECRET_KEY。',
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
            { type: 'text', text: 'TC3-HMAC-SHA256 · SCF / CLS / CVM / DNSPod', size: 'xs', tone: 'muted' },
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
              meta: hasCreds ? 'TC3 凭据就绪' : '缺少 SecretId',
              tone: hasCreds ? 'accent' : 'warning',
            },
            {
              type: 'stat',
              label: 'CVM 实例',
              value: probe?.ok ? `${probe.cvmCount ?? 0}` : '—',
              meta: probe?.updatedAt || '点击自检',
              tone: probe?.ok ? 'success' : 'neutral',
            },
          ],
        },
        {
          type: 'button',
          label: '自检腾讯云账号与 CVM 概览',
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
          title: '腾讯云诊断快捷指令',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '排查 SCF 云函数与 CLS 日志',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请使用 tencent-cloud 插件调用 list_scf_functions 列出云函数，并结合 search_cls_logs 检索最近 15 分钟的异常日志。',
              },
            },
            {
              type: 'button',
              label: '诊断 DNSPod 域名解析记录',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请使用 tencent-cloud 插件调用 diagnose_dnspod_records 检查账号域名与关键子域名的解析指向。',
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
      return renderTencentPanel(ctx);
    },
    async action(handler, _payload = {}, ctx = {}) {
      const nextState = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler === 'probe') {
        try {
          const identity = await tools.account_self_check({});
          const cvmRes = await tools.describe_cvm_instances({ limit: 10 }).catch(() => ({
            totalCount: 0,
            instances: [],
          }));
          nextState.lastProbe = {
            ok: true,
            region: identity.region,
            accountId: identity.accountId,
            arn: identity.arn,
            type: identity.type,
            cvmCount: cvmRes.totalCount ?? (cvmRes.instances || []).length,
            instances: (cvmRes.instances || []).slice(0, 5),
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderTencentPanel({ ...ctx, state: nextState });
          return {
            ...rendered,
            toast: `腾讯云自检通过（账号 ${identity.accountId || '已识别'}，CVM ${nextState.lastProbe.cvmCount} 台）`,
          };
        } catch (err) {
          const safeError = sanitizeTencentMessage(err?.message || String(err));
          nextState.lastProbe = {
            ok: false,
            error: safeError,
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderTencentPanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `腾讯云自检失败：${safeError}` };
        }
      }
      return renderTencentPanel({ ...ctx, state: nextState });
    },
  },
};
