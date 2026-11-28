import { afterEach, describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  assertReadOnlySql,
  maskDsn,
  sanitizeRows,
  stripDsnPassword,
} from './client.mjs';
import { activate, deactivate, slots, tools } from './index.mjs';
import { runPostgresWireQuery } from './pg-wire.mjs';
import { withSqliteDatabase } from './sqlite-driver.mjs';

const tempDirs = [];
const servers = [];

function makeTempDir(prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function pgFrame(typeChar, payload) {
  const buf = Buffer.alloc(5 + payload.length);
  buf[0] = typeChar.charCodeAt(0);
  buf.writeInt32BE(4 + payload.length, 1);
  payload.copy(buf, 5);
  return buf;
}

function createMockPgServer(expectedPassword = 'pg-secret') {
  const salt = Buffer.from([1, 2, 3, 4]);
  const server = net.createServer((socket) => {
    let startupDone = false;
    let buf = Buffer.alloc(0);

    const sendAuthMd5 = () => {
      const p = Buffer.alloc(8);
      p.writeInt32BE(5, 0);
      salt.copy(p, 4);
      socket.write(pgFrame('R', p));
    };

    const sendReady = () => {
      socket.write(pgFrame('Z', Buffer.from('I', 'ascii')));
    };

    const sendQueryResult = (cols, rows, tag) => {
      const colParts = [Buffer.alloc(2)];
      colParts[0].writeInt16BE(cols.length, 0);
      for (const col of cols) {
        const nameBuf = Buffer.from(`${col.name}\0`, 'utf8');
        const meta = Buffer.alloc(18);
        meta.writeUInt32BE(col.oid, 6);
        colParts.push(nameBuf, meta);
      }
      socket.write(pgFrame('T', Buffer.concat(colParts)));

      for (const row of rows) {
        const rowParts = [Buffer.alloc(2)];
        rowParts[0].writeInt16BE(cols.length, 0);
        for (const col of cols) {
          const val = row[col.name];
          if (val === null || val === undefined) {
            const lenBuf = Buffer.alloc(4);
            lenBuf.writeInt32BE(-1, 0);
            rowParts.push(lenBuf);
          } else {
            const textBuf = Buffer.from(String(val), 'utf8');
            const lenBuf = Buffer.alloc(4);
            lenBuf.writeInt32BE(textBuf.length, 0);
            rowParts.push(lenBuf, textBuf);
          }
        }
        socket.write(pgFrame('D', Buffer.concat(rowParts)));
      }
      socket.write(pgFrame('C', Buffer.from(`${tag}\0`, 'utf8')));
      sendReady();
    };

    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!startupDone) {
        if (buf.length < 4) return;
        const len = buf.readInt32BE(0);
        if (buf.length < len) return;
        buf = buf.subarray(len);
        startupDone = true;
        sendAuthMd5();
        return;
      }

      while (buf.length >= 5) {
        const type = String.fromCharCode(buf[0]);
        const msgLen = buf.readInt32BE(1);
        if (buf.length < 1 + msgLen) break;
        const payload = buf.subarray(5, 1 + msgLen);
        buf = buf.subarray(1 + msgLen);

        if (type === 'p') {
          const sent = payload.subarray(0, payload.length - 1).toString('utf8');
          const inner = createHash('md5').update(`${expectedPassword}alice`, 'utf8').digest('hex');
          const expected = 'md5' + createHash('md5').update(Buffer.concat([Buffer.from(inner, 'utf8'), salt])).digest('hex');
          if (sent !== expected) {
            socket.write(pgFrame('E', Buffer.from('Mpassword auth failed\0\0', 'utf8')));
            socket.end();
            return;
          }
          const ok = Buffer.alloc(4);
          ok.writeInt32BE(0, 0);
          socket.write(pgFrame('R', ok));
          sendReady();
        } else if (type === 'Q') {
          const sql = payload.subarray(0, payload.length - 1).toString('utf8');
          if (/SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY/i.test(sql)) {
            socket.write(pgFrame('C', Buffer.from('SET\0', 'utf8')));
            sendReady();
          } else if (/version\(\)/i.test(sql)) {
            sendQueryResult([{ name: 'version', oid: 25 }], [{ version: 'PostgreSQL 16.4 mock' }], 'SELECT 1');
          } else {
            sendQueryResult(
              [
                { name: 'id', oid: 23 },
                { name: 'username', oid: 25 },
                { name: 'api_token', oid: 25 },
              ],
              [{ id: 1, username: 'reeve', api_token: 'secret-tok-999' }],
              'SELECT 1'
            );
          }
        } else if (type === 'X') {
          socket.end();
        }
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

afterEach(async () => {
  await deactivate();
  delete process.env.SECRET_API_KEY;
  delete process.env.DB_PLAINTEXT_URL;
  while (servers.length > 0) {
    const s = servers.pop();
    await new Promise((resolve) => s.close(resolve));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Reeve Database 插件安全校验与工具集', () => {
  it('清单声明的工具与插件导出一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('database');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
  });

  it('严格校验只读 SQL 并拦截多语句与变更操作', () => {
    expect(assertReadOnlySql('SELECT 1;')).toBe('SELECT 1');
    expect(assertReadOnlySql('-- comment\nWITH cte AS (SELECT 1) SELECT * FROM cte')).toContain('SELECT * FROM cte');
    expect(assertReadOnlySql('PRAGMA table_info("users")')).toContain('PRAGMA');

    expect(() => assertReadOnlySql('DELETE FROM users')).toThrow(/拒绝 DELETE/);
    expect(() => assertReadOnlySql('INSERT INTO users VALUES (1)')).toThrow(/拒绝 INSERT/);
    expect(() => assertReadOnlySql('SELECT 1; DROP TABLE users')).toThrow(/单条/);
    expect(() => assertReadOnlySql('PRAGMA journal_mode = WAL')).toThrow(/修改 PRAGMA/);
    expect(() => assertReadOnlySql('PRAGMA writable_schema(1)')).toThrow(/修改 PRAGMA/);
    expect(() => assertReadOnlySql('WITH d AS (DELETE FROM users RETURNING *) SELECT * FROM d')).toThrow(/变更语句/);
    expect(() => assertReadOnlySql("SELECT '\\'; DROP TABLE users; --'")).toThrow();
    expect(() => assertReadOnlySql('SELECT "\\\""; DELETE FROM users; -- ')).toThrow();
    expect(() => assertReadOnlySql("SELECT 'unclosed")).toThrow();
    expect(() => assertReadOnlySql('SELECT 1 /*! ; DELETE FROM users */')).toThrow(/块注释/);
    expect(() => assertReadOnlySql('EXPLAIN ANALYZE DELETE FROM users')).toThrow(/EXPLAIN ANALYZE/);
    expect(() => assertReadOnlySql('SELECT * INTO stolen FROM users')).toThrow(/变更语句/);
    expect(() => assertReadOnlySql('SELECT * FROM users FOR UPDATE')).toThrow(/行锁/);
    expect(() => assertReadOnlySql('SELECT pg_terminate_backend(1)')).toThrow(/高危系统函数/);
  });

  it('禁止通过 dsnEnv 窃取任意环境变量且防御 PG 协议异常帧死循环', async () => {
    const projectRoot = makeTempDir('reeve-db-sec-');
    process.env.SECRET_API_KEY = 'sk-secret-env-value';
    process.env.DB_PLAINTEXT_URL = 'sk-without-protocol';
    const ctx = { project: { id: 'proj-sec', rootPath: projectRoot } };
    await activate(ctx);

    await expect(tools.connect({ dsnEnv: 'SECRET_API_KEY' }, ctx)).rejects.toThrow('DATABASE_URL');
    await expect(tools.connect({ dsnEnv: 'DB_PLAINTEXT_URL' }, ctx)).rejects.toThrow('协议前缀');
    try {
      await tools.connect({ dsnEnv: 'DB_PLAINTEXT_URL' }, ctx);
    } catch (err) {
      expect(String(err.message)).not.toContain('sk-without-protocol');
    }

    // 恶意 PG 服务端发送 msgLen = -1 的帧头不得触发无限死循环
    const evilServer = net.createServer((socket) => {
      socket.once('data', () => {
        const badFrame = Buffer.alloc(5);
        badFrame[0] = 'R'.charCodeAt(0);
        badFrame.writeInt32BE(-1, 1);
        socket.write(badFrame);
      });
    });
    const evilPort = await new Promise((resolve) => {
      evilServer.listen(0, '127.0.0.1', () => {
        servers.push(evilServer);
        resolve(evilServer.address().port);
      });
    });

    await expect(
      runPostgresWireQuery(
        { engine: 'postgres', host: '127.0.0.1', port: evilPort, user: 'alice', database: 'appdb', password: '' },
        'SELECT 1',
        { timeoutMs: 2000 },
      ),
    ).rejects.toThrow('帧长度非法');
  });

  it('自动脱敏连接串与查询结果中的敏感字段', () => {
    expect(maskDsn('postgres://alice:s3cr3t@db.local:5432/app')).toBe('postgres://alice:***@db.local:5432/app');
    expect(stripDsnPassword('postgres://alice:s3cr3t@db.local:5432/app')).toBe('postgres://alice@db.local:5432/app');
    const clean = sanitizeRows([{ id: 1, name: 'ok', password_hash: 'h123', api_key: 'k456' }]);
    expect(clean.rows[0]).toEqual({ id: 1, name: 'ok', password_hash: '***', api_key: '***' });
    expect(clean.redactedColumns).toEqual(['api_key', 'password_hash']);
  });

  it('支持 SQLite 自动发现、持久化连接、结构自省、只读查询与受控写入', async () => {
    const projectRoot = makeTempDir('reeve-db-sqlite-');
    const dbPath = path.join(projectRoot, 'app.db');
    await withSqliteDatabase(':memory:', false, () => {});
    // 创建本地 SQLite 文件并建表
    if (typeof globalThis.Bun !== 'undefined') {
      const { Database } = await import('bun:sqlite');
      const db = new Database(dbPath);
      db.run('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, password TEXT, api_token TEXT)');
      db.run("INSERT INTO users (name, password, api_token) VALUES ('Alice', 'pw1', 'tok1'), ('Bob', 'pw2', 'tok2')");
      db.close();
    } else {
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(dbPath);
      db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, password TEXT, api_token TEXT)');
      db.exec("INSERT INTO users (name, password, api_token) VALUES ('Alice', 'pw1', 'tok1'), ('Bob', 'pw2', 'tok2')");
      db.close();
    }

    const ctx = { project: { id: 'proj-db', rootPath: projectRoot } };
    await activate(ctx);

    const autoStatus = await tools.status({}, ctx);
    expect(autoStatus.connected).toBe(true);
    expect(autoStatus.engine).toBe('sqlite');
    expect(autoStatus.source).toBe('auto-sqlite');

    const conn = await tools.connect({ dsn: 'app.db', persist: true }, ctx);
    expect(conn.connected).toBe(true);
    expect(conn.persisted).toBe(true);

    const tables = await tools.list_tables({}, ctx);
    expect(tables.tables.map((t) => t.name)).toContain('users');

    const desc = await tools.describe_table({ table: 'users' }, ctx);
    expect(desc.columns.map((c) => c.name)).toEqual(['id', 'name', 'password', 'api_token']);

    const qRes = await tools.query({ sql: 'SELECT id, name, password, api_token FROM users ORDER BY id', limit: 1 }, ctx);
    expect(qRes.rowCount).toBe(1);
    expect(qRes.truncated).toBe(true);
    expect(qRes.rows[0]).toEqual({ id: 1, name: 'Alice', password: '***', api_token: '***' });

    const execRes = await tools.execute({ sql: "INSERT INTO users (name, password, api_token) VALUES ('Carol', 'pw3', 'tok3')" }, ctx);
    expect(execRes.changes).toBe(1);

    const qRes2 = await tools.query({ sql: 'SELECT COUNT(*) AS total FROM users' }, ctx);
    expect(qRes2.rows[0].total).toBe(3);
  });

  it('通过原生 PostgreSQL v3 Wire 协议连接 MD5 认证服务端且不落盘明文密码', async () => {
    const projectRoot = makeTempDir('reeve-db-pg-');
    const { server, port } = await createMockPgServer('pg-secret');
    servers.push(server);

    const ctx = { project: { id: 'proj-pg', rootPath: projectRoot } };
    await activate(ctx);

    const conn = await tools.connect(
      { dsn: `postgres://alice:pg-secret@127.0.0.1:${port}/appdb`, persist: true },
      ctx
    );
    expect(conn.connected).toBe(true);
    expect(conn.engine).toBe('postgres');
    expect(conn.version).toContain('PostgreSQL 16.4 mock');
    expect(conn.endpoint).not.toContain('pg-secret');

    const persistedText = readFileSync(path.join(projectRoot, '.reeve', 'database.json'), 'utf8');
    expect(persistedText).not.toContain('pg-secret');

    const res = await tools.query({ sql: 'SELECT id, username, api_token FROM accounts' }, ctx);
    expect(res.rows).toEqual([{ id: 1, username: 'reeve', api_token: '***' }]);
    expect(res.redactedColumns).toEqual(['api_token']);

    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(readFileSync(path.join(import.meta.dir, manifest.icon), 'utf8')).toContain('<svg');
    expect(manifest.slots.map((s) => s.id)).toEqual(Object.keys(slots));
    const rendered = await slots.panel.render({ ...ctx, state: {} });
    expect(rendered.view.type).toBe('column');
    const probed = await slots.panel.action('probe', {}, { ...ctx, state: rendered.state });
    expect(probed.state.lastProbe.ok).toBe(true);
  });
});
