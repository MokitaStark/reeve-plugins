import net from 'node:net';
import tls from 'node:tls';

const SENSITIVE_KEY_RE = /(password|passwd|secret|token|api[_-]?key|session[_-]?id|auth|credential)/i;

/** 编码 RESP2 命令数组。 */
export function encodeRespCommand(args) {
  const parts = [`*${args.length}\r\n`];
  for (const arg of args) {
    const buf = Buffer.from(String(arg), 'utf8');
    parts.push(`$${buf.length}\r\n`);
    parts.push(buf);
    parts.push('\r\n');
  }
  return Buffer.concat(parts.map((p) => (typeof p === 'string' ? Buffer.from(p, 'utf8') : p)));
}

const MAX_RESP_DEPTH = 16;
const MAX_RESP_BULK_BYTES = 4 * 1024 * 1024;
const MAX_RESP_ARRAY_LEN = 10_000;
const MAX_REDIS_BUFFER_BYTES = 16 * 1024 * 1024;
const REDIS_CMD_TIMEOUT_MS = 10_000;

/** 从 Buffer 中解析一条完整的 RESP2 响应，若数据不完整返回 null。 */
export function decodeRespValue(buf, offset = 0, depth = 0) {
  if (depth > MAX_RESP_DEPTH) {
    throw new Error('RESP 嵌套深度超出上限');
  }
  if (offset >= buf.length) return null;
  const prefix = String.fromCharCode(buf[offset]);
  const lineEnd = buf.indexOf('\r\n', offset);
  if (lineEnd === -1) return null;
  const header = buf.slice(offset + 1, lineEnd).toString('utf8');

  if (prefix === '+') {
    return { value: header, nextOffset: lineEnd + 2 };
  }
  if (prefix === '-') {
    return { error: new Error(`Redis 错误：${header}`), nextOffset: lineEnd + 2 };
  }
  if (prefix === ':') {
    if (!/^-?\d+$/.test(header)) {
      throw new Error(`RESP 整数格式无效：${header}`);
    }
    const num = Number(header);
    if (!Number.isSafeInteger(num)) {
      throw new Error('RESP 整数超出安全范围');
    }
    return { value: num, nextOffset: lineEnd + 2 };
  }
  if (prefix === '$') {
    if (!/^-?\d+$/.test(header)) {
      throw new Error(`RESP Bulk 字符串长度无效：${header}`);
    }
    const len = Number(header);
    if (len === -1) return { value: null, nextOffset: lineEnd + 2 };
    if (!Number.isSafeInteger(len) || len < 0 || len > MAX_RESP_BULK_BYTES) {
      throw new Error(`RESP Bulk 字符串长度越界：${len}`);
    }
    const start = lineEnd + 2;
    const end = start + len;
    if (buf.length < end + 2) return null;
    return { value: buf.slice(start, end).toString('utf8'), nextOffset: end + 2 };
  }
  if (prefix === '*') {
    if (!/^-?\d+$/.test(header)) {
      throw new Error(`RESP 数组长度无效：${header}`);
    }
    const count = Number(header);
    if (count === -1) return { value: null, nextOffset: lineEnd + 2 };
    if (!Number.isSafeInteger(count) || count < 0 || count > MAX_RESP_ARRAY_LEN) {
      throw new Error(`RESP 数组长度越界：${count}`);
    }
    const items = [];
    let cur = lineEnd + 2;
    for (let i = 0; i < count; i += 1) {
      const item = decodeRespValue(buf, cur, depth + 1);
      if (!item) return null;
      if (item.error) return { error: item.error, nextOffset: item.nextOffset };
      items.push(item.value);
      cur = item.nextOffset;
    }
    return { value: items, nextOffset: cur };
  }
  throw new Error(`不支持的 RESP 前缀：${prefix}`);
}

function parseRedisUrl(rawUrl) {
  const raw = String(rawUrl || process.env.REDIS_URL || 'redis://127.0.0.1:6379').trim();
  const u = new URL(raw);
  if (u.protocol !== 'redis:' && u.protocol !== 'rediss:') {
    throw new Error(`仅支持 redis:// 或 rediss:// 协议，收到：${u.protocol}`);
  }
  const useTls = u.protocol === 'rediss:';
  const host = u.hostname || '127.0.0.1';
  const port = Number(u.port || 6379);
  const password = u.password ? decodeURIComponent(u.password) : '';
  const username = u.username ? decodeURIComponent(u.username) : '';
  const dbPath = u.pathname.replace(/^\/+/, '');
  const db = dbPath ? Number(dbPath) : 0;
  return { useTls, host, port, username, password, db };
}

async function withRedisClient(rawUrl, fn) {
  const cfg = parseRedisUrl(rawUrl);
  const socket = await new Promise((resolve, reject) => {
    const s = cfg.useTls
      ? tls.connect({
          host: cfg.host,
          port: cfg.port,
          rejectUnauthorized: true,
          ...(net.isIP(cfg.host) ? {} : { servername: cfg.host }),
        })
      : net.createConnection({ host: cfg.host, port: cfg.port });
    const timer = setTimeout(() => {
      s.destroy();
      reject(new Error(`连接 Redis 超时 (${cfg.host}:${cfg.port})`));
    }, 8000);
    s.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    s.once(cfg.useTls ? 'secureConnect' : 'connect', () => {
      clearTimeout(timer);
      resolve(s);
    });
  });

  let recvBuf = Buffer.alloc(0);
  const waiters = [];
  let closedErr = null;

  const rejectAllWaiters = (err) => {
    if (!closedErr) closedErr = err;
    while (waiters.length > 0) {
      const w = waiters.shift();
      clearTimeout(w.timer);
      w.reject(err);
    }
  };

  socket.on('data', (chunk) => {
    if (recvBuf.length + chunk.length > MAX_REDIS_BUFFER_BYTES) {
      const err = new Error('Redis 响应缓冲区超出上限');
      rejectAllWaiters(err);
      socket.destroy(err);
      return;
    }
    recvBuf = Buffer.concat([recvBuf, chunk]);
    while (waiters.length > 0) {
      let decoded;
      try {
        decoded = decodeRespValue(recvBuf, 0, 0);
      } catch (err) {
        rejectAllWaiters(err);
        socket.destroy(err);
        return;
      }
      if (!decoded) break;
      recvBuf = recvBuf.slice(decoded.nextOffset);
      const w = waiters.shift();
      clearTimeout(w.timer);
      if (decoded.error) w.reject(decoded.error);
      else w.resolve(decoded.value);
    }
  });

  socket.on('error', (err) => {
    rejectAllWaiters(err);
  });
  socket.on('end', () => {
    rejectAllWaiters(new Error('Redis 连接已被服务端关闭'));
  });
  socket.on('close', () => {
    rejectAllWaiters(new Error('Redis 连接已关闭'));
  });

  const cmd = (...args) =>
    new Promise((resolve, reject) => {
      if (closedErr) {
        reject(closedErr);
        return;
      }
      const entry = { resolve, reject, timer: null };
      entry.timer = setTimeout(() => {
        const idx = waiters.indexOf(entry);
        if (idx !== -1) waiters.splice(idx, 1);
        const err = new Error(`Redis 命令 ${String(args[0] || '')} 超时`);
        socket.destroy(err);
        reject(err);
      }, REDIS_CMD_TIMEOUT_MS);
      waiters.push(entry);
      socket.write(encodeRespCommand(args));
    });

  try {
    if (cfg.password) {
      if (cfg.username) await cmd('AUTH', cfg.username, cfg.password);
      else await cmd('AUTH', cfg.password);
    }
    if (Number.isInteger(cfg.db) && cfg.db > 0) {
      await cmd('SELECT', cfg.db);
    }
    return await fn(cmd, cfg);
  } finally {
    socket.end();
  }
}

export async function activate() {}
export async function deactivate() {}

export const tools = {
  async ping_info(args = {}) {
    return withRedisClient(args.url, async (cmd, cfg) => {
      const pong = await cmd('PING');
      const infoRaw = await cmd('INFO');
      const pick = (key) => {
        const escapedKey = String(key).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const m = String(infoRaw || '').match(new RegExp(`^${escapedKey}:([^\\r\\n]+)`, 'm'));
        return m ? m[1].trim() : null;
      };
      return {
        ok: pong === 'PONG',
        host: cfg.host,
        port: cfg.port,
        db: cfg.db,
        redisVersion: pick('redis_version'),
        usedMemoryHuman: pick('used_memory_human'),
        connectedClients: pick('connected_clients'),
        uptimeInSeconds: pick('uptime_in_seconds'),
      };
    });
  },

  async scan_keys(args = {}) {
    const pattern = String(args.pattern || '*').trim() || '*';
    const limit = Math.min(Math.max(Number(args.count) || 50, 1), 200);
    const startCursor = String(args.cursor || '0');
    return withRedisClient(args.url, async (cmd) => {
      const res = await cmd('SCAN', startCursor, 'MATCH', pattern, 'COUNT', limit);
      const nextCursor = Array.isArray(res) ? String(res[0]) : '0';
      const keys = Array.isArray(res?.[1]) ? res[1].slice(0, limit) : [];
      const items = [];
      for (const k of keys) {
        const [type, ttl] = await Promise.all([cmd('TYPE', k), cmd('TTL', k)]);
        items.push({ key: k, type, ttl });
      }
      return {
        cursor: startCursor,
        nextCursor,
        count: items.length,
        keys: items,
      };
    });
  },

  async get_value(args = {}) {
    const key = String(args.key || '');
    if (!key) throw new Error('key 不能为空');
    const isSensitiveKey = SENSITIVE_KEY_RE.test(key);
    return withRedisClient(args.url, async (cmd) => {
      const [type, ttl] = await Promise.all([cmd('TYPE', key), cmd('TTL', key)]);
      if (type === 'none') {
        return { key, exists: false, type: 'none', ttl: -2, value: null };
      }
      let value = null;
      let redacted = isSensitiveKey;
      if (type === 'string') {
        const raw = await cmd('GET', key);
        value = isSensitiveKey && raw !== null ? '***' : raw;
      } else if (type === 'hash') {
        const arr = (await cmd('HGETALL', key)) || [];
        const obj = {};
        for (let i = 0; i < arr.length; i += 2) {
          const field = arr[i];
          const val = arr[i + 1];
          const fieldSensitive = isSensitiveKey || SENSITIVE_KEY_RE.test(field);
          if (fieldSensitive) redacted = true;
          obj[field] = fieldSensitive ? '***' : val;
        }
        value = obj;
      } else if (type === 'list') {
        const list = (await cmd('LRANGE', key, 0, 99)) || [];
        value = isSensitiveKey ? list.map(() => '***') : list;
      } else if (type === 'set') {
        let members = [];
        try {
          const sscanRes = await cmd('SSCAN', key, '0', 'COUNT', 100);
          members = Array.isArray(sscanRes?.[1]) ? sscanRes[1].slice(0, 100) : [];
        } catch {
          members = ((await cmd('SMEMBERS', key)) || []).slice(0, 100);
        }
        value = isSensitiveKey ? members.map(() => '***') : members;
      } else if (type === 'zset') {
        const zlist = (await cmd('ZRANGE', key, 0, 99, 'WITHSCORES')) || [];
        value = isSensitiveKey ? zlist.map((v, idx) => (idx % 2 === 0 ? '***' : v)) : zlist;
      }
      return {
        key,
        exists: true,
        type,
        ttl,
        redacted,
        value,
      };
    });
  },

  async delete_keys(args = {}) {
    const keys = Array.isArray(args.keys) ? args.keys.filter(Boolean) : [];
    if (keys.length === 0) throw new Error('keys 不能为空');
    return withRedisClient(args.url, async (cmd) => {
      const deleted = await cmd('DEL', ...keys);
      return {
        ok: true,
        requested: keys.length,
        deleted: Number(deleted) || 0,
      };
    });
  },
};

function renderRedisPanel(ctx = {}) {
  const state = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
  const hasEnvUrl = Boolean(String(process.env.REDIS_URL || '').trim());
  const probe = state.lastProbe || null;

  const keyNodes = [];
  if (probe) {
    if (probe.ok) {
      for (const item of (probe.sampleKeys || []).slice(0, 6)) {
        keyNodes.push({
          type: 'list_item',
          title: item.key,
          subtitle: `类型：${item.type}`,
          meta: item.ttl >= 0 ? `TTL ${item.ttl}s` : '永久',
          action: {
            type: 'insert_text',
            text: `请使用 redis 插件安全读取键 "${item.key}" 的结构与脱敏值。`,
          },
        });
      }
      if ((probe.sampleKeys || []).length === 0) {
        keyNodes.push({ type: 'empty', title: '当前 DB 暂无缓存键', subtitle: `${probe.host}:${probe.port} (db${probe.db})` });
      }
    } else {
      keyNodes.push({ type: 'text', text: `连接失败：${probe.error}`, size: 'sm', tone: 'danger' });
    }
  } else {
    keyNodes.push({
      type: 'empty',
      title: '点击测试连接与键扫描',
      subtitle: hasEnvUrl ? '已检测到 REDIS_URL 环境变量' : '默认连接本机 redis://127.0.0.1:6379',
    });
  }

  return {
    badgeText: probe?.ok ? `v${probe.redisVersion || 'OK'}` : hasEnvUrl ? '已配置' : '本地默认',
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
                { type: 'text', text: '原生 RESP2 协议 · 键扫描与脱敏', size: 'xs', tone: 'muted' },
              ],
            },
            {
              type: 'badge',
              text: probe ? (probe.ok ? '在线' : '离线') : hasEnvUrl ? 'REDIS_URL' : '127.0.0.1:6379',
              tone: probe ? (probe.ok ? 'success' : 'danger') : 'accent',
            },
          ],
        },
        {
          type: 'row',
          gap: 8,
          children: [
            {
              type: 'stat',
              label: '内存占用',
              value: probe?.ok ? probe.usedMemoryHuman || '—' : '—',
              meta: probe?.ok ? `Redis ${probe.redisVersion || ''}` : '未连接',
            },
            {
              type: 'stat',
              label: '活跃客户端',
              value: probe?.ok ? `${probe.connectedClients || 0}` : '—',
              meta: probe?.updatedAt || '点击探测',
            },
          ],
        },
        {
          type: 'button',
          label: '探测 PING / INFO 与样本键',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        ...keyNodes,
        { type: 'divider' },
        {
          type: 'card',
          title: '缓存诊断快捷指令',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '分析键前缀与 TTL 过期策略',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请使用 redis 插件执行非阻塞 scan_keys，分析当前缓存键命名规范、TTL 设置及潜在无过期堆积风险。',
              },
            },
            {
              type: 'button',
              label: '检查连接数与内存健康度',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 redis 插件的 ping_info 检查服务器版本、内存占用与客户端连接状态。',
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
      return renderRedisPanel(ctx);
    },
    async action(handler, payload = {}, ctx = {}) {
      const nextState = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler === 'probe') {
        try {
          const url = payload.url || nextState.url || undefined;
          const [info, scanned] = await Promise.all([
            tools.ping_info({ url }),
            tools.scan_keys({ url, count: 6 }),
          ]);
          nextState.lastProbe = {
            ok: Boolean(info.ok),
            host: info.host,
            port: info.port,
            db: info.db,
            redisVersion: info.redisVersion,
            usedMemoryHuman: info.usedMemoryHuman,
            connectedClients: info.connectedClients,
            sampleKeys: scanned.keys || [],
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderRedisPanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `Redis 在线（${info.usedMemoryHuman || 'PONG'}）` };
        } catch (err) {
          nextState.lastProbe = {
            ok: false,
            error: err?.message || String(err),
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderRedisPanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `Redis 连接失败：${nextState.lastProbe.error}` };
        }
      }
      return renderRedisPanel({ ...ctx, state: nextState });
    },
  },
};
