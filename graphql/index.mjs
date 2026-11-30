import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

const MAX_SDL_FILE_BYTES = 1024 * 1024;
const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const BUILTIN_SCALARS = new Set(['Int', 'Float', 'String', 'Boolean', 'ID']);
const SENSITIVE_KEY_RE =
  /(password|passwd|secret|token|api[_-]?key|authorization|cookie|session|private[_-]?key|credential)/i;

const DEFAULT_SDL_CANDIDATES = [
  'schema.graphql',
  'schema.gql',
  'graphql/schema.graphql',
  'src/schema.graphql',
  'api/schema.graphql',
  'graphql',
];

const INTROSPECTION_QUERY = `
query ReeveIntrospection {
  __schema {
    queryType { name }
    mutationType { name }
    subscriptionType { name }
    types {
      kind
      name
      description
      fields(includeDeprecated: true) {
        name
        isDeprecated
        args {
          name
          defaultValue
          type { kind name ofType { kind name ofType { kind name ofType { kind name } } } }
        }
        type { kind name ofType { kind name ofType { kind name ofType { kind name } } } }
      }
      inputFields {
        name
        defaultValue
        type { kind name ofType { kind name ofType { kind name ofType { kind name } } } }
      }
      enumValues(includeDeprecated: true) { name isDeprecated }
      possibleTypes { name }
      interfaces { name }
    }
  }
}
`;

let pluginContext = null;
const schemaSnapshotCache = new Map();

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
// SSRF 与 HTTP 安全基建
// =========================

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost');
}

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
  if (h.startsWith('169.254.') || h.startsWith('0.')) return true;
  if (/^fe[89ab][0-9a-f]:/i.test(h) || h.startsWith('::ffff:')) return true;
  return false;
}

export function assertSafeHttpEndpoint(rawUrl, label = 'GRAPHQL_ENDPOINT') {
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
  if (u.protocol === 'https:') return u.toString();
  if (u.protocol === 'http:' && isLoopbackHost(host)) return u.toString();
  throw new Error(`${label} 仅支持 HTTPS（仅本机回环地址允许 HTTP）`);
}

function redactText(text) {
  let msg = String(text || '');
  for (const envKey of ['GRAPHQL_AUTH_TOKEN', 'GRAPHQL_API_KEY', 'GRAPHQL_AUTH_HEADER']) {
    const val = String(process.env[envKey] || '').trim();
    if (val.length >= 4) msg = msg.split(val).join('***');
  }
  return msg
    .replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]+/gi, '$1***')
    .replace(/(Basic\s+)[A-Za-z0-9+/=]+/gi, '$1***')
    .replace(/((?:token|api[_-]?key|secret|password)\s*[=:]\s*)[^\s'",;]+/gi, '$1***');
}

export function redactObject(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map((item) => redactObject(item, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : redactObject(v, depth + 1);
    }
    return out;
  }
  return typeof value === 'string' ? redactText(value) : value;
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

// =========================
// 工作区路径安全边界
// =========================

export function resolveInsideWorkspace(rootPath, subPath) {
  if (!rootPath || !String(rootPath).trim()) {
    throw new Error('缺少项目工作区路径 context.project.rootPath');
  }
  const rawSub = String(subPath ?? '').trim();
  if (!rawSub) throw new Error('路径不能为空');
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

function discoverDefaultSchema(rootPath) {
  if (!rootPath || !existsSync(rootPath)) return null;
  for (const cand of DEFAULT_SDL_CANDIDATES) {
    try {
      const r = resolveInsideWorkspace(rootPath, cand);
      const st = lstatSync(r.resolved);
      if (st.isFile() || st.isDirectory()) return r;
    } catch {
      // 忽略不存在候选
    }
  }
  return null;
}

async function readSdlSources(rootPath, schemaPath) {
  const target = schemaPath ? resolveInsideWorkspace(rootPath, schemaPath) : discoverDefaultSchema(rootPath);
  if (!target) {
    throw new Error('未在项目中自动发现 .graphql / .gql 文件，请通过 schemaPath 指定工作区相对路径');
  }
  const st = await stat(target.resolved);
  const files = [];

  if (st.isFile()) {
    files.push(target.resolved);
  } else if (st.isDirectory()) {
    async function walk(dir) {
      const entries = await readdir(dir, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const e of entries) {
        if (e.isSymbolicLink()) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name === 'node_modules' || e.name === '.git') continue;
          await walk(full);
        } else if (e.isFile()) {
          const ext = path.extname(e.name).toLowerCase();
          if (ext === '.graphql' || ext === '.gql') files.push(full);
        }
      }
    }
    await walk(target.resolved);
  }

  if (files.length === 0) {
    throw new Error(`指定路径下未找到 .graphql / .gql 文件：${target.relative}`);
  }

  const contents = [];
  for (const f of files.slice(0, 100)) {
    const fst = await stat(f);
    if (fst.size > MAX_SDL_FILE_BYTES) {
      throw new Error(`SDL 文件超过 1MB 安全上限：${toPosixPath(path.relative(target.base, f))}`);
    }
    contents.push(await readFile(f, 'utf8'));
  }

  return {
    sourcePath: target.relative,
    fileCount: files.length,
    sdl: contents.join('\n\n'),
  };
}

// =========================
// 零依赖 GraphQL 词法器、SDL 解析器与只读 Query 门禁
// =========================

function tokenizeGraphQL(source) {
  const text = String(source || '');
  const tokens = [];
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    // 空白与逗号（GraphQL 中逗号为空白分隔符）
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === ',' || ch === '\uFEFF') {
      i += 1;
      continue;
    }
    // 注释
    if (ch === '#') {
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    // 三引号块字符串 """..."""
    if (text.slice(i, i + 3) === '"""') {
      let j = i + 3;
      while (j < text.length) {
        if (text[j] === '\\' && text.slice(j + 1, j + 4) === '"""') {
          j += 4;
          continue;
        }
        if (text.slice(j, j + 3) === '"""') {
          j += 3;
          break;
        }
        j += 1;
      }
      tokens.push({ type: 'STRING', value: text.slice(i + 3, Math.max(i + 3, j - 3)) });
      i = j;
      continue;
    }
    // 单行字符串 "..."
    if (ch === '"') {
      let j = i + 1;
      let val = '';
      while (j < text.length) {
        if (text[j] === '\\' && j + 1 < text.length) {
          val += text[j + 1];
          j += 2;
          continue;
        }
        if (text[j] === '"' || text[j] === '\n') {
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
    // 展开运算符 ...
    if (text.slice(i, i + 3) === '...') {
      tokens.push({ type: 'PUNCT', value: '...' });
      i += 3;
      continue;
    }
    if ('!$():=@[]{|}&'.includes(ch)) {
      tokens.push({ type: 'PUNCT', value: ch });
      i += 1;
      continue;
    }
    // 数字
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      let j = i + 1;
      while (j < text.length && /[0-9.eE+-]/.test(text[j])) j += 1;
      tokens.push({ type: 'NUMBER', value: text.slice(i, j) });
      i = j;
      continue;
    }
    // 标识符
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) j += 1;
      tokens.push({ type: 'NAME', value: text.slice(i, j) });
      i = j;
      continue;
    }
    i += 1;
  }

  return tokens;
}

/**
 * 词法级硬拦截所有 mutation 与 subscription，严格保障 run_query 的 readOnly 语义。
 */
export function assertReadOnlyGraphQLDocument(queryText) {
  const tokens = tokenizeGraphQL(queryText);
  if (tokens.length === 0) {
    throw new Error('GraphQL 查询语句不能为空');
  }
  let braceDepth = 0;
  let parenDepth = 0;
  let hasOperation = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.type === 'PUNCT') {
      if (tok.value === '{') {
        if (braceDepth === 0 && parenDepth === 0) hasOperation = true;
        braceDepth += 1;
      } else if (tok.value === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
      } else if (tok.value === '(') {
        parenDepth += 1;
      } else if (tok.value === ')') {
        parenDepth = Math.max(0, parenDepth - 1);
      }
      continue;
    }
    if (braceDepth === 0 && parenDepth === 0 && tok.type === 'NAME') {
      const lower = tok.value.toLowerCase();
      if (lower === 'mutation' || lower === 'subscription') {
        throw new Error(`只读门禁拦截：run_query 禁止执行 ${lower} 操作，仅允许只读 query`);
      }
      if (lower === 'query') {
        hasOperation = true;
      }
    }
  }
  if (!hasOperation) {
    throw new Error('未检测到有效的 GraphQL query 操作定义');
  }
}

export function parseGraphQLSDL(sdlText) {
  const tokens = tokenizeGraphQL(sdlText);
  let pos = 0;

  const peek = (offset = 0) => tokens[pos + offset] || null;
  const next = () => tokens[pos++] || null;
  const isPunct = (v, offset = 0) => peek(offset)?.type === 'PUNCT' && peek(offset)?.value === v;
  const isName = (v, offset = 0) => peek(offset)?.type === 'NAME' && (v === undefined || peek(offset)?.value === v);

  function skipBalanced(openChar, closeChar) {
    if (!isPunct(openChar)) return '';
    let depth = 0;
    const parts = [];
    while (pos < tokens.length) {
      const t = next();
      parts.push(t.type === 'STRING' ? JSON.stringify(t.value) : t.value);
      if (t.type === 'PUNCT' && t.value === openChar) depth += 1;
      else if (t.type === 'PUNCT' && t.value === closeChar) {
        depth -= 1;
        if (depth <= 0) break;
      }
    }
    return parts.join(' ');
  }

  function skipDirectives() {
    let deprecated = false;
    while (isPunct('@')) {
      next();
      const dName = next()?.value || '';
      if (dName === 'deprecated') deprecated = true;
      if (isPunct('(')) skipBalanced('(', ')');
    }
    return { deprecated };
  }

  function parseTypeRef() {
    let result = '';
    if (isPunct('[')) {
      next();
      result = `[${parseTypeRef()}]`;
      if (isPunct(']')) next();
    } else if (peek()?.type === 'NAME') {
      result = next().value;
    }
    if (isPunct('!')) {
      next();
      result += '!';
    }
    return result;
  }

  function parseDefaultValue() {
    if (!isPunct('=')) return null;
    next();
    if (isPunct('{')) return skipBalanced('{', '}');
    if (isPunct('[')) return skipBalanced('[', ']');
    const t = next();
    return t ? (t.type === 'STRING' ? JSON.stringify(t.value) : t.value) : '';
  }

  function parseArgs() {
    const args = [];
    if (!isPunct('(')) return args;
    next();
    while (pos < tokens.length && !isPunct(')')) {
      if (peek()?.type === 'STRING') next();
      if (peek()?.type !== 'NAME') {
        next();
        continue;
      }
      const name = next().value;
      if (isPunct(':')) next();
      const type = parseTypeRef();
      const defaultValue = parseDefaultValue();
      const dir = skipDirectives();
      args.push({
        name,
        type,
        required: type.endsWith('!') && defaultValue === null,
        hasDefault: defaultValue !== null,
        defaultValue,
        deprecated: dir.deprecated,
      });
    }
    if (isPunct(')')) next();
    return args;
  }

  function parseFieldsBlock() {
    const fields = [];
    if (!isPunct('{')) return fields;
    next();
    while (pos < tokens.length && !isPunct('}')) {
      if (peek()?.type === 'STRING') next();
      if (peek()?.type !== 'NAME') {
        next();
        continue;
      }
      const name = next().value;
      const args = parseArgs();
      if (isPunct(':')) next();
      const type = parseTypeRef();
      const defaultValue = parseDefaultValue();
      const dir = skipDirectives();
      fields.push({
        name,
        type,
        args,
        required: type.endsWith('!') && defaultValue === null,
        hasDefault: defaultValue !== null,
        deprecated: dir.deprecated,
      });
    }
    if (isPunct('}')) next();
    return fields;
  }

  const types = new Map();
  const rootOps = { query: 'Query', mutation: 'Mutation', subscription: 'Subscription' };

  function ensureType(name, kind) {
    if (!types.has(name)) {
      types.set(name, { name, kind, interfaces: [], fields: [], enumValues: [], members: [] });
    }
    return types.get(name);
  }

  while (pos < tokens.length) {
    if (peek()?.type === 'STRING') {
      next();
      continue;
    }
    let isExtend = false;
    if (isName('extend')) {
      isExtend = true;
      next();
    }
    const kw = peek()?.type === 'NAME' ? next().value : null;
    if (!kw) {
      next();
      continue;
    }

    if (kw === 'schema') {
      skipDirectives();
      if (isPunct('{')) {
        next();
        while (pos < tokens.length && !isPunct('}')) {
          const op = next()?.value;
          if (isPunct(':')) next();
          const typeName = next()?.value;
          if (op && typeName && Object.hasOwn(rootOps, op)) rootOps[op] = typeName;
        }
        if (isPunct('}')) next();
      }
      continue;
    }

    if (kw === 'directive') {
      if (isPunct('@')) next();
      next();
      if (isPunct('(')) skipBalanced('(', ')');
      if (isName('repeatable')) next();
      if (isName('on')) {
        next();
        if (isPunct('|')) next();
        while (pos < tokens.length && peek()?.type === 'NAME') {
          next();
          if (isPunct('|')) next();
          else break;
        }
      }
      continue;
    }

    if (kw === 'scalar') {
      const name = next()?.value;
      skipDirectives();
      if (name) ensureType(name, 'SCALAR');
      continue;
    }

    if (kw === 'type' || kw === 'interface' || kw === 'input') {
      const name = next()?.value;
      if (!name) continue;
      const kind = kw === 'type' ? 'OBJECT' : kw === 'interface' ? 'INTERFACE' : 'INPUT_OBJECT';
      const rec = isExtend && types.has(name) ? types.get(name) : ensureType(name, kind);
      if (isName('implements')) {
        next();
        if (isPunct('&')) next();
        while (pos < tokens.length && peek()?.type === 'NAME') {
          const iface = next().value;
          if (!rec.interfaces.includes(iface)) rec.interfaces.push(iface);
          if (isPunct('&')) next();
          else break;
        }
      }
      skipDirectives();
      const fields = parseFieldsBlock();
      rec.fields.push(...fields);
      continue;
    }

    if (kw === 'enum') {
      const name = next()?.value;
      if (!name) continue;
      const rec = isExtend && types.has(name) ? types.get(name) : ensureType(name, 'ENUM');
      skipDirectives();
      if (isPunct('{')) {
        next();
        while (pos < tokens.length && !isPunct('}')) {
          if (peek()?.type === 'STRING') next();
          if (peek()?.type !== 'NAME') {
            next();
            continue;
          }
          const valName = next().value;
          const dir = skipDirectives();
          rec.enumValues.push({ name: valName, deprecated: dir.deprecated });
        }
        if (isPunct('}')) next();
      }
      continue;
    }

    if (kw === 'union') {
      const name = next()?.value;
      if (!name) continue;
      const rec = isExtend && types.has(name) ? types.get(name) : ensureType(name, 'UNION');
      skipDirectives();
      if (isPunct('=')) {
        next();
        if (isPunct('|')) next();
        while (pos < tokens.length && peek()?.type === 'NAME') {
          const mem = next().value;
          if (!rec.members.includes(mem)) rec.members.push(mem);
          if (isPunct('|')) next();
          else break;
        }
      }
      continue;
    }
  }

  // 检查未定义类型引用
  const extractNamedType = (sig) => String(sig || '').replace(/[\[\]!]/g, '').trim();
  const unresolvedTypes = new Set();
  for (const rec of types.values()) {
    for (const iface of rec.interfaces) {
      if (!types.has(iface)) unresolvedTypes.add(iface);
    }
    for (const mem of rec.members) {
      if (!types.has(mem)) unresolvedTypes.add(mem);
    }
    for (const f of rec.fields) {
      const ft = extractNamedType(f.type);
      if (ft && !BUILTIN_SCALARS.has(ft) && !types.has(ft)) unresolvedTypes.add(ft);
      for (const a of f.args || []) {
        const at = extractNamedType(a.type);
        if (at && !BUILTIN_SCALARS.has(at) && !types.has(at)) unresolvedTypes.add(at);
      }
    }
  }

  return {
    rootOperations: rootOps,
    types,
    unresolvedTypes: [...unresolvedTypes].sort(),
  };
}

function diffParsedSchemas(oldSchema, newSchema) {
  const breakingChanges = [];
  const nonBreakingChanges = [];

  for (const [name, oldT] of oldSchema.types.entries()) {
    const newT = newSchema.types.get(name);
    if (!newT) {
      breakingChanges.push({
        rule: 'type-removed',
        severity: 'critical',
        location: name,
        message: `类型 ${oldT.kind} "${name}" 被删除`,
      });
      continue;
    }
    if (oldT.kind !== newT.kind) {
      breakingChanges.push({
        rule: 'type-kind-changed',
        severity: 'critical',
        location: name,
        message: `类型 "${name}" 的定义种类由 ${oldT.kind} 变更为 ${newT.kind}`,
      });
      continue;
    }

    // 接口实现检查
    for (const iface of oldT.interfaces) {
      if (!newT.interfaces.includes(iface)) {
        breakingChanges.push({
          rule: 'interface-implementation-removed',
          severity: 'high',
          location: name,
          message: `类型 "${name}" 不再实现接口 "${iface}"`,
        });
      }
    }

    if (oldT.kind === 'ENUM') {
      const oldVals = new Set(oldT.enumValues.map((e) => e.name));
      const newVals = new Set(newT.enumValues.map((e) => e.name));
      for (const v of oldVals) {
        if (!newVals.has(v)) {
          breakingChanges.push({
            rule: 'enum-value-removed',
            severity: 'critical',
            location: `${name}.${v}`,
            message: `枚举 ${name} 移除了值 "${v}"`,
          });
        }
      }
      for (const v of newVals) {
        if (!oldVals.has(v)) {
          nonBreakingChanges.push({ rule: 'enum-value-added', location: `${name}.${v}`, message: `枚举 ${name} 新增了值 "${v}"` });
        }
      }
      continue;
    }

    if (oldT.kind === 'UNION') {
      const newMem = new Set(newT.members);
      for (const m of oldT.members) {
        if (!newMem.has(m)) {
          breakingChanges.push({
            rule: 'union-member-removed',
            severity: 'high',
            location: `${name}|${m}`,
            message: `联合类型 ${name} 移除了成员 "${m}"`,
          });
        }
      }
      continue;
    }

    // OBJECT / INTERFACE / INPUT_OBJECT 字段比对
    const oldFields = new Map(oldT.fields.map((f) => [f.name, f]));
    const newFields = new Map(newT.fields.map((f) => [f.name, f]));

    for (const [fName, oldF] of oldFields.entries()) {
      const newF = newFields.get(fName);
      if (!newF) {
        breakingChanges.push({
          rule: oldT.kind === 'INPUT_OBJECT' ? 'input-field-removed' : 'field-removed',
          severity: 'critical',
          location: `${name}.${fName}`,
          message: `${oldT.kind} "${name}" 删除了字段 "${fName}"`,
        });
        continue;
      }
      if (oldF.type !== newF.type) {
        breakingChanges.push({
          rule: 'field-type-changed',
          severity: 'high',
          location: `${name}.${fName}`,
          message: `字段 ${name}.${fName} 类型由 ${oldF.type} 变更为 ${newF.type}`,
        });
      }
      if (!oldF.deprecated && newF.deprecated) {
        nonBreakingChanges.push({ rule: 'field-deprecated', location: `${name}.${fName}`, message: `字段 ${name}.${fName} 已标记废弃` });
      }
      if (oldT.kind === 'INPUT_OBJECT' && !oldF.required && newF.required) {
        breakingChanges.push({
          rule: 'input-field-made-required',
          severity: 'critical',
          location: `${name}.${fName}`,
          message: `输入字段 ${name}.${fName} 由可选变为非空必填`,
        });
      }

      // 字段参数比对
      const oldArgs = new Map((oldF.args || []).map((a) => [a.name, a]));
      const newArgs = new Map((newF.args || []).map((a) => [a.name, a]));
      for (const [aName, oldA] of oldArgs.entries()) {
        const newA = newArgs.get(aName);
        if (!newA) {
          breakingChanges.push({
            rule: 'arg-removed',
            severity: 'critical',
            location: `${name}.${fName}(${aName})`,
            message: `字段 ${name}.${fName} 删除了参数 "${aName}"`,
          });
          continue;
        }
        if (oldA.type !== newA.type) {
          breakingChanges.push({
            rule: 'arg-type-changed',
            severity: 'high',
            location: `${name}.${fName}(${aName})`,
            message: `参数 ${name}.${fName}(${aName}) 类型由 ${oldA.type} 变更为 ${newA.type}`,
          });
        }
        if (!oldA.required && newA.required) {
          breakingChanges.push({
            rule: 'arg-made-required',
            severity: 'critical',
            location: `${name}.${fName}(${aName})`,
            message: `参数 ${name}.${fName}(${aName}) 变为非空必填且无默认值`,
          });
        }
      }
      for (const [aName, newA] of newArgs.entries()) {
        if (!oldArgs.has(aName)) {
          if (newA.required) {
            breakingChanges.push({
              rule: 'required-arg-added',
              severity: 'critical',
              location: `${name}.${fName}(${aName})`,
              message: `字段 ${name}.${fName} 新增必填参数 "${aName}: ${newA.type}"`,
            });
          } else {
            nonBreakingChanges.push({ rule: 'optional-arg-added', location: `${name}.${fName}(${aName})`, message: `新增可选参数 ${aName}` });
          }
        }
      }
    }

    for (const [fName, newF] of newFields.entries()) {
      if (!oldFields.has(fName)) {
        if (oldT.kind === 'INPUT_OBJECT' && newF.required) {
          breakingChanges.push({
            rule: 'required-input-field-added',
            severity: 'critical',
            location: `${name}.${fName}`,
            message: `输入类型 ${name} 新增非空必填字段 "${fName}: ${newF.type}"`,
          });
        } else {
          nonBreakingChanges.push({ rule: 'field-added', location: `${name}.${fName}`, message: `新增字段 ${name}.${fName}` });
        }
      }
    }
  }

  for (const [name, newT] of newSchema.types.entries()) {
    if (!oldSchema.types.has(name)) {
      nonBreakingChanges.push({ rule: 'type-added', location: name, message: `新增类型 ${newT.kind} "${name}"` });
    }
  }

  return { breakingChanges, nonBreakingChanges };
}

function formatIntrospectionType(t) {
  if (!t) return '';
  if (t.kind === 'NON_NULL') return `${formatIntrospectionType(t.ofType)}!`;
  if (t.kind === 'LIST') return `[${formatIntrospectionType(t.ofType)}]`;
  return t.name || '';
}

async function graphqlHttpRequest(payload, timeoutMs) {
  const rawEndpoint = String(process.env.GRAPHQL_ENDPOINT || '').trim();
  if (!rawEndpoint) {
    throw new Error('缺少环境变量 GRAPHQL_ENDPOINT（请配置目标 GraphQL HTTP 端点）');
  }
  const url = assertSafeHttpEndpoint(rawEndpoint, 'GRAPHQL_ENDPOINT');
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json',
  };
  const customAuth = String(process.env.GRAPHQL_AUTH_HEADER || '').trim();
  const bearerToken = String(process.env.GRAPHQL_AUTH_TOKEN || '').trim();
  const apiKey = String(process.env.GRAPHQL_API_KEY || '').trim();
  if (customAuth) {
    headers.authorization = customAuth;
  } else if (bearerToken) {
    headers.authorization = bearerToken.startsWith('Bearer ') ? bearerToken : `Bearer ${bearerToken}`;
  } else if (apiKey) {
    headers['x-api-key'] = apiKey;
  }

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    redirect: 'error',
    signal: AbortSignal.timeout(clampInt(timeoutMs, 10000, 500, 25000)),
  });

  const data = await readBoundedJson(res);
  if (!res.ok) {
    const errMsg = data?.errors?.[0]?.message || data?.message || `HTTP ${res.status}`;
    throw new Error(`GraphQL 请求失败 (HTTP ${res.status})：${redactText(errMsg)}`);
  }
  return { status: res.status, data };
}

function buildPanelView(defaultSchema, snapshot, state = {}) {
  const hasEndpoint = Boolean(String(process.env.GRAPHQL_ENDPOINT || '').trim());
  const cached = snapshot || state.lastSnapshot || null;
  const badgeText = cached ? `${cached.typeCount} 类型` : defaultSchema ? '发现 SDL' : hasEndpoint ? '已配端点' : '待配置';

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
            { type: 'text', text: defaultSchema?.relative || 'GraphQL SDL / Endpoint', size: 'xs', tone: 'muted', grow: 1 },
            { type: 'badge', text: badgeText, tone: cached?.unresolvedCount > 0 ? 'warning' : 'accent' },
          ],
        },
        {
          type: 'row',
          gap: 8,
          children: [
            {
              type: 'stat',
              grow: 1,
              label: '本地类型 / 查询入口',
              value: cached ? `${cached.typeCount} / ${cached.queryCount}` : '- / -',
              meta: defaultSchema ? `文件：${defaultSchema.relative}` : '未发现默认 SDL',
              tone: 'accent',
            },
            {
              type: 'stat',
              grow: 1,
              label: '远端端点状态',
              value: hasEndpoint ? '已配置' : '未配置',
              meta: 'run_query 硬拦截 mutation',
              tone: hasEndpoint ? 'success' : 'neutral',
            },
          ],
        },
        {
          type: 'button',
          label: '解析本地 GraphQL Schema',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'parse_local' },
        },
        {
          type: 'card',
          title: '快捷契约与只读调试指令',
          subtitle: '一键填入对话输入框',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '对比两版本 Schema Breaking Changes',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 plugin_graphql__diff_schemas 对比新旧两个 GraphQL SDL 文件并列出所有破坏性变更：',
              },
            },
            {
              type: 'button',
              label: '远端 Introspection 自省',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 plugin_graphql__introspect_endpoint 自省当前 GRAPHQL_ENDPOINT 的类型定义与查询入口。',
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
  schemaSnapshotCache.clear();
}

export const tools = {
  async parse_schema(args = {}, context = {}) {
    const rootPath = projectRootFrom(context);
    const loaded = await readSdlSources(rootPath, args.schemaPath);
    const parsed = parseGraphQLSDL(loaded.sdl);

    const byKind = { OBJECT: 0, INTERFACE: 0, INPUT_OBJECT: 0, ENUM: 0, UNION: 0, SCALAR: 0 };
    const typeList = [];
    for (const rec of parsed.types.values()) {
      byKind[rec.kind] = (byKind[rec.kind] || 0) + 1;
      typeList.push(rec);
    }
    typeList.sort((a, b) => a.name.localeCompare(b.name));

    const queryType = parsed.types.get(parsed.rootOperations.query);
    const mutationType = parsed.types.get(parsed.rootOperations.mutation);
    const subscriptionType = parsed.types.get(parsed.rootOperations.subscription);

    return {
      ok: true,
      sourcePath: loaded.sourcePath,
      fileCount: loaded.fileCount,
      rootOperations: parsed.rootOperations,
      summary: {
        typeCount: typeList.length,
        byKind,
        queryCount: queryType?.fields?.length || 0,
        mutationCount: mutationType?.fields?.length || 0,
        subscriptionCount: subscriptionType?.fields?.length || 0,
        unresolvedTypeCount: parsed.unresolvedTypes.length,
      },
      queries: (queryType?.fields || []).map((f) => ({ name: f.name, type: f.type, args: f.args, deprecated: f.deprecated })),
      mutations: (mutationType?.fields || []).map((f) => ({ name: f.name, type: f.type, args: f.args, deprecated: f.deprecated })),
      unresolvedTypes: parsed.unresolvedTypes,
      types: typeList.slice(0, 120),
      truncatedTypes: typeList.length > 120,
    };
  },

  async diff_schemas(args = {}, context = {}) {
    const rootPath = projectRootFrom(context);
    const baseLoaded = await readSdlSources(rootPath, args.baseSchemaPath);
    const targetLoaded = await readSdlSources(rootPath, args.targetSchemaPath);
    const baseParsed = parseGraphQLSDL(baseLoaded.sdl);
    const targetParsed = parseGraphQLSDL(targetLoaded.sdl);
    const { breakingChanges, nonBreakingChanges } = diffParsedSchemas(baseParsed, targetParsed);

    return {
      ok: true,
      baseSchemaPath: baseLoaded.sourcePath,
      targetSchemaPath: targetLoaded.sourcePath,
      hasBreakingChanges: breakingChanges.length > 0,
      summary: {
        breakingCount: breakingChanges.length,
        nonBreakingCount: nonBreakingChanges.length,
        baseTypeCount: baseParsed.types.size,
        targetTypeCount: targetParsed.types.size,
      },
      breakingChanges: breakingChanges.slice(0, 150),
      nonBreakingChanges: nonBreakingChanges.slice(0, 150),
    };
  },

  async introspect_endpoint(args = {}, _context = {}) {
    const includeBuiltin = Boolean(args.includeBuiltinTypes);
    const { status, data } = await graphqlHttpRequest({ query: INTROSPECTION_QUERY }, args.timeoutMs);
    const schema = data?.data?.__schema;
    if (!schema) {
      throw new Error(`远端 Introspection 未返回 __schema（可能服务端已禁用自省）`);
    }

    const rawTypes = Array.isArray(schema.types) ? schema.types : [];
    const filtered = rawTypes.filter((t) => includeBuiltin || !String(t.name || '').startsWith('__'));
    const types = filtered.map((t) => ({
      name: t.name,
      kind: t.kind,
      fieldCount: Array.isArray(t.fields) ? t.fields.length : 0,
      fields: Array.isArray(t.fields)
        ? t.fields.slice(0, 40).map((f) => ({
            name: f.name,
            type: formatIntrospectionType(f.type),
            args: (f.args || []).map((a) => ({ name: a.name, type: formatIntrospectionType(a.type) })),
          }))
        : undefined,
      enumValues: Array.isArray(t.enumValues) ? t.enumValues.map((e) => e.name) : undefined,
      possibleTypes: Array.isArray(t.possibleTypes) ? t.possibleTypes.map((p) => p.name) : undefined,
    }));

    return {
      ok: true,
      httpStatus: status,
      rootOperations: {
        query: schema.queryType?.name || null,
        mutation: schema.mutationType?.name || null,
        subscription: schema.subscriptionType?.name || null,
      },
      typeCount: types.length,
      types: types.slice(0, 120),
      truncatedTypes: types.length > 120,
    };
  },

  async run_query(args = {}, _context = {}) {
    const query = String(args.query || '').trim();
    // 严格词法门禁：硬拦截任何 mutation / subscription
    assertReadOnlyGraphQLDocument(query);

    const payload = { query };
    if (args.variables && typeof args.variables === 'object') payload.variables = args.variables;
    if (args.operationName && String(args.operationName).trim()) {
      payload.operationName = String(args.operationName).trim();
    }

    const { status, data } = await graphqlHttpRequest(payload, args.timeoutMs);
    return {
      ok: !Array.isArray(data?.errors) || data.errors.length === 0,
      httpStatus: status,
      data: redactObject(data?.data ?? null),
      errors: Array.isArray(data?.errors) ? redactObject(data.errors) : [],
    };
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const rootPath = projectRootFrom(ctx);
      const defaultSchema = discoverDefaultSchema(rootPath);
      const snapshot = schemaSnapshotCache.get(rootPath) || null;
      return buildPanelView(defaultSchema, snapshot, ctx.state || {});
    },

    async action(handler, _payload = {}, ctx = {}) {
      const rootPath = projectRootFrom(ctx);
      if (handler === 'parse_local') {
        const res = await tools.parse_schema({}, ctx);
        const snap = {
          typeCount: res.summary.typeCount,
          queryCount: res.summary.queryCount,
          unresolvedCount: res.summary.unresolvedTypeCount,
        };
        schemaSnapshotCache.set(rootPath, snap);
        return {
          state: { ...(ctx.state || {}), lastSnapshot: snap },
          toast: `已解析 ${res.sourcePath}：${snap.typeCount} 个类型，${snap.queryCount} 个 Query 入口`,
        };
      }
      return { state: ctx.state || {} };
    },
  },
};
