import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';

const PG_PROTOCOL_VERSION = 196_608; // 3.0
const PG_SSL_REQUEST_CODE = 80_877_103;
const MAX_PG_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_PG_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_PG_COLUMNS = 4096;
const MIN_SCRAM_ITERATIONS = 4096;
const MAX_SCRAM_ITERATIONS = 600_000;

function buildStartupMessage(params) {
  const parts = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    parts.push(Buffer.from(`${k}\0${v}\0`, 'utf8'));
  }
  parts.push(Buffer.from([0]));
  const body = Buffer.concat(parts);
  const packet = Buffer.alloc(8 + body.length);
  packet.writeInt32BE(8 + body.length, 0);
  packet.writeInt32BE(PG_PROTOCOL_VERSION, 4);
  body.copy(packet, 8);
  return packet;
}

function buildTypedMessage(typeByte, payloadBuf) {
  const packet = Buffer.alloc(5 + payloadBuf.length);
  packet[0] = typeByte.charCodeAt(0);
  packet.writeInt32BE(4 + payloadBuf.length, 1);
  payloadBuf.copy(packet, 5);
  return packet;
}

function buildStringMessage(typeByte, text) {
  return buildTypedMessage(typeByte, Buffer.from(`${text}\0`, 'utf8'));
}

function parsePgErrorFields(payload) {
  const fields = {};
  let idx = 0;
  while (idx < payload.length) {
    const code = payload[idx];
    idx += 1;
    if (code === 0) break;
    const nul = payload.indexOf(0, idx);
    const end = nul === -1 ? payload.length : nul;
    fields[String.fromCharCode(code)] = payload.subarray(idx, end).toString('utf8');
    idx = end + 1;
  }
  const msg = fields.M || 'PostgreSQL 执行失败';
  const detail = fields.D ? `（${fields.D}）` : '';
  const err = new Error(`${msg}${detail}`);
  err.pgCode = fields.C || '';
  return err;
}

function xorBuffers(a, b) {
  const out = Buffer.alloc(a.length);
  for (let i = 0; i < a.length; i += 1) {
    out[i] = a[i] ^ b[i];
  }
  return out;
}

function parseScramAttributes(text) {
  const attrs = {};
  for (const part of text.split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    attrs[part.slice(0, eq)] = part.slice(eq + 1);
  }
  return attrs;
}

function parseCommandAffectedRows(tag) {
  const match = String(tag || '').trim().match(/(?:INSERT\s+\d+|UPDATE|DELETE|SELECT|MOVE|FETCH|COPY)\s+(\d+)$/i);
  return match ? Number(match[1]) : null;
}

function decodeCellValue(text, dataTypeOid) {
  if (text === null) return null;
  // int2(21), int4(23), oid(26)
  if (dataTypeOid === 21 || dataTypeOid === 23 || dataTypeOid === 26) {
    const num = Number(text);
    return Number.isSafeInteger(num) ? num : text;
  }
  // float4(700), float8(701)
  if (dataTypeOid === 700 || dataTypeOid === 701) {
    const num = Number(text);
    return Number.isFinite(num) ? num : text;
  }
  // bool(16)
  if (dataTypeOid === 16) {
    return text === 't' || text === 'true';
  }
  // json(114), jsonb(3802)
  if (dataTypeOid === 114 || dataTypeOid === 3802) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
}

function openTcpOrUnixSocket(conn, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = conn.socketPath
      ? net.createConnection({ path: conn.socketPath })
      : net.createConnection({ host: conn.host, port: conn.port });
    const timer = setTimeout(() => {
      socket.destroy(new Error(`连接 PostgreSQL 超时（${conn.host || conn.socketPath}）`));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function negotiateSslIfRequested(socket, conn, timeoutMs = 10_000) {
  if (!conn.ssl) return Promise.resolve(socket);
  return new Promise((resolve, reject) => {
    const sslReq = Buffer.alloc(8);
    sslReq.writeInt32BE(8, 0);
    sslReq.writeInt32BE(PG_SSL_REQUEST_CODE, 4);

    let done = false;
    const finishSsl = (err, res) => {
      if (done) return;
      done = true;
      clearTimeout(sslTimer);
      socket.off('error', onError);
      socket.off('data', onData);
      if (err) reject(err);
      else resolve(res);
    };

    const sslTimer = setTimeout(() => {
      socket.destroy();
      finishSsl(new Error('PostgreSQL SSL 协商超时'));
    }, timeoutMs);

    const onError = (err) => finishSsl(err);
    const onData = (chunk) => {
      const reply = chunk.subarray(0, 1).toString('ascii');
      if (reply === 'S') {
        const tlsSock = tls.connect({
          socket,
          servername: conn.host || undefined,
          rejectUnauthorized: conn.rejectUnauthorized !== false,
        });
        tlsSock.once('secureConnect', () => finishSsl(null, tlsSock));
        tlsSock.once('error', (err) => finishSsl(err));
      } else if (reply === 'N') {
        if (conn.ssl === 'require') {
          socket.destroy();
          finishSsl(new Error('PostgreSQL 服务端拒绝 TLS 连接'));
          return;
        }
        finishSsl(null, socket);
      } else {
        socket.destroy();
        finishSsl(new Error('PostgreSQL SSL 协商响应无效'));
      }
    };
    socket.once('error', onError);
    socket.once('data', onData);
    socket.write(sslReq);
  });
}

/** 通过 PostgreSQL v3 Wire 协议连接并执行单条简单查询。 */
export async function runPostgresWireQuery(conn, sql, options = {}) {
  const timeoutMs = Math.max(1000, Math.min(Number(options.timeoutMs) || 10_000, 25_000));
  const maxRows = Math.max(1, Math.min(Number(options.maxRows) || 200, 1000));
  const rawSocket = await openTcpOrUnixSocket(conn, timeoutMs);
  const socket = await negotiateSslIfRequested(rawSocket, conn, timeoutMs);

  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    let phase = 'startup';
    let scramState = null;
    let columns = [];
    const rows = [];
    let totalRowCount = 0;
    let commandTag = '';
    let settled = false;

    const timer = setTimeout(() => {
      finishError(new Error('PostgreSQL 查询超时'));
    }, timeoutMs);

    const cleanup = (forceDestroy = false) => {
      clearTimeout(timer);
      socket.removeAllListeners('data');
      socket.removeAllListeners('error');
      socket.removeAllListeners('close');
      if (forceDestroy) {
        socket.destroy();
        return;
      }
      try {
        socket.end(Buffer.from(['X'.charCodeAt(0), 0, 0, 0, 4]));
      } catch {
        socket.destroy();
      }
    };

    const finishSuccess = (result) => {
      if (settled) return;
      settled = true;
      cleanup(false);
      resolve(result);
    };

    const finishError = (err) => {
      if (settled) return;
      settled = true;
      cleanup(true);
      reject(err);
    };

    const handleAuth = (payload) => {
      const authType = payload.readInt32BE(0);
      if (authType === 0) return;
      if (authType === 3) {
        socket.write(buildStringMessage('p', conn.password || ''));
        return;
      }
      if (authType === 5) {
        const salt = payload.subarray(4, 8);
        const inner = createHash('md5')
          .update(`${conn.password || ''}${conn.user || ''}`, 'utf8')
          .digest('hex');
        const outer = createHash('md5')
          .update(Buffer.concat([Buffer.from(inner, 'utf8'), salt]))
          .digest('hex');
        socket.write(buildStringMessage('p', `md5${outer}`));
        return;
      }
      if (authType === 10) {
        const mechanisms = payload.subarray(4).toString('utf8').split('\0').filter(Boolean);
        if (!mechanisms.includes('SCRAM-SHA-256')) {
          throw new Error(`不支持的 SASL 认证机制：${mechanisms.join(', ')}`);
        }
        const clientNonce = randomBytes(18).toString('base64');
        const clientFirstBare = `n=,r=${clientNonce}`;
        const clientFirstMsg = `n,,${clientFirstBare}`;
        scramState = { clientNonce, clientFirstBare, step: 'initial' };
        const mechBuf = Buffer.from('SCRAM-SHA-256\0', 'utf8');
        const msgBuf = Buffer.from(clientFirstMsg, 'utf8');
        const saslPayload = Buffer.alloc(mechBuf.length + 4 + msgBuf.length);
        mechBuf.copy(saslPayload, 0);
        saslPayload.writeInt32BE(msgBuf.length, mechBuf.length);
        msgBuf.copy(saslPayload, mechBuf.length + 4);
        socket.write(buildTypedMessage('p', saslPayload));
        return;
      }
      if (authType === 11 && scramState) {
        const serverFirstMsg = payload.subarray(4).toString('utf8');
        const attrs = parseScramAttributes(serverFirstMsg);
        if (!attrs.r || !attrs.s || !attrs.i || !attrs.r.startsWith(scramState.clientNonce)) {
          throw new Error('SCRAM-SHA-256 服务端质询响应无效');
        }
        const salt = Buffer.from(attrs.s, 'base64');
        const iterations = Number(attrs.i);
        if (!Number.isInteger(iterations) || iterations < MIN_SCRAM_ITERATIONS || iterations > MAX_SCRAM_ITERATIONS) {
          throw new Error('SCRAM-SHA-256 迭代次数不在安全范围内');
        }
        const saltedPassword = pbkdf2Sync(conn.password || '', salt, iterations, 32, 'sha256');
        const clientKey = createHmac('sha256', saltedPassword).update('Client Key').digest();
        const storedKey = createHash('sha256').update(clientKey).digest();
        const clientFinalWithoutProof = `c=biws,r=${attrs.r}`;
        const authMessage = `${scramState.clientFirstBare},${serverFirstMsg},${clientFinalWithoutProof}`;
        const clientSignature = createHmac('sha256', storedKey).update(authMessage).digest();
        const clientProof = xorBuffers(clientKey, clientSignature).toString('base64');
        const serverKey = createHmac('sha256', saltedPassword).update('Server Key').digest();
        scramState.expectedServerSig = createHmac('sha256', serverKey).update(authMessage).digest('base64');
        scramState.step = 'final';
        socket.write(buildTypedMessage('p', Buffer.from(`${clientFinalWithoutProof},p=${clientProof}`, 'utf8')));
        return;
      }
      if (authType === 12 && scramState) {
        const serverFinal = parseScramAttributes(payload.subarray(4).toString('utf8'));
        if (serverFinal.v !== scramState.expectedServerSig) {
          throw new Error('SCRAM-SHA-256 服务端签名校验失败');
        }
        return;
      }
      throw new Error(`暂不支持该 PostgreSQL 认证方式（code=${authType}）`);
    };

    const handleRowDescription = (payload) => {
      if (payload.length < 2) {
        throw new Error('PostgreSQL RowDescription 载荷格式无效');
      }
      const count = payload.readInt16BE(0);
      if (count < 0 || count > MAX_PG_COLUMNS) {
        throw new Error('PostgreSQL RowDescription 列数越界');
      }
      columns = [];
      let idx = 2;
      for (let i = 0; i < count; i += 1) {
        const nul = payload.indexOf(0, idx);
        if (nul === -1 || nul + 1 + 18 > payload.length) {
          throw new Error('PostgreSQL RowDescription 字段边界异常');
        }
        const name = payload.subarray(idx, nul).toString('utf8');
        idx = nul + 1;
        // tableOID(4) + attrNum(2) + dataTypeOID(4) + typeSize(2) + typeMod(4) + formatCode(2)
        const dataTypeOid = payload.readUInt32BE(idx + 6);
        idx += 18;
        columns.push({ name, dataTypeOid });
      }
    };

    const handleDataRow = (payload) => {
      totalRowCount += 1;
      if (rows.length >= maxRows) return;
      if (payload.length < 2) {
        throw new Error('PostgreSQL DataRow 载荷格式无效');
      }
      const count = payload.readInt16BE(0);
      if (count < 0 || count > MAX_PG_COLUMNS) {
        throw new Error('PostgreSQL DataRow 列数越界');
      }
      let idx = 2;
      const row = {};
      for (let i = 0; i < count; i += 1) {
        if (idx + 4 > payload.length) {
          throw new Error('PostgreSQL DataRow 列长度越界');
        }
        const len = payload.readInt32BE(idx);
        idx += 4;
        const col = columns[i] || { name: `col_${i}`, dataTypeOid: 25 };
        if (len === -1) {
          row[col.name] = null;
        } else {
          if (len < 0 || idx + len > payload.length) {
            throw new Error('PostgreSQL DataRow 列数据长度非法');
          }
          const text = payload.subarray(idx, idx + len).toString('utf8');
          idx += len;
          row[col.name] = decodeCellValue(text, col.dataTypeOid);
        }
      }
      rows.push(row);
    };

    const processFrame = (typeChar, payload) => {
      if (typeChar === 'E') {
        throw parsePgErrorFields(payload);
      }
      if (typeChar === 'R') {
        handleAuth(payload);
        return;
      }
      if (typeChar === 'T') {
        handleRowDescription(payload);
        return;
      }
      if (typeChar === 'D') {
        handleDataRow(payload);
        return;
      }
      if (typeChar === 'C') {
        commandTag = payload.subarray(0, Math.max(0, payload.length - 1)).toString('utf8');
        return;
      }
      if (typeChar === 'Z') {
        if (phase === 'startup') {
          if (options.readOnly) {
            phase = 'set_readonly';
            socket.write(buildStringMessage('Q', 'SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY'));
            return;
          }
          phase = 'query';
          socket.write(buildStringMessage('Q', sql));
          return;
        }
        if (phase === 'set_readonly') {
          phase = 'query';
          columns = [];
          rows.length = 0;
          totalRowCount = 0;
          commandTag = '';
          socket.write(buildStringMessage('Q', sql));
          return;
        }
        finishSuccess({
          columns: columns.map((c) => c.name),
          rows,
          rowCount: rows.length,
          totalRows: totalRowCount,
          truncated: totalRowCount > maxRows,
          commandTag,
          changes: parseCommandAffectedRows(commandTag),
        });
      }
    };

    socket.on('data', (chunk) => {
      if (buffer.length + chunk.length > MAX_PG_BUFFER_BYTES) {
        finishError(new Error('PostgreSQL 响应缓冲区超出上限'));
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      try {
        while (buffer.length >= 5) {
          const typeChar = String.fromCharCode(buffer[0]);
          const msgLen = buffer.readInt32BE(1);
          if (msgLen < 4 || msgLen > MAX_PG_FRAME_BYTES) {
            throw new Error(`PostgreSQL 协议帧长度非法：${msgLen}`);
          }
          if (buffer.length < 1 + msgLen) break;
          const payload = buffer.subarray(5, 1 + msgLen);
          buffer = buffer.subarray(1 + msgLen);
          processFrame(typeChar, payload);
          if (settled) break;
        }
      } catch (err) {
        finishError(err);
      }
    });

    socket.on('error', (err) => finishError(err));
    socket.on('close', () => {
      if (!settled) {
        finishError(new Error('PostgreSQL 连接意外关闭'));
      }
    });

    socket.write(
      buildStartupMessage({
        user: conn.user || 'postgres',
        database: conn.database || conn.user || 'postgres',
        client_encoding: 'UTF8',
      })
    );
  });
}
