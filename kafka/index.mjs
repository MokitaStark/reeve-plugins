import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const CLI_TIMEOUT_MS = 15_000;
const CLI_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_SAMPLE_COUNT = 20;

let customExecRunner = null;

/** 仅用于单测注入 mock CLI 执行器。 */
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
    .replace(/^\[|\]$/g, '')
    .split('%')[0];
  if (!h) return true;
  if (
    h === '169.254.169.254' ||
    h === '100.100.100.200' ||
    h === 'metadata.google.internal' ||
    h === 'metadata.goog' ||
    h === '0.0.0.0' ||
    h === '::' ||
    h === '0:0:0:0:0:0:0:0'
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

export function assertSafeHttpBaseUrl(rawUrl, label = 'KAFKA_REST_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'KAFKA_REST_URL') {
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

/** 脱敏错误信息、日志与消息载荷中的常见密钥与令牌。 */
export function sanitizeKafkaText(raw) {
  let msg = String(raw ?? '');
  const secrets = [
    process.env.KAFKA_REST_TOKEN,
    process.env.KAFKA_REST_PASSWORD,
  ]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi, '$1 ***')
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^:\s/]+:)([^@\s/]+)(@)/g, '$1***$3')
    .replace(
      /("(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|authorization)"\s*:\s*")([^"]*)(")/gi,
      '$1***$3',
    )
    .replace(
      /(\b(?:password|passwd|secret|token|api[_-]?key|access[_-]?key)\s*[=:]\s*)([^\s'",;}{]+)/gi,
      '$1***',
    );
}

function assertSafeKafkaName(value, fieldName) {
  const s = String(value || '').trim();
  if (!s) throw new Error(`${fieldName} 不能为空`);
  if (s.startsWith('-') || /[\s\x00-\x1f\x7f]/.test(s)) {
    throw new Error(`${fieldName} 格式非法：禁止以 '-' 开头或包含空白/控制字符`);
  }
  if (!/^[A-Za-z0-9._:@/-]{1,249}$/.test(s) || s === '.' || s === '..') {
    throw new Error(`${fieldName} 格式非法：包含不允许的特殊字符`);
  }
  return s;
}

function assertSafeBrokers(rawBrokers) {
  const s = String(rawBrokers || '').trim();
  if (!s) return '';
  if (s.startsWith('-') || /[\s\x00-\x1f\x7f]/.test(s)) {
    throw new Error('brokers 格式非法：禁止以 "-" 开头或包含空白字符');
  }
  const parts = s.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) {
    throw new Error('brokers 格式无效');
  }
  for (const item of parts) {
    if (!/^[A-Za-z0-9._\[\]:-]+$/.test(item)) {
      throw new Error(`brokers 地址格式非法：${item}`);
    }
    const hostPart = item.startsWith('[')
      ? item.slice(1, item.indexOf(']'))
      : item.split(':')[0];
    if (isBlockedMetadataOrLinkLocalHost(hostPart)) {
      throw new Error('brokers 禁止指向云厂商元数据地址或保留地址');
    }
  }
  return parts.join(',');
}

function assertSafeOffset(rawOffset, fallback = '-5') {
  if (rawOffset === undefined || rawOffset === null || String(rawOffset).trim() === '') {
    return fallback;
  }
  const s = String(rawOffset).trim().toLowerCase();
  if (s === 'beginning' || s === 'earliest' || s === 'end' || s === 'latest' || s === 'stored') {
    return s;
  }
  if (/^-?\d+$/.test(s)) {
    return s;
  }
  throw new Error('offset 格式非法：仅支持 beginning / end / 非负整数或负偏移量（如 -5）');
}

function getKafkaConfig(overrideBrokers) {
  const restUrlRaw = String(process.env.KAFKA_REST_URL || '').trim();
  const restUrl = restUrlRaw ? assertSafeHttpBaseUrl(restUrlRaw, 'KAFKA_REST_URL') : '';
  const restToken = String(process.env.KAFKA_REST_TOKEN || '').trim();
  const restUsername = String(process.env.KAFKA_REST_USERNAME || '').trim();
  const restPassword = String(process.env.KAFKA_REST_PASSWORD || '').trim();
  const brokers = assertSafeBrokers(overrideBrokers ?? process.env.KAFKA_BROKERS ?? '');
  return {
    restUrl,
    restToken,
    restUsername,
    restPassword,
    brokers,
    restReady: Boolean(restUrl),
    cliReady: Boolean(brokers),
  };
}

function resolveMode(requestedMode, cfg) {
  const mode = String(requestedMode || 'auto').trim().toLowerCase();
  if (mode === 'rest') {
    if (!cfg.restReady) {
      throw new Error('未配置 KAFKA_REST_URL，无法使用 REST Proxy 模式');
    }
    return 'rest';
  }
  if (mode === 'cli') {
    if (!cfg.cliReady) {
      throw new Error('未配置 KAFKA_BROKERS 且未传入 brokers 参数，无法使用 CLI 模式');
    }
    return 'cli';
  }
  if (cfg.restReady) return 'rest';
  if (cfg.cliReady) return 'cli';
  throw new Error('缺少 Kafka 配置：请设置 KAFKA_REST_URL（REST Proxy）或 KAFKA_BROKERS（本地 CLI）');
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

async function readBoundedJson(res, maxBytes = MAX_HTTP_RESPONSE_BYTES) {
  const text = await readBoundedText(res, maxBytes);
  if (!text || !text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    if (res.ok) {
      throw new Error(`上游接口返回了非 JSON 响应 (HTTP ${res.status})`);
    }
    return null;
  }
}

function buildRestHeaders(cfg, extra = {}) {
  const headers = {
    Accept: 'application/json',
    'User-Agent': 'Reeve-Kafka-Plugin/1.0',
    ...extra,
  };
  if (cfg.restToken) {
    headers.Authorization = `Bearer ${cfg.restToken}`;
  } else if (cfg.restUsername || cfg.restPassword) {
    const encoded = Buffer.from(`${cfg.restUsername}:${cfg.restPassword}`, 'utf8').toString('base64');
    headers.Authorization = `Basic ${encoded}`;
  }
  return headers;
}

async function kafkaRestRequest(cfg, apiPath, { method = 'GET', headers = {}, body } = {}) {
  const safeUrl = buildSafeHttpUrl(cfg.restUrl, apiPath, 'KAFKA_REST_URL');
  const reqHeaders = buildRestHeaders(cfg, headers);
  const init = {
    method,
    headers: reqHeaders,
    redirect: 'error',
    signal: AbortSignal.timeout(CLI_TIMEOUT_MS),
  };
  if (body !== undefined) {
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
    if (!reqHeaders['Content-Type']) {
      reqHeaders['Content-Type'] = 'application/json';
    }
  }
  let res;
  try {
    res = await fetch(safeUrl.toString(), init);
  } catch (err) {
    throw new Error(`Kafka REST 请求失败：${sanitizeKafkaText(err?.message || err)}`);
  }
  const parsed = await readBoundedJson(res);
  if (!res.ok) {
    const detail = parsed?.message || parsed?.error || res.statusText || '请求失败';
    const err = new Error(`Kafka REST 错误 (${res.status})：${sanitizeKafkaText(detail)}`);
    err.status = res.status;
    throw err;
  }
  return parsed;
}

async function resolveRestClusterId(cfg) {
  const res = await kafkaRestRequest(cfg, '/v3/clusters');
  const list = Array.isArray(res?.data) ? res.data : Array.isArray(res) ? res : [];
  const first = list[0];
  return first?.cluster_id || first?.id || null;
}

function runKafkaCli(bin, args) {
  if (customExecRunner) {
    return customExecRunner(bin, args);
  }
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      { timeout: CLI_TIMEOUT_MS, maxBuffer: CLI_MAX_BUFFER_BYTES },
      (err, stdout, stderr) => {
        if (err) {
          if (err.code === 'ENOENT') {
            const notFoundErr = new Error(`未找到本机命令行工具 ${bin}，请安装后重试或改用 KAFKA_REST_URL`);
            notFoundErr.code = 'ENOENT';
            reject(notFoundErr);
            return;
          }
          reject(new Error(sanitizeKafkaText((stderr || err.message || `${bin} 执行失败`).trim())));
          return;
        }
        resolve(String(stdout || ''));
      },
    );
  });
}

async function runWithBinaryFallback(candidates, argsBuilder) {
  let lastNotFound = null;
  for (const bin of candidates) {
    try {
      const stdout = await runKafkaCli(bin, argsBuilder(bin));
      return { bin, stdout };
    } catch (err) {
      if (err?.code === 'ENOENT' || /ENOENT|not found|未找到本机命令行工具/i.test(String(err?.message || ''))) {
        lastNotFound = err;
        continue;
      }
      throw err;
    }
  }
  throw lastNotFound || new Error(`未找到可用的 Kafka CLI（已尝试：${candidates.join('、')}），请安装或改用 KAFKA_REST_URL`);
}

function isInternalTopic(name) {
  const s = String(name || '');
  return s.startsWith('__') || s.startsWith('_confluent');
}

function parseKcatMetadata(rawJson) {
  let data;
  try {
    data = JSON.parse(rawJson);
  } catch {
    throw new Error('无法解析 kcat 元数据 JSON 输出');
  }
  const brokers = Array.isArray(data?.brokers)
    ? data.brokers.map((b) => ({
        id: b.id,
        host: b.name ? String(b.name).split(':')[0] : b.host || '',
        port: b.port ?? (b.name && String(b.name).includes(':') ? Number(String(b.name).split(':')[1]) : null),
      }))
    : [];
  const topics = Array.isArray(data?.topics)
    ? data.topics.map((t) => ({
        name: t.topic || t.name || '',
        partitions: Array.isArray(t.partitions)
          ? t.partitions.map((p) => ({
              partition: p.partition,
              leader: p.leader,
              replicas: Array.isArray(p.replicas) ? p.replicas.map((r) => (typeof r === 'object' ? r.id : r)) : [],
              isr: Array.isArray(p.isrs) ? p.isrs.map((r) => (typeof r === 'object' ? r.id : r)) : [],
            }))
          : [],
      }))
    : [];
  return { brokers, topics };
}

function parseKafkaTopicsDescribe(text, topicName) {
  const partitions = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.includes('Partition:')) continue;
    const partMatch = line.match(/Partition:\s*(\d+)/);
    const leaderMatch = line.match(/Leader:\s*(-?\d+|none)/i);
    const repMatch = line.match(/Replicas:\s*([0-9,\s-]*)/);
    const isrMatch = line.match(/Isr:\s*([0-9,\s-]*)/);
    if (!partMatch) continue;
    const parseIdList = (m) =>
      m && m[1]
        ? m[1]
            .split(',')
            .map((x) => x.trim())
            .filter((x) => /^-?\d+$/.test(x))
            .map(Number)
        : [];
    partitions.push({
      partition: Number(partMatch[1]),
      leader: leaderMatch && /^-?\d+$/.test(leaderMatch[1]) ? Number(leaderMatch[1]) : -1,
      replicas: parseIdList(repMatch),
      isr: parseIdList(isrMatch),
    });
  }
  return { topic: topicName, partitions };
}

function parseConsumerGroupDescribeOutput(text, groupId) {
  const rows = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('GROUP') || line.startsWith('TOPIC') || line.startsWith('Consumer group')) {
      continue;
    }
    const cols = line.split(/\s+/);
    if (cols.length < 6) continue;
    // 支持两种列格式：
    // 1) GROUP TOPIC PARTITION CURRENT-OFFSET LOG-END-OFFSET LAG CONSUMER-ID HOST CLIENT-ID
    // 2) TOPIC PARTITION CURRENT-OFFSET LOG-END-OFFSET LAG CONSUMER-ID HOST CLIENT-ID
    let topic;
    let partition;
    let currentOffset;
    let logEndOffset;
    let lag;
    let consumerId = '';
    if (cols[0] === groupId && /^\d+$/.test(cols[2])) {
      topic = cols[1];
      partition = Number(cols[2]);
      currentOffset = cols[3] === '-' ? null : Number(cols[3]);
      logEndOffset = cols[4] === '-' ? null : Number(cols[4]);
      lag = cols[5] === '-' ? 0 : Number(cols[5]);
      consumerId = cols[6] && cols[6] !== '-' ? cols[6] : '';
    } else if (/^\d+$/.test(cols[1])) {
      topic = cols[0];
      partition = Number(cols[1]);
      currentOffset = cols[2] === '-' ? null : Number(cols[2]);
      logEndOffset = cols[3] === '-' ? null : Number(cols[3]);
      lag = cols[4] === '-' ? 0 : Number(cols[4]);
      consumerId = cols[5] && cols[5] !== '-' ? cols[5] : '';
    } else {
      continue;
    }
    rows.push({
      topic,
      partition,
      currentOffset: Number.isFinite(currentOffset) ? currentOffset : null,
      logEndOffset: Number.isFinite(logEndOffset) ? logEndOffset : null,
      lag: Number.isFinite(lag) ? lag : 0,
      consumerId,
    });
  }
  return rows;
}

function summarizePartitionsHealth(partitions) {
  let offlinePartitions = 0;
  let underReplicatedPartitions = 0;
  for (const p of partitions) {
    if (p.leader === null || p.leader === undefined || Number(p.leader) < 0) {
      offlinePartitions += 1;
    }
    const repLen = Array.isArray(p.replicas) ? p.replicas.length : 0;
    const isrLen = Array.isArray(p.isr) ? p.isr.length : 0;
    if (repLen > 0 && isrLen < repLen) {
      underReplicatedPartitions += 1;
    }
  }
  return {
    partitionCount: partitions.length,
    offlinePartitions,
    underReplicatedPartitions,
    healthy: offlinePartitions === 0 && underReplicatedPartitions === 0,
  };
}

function truncateAndSanitizePayload(raw, maxChars = 512) {
  let text;
  if (raw === null || raw === undefined) return { value: null, truncated: false };
  if (typeof raw === 'string') {
    text = raw;
  } else {
    try {
      text = JSON.stringify(raw);
    } catch {
      text = String(raw);
    }
  }
  const clean = sanitizeKafkaText(text);
  if (clean.length > maxChars) {
    return { value: `${clean.slice(0, maxChars)}...(truncated)`, truncated: true };
  }
  return { value: clean, truncated: false };
}

export async function activate() {}

export async function deactivate() {
  customExecRunner = null;
}

export const tools = {
  async cluster_overview(args = {}) {
    const cfg = getKafkaConfig(args.brokers);
    const mode = resolveMode(args.mode, cfg);

    if (mode === 'rest') {
      let clusterId = null;
      let brokers = [];
      let topicCount = null;
      try {
        clusterId = await resolveRestClusterId(cfg);
      } catch (err) {
        if (err?.status !== 404) throw err;
      }

      if (clusterId) {
        const [brokersRes, topicsRes] = await Promise.all([
          kafkaRestRequest(cfg, `/v3/clusters/${encodeURIComponent(clusterId)}/brokers`).catch(() => null),
          kafkaRestRequest(cfg, `/v3/clusters/${encodeURIComponent(clusterId)}/topics`).catch(() => null),
        ]);
        const bList = Array.isArray(brokersRes?.data) ? brokersRes.data : [];
        brokers = bList.map((b) => ({
          id: b.broker_id ?? b.id ?? null,
          host: b.host || '',
          port: b.port ?? null,
          rack: b.rack || null,
        }));
        const tList = Array.isArray(topicsRes?.data) ? topicsRes.data : null;
        if (tList) {
          topicCount = tList.filter((t) => !isInternalTopic(t.topic_name || t.name)).length;
        }
      } else {
        const [bRes, tRes] = await Promise.all([
          kafkaRestRequest(cfg, '/brokers'),
          kafkaRestRequest(cfg, '/topics').catch(() => null),
        ]);
        const ids = Array.isArray(bRes?.brokers) ? bRes.brokers : [];
        brokers = ids.map((id) => ({ id, host: '', port: null, rack: null }));
        if (Array.isArray(tRes)) {
          topicCount = tRes.filter((n) => !isInternalTopic(n)).length;
        }
      }

      return {
        mode: 'rest',
        endpoint: cfg.restUrl,
        clusterId,
        brokerCount: brokers.length,
        brokers,
        topicCount,
      };
    }

    const { bin, stdout } = await runWithBinaryFallback(['kcat', 'kafkacat'], () => [
      '-b',
      cfg.brokers,
      '-L',
      '-J',
    ]);
    const meta = parseKcatMetadata(stdout);
    const userTopics = meta.topics.filter((t) => !isInternalTopic(t.name));
    return {
      mode: 'cli',
      cli: bin,
      brokersAddress: cfg.brokers,
      brokerCount: meta.brokers.length,
      brokers: meta.brokers,
      topicCount: userTopics.length,
    };
  },

  async list_topics(args = {}) {
    const cfg = getKafkaConfig(args.brokers);
    const mode = resolveMode(args.mode, cfg);
    const includeInternal = Boolean(args.includeInternal);
    const filter = String(args.filter || '').trim().toLowerCase();
    const limit = Math.max(1, Math.min(Number(args.limit) || 100, 500));

    let items = [];
    if (mode === 'rest') {
      let clusterId = null;
      try {
        clusterId = await resolveRestClusterId(cfg);
      } catch (err) {
        if (err?.status !== 404) throw err;
      }
      if (clusterId) {
        const res = await kafkaRestRequest(cfg, `/v3/clusters/${encodeURIComponent(clusterId)}/topics`);
        const rawList = Array.isArray(res?.data) ? res.data : [];
        items = rawList.map((t) => ({
          name: t.topic_name || t.name || '',
          partitionsCount: t.partitions_count ?? null,
          replicationFactor: t.replication_factor ?? null,
          isInternal: Boolean(t.is_internal ?? isInternalTopic(t.topic_name || t.name)),
        }));
      } else {
        const list = await kafkaRestRequest(cfg, '/topics');
        const names = Array.isArray(list) ? list : [];
        items = names.map((name) => ({
          name: String(name),
          partitionsCount: null,
          replicationFactor: null,
          isInternal: isInternalTopic(name),
        }));
      }
    } else {
      try {
        const { stdout } = await runWithBinaryFallback(['kcat', 'kafkacat'], () => [
          '-b',
          cfg.brokers,
          '-L',
          '-J',
        ]);
        const meta = parseKcatMetadata(stdout);
        items = meta.topics.map((t) => ({
          name: t.name,
          partitionsCount: t.partitions.length,
          replicationFactor: t.partitions[0]?.replicas?.length ?? null,
          isInternal: isInternalTopic(t.name),
        }));
      } catch (err) {
        if (err?.code !== 'ENOENT' && !/未找到本机命令行工具/.test(String(err?.message || ''))) {
          throw err;
        }
        const { stdout } = await runWithBinaryFallback(['kafka-topics', 'kafka-topics.sh'], () => [
          '--bootstrap-server',
          cfg.brokers,
          '--list',
        ]);
        items = stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .map((name) => ({
            name,
            partitionsCount: null,
            replicationFactor: null,
            isInternal: isInternalTopic(name),
          }));
      }
    }

    let filtered = items.filter((t) => (includeInternal ? true : !t.isInternal));
    if (filter) {
      filtered = filtered.filter((t) => t.name.toLowerCase().includes(filter));
    }
    filtered.sort((a, b) => a.name.localeCompare(b.name));
    return {
      mode,
      total: filtered.length,
      topics: filtered.slice(0, limit),
    };
  },

  async describe_topic(args = {}) {
    const topic = assertSafeKafkaName(args.topic, 'topic');
    const cfg = getKafkaConfig(args.brokers);
    const mode = resolveMode(args.mode, cfg);

    let partitions = [];
    if (mode === 'rest') {
      let clusterId = null;
      try {
        clusterId = await resolveRestClusterId(cfg);
      } catch (err) {
        if (err?.status !== 404) throw err;
      }
      if (clusterId) {
        const res = await kafkaRestRequest(
          cfg,
          `/v3/clusters/${encodeURIComponent(clusterId)}/topics/${encodeURIComponent(topic)}/partitions`,
        );
        const list = Array.isArray(res?.data) ? res.data : [];
        partitions = list.map((p) => ({
          partition: p.partition_id ?? p.partition ?? 0,
          leader: p.leader?.broker_id ?? p.leader ?? -1,
          replicas: Array.isArray(p.replicas)
            ? p.replicas.map((r) => (typeof r === 'object' ? r.broker_id ?? r.broker : r))
            : [],
          isr: Array.isArray(p.isr)
            ? p.isr.map((r) => (typeof r === 'object' ? r.broker_id ?? r.broker : r))
            : [],
        }));
      } else {
        const res = await kafkaRestRequest(cfg, `/topics/${encodeURIComponent(topic)}`);
        const list = Array.isArray(res?.partitions) ? res.partitions : [];
        partitions = list.map((p) => ({
          partition: p.partition ?? 0,
          leader: p.leader ?? -1,
          replicas: Array.isArray(p.replicas) ? p.replicas.map((r) => r.broker ?? r) : [],
          isr: Array.isArray(p.replicas)
            ? p.replicas.filter((r) => r.in_sync).map((r) => r.broker)
            : [],
        }));
      }
    } else {
      try {
        const { stdout } = await runWithBinaryFallback(['kcat', 'kafkacat'], () => [
          '-b',
          cfg.brokers,
          '-L',
          '-t',
          topic,
          '-J',
        ]);
        const meta = parseKcatMetadata(stdout);
        const found = meta.topics.find((t) => t.name === topic);
        partitions = found ? found.partitions : [];
      } catch (err) {
        if (err?.code !== 'ENOENT' && !/未找到本机命令行工具/.test(String(err?.message || ''))) {
          throw err;
        }
        const { stdout } = await runWithBinaryFallback(['kafka-topics', 'kafka-topics.sh'], () => [
          '--bootstrap-server',
          cfg.brokers,
          '--describe',
          '--topic',
          topic,
        ]);
        partitions = parseKafkaTopicsDescribe(stdout, topic).partitions;
      }
    }

    const health = summarizePartitionsHealth(partitions);
    return {
      mode,
      topic,
      ...health,
      partitions,
    };
  },

  async list_consumer_groups(args = {}) {
    const cfg = getKafkaConfig(args.brokers);
    const mode = resolveMode(args.mode, cfg);
    const filter = String(args.filter || '').trim().toLowerCase();
    const limit = Math.max(1, Math.min(Number(args.limit) || 100, 500));

    let groups = [];
    if (mode === 'rest') {
      const clusterId = await resolveRestClusterId(cfg);
      if (!clusterId) {
        throw new Error('当前 Kafka REST Proxy 未提供 /v3/clusters 消费组管理接口，请改用 CLI 模式');
      }
      const res = await kafkaRestRequest(cfg, `/v3/clusters/${encodeURIComponent(clusterId)}/consumer-groups`);
      const list = Array.isArray(res?.data) ? res.data : [];
      groups = list.map((g) => ({
        groupId: g.consumer_group_id || g.group_id || '',
        state: g.state || 'UNKNOWN',
        isSimple: Boolean(g.is_simple),
        coordinator: g.coordinator?.broker_id ?? null,
      }));
    } else {
      const { stdout } = await runWithBinaryFallback(
        ['kafka-consumer-groups', 'kafka-consumer-groups.sh'],
        () => ['--bootstrap-server', cfg.brokers, '--list'],
      );
      groups = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((groupId) => ({
          groupId,
          state: 'UNKNOWN',
          isSimple: false,
          coordinator: null,
        }));
    }

    let filtered = groups;
    if (filter) {
      filtered = filtered.filter((g) => g.groupId.toLowerCase().includes(filter));
    }
    filtered.sort((a, b) => a.groupId.localeCompare(b.groupId));
    return {
      mode,
      total: filtered.length,
      groups: filtered.slice(0, limit),
    };
  },

  async inspect_consumer_lag(args = {}) {
    const groupId = assertSafeKafkaName(args.groupId, 'groupId');
    const topicFilter = args.topic ? assertSafeKafkaName(args.topic, 'topic') : '';
    const cfg = getKafkaConfig(args.brokers);
    const mode = resolveMode(args.mode, cfg);

    let partitions = [];
    if (mode === 'rest') {
      const clusterId = await resolveRestClusterId(cfg);
      if (!clusterId) {
        throw new Error('当前 Kafka REST Proxy 未提供 /v3/clusters 消费滞后接口，请改用 CLI 模式');
      }
      const res = await kafkaRestRequest(
        cfg,
        `/v3/clusters/${encodeURIComponent(clusterId)}/consumer-groups/${encodeURIComponent(groupId)}/lags`,
      );
      const list = Array.isArray(res?.data) ? res.data : [];
      partitions = list.map((item) => ({
        topic: item.topic_name || item.topic || '',
        partition: item.partition_id ?? item.partition ?? 0,
        currentOffset: item.current_offset ?? null,
        logEndOffset: item.log_end_offset ?? null,
        lag: Number(item.lag ?? 0),
        consumerId: item.consumer_id || '',
      }));
    } else {
      const { stdout } = await runWithBinaryFallback(
        ['kafka-consumer-groups', 'kafka-consumer-groups.sh'],
        () => ['--bootstrap-server', cfg.brokers, '--describe', '--group', groupId],
      );
      partitions = parseConsumerGroupDescribeOutput(stdout, groupId);
    }

    if (topicFilter) {
      partitions = partitions.filter((p) => p.topic === topicFilter);
    }

    const totalLag = partitions.reduce((sum, p) => sum + (Number.isFinite(p.lag) ? Math.max(0, p.lag) : 0), 0);
    const sortedByLag = [...partitions].sort((a, b) => (b.lag || 0) - (a.lag || 0));
    const maxLagPartition = sortedByLag[0] || null;

    return {
      mode,
      groupId,
      partitionCount: partitions.length,
      totalLag,
      maxLagPartition,
      hasLagWarning: totalLag > 0,
      partitions: sortedByLag,
    };
  },

  async sample_messages(args = {}) {
    const topic = assertSafeKafkaName(args.topic, 'topic');
    const count = Math.max(1, Math.min(Number(args.count) || 5, MAX_SAMPLE_COUNT));
    const maxPayloadChars = Math.max(64, Math.min(Number(args.maxPayloadChars) || 512, 4000));
    const cfg = getKafkaConfig(args.brokers);
    const mode = resolveMode(args.mode, cfg);

    if (mode === 'cli') {
      const offset = assertSafeOffset(args.offset, `-${count}`);
      const kcatArgs = ['-b', cfg.brokers, '-C', '-t', topic, '-o', offset, '-c', String(count), '-e', '-q', '-J'];
      if (args.partition !== undefined && args.partition !== null) {
        const part = Math.trunc(Number(args.partition));
        if (!Number.isInteger(part) || part < 0) {
          throw new Error('partition 必须是非负整数');
        }
        kcatArgs.push('-p', String(part));
      }
      const { stdout } = await runWithBinaryFallback(['kcat', 'kafkacat'], () => kcatArgs);
      const messages = [];
      for (const rawLine of stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        try {
          const rec = JSON.parse(line);
          const { value, truncated } = truncateAndSanitizePayload(rec.payload, maxPayloadChars);
          messages.push({
            topic: rec.topic || topic,
            partition: rec.partition ?? null,
            offset: rec.offset ?? null,
            timestamp: rec.ts ?? null,
            key: rec.key !== undefined && rec.key !== null ? sanitizeKafkaText(String(rec.key)).slice(0, 200) : null,
            value,
            truncated,
          });
        } catch {
          const { value, truncated } = truncateAndSanitizePayload(line, maxPayloadChars);
          messages.push({
            topic,
            partition: args.partition ?? null,
            offset: null,
            timestamp: null,
            key: null,
            value,
            truncated,
          });
        }
        if (messages.length >= count) break;
      }
      return {
        mode: 'cli',
        topic,
        sampledCount: messages.length,
        redacted: true,
        messages,
      };
    }

    // REST Proxy v2 受控只读采样：创建临时不自动提交的只读消费者并在 finally 中强制删除实例
    const groupName = `reeve-readonly-sample-${randomUUID().slice(0, 8)}`;
    const instanceName = `inst-${randomUUID().slice(0, 8)}`;
    const autoOffsetReset = args.offset === 'latest' || args.offset === 'end' ? 'latest' : 'earliest';
    const created = await kafkaRestRequest(cfg, `/consumers/${encodeURIComponent(groupName)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/vnd.kafka.v2+json',
        Accept: 'application/vnd.kafka.v2+json',
      },
      body: {
        name: instanceName,
        format: 'json',
        'auto.offset.reset': autoOffsetReset,
        'auto.commit.enable': 'false',
      },
    });
    const instId = created?.instance_id || instanceName;
    const baseInstancePath = `/consumers/${encodeURIComponent(groupName)}/instances/${encodeURIComponent(instId)}`;

    try {
      await kafkaRestRequest(cfg, `${baseInstancePath}/subscription`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/vnd.kafka.v2+json',
          Accept: 'application/vnd.kafka.v2+json',
        },
        body: { topics: [topic] },
      });
      const records = await kafkaRestRequest(
        cfg,
        `${baseInstancePath}/records?timeout=2000&max_bytes=262144`,
        {
          method: 'GET',
          headers: { Accept: 'application/vnd.kafka.json.v2+json' },
        },
      );
      const list = Array.isArray(records) ? records.slice(0, count) : [];
      const messages = list.map((rec) => {
        const { value, truncated } = truncateAndSanitizePayload(rec.value, maxPayloadChars);
        return {
          topic: rec.topic || topic,
          partition: rec.partition ?? null,
          offset: rec.offset ?? null,
          timestamp: null,
          key: rec.key !== undefined && rec.key !== null ? sanitizeKafkaText(String(rec.key)).slice(0, 200) : null,
          value,
          truncated,
        };
      });
      return {
        mode: 'rest',
        topic,
        sampledCount: messages.length,
        redacted: true,
        messages,
      };
    } finally {
      await kafkaRestRequest(cfg, baseInstancePath, {
        method: 'DELETE',
        headers: { Accept: 'application/vnd.kafka.v2+json' },
      }).catch(() => {});
    }
  },
};

function buildKafkaPanel(state = {}) {
  let cfg;
  let configError = '';
  try {
    cfg = getKafkaConfig();
  } catch (err) {
    cfg = { restUrl: '', brokers: '', restReady: false, cliReady: false };
    configError = err?.message || String(err);
  }
  const lastProbe = state?.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;
  const anyReady = cfg.restReady || cfg.cliReady;

  let badgeText = cfg.restReady ? 'REST 就绪' : cfg.cliReady ? 'CLI 就绪' : '待配置';
  let badgeTone = anyReady ? 'accent' : 'warning';
  if (configError) {
    badgeText = '配置异常';
    badgeTone = 'danger';
  } else if (lastProbe?.ok === true) {
    badgeText = `${lastProbe.brokerCount ?? 0} Broker`;
    badgeTone = 'success';
  } else if (lastProbe?.ok === false) {
    badgeText = '诊断异常';
    badgeTone = 'danger';
  }

  const children = [];
  if (configError) {
    children.push({
      type: 'text',
      text: `配置校验失败：${configError}`,
      size: 'sm',
      tone: 'danger',
    });
  } else if (!lastProbe) {
    children.push({
      type: 'empty',
      title: anyReady ? '尚未探测 Kafka 集群' : '未配置 Kafka 连接参数',
      subtitle: anyReady
        ? '点击上方「立即诊断集群」获取在线 Brokers 与主题列表。'
        : '请设置 KAFKA_REST_URL（REST Proxy）或 KAFKA_BROKERS（本地 CLI）。',
    });
  } else if (!lastProbe.ok) {
    children.push({
      type: 'text',
      text: `探测失败：${lastProbe.error || '无法连接 Kafka'}`,
      size: 'sm',
      tone: 'danger',
    });
  } else if (Array.isArray(lastProbe.topics) && lastProbe.topics.length > 0) {
    for (const topic of lastProbe.topics.slice(0, 8)) {
      children.push({
        type: 'list_item',
        title: topic.name,
        subtitle: topic.partitionsCount !== null ? `分区数：${topic.partitionsCount}` : 'Kafka Topic',
        meta: 'Topic',
        tone: 'accent',
        action: {
          type: 'insert_text',
          text: `请调用 plugin_kafka__describe_topic 检查 Topic ${topic.name} 的分区副本与 ISR 健康状态。`,
        },
      });
    }
  } else {
    children.push({
      type: 'empty',
      title: '集群已连通，暂无业务主题',
      subtitle: `当前在线 Broker ${lastProbe.brokerCount ?? 0} 个`,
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
          justify: 'between',
          children: [
            { type: 'text', text: 'Kafka 集群 · Topics 与 Lag 诊断', size: 'xs', tone: 'muted' },
            { type: 'badge', text: badgeText, tone: badgeTone },
          ],
        },
        {
          type: 'row',
          gap: 8,
          wrap: true,
          children: [
            {
              type: 'stat',
              label: '连接模式',
              value: cfg.restReady ? 'REST Proxy' : cfg.cliReady ? '本地 CLI' : '未配置',
              meta: cfg.restReady ? cfg.restUrl : cfg.brokers || '需配置环境变量',
              tone: anyReady ? 'accent' : 'muted',
              grow: 1,
            },
            {
              type: 'stat',
              label: '集群规模',
              value: lastProbe?.ok ? `${lastProbe.brokerCount ?? 0} Brokers` : '待探测',
              meta: lastProbe?.ok ? `业务主题 ${lastProbe.topicCount ?? 0} 个` : '首屏零阻塞',
              tone: lastProbe?.ok ? 'success' : 'neutral',
              grow: 1,
            },
          ],
        },
        {
          type: 'row',
          gap: 8,
          align: 'center',
          children: [
            {
              type: 'button',
              label: '立即诊断集群',
              variant: 'primary',
              action: { type: 'dispatch', handler: 'probe' },
            },
            {
              type: 'button',
              label: '排查消费组 Lag',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 plugin_kafka__list_consumer_groups 并诊断高滞后消费组的分区 Lag。',
              },
            },
          ],
        },
        {
          type: 'card',
          title: lastProbe ? '最近一次集群探测' : '配置与连接指引',
          subtitle: lastProbe?.mode ? `模式：${lastProbe.mode}` : '只读无侵入诊断',
          gap: 6,
          children,
        },
      ],
    },
  };
}

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      return buildKafkaPanel(state);
    },

    async action(handler, _payload = {}, ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        return buildKafkaPanel(state);
      }
      try {
        const overview = await tools.cluster_overview({});
        const topicRes = await tools.list_topics({ limit: 8 }).catch(() => ({ topics: [], total: overview.topicCount ?? 0 }));
        state.lastProbe = {
          ok: true,
          mode: overview.mode,
          brokerCount: overview.brokerCount,
          topicCount: topicRes.total ?? overview.topicCount ?? 0,
          topics: topicRes.topics || [],
          updatedAt: new Date().toISOString(),
        };
        const rendered = buildKafkaPanel(state);
        return {
          ...rendered,
          toast: `Kafka 集群已连通（${overview.brokerCount} Brokers，${state.lastProbe.topicCount} Topics）`,
        };
      } catch (err) {
        const errMsg = sanitizeKafkaText(err?.message || String(err));
        state.lastProbe = {
          ok: false,
          error: errMsg,
          updatedAt: new Date().toISOString(),
        };
        const rendered = buildKafkaPanel(state);
        return {
          ...rendered,
          toast: `Kafka 诊断失败：${errMsg.slice(0, 60)}`,
        };
      }
    },
  },
};
