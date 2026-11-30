import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { activate, deactivate, sanitizeDestinationUrl, slots, tools } from './index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const servers = [];

function startServer(handler) {
  const srv = http.createServer(handler);
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      servers.push(srv);
      resolve(`http://127.0.0.1:${srv.address().port}`);
    });
  });
}

afterEach(async () => {
  await deactivate();
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  delete process.env.QSTASH_URL;
  delete process.env.QSTASH_TOKEN;
  while (servers.length > 0) {
    const s = servers.pop();
    await new Promise((resolve) => s.close(resolve));
  }
});

describe('Reeve Upstash Redis / QStash 插件', () => {
  it('清单、图标与导出接口完整对齐', () => {
    const manifest = JSON.parse(readFileSync(path.join(__dirname, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('upstash');
    expect(manifest.version).toBe('1.0.0');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    expect(manifest.slots.map((s) => s.id)).toEqual(Object.keys(slots));
    expect(manifest.slots[0].order).toBe(66);
    const svg = readFileSync(path.join(__dirname, manifest.icon), 'utf8');
    expect(svg).toContain('<svg');
    expect(svg).not.toMatch(/<script|javascript:|on[a-z]+\s*=|<foreignObject|<image/i);
  });

  it('对目标 URL 中的敏感参数与凭据自动脱敏', () => {
    const masked = sanitizeDestinationUrl('https://hook.example.com/cb?api_key=k_123&mode=sync');
    expect(masked).toContain('api_key=***');
    expect(masked).toContain('mode=sync');
    expect(masked).not.toContain('k_123');
  });

  it('覆盖 Redis 只读查询/脱敏、QStash Schedules/Events/DLQ 排查与面板探测', async () => {
    await activate();
    const redisBase = await startServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.headers.authorization !== 'Bearer upstash_redis_tok_1') {
          res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        const cmd = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.setHeader('Content-Type', 'application/json');
        const op = String(cmd[0] || '').toUpperCase();
        if (op === 'PING') return res.end(JSON.stringify({ result: 'PONG' }));
        if (op === 'DBSIZE') return res.end(JSON.stringify({ result: 42 }));
        if (op === 'INFO') {
          return res.end(
            JSON.stringify({
              result: 'redis_version:7.2.4\r\nused_memory_human:1.50M\r\nconnected_clients:2\r\ntotal_commands_processed:900\r\n',
            }),
          );
        }
        if (op === 'SCAN') {
          return res.end(JSON.stringify({ result: ['0', ['session:user1', 'profile:u1']] }));
        }
        if (op === 'TYPE') {
          return res.end(JSON.stringify({ result: cmd[1] === 'profile:u1' ? 'hash' : 'string' }));
        }
        if (op === 'TTL') {
          return res.end(JSON.stringify({ result: 3600 }));
        }
        if (op === 'GET') {
          return res.end(JSON.stringify({ result: 'raw_session_secret' }));
        }
        if (op === 'HGETALL') {
          return res.end(JSON.stringify({ result: ['nickname', 'Reeve', 'api_key', 'raw_key_99'] }));
        }
        res.writeHead(400).end(JSON.stringify({ error: `unexpected ${op}` }));
      });
    });

    const qstashBase = await startServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.headers.authorization !== 'Bearer qstash_secret_tok_2') {
        res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'GET' && url.pathname === '/v2/schedules') {
        res.end(
          JSON.stringify([
            {
              scheduleId: 'scd_1',
              cron: '*/5 * * * *',
              destination: 'https://api.example.com/cron?token=secret_cron_tok',
              retries: 3,
              isPaused: false,
            },
          ]),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v2/dlq') {
        res.end(
          JSON.stringify({
            cursor: null,
            messages: [
              {
                dlqId: 'dlq_100',
                messageId: 'msg_100',
                url: 'https://api.example.com/webhook?secret=s1',
                method: 'POST',
                responseStatus: 502,
                responseBody: '{"error":"bad gateway"}',
                header: { Authorization: ['Bearer raw_auth_header'], 'Content-Type': ['application/json'] },
              },
            ],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v2/events') {
        res.end(
          JSON.stringify({
            events: [
              {
                time: 1732950000000,
                state: 'ERROR',
                messageId: 'msg_100',
                url: 'https://api.example.com/webhook',
                responseStatus: 502,
                error: 'upstream timeout',
              },
            ],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v2/messages/msg_100') {
        res.end(
          JSON.stringify({
            messageId: 'msg_100',
            url: 'https://api.example.com/webhook',
            method: 'POST',
            header: { 'Upstash-Signature': ['sig_raw'] },
            body: JSON.stringify({ orderId: 12, password: 'plain_user_pwd' }),
          }),
        );
        return;
      }
      res.writeHead(404).end(JSON.stringify({ error: 'not found' }));
    });

    process.env.UPSTASH_REDIS_REST_URL = redisBase;
    process.env.UPSTASH_REDIS_REST_TOKEN = 'upstash_redis_tok_1';
    process.env.QSTASH_URL = qstashBase;
    process.env.QSTASH_TOKEN = 'qstash_secret_tok_2';

    const ov = await tools.status_overview();
    expect(ov.redis.ok).toBe(true);
    expect(ov.redis.dbSize).toBe(42);
    expect(ov.qstash.dlqCount).toBe(1);

    const scan = await tools.redis_scan_keys({ pattern: '*' });
    expect(scan.count).toBe(2);

    const hashVal = await tools.redis_get_value({ key: 'profile:u1' });
    expect(hashVal.value.nickname).toBe('Reeve');
    expect(hashVal.value.api_key).toBe('***');
    expect(hashVal.redacted).toBe(true);

    const schedules = await tools.qstash_list_schedules({});
    expect(schedules.schedules[0].destination).toContain('token=***');
    expect(schedules.schedules[0].destination).not.toContain('secret_cron_tok');

    const dlq = await tools.qstash_inspect_messages_and_dlq({ mode: 'dlq' });
    expect(dlq.messages[0].dlqId).toBe('dlq_100');
    expect(dlq.messages[0].headers.Authorization).toBe('***');

    const evs = await tools.qstash_inspect_messages_and_dlq({ mode: 'events', state: 'ERROR' });
    expect(evs.events[0].responseStatus).toBe(502);

    const msg = await tools.qstash_inspect_messages_and_dlq({ mode: 'message', messageId: 'msg_100' });
    expect(msg.message.headers['Upstash-Signature']).toBe('***');
    expect(msg.message.bodyPreview.password).toBe('***');

    const rendered = await slots.panel.render({ state: {} });
    expect(rendered.view.type).toBe('column');
    const probed = await slots.panel.action('probe', {}, { state: rendered.state });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.dlqCount).toBe(1);
  });

  it('拦截 SSRF 地址、HTTP 200 非 JSON 响应并脱敏错误 Token', async () => {
    process.env.UPSTASH_REDIS_REST_TOKEN = 'upstash_tok_secret_99';
    process.env.QSTASH_TOKEN = 'qstash_tok_secret_99';
    for (const badUrl of [
      'https://169.254.169.254',
      'https://100.100.100.200',
      'https://metadata.google.internal',
      'https://metadata.goog',
      'https://0.0.0.0',
      'https://[::]',
      'https://[fe80::1]',
      'https://[::ffff:169.254.169.254]',
    ]) {
      process.env.UPSTASH_REDIS_REST_URL = badUrl;
      await expect(tools.redis_info()).rejects.toThrow('元数据地址');
      process.env.QSTASH_URL = badUrl;
      await expect(tools.qstash_list_schedules({})).rejects.toThrow('元数据地址');
    }

    const htmlBase = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>edge error</html>');
    });
    process.env.UPSTASH_REDIS_REST_URL = htmlBase;
    await expect(tools.redis_info()).rejects.toThrow('非 JSON');

    process.env.QSTASH_URL = htmlBase;
    await expect(tools.qstash_list_schedules({})).rejects.toThrow('非 JSON');

    const errBase = await startServer((_req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({ error: 'invalid qstash_tok_secret_99' }),
      );
    });
    process.env.QSTASH_URL = errBase;
    await expect(tools.qstash_list_schedules({})).rejects.toThrow('***');
    await expect(tools.qstash_list_schedules({})).rejects.not.toThrow('qstash_tok_secret_99');
  });
});
