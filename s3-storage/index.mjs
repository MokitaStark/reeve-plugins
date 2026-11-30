import crypto from 'node:crypto';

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

function assertSafeHttpBaseUrl(rawUrl, label = 'S3_ENDPOINT') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'S3_ENDPOINT') {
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

function sanitizeS3Message(raw) {
  let msg = String(raw || '');
  const secrets = [
    process.env.S3_ACCESS_KEY_ID,
    process.env.AWS_ACCESS_KEY_ID,
    process.env.S3_SECRET_ACCESS_KEY,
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
    .replace(/\bSignature=[A-Za-z0-9]+/gi, 'Signature=***');
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function encodeRfc3986(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function validateS3Bucket(rawBucket) {
  const bucket = String(rawBucket || '').trim();
  if (!bucket) return '';
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/i.test(bucket) || bucket.includes('..')) {
    throw new Error(`bucket 名称格式非法：${bucket}`);
  }
  return bucket;
}

function validateS3ObjectKey(rawKey) {
  const key = String(rawKey || '').replace(/^\/+/, '');
  if (!key) return '';
  const segments = key.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..' || /[\r\n\0]/.test(s))) {
    throw new Error('对象 key 格式非法：禁止包含空路径段、"."、".." 或控制字符');
  }
  return key;
}

function resolveS3Config(args = {}) {
  const accessKeyId = String(process.env.S3_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = String(process.env.S3_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY || '').trim();
  if (!accessKeyId || !secretAccessKey) {
    throw new Error('缺少 S3 凭据，请配置 S3_ACCESS_KEY_ID 与 S3_SECRET_ACCESS_KEY');
  }
  const region = String(args.region || process.env.S3_REGION || process.env.AWS_REGION || 'us-east-1').trim();
  if (!/^[a-z0-9-]+$/i.test(region)) {
    throw new Error('S3 region 格式无效');
  }
  const endpoint = assertSafeHttpBaseUrl(
    process.env.S3_ENDPOINT || process.env.AWS_ENDPOINT_URL || `https://s3.${region}.amazonaws.com`,
    'S3_ENDPOINT / AWS_ENDPOINT_URL',
  );
  const bucket = validateS3Bucket(args.bucket || process.env.S3_BUCKET || '');
  return { accessKeyId, secretAccessKey, region, endpoint, bucket };
}

function amzDates(now = new Date()) {
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

function signingKey(secret, dateStamp, region, service = 's3') {
  const kDate = hmac(`AWS4${secret}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, 'aws4_request');
}

/** 构造 AWS SigV4 签名请求头。 */
export function buildSigV4Headers(cfg, method, fullUrl, payload = '') {
  const u = new URL(fullUrl);
  const { amzDate, dateStamp } = amzDates();
  const payloadHash = sha256Hex(payload);
  const canonicalUri = u.pathname
    .split('/')
    .map((seg) => encodeRfc3986(decodeURIComponent(seg)))
    .join('/');
  const sortedParams = Array.from(u.searchParams.entries()).sort(([a], [b]) => a.localeCompare(b));
  const canonicalQuery = sortedParams.map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`).join('&');
  const host = u.host;
  const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = `${method}\n${canonicalUri}\n${canonicalQuery}\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
  const scope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${sha256Hex(canonicalRequest)}`;
  const signature = crypto.createHmac('sha256', signingKey(cfg.secretAccessKey, dateStamp, cfg.region)).update(stringToSign).digest('hex');

  return {
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash,
    Authorization: `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

function escapeXmlTagRegExp(tag) {
  return String(tag || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 提取简单 XML 标签列表。 */
function extractXmlTags(xml, tag) {
  const safeTag = escapeXmlTagRegExp(tag);
  const re = new RegExp(`<${safeTag}>([\\s\\S]*?)</${safeTag}>`, 'g');
  const out = [];
  let m;
  let guard = 0;
  while ((m = re.exec(xml)) !== null && guard < 1000) {
    out.push(m[1]);
    guard += 1;
  }
  return out;
}

function firstXmlTag(xml, tag) {
  const safeTag = escapeXmlTagRegExp(tag);
  const m = xml.match(new RegExp(`<${safeTag}>([\\s\\S]*?)</${safeTag}>`));
  return m ? m[1].trim() : null;
}

async function s3Request(cfg, method, pathPart, query = {}) {
  const u = buildSafeHttpUrl(cfg.endpoint, pathPart, 'S3_ENDPOINT / AWS_ENDPOINT_URL');
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
  }
  const headers = buildSigV4Headers(cfg, method, u.toString(), '');
  let res;
  try {
    res = await fetch(u.toString(), {
      method,
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new Error(`S3 网络请求失败：${sanitizeS3Message(err?.message || err)}`);
  }
  const text = method === 'HEAD' ? '' : await readBoundedText(res);
  if (!res.ok) {
    const code = firstXmlTag(text, 'Code') || res.statusText;
    const msg = firstXmlTag(text, 'Message') || text.slice(0, 200);
    throw new Error(`S3 API 错误 (${res.status} ${sanitizeS3Message(code)})：${sanitizeS3Message(msg)}`);
  }
  return { status: res.status, headers: res.headers, text };
}

export async function activate() {}
export async function deactivate() {}

export const tools = {
  async list_buckets(args = {}) {
    const cfg = resolveS3Config(args);
    const { text } = await s3Request(cfg, 'GET', '/');
    const buckets = extractXmlTags(text, 'Bucket').map((b) => ({
      name: firstXmlTag(b, 'Name'),
      creationDate: firstXmlTag(b, 'CreationDate'),
    }));
    return { count: buckets.length, buckets };
  },

  async list_objects(args = {}) {
    const cfg = resolveS3Config(args);
    if (!cfg.bucket) throw new Error('缺少 bucket 参数或 S3_BUCKET 环境变量');
    const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 1000);
    const { text } = await s3Request(cfg, 'GET', `/${encodeURIComponent(cfg.bucket)}`, {
      'list-type': '2',
      prefix: args.prefix || undefined,
      'max-keys': limit,
    });
    const objects = extractXmlTags(text, 'Contents').map((c) => ({
      key: firstXmlTag(c, 'Key'),
      size: Number(firstXmlTag(c, 'Size') || 0),
      lastModified: firstXmlTag(c, 'LastModified'),
      etag: (firstXmlTag(c, 'ETag') || '').replace(/"/g, ''),
    }));
    return {
      bucket: cfg.bucket,
      prefix: args.prefix || '',
      count: objects.length,
      objects,
    };
  },

  async head_object(args = {}) {
    const cfg = resolveS3Config(args);
    const key = validateS3ObjectKey(args.key);
    if (!cfg.bucket || !key) throw new Error('bucket 与 key 均为必填');
    const encodedKey = key.split('/').map(encodeURIComponent).join('/');
    const { headers } = await s3Request(cfg, 'HEAD', `/${encodeURIComponent(cfg.bucket)}/${encodedKey}`);
    return {
      bucket: cfg.bucket,
      key,
      contentLength: Number(headers.get('content-length') || 0),
      contentType: headers.get('content-type') || null,
      etag: (headers.get('etag') || '').replace(/"/g, ''),
      lastModified: headers.get('last-modified') || null,
    };
  },

  async presign_get_url(args = {}) {
    const cfg = resolveS3Config(args);
    const key = validateS3ObjectKey(args.key);
    if (!cfg.bucket || !key) throw new Error('bucket 与 key 均为必填');
    const expiresIn = Math.min(Math.max(Number(args.expiresIn) || 900, 60), 86400);
    const encodedKey = key.split('/').map(encodeRfc3986).join('/');
    const u = new URL(`${cfg.endpoint}/${encodeRfc3986(cfg.bucket)}/${encodedKey}`);
    const { amzDate, dateStamp } = amzDates();
    const scope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
    u.searchParams.set('X-Amz-Algorithm', 'AWS4-HMAC-SHA256');
    u.searchParams.set('X-Amz-Credential', `${cfg.accessKeyId}/${scope}`);
    u.searchParams.set('X-Amz-Date', amzDate);
    u.searchParams.set('X-Amz-Expires', String(expiresIn));
    u.searchParams.set('X-Amz-SignedHeaders', 'host');

    const sortedParams = Array.from(u.searchParams.entries()).sort(([a], [b]) => a.localeCompare(b));
    const canonicalQuery = sortedParams.map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`).join('&');
    const canonicalRequest = `GET\n${u.pathname}\n${canonicalQuery}\nhost:${u.host}\n\nhost\nUNSIGNED-PAYLOAD`;
    const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${sha256Hex(canonicalRequest)}`;
    const sig = crypto.createHmac('sha256', signingKey(cfg.secretAccessKey, dateStamp, cfg.region)).update(stringToSign).digest('hex');
    u.searchParams.set('X-Amz-Signature', sig);
    return {
      bucket: cfg.bucket,
      key,
      expiresIn,
      url: u.toString(),
    };
  },

  async delete_object(args = {}) {
    const cfg = resolveS3Config(args);
    const key = validateS3ObjectKey(args.key);
    if (!cfg.bucket || !key) throw new Error('bucket 与 key 均为必填');
    const encodedKey = key.split('/').map(encodeURIComponent).join('/');
    await s3Request(cfg, 'DELETE', `/${encodeURIComponent(cfg.bucket)}/${encodedKey}`);
    return { ok: true, bucket: cfg.bucket, key };
  },
};

function renderS3Panel(ctx = {}) {
  const state = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
  const hasCreds = Boolean(
    String(process.env.S3_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID || '').trim() &&
      String(process.env.S3_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY || '').trim(),
  );
  const defaultBucket = String(process.env.S3_BUCKET || '').trim();
  const probe = state.lastProbe || null;

  const listNodes = [];
  if (probe) {
    if (probe.ok) {
      for (const b of (probe.buckets || []).slice(0, 6)) {
        const name = typeof b === 'string' ? b : b.name || '';
        listNodes.push({
          type: 'list_item',
          title: name,
          subtitle: b.creationDate || '对象存储桶',
          meta: 'Bucket',
          action: {
            type: 'insert_text',
            text: `请调用 s3-storage 插件浏览存储桶 "${name}" 中的对象清单。`,
          },
        });
      }
      if ((probe.buckets || []).length === 0) {
        listNodes.push({ type: 'empty', title: '未查询到存储桶', subtitle: '当前账号下暂无存储桶' });
      }
    } else {
      listNodes.push({ type: 'text', text: `探测失败：${probe.error}`, size: 'sm', tone: 'danger' });
    }
  } else {
    listNodes.push({
      type: 'empty',
      title: hasCreds ? '点击获取存储桶列表' : '待配置 S3 访问凭据',
      subtitle: '兼容 AWS S3、Cloudflare R2、MinIO 与阿里云 OSS',
    });
  }

  return {
    badgeText: probe?.ok ? `${probe.count} 桶` : hasCreds ? 'SigV4 就绪' : '待配置',
    state,
    view: {
      type: 'column',
      gap: 10,
      children: [
        {
          type: 'row',
          justify: 'between',
          align: 'center',
          children: [
            {
              type: 'row',
              gap: 8,
              align: 'center',
              children: [
                { type: 'text', text: 'AWS SigV4 · S3 / R2 / MinIO / OSS', size: 'xs', tone: 'muted' },
              ],
            },
            {
              type: 'badge',
              text: hasCreds ? '凭据就绪' : '缺少环境变量',
              tone: hasCreds ? 'success' : 'warning',
            },
          ],
        },
        {
          type: 'row',
          gap: 8,
          children: [
            {
              type: 'stat',
              grow: 1,
              label: '默认 Bucket',
              value: defaultBucket || '未指定',
              meta: hasCreds ? 'AWS SigV4' : '需 S3_ACCESS_KEY_ID',
            },
            {
              type: 'stat',
              label: '存储桶数',
              value: probe?.ok ? `${probe.count}` : '—',
              meta: probe?.updatedAt || '点击查询',
            },
          ],
        },
        {
          type: 'button',
          label: '查询存储桶列表',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        ...listNodes,
        { type: 'divider' },
        {
          type: 'card',
          title: '存储操作快捷指令',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '巡检存储桶静态资产与大小',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请使用 s3-storage 插件列出存储桶及关键目录下的对象大小与 Content-Type。',
              },
            },
            {
              type: 'button',
              label: '为指定对象生成预签名链接',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请使用 s3-storage 的 presign_get_url 为目标对象生成一个临时只读预签名下载链接。',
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
      return renderS3Panel(ctx);
    },
    async action(handler, _payload = {}, ctx = {}) {
      const nextState = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler === 'probe') {
        try {
          const res = await tools.list_buckets({});
          const buckets = res.buckets || [];
          nextState.lastProbe = {
            ok: true,
            count: res.count ?? buckets.length,
            buckets,
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderS3Panel({ ...ctx, state: nextState });
          return { ...rendered, toast: `已获取 ${nextState.lastProbe.count} 个存储桶` };
        } catch (err) {
          nextState.lastProbe = {
            ok: false,
            error: err?.message || String(err),
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderS3Panel({ ...ctx, state: nextState });
          return { ...rendered, toast: `查询失败：${nextState.lastProbe.error}` };
        }
      }
      return renderS3Panel({ ...ctx, state: nextState });
    },
  },
};
