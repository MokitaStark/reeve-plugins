import { execFile } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

const MAX_PROTO_BYTES = 1024 * 1024;
const DEFAULT_MAX_FILES = 200;
const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.reeve',
  'dist',
  'build',
  'vendor',
  'target',
  '.venv',
  'coverage',
  '.next',
]);

let pluginContext = null;
const protoSnapshotCache = new Map();

function projectRootFrom(ctx) {
  return ctx?.project?.rootPath || pluginContext?.project?.rootPath || '';
}

function toPosixPath(p) {
  return String(p || '').split(path.sep).join('/');
}

function clampInt(raw, fallback, min, max) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), min), max);
}

// =========================
// 路径与目标地址安全边界
// =========================

export function resolveInsideWorkspace(rootPath, subPath = '.') {
  if (!rootPath || !String(rootPath).trim()) {
    throw new Error('缺少项目工作区路径 context.project.rootPath');
  }
  const rawSub = String(subPath || '.').trim();
  if (rawSub.includes('\0') || String(rootPath).includes('\0')) {
    throw new Error('路径包含非法空字节');
  }
  const base = path.resolve(String(rootPath));
  const resolved = path.resolve(base, rawSub);
  const rel = path.relative(base, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('不允许访问项目工作区之外的路径');
  }
  const realRoot = existsSync(base) ? realpathSync(base) : base;

  const segments = toPosixPath(rel).split('/').filter((s) => s && s !== '.');
  let cur = base;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (err?.code === 'ENOENT') throw new Error(`路径不存在：${toPosixPath(rel)}`);
      throw err;
    }
    if (st.isSymbolicLink()) {
      let realTarget;
      try {
        realTarget = realpathSync(cur);
      } catch {
        throw new Error('不允许通过符号链接访问项目工作区之外的路径');
      }
      const relReal = path.relative(realRoot, realTarget);
      if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
        throw new Error('不允许通过符号链接访问项目工作区之外的路径');
      }
    }
  }
  const finalReal = realpathSync(resolved);
  const finalRel = path.relative(realRoot, finalReal);
  if (finalRel.startsWith('..') || path.isAbsolute(finalRel)) {
    throw new Error('不允许通过符号链接访问项目工作区之外的路径');
  }
  return { base, resolved: finalReal, relative: toPosixPath(rel || '.') };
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
  if (h.startsWith('169.254.') || h.startsWith('0.')) return true;
  if (/^fe[89ab][0-9a-f]:/i.test(h) || h.startsWith('::ffff:')) return true;
  return false;
}

export function validateGrpcTarget(rawTarget) {
  const target = String(rawTarget || '').trim();
  if (!target || target.startsWith('-') || /[\s\x00-\x1f\x7f\\\/@?]/.test(target)) {
    throw new Error('target 格式无效，请提供合法的 host:port（如 127.0.0.1:50051）');
  }
  let host = '';
  let portStr = '';
  if (target.startsWith('[')) {
    const m = target.match(/^(\[[^\]]+\]):(\d{1,5})$/);
    if (!m) throw new Error('IPv6 gRPC 目标格式应为 [host]:port');
    host = m[1];
    portStr = m[2];
  } else {
    const idx = target.lastIndexOf(':');
    if (idx <= 0) throw new Error('target 必须包含端口号，格式为 host:port');
    host = target.slice(0, idx);
    portStr = target.slice(idx + 1);
  }
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('gRPC 端口号必须在 1~65535 之间');
  }
  if (isBlockedMetadataOrLinkLocalHost(host)) {
    throw new Error('target 禁止指向云厂商元数据地址或保留地址');
  }
  return `${host}:${port}`;
}

export function validateGrpcSymbol(rawSymbol) {
  const sym = String(rawSymbol || '').trim();
  if (!sym) return '';
  if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(sym) || sym.length > 256) {
    throw new Error('symbol 格式无效（仅允许字母、数字、下划线与点号）');
  }
  return sym;
}

// =========================
// 零依赖 Protobuf (.proto) 词法器与递归下降解析器
// =========================

function stripProtoComments(source) {
  const text = String(source || '');
  let out = '';
  let i = 0;
  let quote = '';
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < text.length) {
        out += text[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote || ch === '\n') quote = '';
      i += 1;
      continue;
    }
    if (ch === '"' || ch === '\'') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < text.length) {
        if (text[i] === '*' && text[i + 1] === '/') {
          out += '  ';
          i += 2;
          break;
        }
        out += text[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function tokenizeProto(source) {
  const text = stripProtoComments(source);
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\uFEFF') {
      i += 1;
      continue;
    }
    if (ch === '"' || ch === '\'') {
      const q = ch;
      let j = i + 1;
      let val = '';
      while (j < text.length) {
        if (text[j] === '\\' && j + 1 < text.length) {
          val += text[j + 1];
          j += 2;
          continue;
        }
        if (text[j] === q) {
          j += 1;
          break;
        }
        val += text[j];
        j += 1;
      }
      tokens.push({ type: 'STRING', value: val });
      i = j;
      continue;
    }
    if ('{};=()<>[].,'.includes(ch)) {
      tokens.push({ type: 'PUNCT', value: ch });
      i += 1;
      continue;
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      let j = i + 1;
      while (j < text.length && /[0-9a-fA-FxX._-]/.test(text[j])) j += 1;
      tokens.push({ type: 'NUMBER', value: text.slice(i, j) });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) j += 1;
      tokens.push({ type: 'IDENT', value: text.slice(i, j) });
      i = j;
      continue;
    }
    i += 1;
  }
  return tokens;
}

export function parseProtoFile(source, fileLabel = '') {
  const tokens = tokenizeProto(source);
  let pos = 0;

  const peek = (o = 0) => tokens[pos + o] || null;
  const next = () => tokens[pos++] || null;
  const isPunct = (v, o = 0) => peek(o)?.type === 'PUNCT' && peek(o)?.value === v;
  const isIdent = (v, o = 0) => peek(o)?.type === 'IDENT' && (v === undefined || peek(o)?.value === v);

  function skipBlock() {
    if (!isPunct('{')) return;
    let depth = 0;
    while (pos < tokens.length) {
      const t = next();
      if (t.type === 'PUNCT' && t.value === '{') depth += 1;
      else if (t.type === 'PUNCT' && t.value === '}') {
        depth -= 1;
        if (depth <= 0) break;
      }
    }
  }

  function skipUntilSemicolon() {
    while (pos < tokens.length) {
      if (isPunct('{')) {
        skipBlock();
        continue;
      }
      const t = next();
      if (t.type === 'PUNCT' && t.value === ';') break;
    }
  }

  function skipBrackets() {
    if (!isPunct('[')) return;
    let depth = 0;
    while (pos < tokens.length) {
      const t = next();
      if (t.type === 'PUNCT' && t.value === '[') depth += 1;
      else if (t.type === 'PUNCT' && t.value === ']') {
        depth -= 1;
        if (depth <= 0) break;
      }
    }
  }

  function readQualifiedName() {
    let name = '';
    if (isPunct('.')) {
      name += '.';
      next();
    }
    while (pos < tokens.length) {
      if (peek()?.type === 'IDENT') {
        name += next().value;
        if (isPunct('.')) {
          name += '.';
          next();
          continue;
        }
      }
      break;
    }
    return name;
  }

  let syntax = '';
  let packageName = '';
  const imports = [];
  const services = [];
  const messages = [];
  const enums = [];
  const issues = [];

  function qualify(prefix, name) {
    return prefix ? `${prefix}.${name}` : name;
  }

  function parseReservedNumbersAndNames(reservedNumbers, reservedNames) {
    while (pos < tokens.length && !isPunct(';')) {
      if (peek()?.type === 'STRING') {
        reservedNames.add(next().value);
      } else if (peek()?.type === 'NUMBER') {
        const startNum = Number(next().value);
        if (isIdent('to')) {
          next();
          const endTok = next();
          const endNum = endTok?.value === 'max' ? startNum + 50 : Number(endTok?.value);
          if (Number.isInteger(startNum) && Number.isInteger(endNum)) {
            const cappedEnd = Math.min(endNum, startNum + 200);
            for (let n = startNum; n <= cappedEnd; n += 1) reservedNumbers.add(n);
          }
        } else if (Number.isInteger(startNum)) {
          reservedNumbers.add(startNum);
        }
      } else {
        next();
      }
    }
    if (isPunct(';')) next();
  }

  function parseEnum(prefix) {
    const name = next()?.value;
    if (!name) return;
    const fullName = qualify(prefix, name);
    const values = [];
    const reservedNumbers = new Set();
    const reservedNames = new Set();

    if (isPunct('{')) {
      next();
      while (pos < tokens.length && !isPunct('}')) {
        if (isIdent('option') || isIdent('extensions')) {
          skipUntilSemicolon();
          continue;
        }
        if (isIdent('reserved')) {
          next();
          parseReservedNumbersAndNames(reservedNumbers, reservedNames);
          continue;
        }
        if (isPunct(';')) {
          next();
          continue;
        }
        if (peek()?.type === 'IDENT') {
          const valName = next().value;
          if (isPunct('=')) {
            next();
            const numTok = next();
            const num = Number(numTok?.value);
            if (isPunct('[')) skipBrackets();
            if (isPunct(';')) next();
            if (Number.isFinite(num)) values.push({ name: valName, number: num });
          } else {
            skipUntilSemicolon();
          }
          continue;
        }
        next();
      }
      if (isPunct('}')) next();
    }

    if (syntax === 'proto3' && values.length > 0 && !values.some((v) => v.number === 0)) {
      issues.push({
        file: fileLabel,
        severity: 'warning',
        code: 'proto3-enum-missing-zero',
        message: `proto3 枚举 ${fullName} 缺少值为 0 的默认枚举项`,
      });
    }

    enums.push({
      file: fileLabel,
      package: packageName,
      name,
      fullName,
      values,
      reservedNumbers: [...reservedNumbers].sort((a, b) => a - b),
      reservedNames: [...reservedNames].sort(),
    });
  }

  function parseMessage(prefix) {
    const name = next()?.value;
    if (!name) return;
    const fullName = qualify(prefix, name);
    const fields = [];
    const reservedNumbers = new Set();
    const reservedNames = new Set();
    const seenNumbers = new Map();

    const recordField = (field) => {
      if (seenNumbers.has(field.number)) {
        issues.push({
          file: fileLabel,
          severity: 'error',
          code: 'duplicate-field-number',
          message: `Message ${fullName} 字段编号 ${field.number} 在 "${seenNumbers.get(field.number)}" 与 "${field.name}" 间重复`,
        });
      } else {
        seenNumbers.set(field.number, field.name);
      }
      fields.push(field);
    };

    function parseMessageBody(inOneof = null) {
      if (!isPunct('{')) return;
      next();
      while (pos < tokens.length && !isPunct('}')) {
        if (isPunct(';')) {
          next();
          continue;
        }
        if (isIdent('option') || isIdent('extensions') || isIdent('extend')) {
          skipUntilSemicolon();
          continue;
        }
        if (isIdent('reserved')) {
          next();
          parseReservedNumbersAndNames(reservedNumbers, reservedNames);
          continue;
        }
        if (isIdent('message')) {
          next();
          parseMessage(fullName);
          continue;
        }
        if (isIdent('enum')) {
          next();
          parseEnum(fullName);
          continue;
        }
        if (isIdent('oneof')) {
          next();
          const oneofName = next()?.value || 'oneof';
          parseMessageBody(oneofName);
          continue;
        }

        // map<K, V> field_name = N;
        if (isIdent('map') && isPunct('<', 1)) {
          next();
          next(); // <
          const keyType = readQualifiedName();
          if (isPunct(',')) next();
          const valType = readQualifiedName();
          if (isPunct('>')) next();
          const fieldName = next()?.value;
          if (isPunct('=')) next();
          const num = Number(next()?.value);
          if (isPunct('[')) skipBrackets();
          if (isPunct(';')) next();
          if (fieldName && Number.isInteger(num)) {
            recordField({
              name: fieldName,
              number: num,
              type: `map<${keyType}, ${valType}>`,
              cardinality: 'map',
              oneof: inOneof,
            });
          }
          continue;
        }

        // 普通字段：[repeated|optional|required] Type name = number [opts];
        let cardinality = 'singular';
        if (isIdent('repeated') || isIdent('optional') || isIdent('required')) {
          cardinality = next().value;
        }
        const fieldType = readQualifiedName();
        const fieldName = peek()?.type === 'IDENT' ? next().value : '';
        if (fieldName && isPunct('=')) {
          next();
          const num = Number(next()?.value);
          if (isPunct('[')) skipBrackets();
          if (isPunct(';')) next();
          if (Number.isInteger(num)) {
            recordField({
              name: fieldName,
              number: num,
              type: fieldType,
              cardinality,
              oneof: inOneof,
            });
          }
          continue;
        }
        skipUntilSemicolon();
      }
      if (isPunct('}')) next();
    }

    parseMessageBody(null);

    for (const f of fields) {
      if (reservedNumbers.has(f.number)) {
        issues.push({
          file: fileLabel,
          severity: 'error',
          code: 'reserved-number-used',
          message: `Message ${fullName} 字段 "${f.name}" 使用了已 reserved 的编号 ${f.number}`,
        });
      }
      if (reservedNames.has(f.name)) {
        issues.push({
          file: fileLabel,
          severity: 'error',
          code: 'reserved-name-used',
          message: `Message ${fullName} 字段 "${f.name}" 使用了已 reserved 的字段名`,
        });
      }
    }

    messages.push({
      file: fileLabel,
      package: packageName,
      name,
      fullName,
      fields,
      reservedNumbers: [...reservedNumbers].sort((a, b) => a - b),
      reservedNames: [...reservedNames].sort(),
    });
  }

  function parseService() {
    const name = next()?.value;
    if (!name) return;
    const fullName = qualify(packageName, name);
    const methods = [];

    if (isPunct('{')) {
      next();
      while (pos < tokens.length && !isPunct('}')) {
        if (isPunct(';')) {
          next();
          continue;
        }
        if (isIdent('option')) {
          skipUntilSemicolon();
          continue;
        }
        if (isIdent('rpc')) {
          next();
          const rpcName = next()?.value || '';
          let clientStreaming = false;
          let serverStreaming = false;
          let requestType = '';
          let responseType = '';

          if (isPunct('(')) {
            next();
            if (isIdent('stream')) {
              clientStreaming = true;
              next();
            }
            requestType = readQualifiedName();
            if (isPunct(')')) next();
          }
          if (isIdent('returns')) next();
          if (isPunct('(')) {
            next();
            if (isIdent('stream')) {
              serverStreaming = true;
              next();
            }
            responseType = readQualifiedName();
            if (isPunct(')')) next();
          }
          if (isPunct('{')) skipBlock();
          if (isPunct(';')) next();

          const streamMode =
            clientStreaming && serverStreaming
              ? 'bidi_streaming'
              : clientStreaming
                ? 'client_streaming'
                : serverStreaming
                  ? 'server_streaming'
                  : 'unary';

          if (rpcName) {
            methods.push({
              name: rpcName,
              requestType,
              responseType,
              clientStreaming,
              serverStreaming,
              streamMode,
            });
          }
          continue;
        }
        next();
      }
      if (isPunct('}')) next();
    }

    services.push({
      file: fileLabel,
      package: packageName,
      name,
      fullName,
      methods,
    });
  }

  while (pos < tokens.length) {
    if (isIdent('syntax')) {
      next();
      if (isPunct('=')) next();
      syntax = next()?.value || '';
      if (isPunct(';')) next();
      continue;
    }
    if (isIdent('edition')) {
      next();
      if (isPunct('=')) next();
      syntax = `edition-${next()?.value || ''}`;
      if (isPunct(';')) next();
      continue;
    }
    if (isIdent('package')) {
      next();
      packageName = readQualifiedName();
      if (isPunct(';')) next();
      continue;
    }
    if (isIdent('import')) {
      next();
      if (isIdent('public') || isIdent('weak')) next();
      const imp = next()?.value;
      if (imp) imports.push(imp);
      if (isPunct(';')) next();
      continue;
    }
    if (isIdent('option') || isIdent('extend')) {
      skipUntilSemicolon();
      continue;
    }
    if (isIdent('service')) {
      next();
      parseService();
      continue;
    }
    if (isIdent('message')) {
      next();
      parseMessage(packageName);
      continue;
    }
    if (isIdent('enum')) {
      next();
      parseEnum(packageName);
      continue;
    }
    next();
  }

  if (!syntax) {
    issues.push({
      file: fileLabel,
      severity: 'warning',
      code: 'missing-syntax',
      message: '未显式声明 syntax = "proto3" 或 "proto2"（默认按 proto2 处理）',
    });
  }

  return { file: fileLabel, syntax: syntax || 'proto2(implicit)', package: packageName, imports, services, messages, enums, issues };
}

async function collectProtoFiles(rootPath, protoPath = '.', maxFiles = DEFAULT_MAX_FILES) {
  const target = resolveInsideWorkspace(rootPath, protoPath);
  const st = await stat(target.resolved);
  const files = [];

  if (st.isFile()) {
    files.push(target.resolved);
  } else if (st.isDirectory()) {
    async function walk(dir) {
      if (files.length >= maxFiles) return;
      const entries = await readdir(dir, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const e of entries) {
        if (files.length >= maxFiles) break;
        if (e.isSymbolicLink()) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (IGNORED_DIRS.has(e.name)) continue;
          await walk(full);
        } else if (e.isFile() && e.name.toLowerCase().endsWith('.proto')) {
          files.push(full);
        }
      }
    }
    await walk(target.resolved);
  }

  return { target, files };
}

async function parseProtoBundle(rootPath, protoPath = '.', maxFiles = DEFAULT_MAX_FILES) {
  const { target, files } = await collectProtoFiles(rootPath, protoPath, maxFiles);
  const parsedFiles = [];
  const allServices = [];
  const allMessages = [];
  const allEnums = [];
  const allIssues = [];

  for (const f of files) {
    const fst = await stat(f);
    if (fst.size > MAX_PROTO_BYTES) continue;
    const rel = toPosixPath(path.relative(target.base, f));
    const text = await readFile(f, 'utf8');
    const parsed = parseProtoFile(text, rel);
    parsedFiles.push(parsed);
    allServices.push(...parsed.services);
    allMessages.push(...parsed.messages);
    allEnums.push(...parsed.enums);
    allIssues.push(...parsed.issues);
  }

  return {
    scopePath: target.relative,
    fileCount: parsedFiles.length,
    parsedFiles,
    services: allServices,
    messages: allMessages,
    enums: allEnums,
    issues: allIssues,
  };
}

function diffProtoBundles(baseBundle, targetBundle) {
  const breakingChanges = [];
  const nonBreakingChanges = [];

  // 1. Service & RPC 兼容性比对
  const baseSvcMap = new Map(baseBundle.services.map((s) => [s.fullName, s]));
  const targetSvcMap = new Map(targetBundle.services.map((s) => [s.fullName, s]));
  for (const [svcName, oldSvc] of baseSvcMap.entries()) {
    const newSvc = targetSvcMap.get(svcName);
    if (!newSvc) {
      breakingChanges.push({
        rule: 'service-removed',
        severity: 'critical',
        location: svcName,
        message: `gRPC Service "${svcName}" 被删除`,
      });
      continue;
    }
    const oldRpcs = new Map(oldSvc.methods.map((m) => [m.name, m]));
    const newRpcs = new Map(newSvc.methods.map((m) => [m.name, m]));
    for (const [rpcName, oldRpc] of oldRpcs.entries()) {
      const newRpc = newRpcs.get(rpcName);
      if (!newRpc) {
        breakingChanges.push({
          rule: 'rpc-removed',
          severity: 'critical',
          location: `${svcName}/${rpcName}`,
          message: `RPC 方法 "${svcName}/${rpcName}" 被删除`,
        });
        continue;
      }
      if (oldRpc.requestType !== newRpc.requestType) {
        breakingChanges.push({
          rule: 'rpc-request-type-changed',
          severity: 'critical',
          location: `${svcName}/${rpcName}`,
          message: `RPC 请求类型由 ${oldRpc.requestType} 变更为 ${newRpc.requestType}`,
        });
      }
      if (oldRpc.responseType !== newRpc.responseType) {
        breakingChanges.push({
          rule: 'rpc-response-type-changed',
          severity: 'critical',
          location: `${svcName}/${rpcName}`,
          message: `RPC 响应类型由 ${oldRpc.responseType} 变更为 ${newRpc.responseType}`,
        });
      }
      if (oldRpc.streamMode !== newRpc.streamMode) {
        breakingChanges.push({
          rule: 'rpc-streaming-changed',
          severity: 'critical',
          location: `${svcName}/${rpcName}`,
          message: `RPC 流式签名由 ${oldRpc.streamMode} 变更为 ${newRpc.streamMode}`,
        });
      }
    }
    for (const rpcName of newRpcs.keys()) {
      if (!oldRpcs.has(rpcName)) {
        nonBreakingChanges.push({ rule: 'rpc-added', location: `${svcName}/${rpcName}`, message: `新增 RPC 方法 ${rpcName}` });
      }
    }
  }
  for (const svcName of targetSvcMap.keys()) {
    if (!baseSvcMap.has(svcName)) {
      nonBreakingChanges.push({ rule: 'service-added', location: svcName, message: `新增 Service ${svcName}` });
    }
  }

  // 2. Message 字段编号、类型、名称与基数比对
  const baseMsgMap = new Map(baseBundle.messages.map((m) => [m.fullName, m]));
  const targetMsgMap = new Map(targetBundle.messages.map((m) => [m.fullName, m]));
  for (const [msgName, oldMsg] of baseMsgMap.entries()) {
    const newMsg = targetMsgMap.get(msgName);
    if (!newMsg) {
      breakingChanges.push({
        rule: 'message-removed',
        severity: 'critical',
        location: msgName,
        message: `Message "${msgName}" 被删除`,
      });
      continue;
    }
    const oldByNum = new Map(oldMsg.fields.map((f) => [f.number, f]));
    const newByNum = new Map(newMsg.fields.map((f) => [f.number, f]));
    const newReservedNums = new Set(newMsg.reservedNumbers);

    for (const [num, oldF] of oldByNum.entries()) {
      const newF = newByNum.get(num);
      if (!newF) {
        const isReserved = newReservedNums.has(num);
        breakingChanges.push({
          rule: isReserved ? 'field-removed' : 'field-removed-without-reserved',
          severity: isReserved ? 'high' : 'critical',
          location: `${msgName}#${num}`,
          message: isReserved
            ? `Message ${msgName} 删除了字段 "${oldF.name}" (#${num}，已加入 reserved)`
            : `Message ${msgName} 删除了字段 "${oldF.name}" (#${num}) 且未加入 reserved（存在未来编号复用导致线协议反序列化损坏风险）`,
        });
        continue;
      }
      if (oldF.type !== newF.type) {
        breakingChanges.push({
          rule: 'field-type-changed',
          severity: 'critical',
          location: `${msgName}#${num}`,
          message: `字段编号 #${num} 类型由 ${oldF.type} 变更为 ${newF.type}`,
        });
      }
      if (oldF.name !== newF.name) {
        breakingChanges.push({
          rule: 'field-name-changed',
          severity: 'high',
          location: `${msgName}#${num}`,
          message: `字段编号 #${num} 名称由 "${oldF.name}" 改为 "${newF.name}"（破坏 ProtoJSON 与生成代码兼容性）`,
        });
      }
      if (oldF.cardinality !== newF.cardinality) {
        breakingChanges.push({
          rule: 'field-cardinality-changed',
          severity: 'critical',
          location: `${msgName}#${num}`,
          message: `字段 "${oldF.name}" (#${num}) 基数由 ${oldF.cardinality} 改为 ${newF.cardinality}`,
        });
      }
    }
    for (const [num, newF] of newByNum.entries()) {
      if (!oldByNum.has(num)) {
        nonBreakingChanges.push({
          rule: 'field-added',
          location: `${msgName}#${num}`,
          message: `Message ${msgName} 新增字段 ${newF.name} (${newF.type} = ${num})`,
        });
      }
    }
  }

  // 3. Enum 枚举值兼容性比对
  const baseEnumMap = new Map(baseBundle.enums.map((e) => [e.fullName, e]));
  const targetEnumMap = new Map(targetBundle.enums.map((e) => [e.fullName, e]));
  for (const [enumName, oldE] of baseEnumMap.entries()) {
    const newE = targetEnumMap.get(enumName);
    if (!newE) {
      breakingChanges.push({
        rule: 'enum-removed',
        severity: 'critical',
        location: enumName,
        message: `Enum "${enumName}" 被删除`,
      });
      continue;
    }
    const newByName = new Map(newE.values.map((v) => [v.name, v.number]));
    for (const oldVal of oldE.values) {
      if (!newByName.has(oldVal.name)) {
        breakingChanges.push({
          rule: 'enum-value-removed',
          severity: 'critical',
          location: `${enumName}.${oldVal.name}`,
          message: `枚举 ${enumName} 删除了值 "${oldVal.name}" (=${oldVal.number})`,
        });
      } else if (newByName.get(oldVal.name) !== oldVal.number) {
        breakingChanges.push({
          rule: 'enum-number-changed',
          severity: 'critical',
          location: `${enumName}.${oldVal.name}`,
          message: `枚举值 ${enumName}.${oldVal.name} 编号由 ${oldVal.number} 变更为 ${newByName.get(oldVal.name)}`,
        });
      }
    }
  }

  return { breakingChanges, nonBreakingChanges };
}

function runGrpcurlExec(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(
      'grpcurl',
      args,
      { timeout: timeoutMs, maxBuffer: 1024 * 1024, env: process.env },
      (err, stdout, stderr) => {
        if (err) {
          if (err.code === 'ENOENT') {
            reject(new Error('本机未检测到 grpcurl CLI，请先安装 grpcurl（如 brew install grpcurl）后再执行反射探测'));
            return;
          }
          const detail = String(stderr || err.message || '').trim().slice(0, 400);
          reject(new Error(`grpcurl 执行失败：${detail}`));
          return;
        }
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      },
    );
  });
}

function quickCountTopProtoDirs(rootPath) {
  if (!rootPath || !existsSync(rootPath)) return { hasProtoDir: false, hint: '' };
  const candidates = ['proto', 'protos', 'api', 'idl'];
  for (const name of candidates) {
    const p = path.join(rootPath, name);
    try {
      if (lstatSync(p).isDirectory()) return { hasProtoDir: true, hint: `${name}/` };
    } catch {
      // 忽略
    }
  }
  try {
    const entries = readdirSync(rootPath);
    const protoFile = entries.find((e) => e.endsWith('.proto'));
    if (protoFile) return { hasProtoDir: true, hint: protoFile };
  } catch {
    // 忽略
  }
  return { hasProtoDir: false, hint: '' };
}

function buildPanelView(hintInfo, snapshot, state = {}) {
  const cached = snapshot || state.lastSnapshot || null;
  const badgeText = cached
    ? `${cached.serviceCount} 服务 / ${cached.rpcCount} RPC`
    : hintInfo.hasProtoDir
      ? `发现 ${hintInfo.hint}`
      : '待扫描';

  return {
    badgeText,
    state: { ...state, ...(cached ? { lastSnapshot: cached } : {}) },
    view: {
      type: 'column',
      gap: 10,
      children: [
        {
          type: 'row',
          gap: 8,
          align: 'center',
          children: [
            { type: 'text', text: 'gRPC / Protobuf 契约守卫', size: 'xs', tone: 'muted', grow: 1 },
            { type: 'badge', text: badgeText, tone: cached?.issueCount > 0 ? 'warning' : 'accent' },
          ],
        },
        {
          type: 'row',
          gap: 8,
          children: [
            {
              type: 'stat',
              grow: 1,
              label: 'Proto 文件 / Service',
              value: cached ? `${cached.fileCount} / ${cached.serviceCount}` : '- / -',
              meta: hintInfo.hint ? `入口提示：${hintInfo.hint}` : '支持 proto2 / proto3',
              tone: 'accent',
            },
            {
              type: 'stat',
              grow: 1,
              label: 'RPC / Message 数量',
              value: cached ? `${cached.rpcCount} / ${cached.messageCount}` : '- / -',
              meta: cached ? `结构问题：${cached.issueCount}` : '纯本地零依赖解析',
              tone: cached && cached.issueCount > 0 ? 'warning' : 'success',
            },
          ],
        },
        {
          type: 'button',
          label: '扫描项目 .proto 定义',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'scan_protos' },
        },
        {
          type: 'card',
          title: '快捷契约治理指令',
          subtitle: '一键填入对话输入框',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '检测 Protobuf 向后不兼容变更',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 plugin_grpc__check_breaking_changes 对比新旧两个 .proto 版本并列出所有破坏性变更：',
              },
            },
            {
              type: 'button',
              label: '反射探测本地 gRPC 服务',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 plugin_grpc__reflect_endpoint 对本地 gRPC 端口（如 127.0.0.1:50051，plaintext: true）执行只读 list 反射探测。',
              },
            },
          ],
        },
      ],
    },
  };
}

export async function activate(context) {
  pluginContext = context || null;
}

export async function deactivate() {
  pluginContext = null;
  protoSnapshotCache.clear();
}

export const tools = {
  async parse_protos(args = {}, context = {}) {
    const rootPath = projectRootFrom(context);
    const maxFiles = clampInt(args.maxFiles, DEFAULT_MAX_FILES, 1, 500);
    const bundle = await parseProtoBundle(rootPath, args.protoPath || '.', maxFiles);
    const rpcCount = bundle.services.reduce((sum, s) => sum + s.methods.length, 0);

    return {
      ok: true,
      scopePath: bundle.scopePath,
      summary: {
        fileCount: bundle.fileCount,
        serviceCount: bundle.services.length,
        rpcCount,
        messageCount: bundle.messages.length,
        enumCount: bundle.enums.length,
        issueCount: bundle.issues.length,
      },
      issues: bundle.issues.slice(0, 100),
      services: bundle.services.slice(0, 100),
      messages: bundle.messages.slice(0, 120),
      enums: bundle.enums.slice(0, 100),
    };
  },

  async list_services(args = {}, context = {}) {
    const rootPath = projectRootFrom(context);
    const bundle = await parseProtoBundle(rootPath, args.protoPath || '.', DEFAULT_MAX_FILES);
    const q = String(args.query || '').trim().toLowerCase();
    const pkgFilter = String(args.packageName || '').trim();

    const rows = [];
    for (const svc of bundle.services) {
      if (pkgFilter && svc.package !== pkgFilter) continue;
      for (const m of svc.methods) {
        const hay = `${svc.fullName} ${m.name} ${m.requestType} ${m.responseType}`.toLowerCase();
        if (q && !hay.includes(q)) continue;
        rows.push({
          file: svc.file,
          package: svc.package,
          service: svc.fullName,
          rpc: m.name,
          streamMode: m.streamMode,
          requestType: m.requestType,
          responseType: m.responseType,
        });
      }
    }

    return {
      ok: true,
      scopePath: bundle.scopePath,
      serviceCount: bundle.services.length,
      matchedRpcCount: rows.length,
      rpcs: rows.slice(0, 200),
    };
  },

  async check_breaking_changes(args = {}, context = {}) {
    const rootPath = projectRootFrom(context);
    const baseBundle = await parseProtoBundle(rootPath, args.basePath, DEFAULT_MAX_FILES);
    const targetBundle = await parseProtoBundle(rootPath, args.targetPath, DEFAULT_MAX_FILES);
    const { breakingChanges, nonBreakingChanges } = diffProtoBundles(baseBundle, targetBundle);

    return {
      ok: true,
      basePath: baseBundle.scopePath,
      targetPath: targetBundle.scopePath,
      hasBreakingChanges: breakingChanges.length > 0,
      summary: {
        breakingCount: breakingChanges.length,
        nonBreakingCount: nonBreakingChanges.length,
        baseFileCount: baseBundle.fileCount,
        targetFileCount: targetBundle.fileCount,
      },
      breakingChanges: breakingChanges.slice(0, 150),
      nonBreakingChanges: nonBreakingChanges.slice(0, 150),
    };
  },

  async reflect_endpoint(args = {}, _context = {}) {
    const target = validateGrpcTarget(args.target);
    const action = args.action === 'describe' ? 'describe' : 'list';
    const symbol = validateGrpcSymbol(args.symbol);
    const timeoutMs = clampInt(args.timeoutMs, 8000, 500, 25000);

    const cliArgs = [];
    if (args.plaintext) cliArgs.push('-plaintext');
    cliArgs.push('-connect-timeout', String(Math.max(1, Math.ceil(timeoutMs / 1000))));
    cliArgs.push(target, action);
    if (symbol) cliArgs.push(symbol);

    const { stdout } = await runGrpcurlExec(cliArgs, timeoutMs);
    const lines = stdout
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);

    return {
      ok: true,
      target,
      action,
      symbol: symbol || null,
      items: action === 'list' ? lines : undefined,
      output: stdout.trim().slice(0, 16000),
    };
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const rootPath = projectRootFrom(ctx);
      const hint = quickCountTopProtoDirs(rootPath);
      const snap = protoSnapshotCache.get(rootPath) || null;
      return buildPanelView(hint, snap, ctx.state || {});
    },

    async action(handler, _payload = {}, ctx = {}) {
      const rootPath = projectRootFrom(ctx);
      if (handler === 'scan_protos') {
        const res = await tools.parse_protos({}, ctx);
        const snap = {
          fileCount: res.summary.fileCount,
          serviceCount: res.summary.serviceCount,
          rpcCount: res.summary.rpcCount,
          messageCount: res.summary.messageCount,
          issueCount: res.summary.issueCount,
        };
        protoSnapshotCache.set(rootPath, snap);
        return {
          state: { ...(ctx.state || {}), lastSnapshot: snap },
          toast: `已扫描 ${snap.fileCount} 个 .proto：${snap.serviceCount} 个服务、${snap.rpcCount} 个 RPC（${snap.issueCount} 项结构告警）`,
        };
      }
      return { state: ctx.state || {} };
    },
  },
};
