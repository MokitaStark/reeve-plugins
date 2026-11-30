import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const MAX_SPEC_BYTES = 2 * 1024 * 1024;
const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace']);

const DEFAULT_SPEC_CANDIDATES = [
  'openapi.yaml',
  'openapi.yml',
  'openapi.json',
  'swagger.yaml',
  'swagger.yml',
  'swagger.json',
  'api/openapi.yaml',
  'api/openapi.yml',
  'api/openapi.json',
  'docs/openapi.yaml',
  'docs/openapi.yml',
  'docs/openapi.json',
  'spec/openapi.yaml',
  'spec/openapi.yml',
  'spec/openapi.json',
];

let pluginContext = null;
const specSnapshotCache = new Map();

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

export function resolveInsideWorkspace(rootPath, subPath) {
  if (!rootPath || !String(rootPath).trim()) {
    throw new Error('缺少项目工作区路径 context.project.rootPath');
  }
  const rawSub = String(subPath ?? '').trim();
  if (!rawSub) {
    throw new Error('文件路径不能为空');
  }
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

  // 逐段执行 lstat 检查，阻断路径中间或末端的越界/悬空符号链接
  const segments = toPosixPath(rel).split('/').filter((s) => s && s !== '.');
  let cur = base;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        throw new Error(`文件不存在：${toPosixPath(rel)}`);
      }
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
  return { base, resolved: finalReal, relative: toPosixPath(rel) };
}

function discoverDefaultSpec(rootPath) {
  if (!rootPath || !existsSync(rootPath)) return null;
  for (const cand of DEFAULT_SPEC_CANDIDATES) {
    try {
      const r = resolveInsideWorkspace(rootPath, cand);
      const st = lstatSync(r.resolved);
      if (st.isFile()) return r;
    } catch {
      // 继续尝试下一个候选路径
    }
  }
  return null;
}

// =========================
// 零依赖轻量级 YAML 解析器（面向 OpenAPI 3.x / Swagger 2.0）
// =========================

function stripYamlComment(line) {
  let quote = '';
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < line.length) {
        i += 1;
        continue;
      }
      if (quote === '\'' && ch === '\'' && line[i + 1] === '\'') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === '\'') {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line.trimEnd();
}

function splitFlowItems(inner) {
  const items = [];
  let cur = '';
  let quote = '';
  let depth = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote) {
      cur += ch;
      if (quote === '"' && ch === '\\' && i + 1 < inner.length) {
        cur += inner[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === '\'') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '[' || ch === '{') {
      depth += 1;
      cur += ch;
      continue;
    }
    if (ch === ']' || ch === '}') {
      depth -= 1;
      cur += ch;
      continue;
    }
    if (ch === ',' && depth === 0) {
      if (cur.trim() !== '') items.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim() !== '') items.push(cur.trim());
  return items;
}

function findTopLevelColon(text) {
  let quote = '';
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < text.length) {
        i += 1;
        continue;
      }
      if (quote === '\'' && ch === '\'' && text[i + 1] === '\'') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === '\'') {
      quote = ch;
      continue;
    }
    if (ch === '[' || ch === '{') {
      depth += 1;
      continue;
    }
    if (ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (ch === ':' && depth === 0) {
      const next = text[i + 1];
      if (next === undefined || next === ' ' || next === '\t') {
        return i;
      }
    }
  }
  return -1;
}

function unquoteScalar(raw) {
  const s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1).replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
  }
  if (s.startsWith('\'') && s.endsWith('\'') && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, '\'');
  }
  return null;
}

function parseYamlScalar(raw, anchors) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (s.startsWith('*')) {
    const alias = s.slice(1).trim();
    return anchors.has(alias) ? structuredClone(anchors.get(alias)) : null;
  }
  const unquoted = unquoteScalar(s);
  if (unquoted !== null) return unquoted;
  if (s === 'null' || s === 'Null' || s === 'NULL' || s === '~') return null;
  if (s === 'true' || s === 'True' || s === 'TRUE') return true;
  if (s === 'false' || s === 'False' || s === 'FALSE') return false;
  if (s === '{}') return {};
  if (s === '[]') return [];
  if (s.startsWith('[') && s.endsWith(']')) {
    return splitFlowItems(s.slice(1, -1)).map((item) => parseYamlScalar(item, anchors));
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    const obj = {};
    for (const pair of splitFlowItems(s.slice(1, -1))) {
      const ci = findTopLevelColon(pair);
      if (ci < 0) continue;
      const k = parseYamlKey(pair.slice(0, ci));
      obj[k] = parseYamlScalar(pair.slice(ci + 1), anchors);
    }
    return obj;
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) return n;
  }
  return s;
}

function parseYamlKey(raw) {
  const s = String(raw || '').trim();
  const unq = unquoteScalar(s);
  return unq !== null ? String(unq) : s;
}

export function parseYaml(source) {
  const rawLines = String(source || '').replace(/\r\n/g, '\n').split('\n');
  const lines = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed === '---' || trimmed === '...') continue;
    let indent = 0;
    while (indent < raw.length && raw[indent] === ' ') indent += 1;
    lines.push({ lineNo: i + 1, indent, raw, text: stripYamlComment(raw.slice(indent)) });
  }
  if (lines.length === 0) return {};

  const anchors = new Map();

  function extractAnchor(valText) {
    const m = valText.match(/^&([A-Za-z0-9_-]+)(?:\s+(.*))?$/);
    if (!m) return { anchor: null, rest: valText };
    return { anchor: m[1], rest: (m[2] || '').trim() };
  }

  function readBlockScalar(startRawLineIdx, parentIndent, header) {
    const folded = header.startsWith('>');
    const chomp = header.includes('-') ? 'strip' : header.includes('+') ? 'keep' : 'clip';
    const collected = [];
    let blockIndent = null;
    let idx = startRawLineIdx;
    while (idx < rawLines.length) {
      const r = rawLines[idx];
      if (!r.trim()) {
        collected.push('');
        idx += 1;
        continue;
      }
      let ind = 0;
      while (ind < r.length && r[ind] === ' ') ind += 1;
      if (ind <= parentIndent) break;
      if (blockIndent === null) blockIndent = ind;
      collected.push(r.slice(Math.min(ind, blockIndent)));
      idx += 1;
    }
    let text = folded ? collected.join(' ').replace(/\s+/g, ' ').trim() : collected.join('\n');
    if (chomp === 'strip') text = text.replace(/\n+$/, '');
    else if (chomp === 'clip') text = `${text.replace(/\n+$/, '')}\n`;
    return { text, nextRawLineNo: idx + 1 };
  }

  function advancePastRawLineNo(curIdx, targetLineNo) {
    let j = curIdx;
    while (j < lines.length && lines[j].lineNo < targetLineNo) j += 1;
    return j;
  }

  function parseBlock(idx, minIndent) {
    if (idx >= lines.length) return { value: null, next: idx };
    const first = lines[idx];
    if (first.indent < minIndent) return { value: null, next: idx };
    const isSeq = first.text === '-' || first.text.startsWith('- ');
    return isSeq ? parseSequence(idx, first.indent) : parseMapping(idx, first.indent);
  }

  function parseSequence(startIdx, seqIndent) {
    const arr = [];
    let idx = startIdx;
    while (idx < lines.length) {
      const cur = lines[idx];
      if (cur.indent < seqIndent) break;
      if (cur.indent > seqIndent) break;
      if (!(cur.text === '-' || cur.text.startsWith('- '))) break;

      const afterDash = cur.text === '-' ? '' : cur.text.slice(2).trim();
      const { anchor, rest } = extractAnchor(afterDash);

      if (!rest) {
        idx += 1;
        if (idx < lines.length && lines[idx].indent > seqIndent) {
          const child = parseBlock(idx, lines[idx].indent);
          if (anchor) anchors.set(anchor, child.value);
          arr.push(child.value);
          idx = child.next;
        } else {
          arr.push(null);
        }
        continue;
      }

      if (/^[|>][+-]?$/.test(rest)) {
        const blk = readBlockScalar(cur.lineNo, seqIndent, rest);
        if (anchor) anchors.set(anchor, blk.text);
        arr.push(blk.text);
        idx = advancePastRawLineNo(idx + 1, blk.nextRawLineNo);
        continue;
      }

      // 序列内联映射项：- name: id \n  in: path
      const ci = findTopLevelColon(rest);
      if (ci > 0 && !rest.startsWith('{') && !rest.startsWith('[')) {
        const obj = {};
        const key = parseYamlKey(rest.slice(0, ci));
        const valPart = rest.slice(ci + 1).trim();
        const itemIndent = cur.indent + 2;
        if (!valPart) {
          idx += 1;
          if (idx < lines.length && lines[idx].indent > itemIndent) {
            const nested = parseBlock(idx, lines[idx].indent);
            obj[key] = nested.value;
            idx = nested.next;
          } else {
            obj[key] = null;
          }
        } else if (/^[|>][+-]?$/.test(valPart)) {
          const blk = readBlockScalar(cur.lineNo, itemIndent, valPart);
          obj[key] = blk.text;
          idx = advancePastRawLineNo(idx + 1, blk.nextRawLineNo);
        } else {
          obj[key] = parseYamlScalar(valPart, anchors);
          idx += 1;
        }
        // 读取同对象后续键
        if (idx < lines.length && lines[idx].indent >= itemIndent) {
          const extra = parseMapping(idx, lines[idx].indent);
          Object.assign(obj, extra.value);
          idx = extra.next;
        }
        if (anchor) anchors.set(anchor, obj);
        arr.push(obj);
        continue;
      }

      const scalarVal = parseYamlScalar(rest, anchors);
      if (anchor) anchors.set(anchor, scalarVal);
      arr.push(scalarVal);
      idx += 1;
    }
    return { value: arr, next: idx };
  }

  function parseMapping(startIdx, mapIndent) {
    const obj = {};
    let idx = startIdx;
    while (idx < lines.length) {
      const cur = lines[idx];
      if (cur.indent < mapIndent) break;
      if (cur.indent > mapIndent) break;
      if (cur.text === '-' || cur.text.startsWith('- ')) break;

      const ci = findTopLevelColon(cur.text);
      if (ci < 0) {
        idx += 1;
        continue;
      }
      const key = parseYamlKey(cur.text.slice(0, ci));
      const rawVal = cur.text.slice(ci + 1).trim();
      const { anchor, rest } = extractAnchor(rawVal);

      if (key === '<<' && rest.startsWith('*')) {
        const merged = parseYamlScalar(rest, anchors);
        if (merged && typeof merged === 'object' && !Array.isArray(merged)) {
          Object.assign(obj, merged);
        }
        idx += 1;
        continue;
      }

      if (!rest) {
        idx += 1;
        if (idx < lines.length && lines[idx].indent > mapIndent) {
          const child = parseBlock(idx, lines[idx].indent);
          if (anchor) anchors.set(anchor, child.value);
          obj[key] = child.value;
          idx = child.next;
        } else if (
          idx < lines.length &&
          lines[idx].indent === mapIndent &&
          (lines[idx].text === '-' || lines[idx].text.startsWith('- '))
        ) {
          // 兼容 YAML 中与父键同缩进的序列写法
          const child = parseSequence(idx, mapIndent);
          if (anchor) anchors.set(anchor, child.value);
          obj[key] = child.value;
          idx = child.next;
        } else {
          obj[key] = null;
        }
        continue;
      }

      if (/^[|>][+-]?$/.test(rest)) {
        const blk = readBlockScalar(cur.lineNo, mapIndent, rest);
        if (anchor) anchors.set(anchor, blk.text);
        obj[key] = blk.text;
        idx = advancePastRawLineNo(idx + 1, blk.nextRawLineNo);
        continue;
      }

      const scalarVal = parseYamlScalar(rest, anchors);
      if (anchor) anchors.set(anchor, scalarVal);
      obj[key] = scalarVal;
      idx += 1;
    }
    return { value: obj, next: idx };
  }

  return parseBlock(0, lines[0].indent).value;
}

async function loadOpenApiSpec(rootPath, specPath) {
  const target = specPath ? resolveInsideWorkspace(rootPath, specPath) : discoverDefaultSpec(rootPath);
  if (!target) {
    throw new Error('未在项目中自动发现 OpenAPI 规范文件，请通过 specPath 指定相对路径（如 openapi.yaml）');
  }
  const st = await stat(target.resolved);
  if (!st.isFile()) {
    throw new Error(`目标路径不是普通文件：${target.relative}`);
  }
  if (st.size > MAX_SPEC_BYTES) {
    throw new Error(`OpenAPI 规范文件超过 ${MAX_SPEC_BYTES} 字节安全上限`);
  }
  const raw = await readFile(target.resolved, 'utf8');
  const ext = path.extname(target.resolved).toLowerCase();

  let doc;
  let format = 'json';
  if (ext === '.json') {
    try {
      doc = JSON.parse(raw);
    } catch (err) {
      throw new Error(`OpenAPI JSON 解析失败：${err.message}`);
    }
  } else {
    format = 'yaml';
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
      try {
        doc = JSON.parse(trimmed);
        format = 'json';
      } catch {
        doc = parseYaml(raw);
      }
    } else {
      doc = parseYaml(raw);
    }
  }

  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error('OpenAPI 规范顶层必须是对象结构');
  }
  return { file: target.relative, format, doc };
}

function resolveJsonPointer(rootDoc, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return { found: false, value: null };
  const parts = ref
    .slice(2)
    .split('/')
    .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur = rootDoc;
  for (const part of parts) {
    if (cur && typeof cur === 'object' && Object.hasOwn(cur, part)) {
      cur = cur[part];
    } else {
      return { found: false, value: null };
    }
  }
  return { found: true, value: cur };
}

function derefSchema(rootDoc, obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 8) return obj;
  if (typeof obj.$ref === 'string' && obj.$ref.startsWith('#/')) {
    const resolved = resolveJsonPointer(rootDoc, obj.$ref);
    if (resolved.found && resolved.value && typeof resolved.value === 'object') {
      return derefSchema(rootDoc, resolved.value, depth + 1);
    }
  }
  return obj;
}

function detectSpecVersion(doc) {
  if (typeof doc.openapi === 'string' && doc.openapi.trim()) {
    return { family: 'openapi3', version: doc.openapi.trim() };
  }
  if (typeof doc.swagger === 'string' && doc.swagger.trim()) {
    return { family: 'swagger2', version: doc.swagger.trim() };
  }
  return { family: 'unknown', version: '' };
}

function collectAllRefs(node, refs = new Set(), depth = 0) {
  if (!node || typeof node !== 'object' || depth > 24) return refs;
  if (Array.isArray(node)) {
    for (const item of node) collectAllRefs(item, refs, depth + 1);
    return refs;
  }
  if (typeof node.$ref === 'string') {
    refs.add(node.$ref);
  }
  for (const val of Object.values(node)) {
    if (val && typeof val === 'object') collectAllRefs(val, refs, depth + 1);
  }
  return refs;
}

function extractNormalizedEndpoints(doc) {
  const paths = doc.paths && typeof doc.paths === 'object' ? doc.paths : {};
  const rootSecurity = Array.isArray(doc.security) ? doc.security : [];
  const endpoints = [];

  for (const [routePath, rawPathItem] of Object.entries(paths)) {
    if (!rawPathItem || typeof rawPathItem !== 'object') continue;
    const pathItem = derefSchema(doc, rawPathItem);
    const pathParams = Array.isArray(pathItem.parameters) ? pathItem.parameters : [];

    for (const [rawMethod, rawOp] of Object.entries(pathItem)) {
      const methodLower = rawMethod.toLowerCase();
      if (!HTTP_METHODS.has(methodLower)) continue;
      if (!rawOp || typeof rawOp !== 'object') continue;
      const op = derefSchema(doc, rawOp);

      const mergedParamsMap = new Map();
      for (const p of [...pathParams, ...(Array.isArray(op.parameters) ? op.parameters : [])]) {
        const dp = derefSchema(doc, p);
        if (!dp || typeof dp !== 'object' || !dp.name) continue;
        const loc = String(dp.in || 'query');
        const schema = derefSchema(doc, dp.schema || dp);
        mergedParamsMap.set(`${loc}:${dp.name}`, {
          name: String(dp.name),
          in: loc,
          required: Boolean(dp.required || loc === 'path'),
          type: String(schema?.type || (schema?.properties ? 'object' : 'any')),
          enum: Array.isArray(schema?.enum) ? schema.enum.map(String) : null,
          hasDescription: Boolean(dp.description && String(dp.description).trim()),
        });
      }

      // Swagger 2.0 body 参数归一化为 requestBody
      let reqBodyRequired = false;
      const reqContentSchemas = {};
      if (op.requestBody && typeof op.requestBody === 'object') {
        const rb = derefSchema(doc, op.requestBody);
        reqBodyRequired = Boolean(rb.required);
        if (rb.content && typeof rb.content === 'object') {
          for (const [ct, media] of Object.entries(rb.content)) {
            reqContentSchemas[ct] = derefSchema(doc, media?.schema || null);
          }
        }
      } else {
        const rawBodyParam = [...pathParams, ...(Array.isArray(op.parameters) ? op.parameters : [])]
          .map((p) => derefSchema(doc, p))
          .find((p) => p?.in === 'body');
        if (rawBodyParam) {
          reqBodyRequired = Boolean(rawBodyParam.required);
          reqContentSchemas['application/json'] = derefSchema(doc, rawBodyParam.schema || null);
        }
      }

      const responses = {};
      if (op.responses && typeof op.responses === 'object') {
        for (const [code, rawResp] of Object.entries(op.responses)) {
          const resp = derefSchema(doc, rawResp);
          const schemasByCt = {};
          if (resp?.content && typeof resp.content === 'object') {
            for (const [ct, media] of Object.entries(resp.content)) {
              schemasByCt[ct] = derefSchema(doc, media?.schema || null);
            }
          } else if (resp?.schema) {
            schemasByCt['application/json'] = derefSchema(doc, resp.schema);
          }
          responses[String(code)] = {
            description: String(resp?.description || '').trim(),
            contentSchemas: schemasByCt,
          };
        }
      }

      const effectiveSecurity = Array.isArray(op.security) ? op.security : rootSecurity;
      const authRequired =
        Array.isArray(effectiveSecurity) &&
        effectiveSecurity.some((secObj) => secObj && typeof secObj === 'object' && Object.keys(secObj).length > 0);

      endpoints.push({
        key: `${methodLower.toUpperCase()} ${routePath}`,
        method: methodLower.toUpperCase(),
        path: routePath,
        operationId: typeof op.operationId === 'string' ? op.operationId.trim() : '',
        summary: typeof op.summary === 'string' ? op.summary.trim() : '',
        description: typeof op.description === 'string' ? op.description.trim() : '',
        tags: Array.isArray(op.tags) ? op.tags.map(String) : [],
        deprecated: Boolean(op.deprecated),
        authRequired,
        parameters: [...mergedParamsMap.values()],
        requestBodyRequired: reqBodyRequired,
        requestBodyContentTypes: Object.keys(reqContentSchemas),
        requestContentSchemas: reqContentSchemas,
        responseCodes: Object.keys(responses),
        responses,
      });
    }
  }

  endpoints.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
  return endpoints;
}

function getSchemaType(schema) {
  if (!schema || typeof schema !== 'object') return 'any';
  if (typeof schema.type === 'string') return schema.type;
  if (Array.isArray(schema.type)) return schema.type.join('|');
  if (schema.properties) return 'object';
  if (schema.items) return 'array';
  return 'any';
}

function diffSchemas(oldDoc, oldRaw, newDoc, newRaw, direction, location, breaking, nonBreaking, depth = 0) {
  if (depth > 5) return;
  const oldS = derefSchema(oldDoc, oldRaw);
  const newS = derefSchema(newDoc, newRaw);
  if (!oldS && !newS) return;
  if (oldS && !newS) {
    if (direction === 'response') {
      breaking.push({
        rule: 'response-schema-removed',
        severity: 'high',
        location,
        message: '响应 Schema 定义被移除',
      });
    }
    return;
  }
  if (!oldS && newS) {
    nonBreaking.push({ rule: 'schema-added', location, message: '新增 Schema 定义' });
    return;
  }

  const oldType = getSchemaType(oldS);
  const newType = getSchemaType(newS);
  if (oldType !== 'any' && newType !== 'any' && oldType !== newType) {
    breaking.push({
      rule: direction === 'request' ? 'request-type-changed' : 'response-type-changed',
      severity: 'critical',
      location,
      message: `字段类型由 ${oldType} 变更为 ${newType}`,
    });
    return;
  }

  // Enum 变更校验
  if (Array.isArray(oldS.enum) && Array.isArray(newS.enum)) {
    const oldSet = new Set(oldS.enum.map(String));
    const newSet = new Set(newS.enum.map(String));
    if (direction === 'request') {
      for (const v of oldSet) {
        if (!newSet.has(v)) {
          breaking.push({
            rule: 'request-enum-removed',
            severity: 'high',
            location,
            message: `请求允许的枚举值 "${v}" 被移除`,
          });
        }
      }
    } else {
      for (const v of newSet) {
        if (!oldSet.has(v)) {
          breaking.push({
            rule: 'response-enum-added',
            severity: 'medium',
            location,
            message: `响应新增枚举值 "${v}"（可能破坏强类型客户端反序列化）`,
          });
        }
      }
    }
  }

  // Object properties
  const oldProps = oldS.properties && typeof oldS.properties === 'object' ? oldS.properties : {};
  const newProps = newS.properties && typeof newS.properties === 'object' ? newS.properties : {};
  const oldReq = new Set(Array.isArray(oldS.required) ? oldS.required.map(String) : []);
  const newReq = new Set(Array.isArray(newS.required) ? newS.required.map(String) : []);

  if (direction === 'request') {
    for (const reqKey of newReq) {
      if (!oldReq.has(reqKey)) {
        breaking.push({
          rule: 'request-required-field-added',
          severity: 'critical',
          location: `${location}.${reqKey}`,
          message: `请求体新增必填字段 "${reqKey}"`,
        });
      }
    }
  } else {
    for (const oldKey of Object.keys(oldProps)) {
      if (!Object.hasOwn(newProps, oldKey)) {
        breaking.push({
          rule: 'response-field-removed',
          severity: 'high',
          location: `${location}.${oldKey}`,
          message: `响应字段 "${oldKey}" 被删除`,
        });
      }
    }
  }

  for (const key of Object.keys(oldProps)) {
    if (Object.hasOwn(newProps, key)) {
      diffSchemas(oldDoc, oldProps[key], newDoc, newProps[key], direction, `${location}.${key}`, breaking, nonBreaking, depth + 1);
    }
  }

  if (oldS.items && newS.items) {
    diffSchemas(oldDoc, oldS.items, newDoc, newS.items, direction, `${location}[]`, breaking, nonBreaking, depth + 1);
  }
}

function runSpecValidation(loaded) {
  const { file, format, doc } = loaded;
  const specVer = detectSpecVersion(doc);
  const errors = [];
  const warnings = [];

  if (specVer.family === 'unknown') {
    errors.push({ code: 'missing-version', path: '/', message: '缺少 openapi (3.x) 或 swagger (2.0) 版本声明' });
  }
  if (!doc.info || typeof doc.info !== 'object') {
    errors.push({ code: 'missing-info', path: '/info', message: '缺少 info 元数据对象' });
  } else {
    if (!doc.info.title || !String(doc.info.title).trim()) {
      errors.push({ code: 'missing-info-title', path: '/info/title', message: '缺少 info.title' });
    }
    if (!doc.info.version || !String(doc.info.version).trim()) {
      errors.push({ code: 'missing-info-version', path: '/info/version', message: '缺少 info.version' });
    }
  }

  if (!doc.paths || typeof doc.paths !== 'object' || Object.keys(doc.paths).length === 0) {
    warnings.push({ code: 'empty-paths', path: '/paths', message: 'paths 为空，未定义任何接口路径' });
  }

  // 检查全部本地 $ref 指针
  const refs = collectAllRefs(doc);
  let brokenRefCount = 0;
  for (const ref of refs) {
    if (ref.startsWith('#/')) {
      const res = resolveJsonPointer(doc, ref);
      if (!res.found) {
        brokenRefCount += 1;
        errors.push({ code: 'broken-ref', path: ref, message: `本地引用目标不存在：${ref}` });
      }
    }
  }

  const endpoints = extractNormalizedEndpoints(doc);
  const seenOpIds = new Map();

  for (const ep of endpoints) {
    if (!ep.path.startsWith('/')) {
      errors.push({ code: 'invalid-path', path: ep.path, message: `路径必须以 / 开头：${ep.path}` });
    }
    if (ep.operationId) {
      if (seenOpIds.has(ep.operationId)) {
        errors.push({
          code: 'duplicate-operation-id',
          path: ep.key,
          message: `operationId "${ep.operationId}" 与 ${seenOpIds.get(ep.operationId)} 重复`,
        });
      } else {
        seenOpIds.set(ep.operationId, ep.key);
      }
    }
    // 路径模板参数必须声明为 in: path 参数
    const tplParams = [...ep.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
    const declaredPathParams = new Set(ep.parameters.filter((p) => p.in === 'path').map((p) => p.name));
    for (const tp of tplParams) {
      if (!declaredPathParams.has(tp)) {
        errors.push({
          code: 'missing-path-param',
          path: ep.key,
          message: `路径模板参数 "{${tp}}" 未在 parameters 中声明为 in: path`,
        });
      }
    }
    if (ep.responseCodes.length === 0) {
      errors.push({ code: 'missing-responses', path: ep.key, message: '接口缺少 responses 响应定义' });
    }
  }

  return {
    ok: true,
    file,
    format,
    valid: errors.length === 0,
    specVersion: specVer.version || 'unknown',
    specFamily: specVer.family,
    info: {
      title: String(doc.info?.title || ''),
      version: String(doc.info?.version || ''),
    },
    summary: {
      endpointCount: endpoints.length,
      refCount: refs.size,
      brokenRefCount,
      errorCount: errors.length,
      warningCount: warnings.length,
    },
    errors: errors.slice(0, 100),
    warnings: warnings.slice(0, 100),
  };
}

function runSpecQualityAudit(loaded) {
  const { file, format, doc } = loaded;
  const endpoints = extractNormalizedEndpoints(doc);
  const issues = [];

  let unauthenticated = 0;
  let missingSummary = 0;
  let missingOperationId = 0;
  let missingTags = 0;
  let missingErrorResponse = 0;

  for (const ep of endpoints) {
    if (!ep.authRequired) {
      unauthenticated += 1;
      issues.push({
        category: 'security',
        severity: 'warning',
        endpoint: ep.key,
        message: '接口未声明 security 鉴权要求（请确认是否为公开端点）',
      });
    }
    if (!ep.summary && !ep.description) {
      missingSummary += 1;
      issues.push({
        category: 'documentation',
        severity: 'info',
        endpoint: ep.key,
        message: '缺少 summary 或 description 文档说明',
      });
    }
    if (!ep.operationId) {
      missingOperationId += 1;
      issues.push({
        category: 'sdk-readiness',
        severity: 'info',
        endpoint: ep.key,
        message: '缺少 operationId（影响 SDK 代码生成与可观测命名）',
      });
    }
    if (ep.tags.length === 0) {
      missingTags += 1;
    }
    const hasErrorResp = ep.responseCodes.some((c) => c === 'default' || /^[45]/.test(c));
    if (!hasErrorResp) {
      missingErrorResponse += 1;
      issues.push({
        category: 'error-contract',
        severity: 'warning',
        endpoint: ep.key,
        message: '缺少 4xx/5xx 或 default 错误响应契约',
      });
    }
  }

  // 检测未被引用的组件 Schema
  const refs = collectAllRefs(doc);
  const schemasObj =
    (doc.components && typeof doc.components.schemas === 'object' ? doc.components.schemas : null) ||
    (doc.definitions && typeof doc.definitions === 'object' ? doc.definitions : null) ||
    {};
  const refPrefix = doc.components?.schemas ? '#/components/schemas/' : '#/definitions/';
  const unusedSchemas = Object.keys(schemasObj).filter((name) => !refs.has(`${refPrefix}${name}`));

  const total = Math.max(1, endpoints.length);
  const penalty =
    (unauthenticated / total) * 20 +
    (missingSummary / total) * 25 +
    (missingOperationId / total) * 15 +
    (missingTags / total) * 10 +
    (missingErrorResponse / total) * 20 +
    Math.min(10, unusedSchemas.length * 2);
  const governanceScore = Math.max(0, Math.round(100 - penalty));

  return {
    ok: true,
    file,
    format,
    governanceScore,
    summary: {
      endpointCount: endpoints.length,
      authCoveragePct: Math.round(((endpoints.length - unauthenticated) / total) * 100),
      docCoveragePct: Math.round(((endpoints.length - missingSummary) / total) * 100),
      unauthenticatedCount: unauthenticated,
      missingSummaryCount: missingSummary,
      missingOperationIdCount: missingOperationId,
      missingErrorResponseCount: missingErrorResponse,
      unusedSchemaCount: unusedSchemas.length,
    },
    unusedSchemas: unusedSchemas.slice(0, 50),
    issues: issues.slice(0, 120),
  };
}

function buildPanelView(defaultSpec, snapshot, state = {}) {
  const cached = snapshot || state.lastSnapshot || null;
  const badgeText = cached
    ? cached.valid
      ? `${cached.endpointCount} 端点`
      : `${cached.errorCount} 错误`
    : defaultSpec
      ? '已发现规范'
      : '待指定规范';
  const badgeTone = cached ? (cached.valid ? 'success' : 'danger') : defaultSpec ? 'accent' : 'warning';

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
            { type: 'text', text: defaultSpec?.relative || 'OpenAPI / Swagger 契约', size: 'xs', tone: 'muted', grow: 1 },
            { type: 'badge', text: badgeText, tone: badgeTone },
          ],
        },
        {
          type: 'row',
          gap: 8,
          children: [
            {
              type: 'stat',
              grow: 1,
              label: '接口端点 / 校验错误',
              value: cached ? `${cached.endpointCount} / ${cached.errorCount}` : '- / -',
              meta: cached ? `v${cached.specVersion}` : defaultSpec ? '点击下方立即校验' : '支持 JSON/YAML',
              tone: cached && !cached.valid ? 'danger' : 'accent',
            },
            {
              type: 'stat',
              grow: 1,
              label: '治理评分 / 鉴权覆盖',
              value: cached ? `${cached.governanceScore} / ${cached.authCoveragePct}%` : '- / -',
              meta: cached ? `扫描于 ${cached.scannedAt}` : '含文档与错误契约检查',
              tone: cached && cached.governanceScore < 70 ? 'warning' : 'success',
            },
          ],
        },
        {
          type: 'button',
          label: '立即校验并体检规范',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'validate_and_audit' },
        },
        {
          type: 'card',
          title: '快捷契约治理指令',
          subtitle: '一键填入对话输入框联动 AI',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '对比两版本 Breaking Changes',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 plugin_openapi__diff_specs 对比新旧两个 OpenAPI 规范文件，列出所有破坏性变更与兼容建议：',
              },
            },
            {
              type: 'button',
              label: '检索接口端点清单',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 plugin_openapi__list_endpoints 汇总当前项目的 OpenAPI 接口列表及鉴权状态。',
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
  specSnapshotCache.clear();
}

export const tools = {
  async validate_spec(args = {}, context = {}) {
    const rootPath = projectRootFrom(context);
    const loaded = await loadOpenApiSpec(rootPath, args.specPath);
    return runSpecValidation(loaded);
  },

  async list_endpoints(args = {}, context = {}) {
    const rootPath = projectRootFrom(context);
    const loaded = await loadOpenApiSpec(rootPath, args.specPath);
    const all = extractNormalizedEndpoints(loaded.doc);
    const q = String(args.query || '').trim().toLowerCase();
    const tag = String(args.tag || '').trim();
    const method = String(args.method || '').trim().toUpperCase();
    const deprecatedOnly = Boolean(args.deprecatedOnly);
    const limit = clampInt(args.limit, 100, 1, 500);

    const filtered = all.filter((ep) => {
      if (method && ep.method !== method) return false;
      if (tag && !ep.tags.includes(tag)) return false;
      if (deprecatedOnly && !ep.deprecated) return false;
      if (q) {
        const hay = `${ep.path} ${ep.operationId} ${ep.summary} ${ep.description}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return {
      ok: true,
      file: loaded.file,
      format: loaded.format,
      totalEndpoints: all.length,
      matchedCount: filtered.length,
      truncated: filtered.length > limit,
      endpoints: filtered.slice(0, limit).map((ep) => ({
        method: ep.method,
        path: ep.path,
        operationId: ep.operationId,
        summary: ep.summary,
        tags: ep.tags,
        deprecated: ep.deprecated,
        authRequired: ep.authRequired,
        parameters: ep.parameters,
        requestBodyRequired: ep.requestBodyRequired,
        requestBodyContentTypes: ep.requestBodyContentTypes,
        responseCodes: ep.responseCodes,
      })),
    };
  },

  async diff_specs(args = {}, context = {}) {
    const rootPath = projectRootFrom(context);
    const baseLoaded = await loadOpenApiSpec(rootPath, args.baseSpecPath);
    const targetLoaded = await loadOpenApiSpec(rootPath, args.targetSpecPath);

    const baseEndpoints = extractNormalizedEndpoints(baseLoaded.doc);
    const targetEndpoints = extractNormalizedEndpoints(targetLoaded.doc);
    const baseMap = new Map(baseEndpoints.map((e) => [e.key, e]));
    const targetMap = new Map(targetEndpoints.map((e) => [e.key, e]));

    const breakingChanges = [];
    const nonBreakingChanges = [];

    for (const [key, oldEp] of baseMap.entries()) {
      const newEp = targetMap.get(key);
      if (!newEp) {
        breakingChanges.push({
          rule: 'endpoint-removed',
          severity: 'critical',
          location: key,
          message: `原有接口 ${key} 被删除`,
        });
        continue;
      }

      if (!oldEp.authRequired && newEp.authRequired) {
        breakingChanges.push({
          rule: 'auth-added',
          severity: 'high',
          location: key,
          message: `原公开接口 ${key} 新增了强制鉴权要求`,
        });
      }
      if (!oldEp.deprecated && newEp.deprecated) {
        nonBreakingChanges.push({ rule: 'endpoint-deprecated', location: key, message: `接口 ${key} 被标记为 deprecated` });
      }

      // 参数比对
      const oldParamMap = new Map(oldEp.parameters.map((p) => [`${p.in}:${p.name}`, p]));
      const newParamMap = new Map(newEp.parameters.map((p) => [`${p.in}:${p.name}`, p]));
      for (const [pKey, np] of newParamMap.entries()) {
        const op = oldParamMap.get(pKey);
        if (!op) {
          if (np.required) {
            breakingChanges.push({
              rule: 'required-param-added',
              severity: 'critical',
              location: `${key} param(${pKey})`,
              message: `新增必填参数 ${np.name}（in: ${np.in}）`,
            });
          } else {
            nonBreakingChanges.push({ rule: 'optional-param-added', location: `${key} param(${pKey})`, message: `新增可选参数 ${np.name}` });
          }
          continue;
        }
        if (!op.required && np.required) {
          breakingChanges.push({
            rule: 'param-made-required',
            severity: 'critical',
            location: `${key} param(${pKey})`,
            message: `参数 ${np.name} 由可选改为必填`,
          });
        }
        if (op.type !== 'any' && np.type !== 'any' && op.type !== np.type) {
          breakingChanges.push({
            rule: 'param-type-changed',
            severity: 'high',
            location: `${key} param(${pKey})`,
            message: `参数 ${np.name} 类型由 ${op.type} 改为 ${np.type}`,
          });
        }
        if (op.enum && np.enum) {
          const newEnumSet = new Set(np.enum);
          for (const val of op.enum) {
            if (!newEnumSet.has(val)) {
              breakingChanges.push({
                rule: 'param-enum-removed',
                severity: 'high',
                location: `${key} param(${pKey})`,
                message: `参数 ${np.name} 移除了枚举值 "${val}"`,
              });
            }
          }
        }
      }

      // RequestBody 比对
      if (!oldEp.requestBodyRequired && newEp.requestBodyRequired) {
        breakingChanges.push({
          rule: 'request-body-made-required',
          severity: 'critical',
          location: `${key} requestBody`,
          message: '请求体由可选变为必填',
        });
      }
      for (const [ct, oldSchema] of Object.entries(oldEp.requestContentSchemas)) {
        if (!Object.hasOwn(newEp.requestContentSchemas, ct)) {
          breakingChanges.push({
            rule: 'request-content-type-removed',
            severity: 'high',
            location: `${key} requestBody(${ct})`,
            message: `移除请求体媒体类型 ${ct}`,
          });
        } else {
          diffSchemas(
            baseLoaded.doc,
            oldSchema,
            targetLoaded.doc,
            newEp.requestContentSchemas[ct],
            'request',
            `${key} requestBody(${ct})`,
            breakingChanges,
            nonBreakingChanges,
          );
        }
      }

      // 2xx 响应比对
      for (const [code, oldResp] of Object.entries(oldEp.responses)) {
        if (!/^2\d\d$/.test(code)) continue;
        const newResp = newEp.responses[code];
        if (!newResp) {
          breakingChanges.push({
            rule: 'success-response-removed',
            severity: 'high',
            location: `${key} response(${code})`,
            message: `原有成功响应状态码 ${code} 被移除`,
          });
          continue;
        }
        for (const [ct, oldSchema] of Object.entries(oldResp.contentSchemas)) {
          if (!Object.hasOwn(newResp.contentSchemas, ct)) {
            breakingChanges.push({
              rule: 'response-content-type-removed',
              severity: 'high',
              location: `${key} response(${code}:${ct})`,
              message: `成功响应移除媒体类型 ${ct}`,
            });
          } else {
            diffSchemas(
              baseLoaded.doc,
              oldSchema,
              targetLoaded.doc,
              newResp.contentSchemas[ct],
              'response',
              `${key} response(${code}:${ct})`,
              breakingChanges,
              nonBreakingChanges,
            );
          }
        }
      }
    }

    for (const key of targetMap.keys()) {
      if (!baseMap.has(key)) {
        nonBreakingChanges.push({ rule: 'endpoint-added', location: key, message: `新增接口 ${key}` });
      }
    }

    return {
      ok: true,
      baseFile: baseLoaded.file,
      targetFile: targetLoaded.file,
      hasBreakingChanges: breakingChanges.length > 0,
      summary: {
        breakingCount: breakingChanges.length,
        nonBreakingCount: nonBreakingChanges.length,
        baseEndpointCount: baseEndpoints.length,
        targetEndpointCount: targetEndpoints.length,
      },
      breakingChanges: breakingChanges.slice(0, 150),
      nonBreakingChanges: nonBreakingChanges.slice(0, 150),
    };
  },

  async audit_spec_quality(args = {}, context = {}) {
    const rootPath = projectRootFrom(context);
    const loaded = await loadOpenApiSpec(rootPath, args.specPath);
    return runSpecQualityAudit(loaded);
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const rootPath = projectRootFrom(ctx);
      const defaultSpec = discoverDefaultSpec(rootPath);
      const snapshot = specSnapshotCache.get(rootPath) || null;
      return buildPanelView(defaultSpec, snapshot, ctx.state || {});
    },

    async action(handler, _payload = {}, ctx = {}) {
      const rootPath = projectRootFrom(ctx);
      if (handler === 'validate_and_audit') {
        const loaded = await loadOpenApiSpec(rootPath);
        const valRes = runSpecValidation(loaded);
        const auditRes = runSpecQualityAudit(loaded);
        const snap = {
          scannedAt: new Date().toISOString().slice(11, 19),
          valid: valRes.valid,
          specVersion: valRes.specVersion,
          endpointCount: valRes.summary.endpointCount,
          errorCount: valRes.summary.errorCount,
          governanceScore: auditRes.governanceScore,
          authCoveragePct: auditRes.summary.authCoveragePct,
        };
        specSnapshotCache.set(rootPath, snap);
        return {
          state: { ...(ctx.state || {}), lastSnapshot: snap },
          toast: valRes.valid
            ? `规范校验通过（${snap.endpointCount} 个端点，治理评分 ${snap.governanceScore}）`
            : `发现 ${snap.errorCount} 处规范错误（治理评分 ${snap.governanceScore}）`,
        };
      }
      return { state: ctx.state || {} };
    },
  },
};
