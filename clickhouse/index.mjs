const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const HTTP_TIMEOUT_MS = 15_000;
const MAX_SQL_LENGTH = 16_384;

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const SENSITIVE_COL_RE =
  /(password|passwd|secret|token|api[_-]?key|private[_-]?key|access[_-]?key|credential|hash|salt|cookie)/i;

const ALLOWED_START_RE = /^(select|with|explain|show|describe|desc|exists)\b/i;
const FORBIDDEN_KEYWORD_RE =
  /\b(insert|alter|create|drop|truncate|rename|attach|detach|optimize|kill|system|grant|revoke|set|settings|use|exchange|move|backup|restore|update|delete|check|undrop|format)\b/i;
const FORBIDDEN_OUTFILE_RE = /\binto\s+outfile\b/i;
const FORBIDDEN_TABLE_FUNC_RE =
  /\b(url|file|s3|s3cluster|gcs|hdfs|hdfscluster|remote|remotesecure|mysql|postgresql|jdbc|odbc|sqlite|mongodb|redis|input|executable)\s*\(/i;

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost');
}

/** 纵深拦截云元数据、链路本地、保留 IPv4/IPv6 与映射地址。 */
export function isBlockedMetadataOrLinkLocalHost(hostname) {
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

export function assertSafeHttpBaseUrl(rawUrl, label = 'CLICKHOUSE_URL') {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error(`${label} 格式无效`);
  }
  if (u.username || u.password) {
    throw new Error(`${label} 禁止包含 URL 凭据，请改用 CLICKHOUSE_USER 与 CLICKHOUSE_PASSWORD`);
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'CLICKHOUSE_URL') {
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

function sanitizeMessage(raw) {
  let msg = String(raw || '');
  const secrets = [process.env.CLICKHOUSE_PASSWORD]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/\b(Bearer|Basic)\s+\S+/gi, '$1 ***')
    .replace(/((?:password|passwd|token|secret|api[_-]?key|key)\s*[=:]\s*)[^\s'",;)]+/gi, '$1***')
    .replace(/(IDENTIFIED\s+(?:WITH\s+\S+\s+)?BY\s+)'[^']*'/gi, "$1'***'");
}

function assertSafeIdentifier(raw, fieldName) {
  const name = String(raw || '').trim();
  if (!IDENT_RE.test(name)) {
    throw new Error(`${fieldName} 格式非法：仅允许字母、数字与下划线且需以字母或下划线开头`);
  }
  return name;
}

function stripSqlCommentsAndStrings(rawSql) {
  let out = '';
  let i = 0;
  while (i < rawSql.length) {
    const ch = rawSql[i];
    const next = rawSql[i + 1];
    if (ch === '-' && next === '-') {
      while (i < rawSql.length && rawSql[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }
    if (ch === '#') {
      while (i < rawSql.length && rawSql[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      throw new Error('只读模式禁止使用 /* ... */ 块注释');
    }
    if (ch === "'") {
      i += 1;
      let closed = false;
      while (i < rawSql.length) {
        if (rawSql[i] === "'") {
          if (rawSql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        if (rawSql[i] === '\\' && rawSql[i + 1] === "'") {
          throw new Error("只读模式禁止在字符串中使用非标准转义 \\'");
        }
        i += 1;
      }
      if (!closed) {
        throw new Error('SQL 字符串引号未闭合');
      }
      out += ' _STR_ ';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** 严格白名单校验 ClickHouse 只读 SQL，拦截 DDL/DML、SETTINGS、INTO OUTFILE 与外部表函数。 */
export function assertReadonlyClickHouseSql(query) {
  const raw = String(query || '').trim();
  if (!raw) throw new Error('SQL 语句不能为空');
  if (raw.length > MAX_SQL_LENGTH) {
    throw new Error(`SQL 语句超过长度上限（最大 ${MAX_SQL_LENGTH} 字符）`);
  }
  const cleaned = stripSqlCommentsAndStrings(raw).trim().replace(/;+\s*$/, '').trim();
  if (!cleaned) throw new Error('SQL 语句不能为空');
  if (cleaned.includes(';')) {
    throw new Error('只读模式禁止一次执行多条 SQL 语句');
  }
  if (!ALLOWED_START_RE.test(cleaned)) {
    throw new Error('只读模式仅允许 SELECT / WITH / EXPLAIN / SHOW / DESCRIBE / EXISTS 查询');
  }
  if (FORBIDDEN_OUTFILE_RE.test(cleaned)) {
    throw new Error('只读模式禁止使用 INTO OUTFILE 导出文件');
  }
  if (FORBIDDEN_KEYWORD_RE.test(cleaned)) {
    throw new Error('只读查询中检测到受限 DDL/DML/SETTINGS/FORMAT 关键字（无需手写 FORMAT，插件默认返回 JSON）');
  }
  if (FORBIDDEN_TABLE_FUNC_RE.test(cleaned)) {
    throw new Error('只读模式禁止调用外部网络或文件表函数（如 url/file/s3/remote 等）');
  }
  return raw.replace(/;+\s*$/, '').trim();
}

function sanitizeRows(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
    const out = {};
    for (const [k, v] of Object.entries(row)) {
      out[k] = SENSITIVE_COL_RE.test(k) && v !== null && v !== undefined ? '***' : v;
    }
    return out;
  });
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

function getConfig() {
  const baseUrlRaw = String(process.env.CLICKHOUSE_URL || process.env.CLICKHOUSE_HOST || '').trim();
  const user = String(process.env.CLICKHOUSE_USER || 'default').trim() || 'default';
  const password = String(process.env.CLICKHOUSE_PASSWORD || '').trim();
  const database = String(process.env.CLICKHOUSE_DATABASE || 'default').trim() || 'default';
  return { baseUrlRaw, user, password, database, hasPassword: Boolean(password) };
}

function buildAuthHeaders(cfg, databaseOverride) {
  const headers = {
    Accept: 'application/json',
    'User-Agent': 'Reeve-ClickHouse-Plugin/1.0',
    'X-ClickHouse-User': cfg.user,
    'X-ClickHouse-Database': databaseOverride || cfg.database,
  };
  if (cfg.password) {
    headers['X-ClickHouse-Key'] = cfg.password;
  }
  return headers;
}

async function clickhousePing() {
  const cfg = getConfig();
  if (!cfg.baseUrlRaw) {
    throw new Error('缺少环境变量 CLICKHOUSE_URL（或 CLICKHOUSE_HOST）');
  }
  const url = buildSafeHttpUrl(cfg.baseUrlRaw, '/ping', 'CLICKHOUSE_URL');
  let res;
  try {
    res = await fetch(url.toString(), {
      method: 'GET',
      headers: { 'User-Agent': 'Reeve-ClickHouse-Plugin/1.0' },
      redirect: 'error',
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`ClickHouse /ping 请求失败：${sanitizeMessage(err?.message || err)}`);
  }
  const text = (await readBoundedText(res, 4096)).trim();
  if (!res.ok) {
    throw new Error(`ClickHouse /ping 错误 (${res.status})：${sanitizeMessage(text || res.statusText)}`);
  }
  return { ok: /^ok\.?$/i.test(text) || res.status === 200, message: text || 'Ok.' };
}

async function clickhouseQueryJson(sql, { database, maxRows = 100 } = {}) {
  const cfg = getConfig();
  if (!cfg.baseUrlRaw) {
    throw new Error('缺少环境变量 CLICKHOUSE_URL（或 CLICKHOUSE_HOST）');
  }
  const targetDb = database ? assertSafeIdentifier(database, 'database') : assertSafeIdentifier(cfg.database, 'CLICKHOUSE_DATABASE');
  const limit = Math.min(Math.max(Number(maxRows) || 100, 1), 500);
  const qs = new URLSearchParams({
    readonly: '1',
    default_format: 'JSON',
    max_result_rows: String(limit),
    result_overflow_mode: 'break',
  });
  const url = buildSafeHttpUrl(cfg.baseUrlRaw, `/?${qs.toString()}`, 'CLICKHOUSE_URL');

  let res;
  try {
    res = await fetch(url.toString(), {
      method: 'POST',
      headers: {
        ...buildAuthHeaders(cfg, targetDb),
        'Content-Type': 'text/plain; charset=utf-8',
      },
      body: sql,
      redirect: 'error',
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`ClickHouse 网络请求失败：${sanitizeMessage(err?.message || err)}`);
  }

  if (res.status === 204) return { meta: [], data: [], rows: 0, statistics: null };
  const text = await readBoundedText(res);
  if (!res.ok) {
    throw new Error(`ClickHouse HTTP 错误 (${res.status})：${sanitizeMessage(text || res.statusText)}`);
  }
  if (!text || !text.trim()) {
    return { meta: [], data: [], rows: 0, statistics: null };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`ClickHouse 返回了非 JSON 响应 (HTTP ${res.status})`);
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.data)) {
    throw new Error(`ClickHouse 返回了非标准 JSON 数据结构 (HTTP ${res.status})`);
  }
  return parsed;
}

export async function activate() {}
export async function deactivate() {}

export const tools = {
  async server_status() {
    const ping = await clickhousePing();
    const infoRes = await clickhouseQueryJson(
      'SELECT version() AS version, uptime() AS uptime_seconds, currentDatabase() AS current_database, hostName() AS host_name',
      { maxRows: 1 },
    );
    const row = infoRes.data[0] || {};
    let activeQueries = null;
    try {
      const procRes = await clickhouseQueryJson('SELECT count() AS active_queries FROM system.processes', { maxRows: 1 });
      activeQueries = Number(procRes.data[0]?.active_queries ?? 0);
    } catch {
      // 无 system.processes 权限时忽略
    }
    return {
      ok: ping.ok,
      ping: ping.message,
      version: row.version || null,
      uptimeSeconds: Number(row.uptime_seconds) || 0,
      currentDatabase: row.current_database || null,
      hostName: row.host_name || null,
      activeQueries,
    };
  },

  async list_databases_and_tables(args = {}) {
    const dbFilter = args.database ? assertSafeIdentifier(args.database, 'database') : '';
    const includeSystem = Boolean(args.includeSystem);
    const limit = Math.min(Math.max(Number(args.limit) || 80, 1), 200);

    const dbSql = includeSystem
      ? 'SELECT name, engine FROM system.databases ORDER BY name LIMIT 200'
      : "SELECT name, engine FROM system.databases WHERE name NOT IN ('system', 'INFORMATION_SCHEMA', 'information_schema') ORDER BY name LIMIT 200";

    const whereParts = [];
    if (dbFilter) {
      whereParts.push(`database = '${dbFilter}'`);
    } else if (!includeSystem) {
      whereParts.push("database NOT IN ('system', 'INFORMATION_SCHEMA', 'information_schema')");
    }
    const whereClause = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';
    const tableSql = `SELECT database, name, engine, total_rows, total_bytes, partition_key, sorting_key FROM system.tables ${whereClause} ORDER BY database, name LIMIT ${limit}`;

    const [dbRes, tableRes] = await Promise.all([
      clickhouseQueryJson(dbSql, { maxRows: 200 }),
      clickhouseQueryJson(tableSql, { maxRows: limit }),
    ]);
    return {
      databases: dbRes.data.map((d) => ({ name: d.name, engine: d.engine || null })),
      tableCount: tableRes.data.length,
      tables: tableRes.data.map((t) => ({
        database: t.database,
        name: t.name,
        engine: t.engine || null,
        totalRows: t.total_rows !== null && t.total_rows !== undefined ? Number(t.total_rows) : null,
        totalBytes: t.total_bytes !== null && t.total_bytes !== undefined ? Number(t.total_bytes) : null,
        partitionKey: t.partition_key || '',
        sortingKey: t.sorting_key || '',
      })),
    };
  },

  async inspect_table_partitions(args = {}) {
    const cfg = getConfig();
    const database = assertSafeIdentifier(args.database || cfg.database, 'database');
    const table = assertSafeIdentifier(args.table, 'table');
    const partitionLimit = Math.min(Math.max(Number(args.partitionLimit) || 50, 1), 200);

    const colSql = `SELECT name, type, default_kind, default_expression, comment FROM system.columns WHERE database = '${database}' AND table = '${table}' ORDER BY position LIMIT 300`;
    const partSql = `SELECT partition, count() AS active_parts, sum(rows) AS total_rows, sum(bytes_on_disk) AS bytes_on_disk, sum(data_uncompressed_bytes) AS uncompressed_bytes, max(modification_time) AS last_modified FROM system.parts WHERE active = 1 AND database = '${database}' AND table = '${table}' GROUP BY partition ORDER BY partition DESC LIMIT ${partitionLimit}`;

    const [colRes, partRes] = await Promise.all([
      clickhouseQueryJson(colSql, { maxRows: 300 }),
      clickhouseQueryJson(partSql, { maxRows: partitionLimit }),
    ]);

    return {
      database,
      table,
      columnCount: colRes.data.length,
      columns: colRes.data.map((c) => ({
        name: c.name,
        type: c.type,
        defaultKind: c.default_kind || '',
        comment: c.comment || '',
      })),
      partitionCount: partRes.data.length,
      partitions: partRes.data.map((p) => {
        const disk = Number(p.bytes_on_disk) || 0;
        const raw = Number(p.uncompressed_bytes) || 0;
        return {
          partition: p.partition,
          activeParts: Number(p.active_parts) || 0,
          totalRows: Number(p.total_rows) || 0,
          bytesOnDisk: disk,
          uncompressedBytes: raw,
          compressionRatio: disk > 0 && raw > 0 ? Number((raw / disk).toFixed(2)) : null,
          lastModified: p.last_modified || null,
        };
      }),
    };
  },

  async query_readonly(args = {}) {
    const safeSql = assertReadonlyClickHouseSql(args.query);
    const maxRows = Math.min(Math.max(Number(args.maxRows) || 100, 1), 500);
    const res = await clickhouseQueryJson(safeSql, { database: args.database, maxRows });
    const rows = sanitizeRows(res.data.slice(0, maxRows));
    return {
      readOnly: true,
      meta: Array.isArray(res.meta) ? res.meta : [],
      rowCount: rows.length,
      rows,
      statistics: res.statistics || null,
    };
  },

  async diagnose_slow_queries(args = {}) {
    const minDurationMs = Math.max(Number(args.minDurationMs ?? 500) || 0, 0);
    const hours = Math.min(Math.max(Number(args.hours) || 24, 1), 168);
    const onlyExceptions = Boolean(args.onlyExceptions);
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);

    const typeFilter = onlyExceptions
      ? "type IN ('ExceptionBeforeStart', 'ExceptionWhileProcessing')"
      : "type IN ('QueryFinish', 'ExceptionWhileProcessing')";
    const durationFilter = onlyExceptions ? '' : `AND query_duration_ms >= ${Math.floor(minDurationMs)}`;
    const sql = `SELECT event_time, type, user, query_id, query_duration_ms, read_rows, read_bytes, memory_usage, exception_code, substring(exception, 1, 300) AS exception_summary, substring(query, 1, 400) AS query_snippet FROM system.query_log WHERE event_time >= now() - INTERVAL ${Math.floor(hours)} HOUR AND ${typeFilter} ${durationFilter} ORDER BY query_duration_ms DESC LIMIT ${limit}`;

    const res = await clickhouseQueryJson(sql, { maxRows: limit });
    return {
      hours,
      minDurationMs,
      onlyExceptions,
      count: res.data.length,
      queries: res.data.map((q) => ({
        eventTime: q.event_time || null,
        type: q.type || null,
        user: q.user || null,
        queryId: q.query_id || null,
        durationMs: Number(q.query_duration_ms) || 0,
        readRows: Number(q.read_rows) || 0,
        readBytes: Number(q.read_bytes) || 0,
        memoryUsageBytes: Number(q.memory_usage) || 0,
        exceptionCode: Number(q.exception_code) || 0,
        exceptionSummary: q.exception_summary ? sanitizeMessage(q.exception_summary) : null,
        querySnippet: sanitizeMessage(q.query_snippet || ''),
      })),
    };
  },

  async inspect_merges(args = {}) {
    const dbFilter = args.database ? assertSafeIdentifier(args.database, 'database') : '';
    const limit = Math.min(Math.max(Number(args.limit) || 30, 1), 100);
    const whereClause = dbFilter ? `WHERE database = '${dbFilter}'` : '';
    const mutWhere = dbFilter ? `WHERE is_done = 0 AND database = '${dbFilter}'` : 'WHERE is_done = 0';

    const mergeSql = `SELECT database, table, elapsed, progress, num_parts, rows_read, rows_written, memory_usage, result_part_name FROM system.merges ${whereClause} ORDER BY elapsed DESC LIMIT ${limit}`;
    const mutSql = `SELECT database, table, mutation_id, command, create_time, parts_to_do, latest_fail_reason FROM system.mutations ${mutWhere} ORDER BY create_time ASC LIMIT ${limit}`;

    const [mergesRes, mutationsRes] = await Promise.all([
      clickhouseQueryJson(mergeSql, { maxRows: limit }),
      clickhouseQueryJson(mutSql, { maxRows: limit }).catch(() => ({ data: [] })),
    ]);

    return {
      database: dbFilter || null,
      activeMergeCount: mergesRes.data.length,
      merges: mergesRes.data.map((m) => ({
        database: m.database,
        table: m.table,
        elapsedSec: Number(m.elapsed) || 0,
        progress: Number(m.progress) || 0,
        numParts: Number(m.num_parts) || 0,
        rowsRead: Number(m.rows_read) || 0,
        rowsWritten: Number(m.rows_written) || 0,
        memoryUsageBytes: Number(m.memory_usage) || 0,
        resultPartName: m.result_part_name || null,
      })),
      pendingMutationCount: mutationsRes.data.length,
      pendingMutations: mutationsRes.data.map((mut) => ({
        database: mut.database,
        table: mut.table,
        mutationId: mut.mutation_id || null,
        command: sanitizeMessage(mut.command || ''),
        createTime: mut.create_time || null,
        partsToDo: Number(mut.parts_to_do) || 0,
        latestFailReason: mut.latest_fail_reason ? sanitizeMessage(mut.latest_fail_reason) : null,
      })),
    };
  },
};

function renderClickHousePanel(ctx = {}) {
  const state = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
  const cfg = getConfig();
  const ready = Boolean(cfg.baseUrlRaw);
  const probe = state.lastProbe || null;

  const listNodes = [];
  if (probe) {
    if (probe.ok) {
      for (const tbl of (probe.tables || []).slice(0, 6)) {
        listNodes.push({
          type: 'list_item',
          title: `${tbl.database}.${tbl.name}`,
          subtitle: `${tbl.engine || 'Table'} · 行数 ${tbl.totalRows ?? '—'}`,
          meta: '只读自省',
          action: {
            type: 'insert_text',
            text: `请调用 plugin_clickhouse__inspect_table_partitions 检查 ClickHouse 表 ${tbl.database}.${tbl.name} 的列定义与分区 Parts 分布。`,
          },
        });
      }
      if ((probe.tables || []).length === 0) {
        listNodes.push({ type: 'empty', title: '未查询到用户表', subtitle: `版本：${probe.version || '未知'}` });
      }
    } else {
      listNodes.push({ type: 'text', text: `探测失败：${probe.error}`, size: 'sm', tone: 'danger' });
    }
  } else {
    listNodes.push({
      type: 'empty',
      title: ready ? '点击探测 ClickHouse 状态与库表' : '待配置 CLICKHOUSE_URL（或 CLICKHOUSE_HOST）',
      subtitle: '零依赖 HTTP 接口 · readonly=1 双重防护，首屏零阻塞',
    });
  }

  return {
    badgeText: probe?.ok ? `v${probe.version || '?'}` : ready ? '已就绪' : '待配置',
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
            { type: 'text', text: '原生 HTTP · 分区自省 · 慢查询与 Merge', size: 'xs', tone: 'muted' },
            {
              type: 'badge',
              text: ready ? `库：${cfg.database}` : '未配置地址',
              tone: ready ? 'success' : 'warning',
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
              label: '引擎版本',
              value: probe?.ok ? probe.version || 'OK' : '—',
              meta: probe?.ok ? `活跃合并 ${probe.activeMerges}` : '按需探测',
            },
            {
              type: 'stat',
              grow: 1,
              label: '用户表数',
              value: probe?.ok ? `${probe.tableCount}` : '—',
              meta: probe?.updatedAt || '零阻塞',
            },
          ],
        },
        {
          type: 'button',
          label: '探测实例状态与库表概览',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        ...listNodes,
        { type: 'divider' },
        {
          type: 'card',
          title: '快捷诊断指令',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '分析最近 24h 慢查询（query_log）',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 plugin_clickhouse__diagnose_slow_queries 排查最近 24 小时最慢与报错的 ClickHouse 查询。',
              },
            },
            {
              type: 'button',
              label: '检查后台 Merge 与 Mutation 积压',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 plugin_clickhouse__inspect_merges 检查 ClickHouse 后台 Merge 合并进度与未完成的 Mutations。',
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
      return renderClickHousePanel(ctx);
    },
    async action(handler, _payload = {}, ctx = {}) {
      const nextState = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler === 'probe') {
        try {
          const [st, dt, merges] = await Promise.all([
            tools.server_status(),
            tools.list_databases_and_tables({ limit: 10 }),
            tools.inspect_merges({ limit: 10 }).catch(() => ({ activeMergeCount: 0 })),
          ]);
          nextState.lastProbe = {
            ok: true,
            version: st.version,
            tableCount: dt.tableCount,
            tables: dt.tables,
            activeMerges: merges.activeMergeCount || 0,
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderClickHousePanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `ClickHouse ${st.version || '在线'}，已同步 ${dt.tableCount} 张表` };
        } catch (err) {
          nextState.lastProbe = {
            ok: false,
            error: sanitizeMessage(err?.message || err),
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderClickHousePanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `探测失败：${nextState.lastProbe.error}` };
        }
      }
      return renderClickHousePanel({ ...ctx, state: nextState });
    },
  },
};
