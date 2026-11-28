import { afterEach, describe, expect, it } from 'bun:test';
import net from 'node:net';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { activate, deactivate, decodeRespValue, encodeRespCommand, slots, tools } from './index.mjs';

const servers = [];

function startMockRedisServer() {
  const store = new Map([
    ['session:user:1', 'ok_value'],
    ['auth:token:1', 'secret_tok_999'],
    ['cfg:app', { host: 'localhost', api_key: 'raw_api_key' }],
  ]);

  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length > 0) {
        const decoded = decodeRespValue(buf, 0);
        if (!decoded) break;
        buf = buf.slice(decoded.nextOffset);
        const [cmdRaw, ...rest] = decoded.value;
        const cmd = String(cmdRaw).toUpperCase();

        if (cmd === 'PING') {
          socket.write('+PONG\r\n');
        } else if (cmd === 'INFO') {
          const info = 'redis_version:7.2.0\r\nused_memory_human:1.2M\r\nconnected_clients:3\r\nuptime_in_seconds:900\r\n';
          socket.write(`$${Buffer.byteLength(info)}\r\n${info}\r\n`);
        } else if (cmd === 'SCAN') {
          const keys = Array.from(store.keys());
          socket.write(`*2\r\n$1\r\n0\r\n*${keys.length}\r\n${keys.map((k) => `$${Buffer.byteLength(k)}\r\n${k}\r\n`).join('')}`);
        } else if (cmd === 'TYPE') {
          const v = store.get(rest[0]);
          const t = v === undefined ? 'none' : typeof v === 'string' ? 'string' : 'hash';
          socket.write(`+${t}\r\n`);
        } else if (cmd === 'TTL') {
          socket.write(':120\r\n');
        } else if (cmd === 'GET') {
          const v = store.get(rest[0]);
          if (typeof v !== 'string') socket.write('$-1\r\n');
          else socket.write(`$${Buffer.byteLength(v)}\r\n${v}\r\n`);
        } else if (cmd === 'HGETALL') {
          const obj = store.get(rest[0]) || {};
          const flat = Object.entries(obj).flat();
          socket.write(`*${flat.length}\r\n${flat.map((x) => `$${Buffer.byteLength(x)}\r\n${x}\r\n`).join('')}`);
        } else if (cmd === 'DEL') {
          let count = 0;
          for (const k of rest) {
            if (store.delete(k)) count += 1;
          }
          socket.write(`:${count}\r\n`);
        } else {
          socket.write('-ERR unknown command\r\n');
        }
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      servers.push(server);
      resolve(`redis://127.0.0.1:${server.address().port}`);
    });
  });
}

afterEach(async () => {
  await deactivate();
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve Redis 缓存连接器', () => {
  it('清单声明的工具与插件导出完全一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('redis');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
  });

  it('RESP2 编解码往返正确', () => {
    const encoded = encodeRespCommand(['SET', 'k1', 'v1']);
    const decoded = decodeRespValue(encoded);
    expect(decoded.value).toEqual(['SET', 'k1', 'v1']);
  });

  it('完成 PING/INFO、SCAN、脱敏读取与键删除', async () => {
    const url = await startMockRedisServer();
    await activate({});

    const info = await tools.ping_info({ url });
    expect(info.ok).toBe(true);
    expect(info.redisVersion).toBe('7.2.0');

    const scanned = await tools.scan_keys({ url });
    expect(scanned.count).toBe(3);

    const secretVal = await tools.get_value({ url, key: 'auth:token:1' });
    expect(secretVal.redacted).toBe(true);
    expect(secretVal.value).toBe('***');

    const hashVal = await tools.get_value({ url, key: 'cfg:app' });
    expect(hashVal.value.host).toBe('localhost');
    expect(hashVal.value.api_key).toBe('***');

    const delRes = await tools.delete_keys({ url, keys: ['session:user:1'] });
    expect(delRes.deleted).toBe(1);

    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(readFileSync(path.join(import.meta.dir, manifest.icon), 'utf8')).toContain('<svg');
    expect(manifest.slots.map((s) => s.id)).toEqual(Object.keys(slots));
    const rendered = await slots.panel.render({ state: {} });
    expect(rendered.view.type).toBe('column');
    const probed = await slots.panel.action('probe', { url }, { state: rendered.state });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.redisVersion).toBe('7.2.0');
  });

  it('防御 RESP2 异常长度/深嵌套 DoS 与服务端静默断连挂起', async () => {
    expect(() => decodeRespValue(Buffer.from('$NaN\r\nabc\r\n'))).toThrow('长度无效');
    expect(() => decodeRespValue(Buffer.from('$-10\r\n'))).toThrow('越界');
    expect(() => decodeRespValue(Buffer.from('*NaN\r\n'))).toThrow('长度无效');
    const deep = Buffer.from('*1\r\n'.repeat(20) + '+OK\r\n');
    expect(() => decodeRespValue(deep)).toThrow('嵌套深度');

    await expect(tools.ping_info({ url: 'http://127.0.0.1:6379' })).rejects.toThrow('协议');

    // 服务端静默立即关闭连接，Promise 应立即 reject 而非永久挂起
    const dropServer = net.createServer((socket) => {
      socket.once('data', () => socket.destroy());
    });
    const dropUrl = await new Promise((resolve) => {
      dropServer.listen(0, '127.0.0.1', () => {
        servers.push(dropServer);
        resolve(`redis://127.0.0.1:${dropServer.address().port}`);
      });
    });
    await expect(tools.ping_info({ url: dropUrl })).rejects.toThrow(/关闭|ECONNRESET/);
  });
});
