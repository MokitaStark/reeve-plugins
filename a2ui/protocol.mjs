// Google A2UI（Agent-to-User Interface）协议解析、校验、数据绑定与状态注册表内核。
// 严禁向 stdout 写入任何非协议文本（禁止 console.log）。

import { A2UI_MIME_TYPES, A2UI_PROTOCOL_VERSIONS, A2UI_STANDARD_CATALOG } from './catalog.mjs';

export { A2UI_MIME_TYPES, A2UI_PROTOCOL_VERSIONS, A2UI_STANDARD_CATALOG };

const KNOWN_COMPONENT_TYPES = new Set(Object.keys(A2UI_STANDARD_CATALOG.components));

const FORBIDDEN_POINTER_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

const MAX_SURFACES = 32;
const MAX_COMPONENTS_PER_SURFACE = 200;
const MAX_ACTION_LOG = 50;
const MAX_RECURSION_DEPTH = 32;
const MAX_ARRAY_INDEX = 10000;
const MAX_ARRAY_SPARSE_GAP = 1024;
const MAX_STREAM_BYTES = 2 * 1024 * 1024;
const MAX_STREAM_MESSAGES = 500;

export function isForbiddenPointerSegment(seg) {
  return FORBIDDEN_POINTER_SEGMENTS.has(String(seg || ''));
}

export function decodePointerSegment(seg) {
  return String(seg || '').replace(/~1/g, '/').replace(/~0/g, '~');
}

export function encodePointerSegment(seg) {
  return String(seg || '').replace(/~/g, '~0').replace(/\//g, '~1');
}

export function normalizeJsonPointer(pointer) {
  const raw = String(pointer || '').trim();
  if (!raw || raw === '/') return '/';
  if (raw.startsWith('/')) return raw;
  return `/${raw}`;
}

export function splitJsonPointer(pointer) {
  const norm = normalizeJsonPointer(pointer);
  if (norm === '/') return [];
  const parts = norm.slice(1).split('/').map(decodePointerSegment);
  for (const seg of parts) {
    if (isForbiddenPointerSegment(seg)) {
      throw new Error(`非法 JSON Pointer 键名：${seg}`);
    }
  }
  return parts;
}

function parseStrictArrayIndex(seg) {
  const s = String(seg ?? '');
  if (!/^(0|[1-9]\d*)$/.test(s)) return -1;
  const idx = Number(s);
  return Number.isSafeInteger(idx) ? idx : -1;
}

export function getByJsonPointer(root, pointer, itemScope = null) {
  const raw = String(pointer || '').trim();
  if (!raw) return undefined;
  if (!raw.startsWith('/') && itemScope && typeof itemScope === 'object') {
    const segs = raw.split('/').map(decodePointerSegment);
    let cur = itemScope;
    for (const seg of segs) {
      if (isForbiddenPointerSegment(seg)) return undefined;
      if (cur == null || typeof cur !== 'object') return undefined;
      if (Array.isArray(cur)) {
        const idx = parseStrictArrayIndex(seg);
        if (idx < 0 || idx >= cur.length) return undefined;
        cur = cur[idx];
      } else {
        cur = Object.hasOwn(cur, seg) ? cur[seg] : undefined;
      }
    }
    if (cur !== undefined) return cur;
  }
  const segs = splitJsonPointer(raw);
  let cur = root;
  for (const seg of segs) {
    if (cur == null || typeof cur !== 'object') return undefined;
    if (Array.isArray(cur)) {
      const idx = parseStrictArrayIndex(seg);
      if (idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else if (Object.hasOwn(cur, seg)) {
      cur = cur[seg];
    } else {
      return undefined;
    }
  }
  return cur;
}

function deepCloneSafe(val, depth = 0) {
  if (depth > MAX_RECURSION_DEPTH) {
    throw new Error('A2UI 数据嵌套层级超过安全上限');
  }
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map((item) => deepCloneSafe(item, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    if (isForbiddenPointerSegment(k)) continue;
    out[k] = deepCloneSafe(v, depth + 1);
  }
  return out;
}

function assertSafeArrayWriteIndex(arr, idx, rawSeg) {
  if (!Number.isInteger(idx) || idx < 0 || idx > MAX_ARRAY_INDEX || idx > arr.length + MAX_ARRAY_SPARSE_GAP) {
    throw new Error(`数组索引超出安全上限：${rawSeg}`);
  }
}

export function setByJsonPointer(root, pointer, value) {
  const norm = normalizeJsonPointer(pointer);
  if (norm === '/') {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return deepCloneSafe(value);
    }
    return {};
  }
  const segs = splitJsonPointer(norm);
  const base = root && typeof root === 'object' && !Array.isArray(root) ? deepCloneSafe(root) : {};
  let cur = base;
  for (let i = 0; i < segs.length - 1; i++) {
    const seg = segs[i];
    const nextSeg = segs[i + 1];
    const nextIsIndex = /^(0|[1-9]\d*)$/.test(nextSeg);
    if (Array.isArray(cur)) {
      const idx = parseStrictArrayIndex(seg);
      assertSafeArrayWriteIndex(cur, idx, seg);
      if (cur[idx] == null || typeof cur[idx] !== 'object') {
        cur[idx] = nextIsIndex ? [] : {};
      }
      cur = cur[idx];
    } else {
      if (!Object.hasOwn(cur, seg) || cur[seg] == null || typeof cur[seg] !== 'object') {
        cur[seg] = nextIsIndex ? [] : {};
      }
      cur = cur[seg];
    }
  }
  const leaf = segs[segs.length - 1];
  const clonedValue = deepCloneSafe(value);
  if (Array.isArray(cur)) {
    const idx = leaf === '-' ? cur.length : parseStrictArrayIndex(leaf);
    assertSafeArrayWriteIndex(cur, idx, leaf);
    cur[idx] = clonedValue;
  } else {
    cur[leaf] = clonedValue;
  }
  return base;
}

export function deleteByJsonPointer(root, pointer) {
  const norm = normalizeJsonPointer(pointer);
  if (norm === '/') return {};
  const segs = splitJsonPointer(norm);
  const base = root && typeof root === 'object' ? deepCloneSafe(root) : {};
  let cur = base;
  for (let i = 0; i < segs.length - 1; i++) {
    const seg = segs[i];
    if (cur == null || typeof cur !== 'object') return base;
    if (Array.isArray(cur)) {
      const idx = parseStrictArrayIndex(seg);
      if (idx < 0 || idx >= cur.length) return base;
      cur = cur[idx];
    } else if (Object.hasOwn(cur, seg)) {
      cur = cur[seg];
    } else {
      return base;
    }
  }
  const leaf = segs[segs.length - 1];
  if (Array.isArray(cur)) {
    const idx = parseStrictArrayIndex(leaf);
    if (idx >= 0 && idx < cur.length) {
      cur.splice(idx, 1);
    }
  } else if (cur && typeof cur === 'object' && Object.hasOwn(cur, leaf)) {
    delete cur[leaf];
  }
  return base;
}

/** 提取数据绑定表达式中的 JSON Pointer 路径（若存在）。 */
export function extractBoundPath(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return null;
  if (typeof spec['@path'] === 'string' && spec['@path'].trim()) return spec['@path'].trim();
  if (typeof spec.path === 'string' && spec.path.trim()) return spec.path.trim();
  return null;
}

/** 统一解析 v0.8 / v0.9 / v1.0 的字面量或路径绑定值。 */
export function resolveBoundValue(spec, dataModel = {}, itemScope = null, depth = 0) {
  if (depth > MAX_RECURSION_DEPTH) {
    throw new Error('A2UI 数据绑定嵌套层级超过安全上限');
  }
  if (spec === undefined || spec === null) return spec;
  if (typeof spec === 'string' || typeof spec === 'number' || typeof spec === 'boolean') {
    return spec;
  }
  if (Array.isArray(spec)) {
    return spec.map((item) => resolveBoundValue(item, dataModel, itemScope, depth + 1));
  }
  if (typeof spec === 'object') {
    const boundPath = extractBoundPath(spec);
    if (boundPath) {
      const resolved = getByJsonPointer(dataModel, boundPath, itemScope);
      if (resolved !== undefined) return resolved;
    }
    if (Object.hasOwn(spec, 'literalString')) return spec.literalString;
    if (Object.hasOwn(spec, 'literalNumber')) return spec.literalNumber;
    if (Object.hasOwn(spec, 'literalBoolean')) return spec.literalBoolean;
    if (Object.hasOwn(spec, 'literalArray')) return spec.literalArray;
    if (Object.hasOwn(spec, 'literal')) return spec.literal;
    if (Object.hasOwn(spec, 'value')) return resolveBoundValue(spec.value, dataModel, itemScope, depth + 1);
  }
  return undefined;
}

/** 解码 v0.8 dataModelUpdate.contents 邻接表为普通 JSON 对象。 */
export function decodeAdjacencyContents(contents, depth = 0) {
  if (depth > MAX_RECURSION_DEPTH) {
    throw new Error('A2UI adjacency 嵌套层级超过安全上限');
  }
  if (!Array.isArray(contents)) return {};
  const result = {};
  for (const entry of contents) {
    if (!entry || typeof entry !== 'object') continue;
    const key = String(entry.key || '').trim();
    if (!key || isForbiddenPointerSegment(key)) continue;
    if (Object.hasOwn(entry, 'valueString')) {
      result[key] = entry.valueString;
    } else if (Object.hasOwn(entry, 'valueNumber')) {
      result[key] = entry.valueNumber;
    } else if (Object.hasOwn(entry, 'valueBoolean')) {
      result[key] = Boolean(entry.valueBoolean);
    } else if (Object.hasOwn(entry, 'valueMap')) {
      result[key] = decodeAdjacencyContents(entry.valueMap, depth + 1);
    } else if (Object.hasOwn(entry, 'valueList') && Array.isArray(entry.valueList)) {
      result[key] = entry.valueList.map((item) =>
        item && typeof item === 'object' && Object.hasOwn(item, 'valueMap')
          ? decodeAdjacencyContents(item.valueMap, depth + 1)
          : resolveBoundValue(item, {}, null, depth + 1),
      );
    } else if (Object.hasOwn(entry, 'value')) {
      result[key] = entry.value;
    }
  }
  return result;
}

function extractChildIdsFromComponentProps(type, props) {
  const ids = [];
  const pushId = (v) => {
    if (typeof v === 'string' && v.trim()) ids.push(v.trim());
  };
  if (Array.isArray(props.children)) {
    for (const c of props.children) pushId(c);
  } else if (props.children && typeof props.children === 'object') {
    if (Array.isArray(props.children.explicitList)) {
      for (const c of props.children.explicitList) pushId(c);
    }
    if (props.children.template && typeof props.children.template === 'object') {
      pushId(props.children.template.componentId);
    }
  }
  pushId(props.child);
  pushId(props.entryPointChild);
  pushId(props.contentChild);
  if (props.itemTemplate && typeof props.itemTemplate === 'object') {
    pushId(props.itemTemplate.componentId);
  }
  if (props.template && typeof props.template === 'object') {
    pushId(props.template.componentId);
  }
  const tabList = Array.isArray(props.tabItems) ? props.tabItems : Array.isArray(props.tabs) ? props.tabs : [];
  for (const tab of tabList) {
    if (tab && typeof tab === 'object') pushId(tab.child);
  }
  return [...new Set(ids)];
}

/** 将 v0.8 / v0.9 / v1.0 组件定义归一化为统一结构。 */
export function normalizeComponentDef(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('组件定义必须是对象');
  }
  const id = String(raw.id || '').trim();
  if (!id) {
    throw new Error('组件缺少必填字段 id');
  }
  let type = '';
  let props = {};
  if (typeof raw.component === 'string') {
    type = raw.component.trim();
    for (const [k, v] of Object.entries(raw)) {
      if (k === 'id' || k === 'component' || k === 'weight' || isForbiddenPointerSegment(k)) continue;
      props[k] = v;
    }
  } else if (raw.component && typeof raw.component === 'object' && !Array.isArray(raw.component)) {
    const keys = Object.keys(raw.component).filter((k) => !isForbiddenPointerSegment(k));
    if (keys.length === 0) {
      throw new Error(`组件 ${id} 的 component 对象为空`);
    }
    type = keys[0];
    const inner = raw.component[type];
    props = inner && typeof inner === 'object' && !Array.isArray(inner) ? deepCloneSafe(inner) : {};
  } else if (typeof raw.type === 'string') {
    type = raw.type.trim();
    for (const [k, v] of Object.entries(raw)) {
      if (k === 'id' || k === 'type' || k === 'weight' || isForbiddenPointerSegment(k)) continue;
      props[k] = v;
    }
  } else {
    throw new Error(`组件 ${id} 缺少 component 字段`);
  }

  let template = null;
  if (props.itemTemplate && typeof props.itemTemplate === 'object') {
    template = {
      componentId: String(props.itemTemplate.componentId || '').trim(),
      path: String(props.itemTemplate.path || props.itemTemplate.dataBinding || '').trim(),
    };
  } else if (props.template && typeof props.template === 'object') {
    template = {
      componentId: String(props.template.componentId || '').trim(),
      path: String(props.template.path || props.template.dataBinding || '').trim(),
    };
  } else if (props.children && typeof props.children === 'object' && !Array.isArray(props.children) && props.children.template) {
    template = {
      componentId: String(props.children.template.componentId || '').trim(),
      path: String(props.children.template.dataBinding || props.children.template.path || '').trim(),
    };
  }

  return {
    id,
    type,
    props,
    children: extractChildIdsFromComponentProps(type, props),
    template,
    weight: typeof raw.weight === 'number' ? raw.weight : typeof props.weight === 'number' ? props.weight : undefined,
  };
}

/** 将单条 A2UI 消息（v0.8 / v0.9 / v1.0）归一化。 */
export function normalizeA2UIMessage(rawInput) {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    throw new Error('A2UI 消息必须是 JSON 对象');
  }
  const declaredVersion = typeof rawInput.version === 'string' ? rawInput.version.trim() : '';
  const body =
    rawInput.agent_to_renderer && typeof rawInput.agent_to_renderer === 'object'
      ? rawInput.agent_to_renderer
      : rawInput.renderer_to_agent && typeof rawInput.renderer_to_agent === 'object'
        ? rawInput.renderer_to_agent
        : rawInput;

  const topSurfaceId = typeof body.surfaceId === 'string' ? body.surfaceId.trim() : '';

  if (body.createSurface && typeof body.createSurface === 'object') {
    const p = body.createSurface;
    const surfaceId = String(p.surfaceId || topSurfaceId || '').trim();
    if (!surfaceId) throw new Error('createSurface 缺少 surfaceId');
    return {
      kind: 'createSurface',
      version: declaredVersion || (rawInput.agent_to_renderer ? 'v1.0' : 'v0.9'),
      surfaceId,
      rootId: String(p.root || p.rootId || 'root').trim() || 'root',
      catalogId: String(p.catalogId || p['@catalogId'] || A2UI_STANDARD_CATALOG.catalogId).trim(),
      styles: p.styles && typeof p.styles === 'object' ? deepCloneSafe(p.styles) : {},
      theme: p.theme && typeof p.theme === 'object' ? deepCloneSafe(p.theme) : {},
      sendDataModel: Boolean(p.sendDataModel),
    };
  }

  if (body.beginRendering && typeof body.beginRendering === 'object') {
    const p = body.beginRendering;
    const surfaceId = String(p.surfaceId || topSurfaceId || '').trim();
    if (!surfaceId) throw new Error('beginRendering 缺少 surfaceId');
    return {
      kind: 'createSurface',
      version: declaredVersion || 'v0.8',
      surfaceId,
      rootId: String(p.root || 'root').trim() || 'root',
      catalogId: String(p.catalogId || A2UI_STANDARD_CATALOG.legacyCatalogId).trim(),
      styles: p.styles && typeof p.styles === 'object' ? deepCloneSafe(p.styles) : {},
      theme: {},
      sendDataModel: false,
    };
  }

  if (body.updateComponents && typeof body.updateComponents === 'object') {
    const p = body.updateComponents;
    const surfaceId = String(p.surfaceId || topSurfaceId || '').trim();
    if (!surfaceId) throw new Error('updateComponents 缺少 surfaceId');
    const rawComps = Array.isArray(p.components) ? p.components : [];
    return {
      kind: 'updateComponents',
      version: declaredVersion || (rawInput.agent_to_renderer ? 'v1.0' : 'v0.9'),
      surfaceId,
      components: rawComps.map(normalizeComponentDef),
    };
  }

  if (body.surfaceUpdate && typeof body.surfaceUpdate === 'object') {
    const p = body.surfaceUpdate;
    const surfaceId = String(p.surfaceId || topSurfaceId || '').trim();
    if (!surfaceId) throw new Error('surfaceUpdate 缺少 surfaceId');
    const rawComps = Array.isArray(p.components) ? p.components : [];
    return {
      kind: 'updateComponents',
      version: declaredVersion || 'v0.8',
      surfaceId,
      components: rawComps.map(normalizeComponentDef),
    };
  }

  if (body.updateDataModel && typeof body.updateDataModel === 'object') {
    const p = body.updateDataModel;
    const surfaceId = String(p.surfaceId || topSurfaceId || '').trim();
    if (!surfaceId) throw new Error('updateDataModel 缺少 surfaceId');
    const hasDataModel = Object.hasOwn(p, 'dataModel') && p.dataModel && typeof p.dataModel === 'object';
    const path = normalizeJsonPointer(p['@path'] || p.path || '/');
    const hasValue = Object.hasOwn(p, 'value') && p.value !== undefined;
    // A2UI v0.9/v1.0：非根路径未提供 value/dataModel 或显式置 null 时表示删除该路径字段
    const remove = Boolean(p.remove) || (path !== '/' && ((hasValue && p.value === null) || (!hasValue && !hasDataModel)));
    return {
      kind: 'updateDataModel',
      version: declaredVersion || (Object.hasOwn(p, '@path') || rawInput.agent_to_renderer ? 'v1.0' : 'v0.9'),
      surfaceId,
      path,
      value: hasDataModel ? deepCloneSafe(p.dataModel) : hasValue ? deepCloneSafe(p.value) : {},
      remove,
    };
  }

  if (body.dataModelUpdate && typeof body.dataModelUpdate === 'object') {
    const p = body.dataModelUpdate;
    const surfaceId = String(p.surfaceId || topSurfaceId || '').trim();
    if (!surfaceId) throw new Error('dataModelUpdate 缺少 surfaceId');
    const path = normalizeJsonPointer(p.path || '/');
    const value = Array.isArray(p.contents)
      ? decodeAdjacencyContents(p.contents)
      : Object.hasOwn(p, 'value')
        ? deepCloneSafe(p.value)
        : {};
    return {
      kind: 'updateDataModel',
      version: declaredVersion || 'v0.8',
      surfaceId,
      path,
      value,
      remove: false,
    };
  }

  if (body.deleteSurface && typeof body.deleteSurface === 'object') {
    const surfaceId = String(body.deleteSurface.surfaceId || topSurfaceId || '').trim();
    if (!surfaceId) throw new Error('deleteSurface 缺少 surfaceId');
    return {
      kind: 'deleteSurface',
      version: declaredVersion || 'v0.9',
      surfaceId,
    };
  }

  if (body.userAction && typeof body.userAction === 'object') {
    const p = body.userAction;
    return {
      kind: 'userAction',
      version: declaredVersion || 'v0.8',
      surfaceId: String(p.surfaceId || topSurfaceId || '').trim(),
      name: String(p.name || '').trim(),
      sourceComponentId: String(p.sourceComponentId || '').trim(),
      timestamp: String(p.timestamp || new Date().toISOString()),
      context: p.context && typeof p.context === 'object' ? deepCloneSafe(p.context) : {},
    };
  }

  if (body.action && typeof body.action === 'object') {
    const p = body.action;
    return {
      kind: 'userAction',
      version: declaredVersion || 'v0.9',
      surfaceId: String(p.surfaceId || topSurfaceId || '').trim(),
      name: String(p.name || '').trim(),
      sourceComponentId: String(p.sourceComponentId || '').trim(),
      timestamp: String(p.timestamp || new Date().toISOString()),
      context: p.context && typeof p.context === 'object' ? deepCloneSafe(p.context) : {},
    };
  }

  if (body.callRendererFunction && typeof body.callRendererFunction === 'object') {
    return {
      kind: 'callRendererFunction',
      version: declaredVersion || 'v1.0',
      surfaceId: String(body.callRendererFunction.surfaceId || topSurfaceId || '').trim(),
      payload: deepCloneSafe(body.callRendererFunction),
    };
  }

  if (body.callAgentFunction && typeof body.callAgentFunction === 'object') {
    return {
      kind: 'callAgentFunction',
      version: declaredVersion || 'v1.0',
      surfaceId: String(body.callAgentFunction.surfaceId || topSurfaceId || '').trim(),
      payload: deepCloneSafe(body.callAgentFunction),
    };
  }

  throw new Error('无法识别的 A2UI 消息类型');
}

function stripMarkdownFences(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return '';
  if (!trimmed.includes('```')) return trimmed;
  // 若本身以 JSON / SSE 开头且非围栏块，保持原样避免误裁内嵌 Markdown 字符串中的反引号
  if (!trimmed.startsWith('```') && /^(\{|\[|data:)/.test(trimmed)) {
    return trimmed;
  }
  const lines = trimmed.split(/\r?\n/);
  const out = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) out.push(line);
  }
  return out.length > 0 ? out.join('\n').trim() : trimmed;
}

/** 切分多段拼接 JSON 对象或 JSONL 文本（按括号深度增量定界，避免 O(N^2) 重复解析）。 */
function splitJsonObjectsFromText(text) {
  if (Buffer.byteLength(text, 'utf8') > MAX_STREAM_BYTES) {
    throw new Error(`A2UI 消息流超过 ${MAX_STREAM_BYTES} 字节安全上限`);
  }
  const cleaned = stripMarkdownFences(text);
  if (!cleaned) return [];
  try {
    const parsed = JSON.parse(cleaned);
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    if (arr.length > MAX_STREAM_MESSAGES) {
      throw new Error(`A2UI 消息条数超过上限（最多 ${MAX_STREAM_MESSAGES} 条）`);
    }
    return arr;
  } catch (err) {
    if (err instanceof Error && err.message.includes('超过上限')) {
      throw err;
    }
    // 回退按 JSONL 逐行解析，并兼容格式化多行 JSON 对象拼接
  }
  const lines = cleaned.split(/\r?\n/);
  const items = [];
  let buffer = '';
  let braceDepth = 0;
  let bracketDepth = 0;
  let inString = false;
  let escaped = false;
  const updateDepth = (segment) => {
    for (let k = 0; k < segment.length; k++) {
      const ch = segment[k];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        braceDepth++;
      } else if (ch === '}') {
        braceDepth--;
      } else if (ch === '[') {
        bracketDepth++;
      } else if (ch === ']') {
        bracketDepth--;
      }
    }
  };
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trim();
    if (!line) continue;
    if (!buffer && line.startsWith('data:')) {
      line = line.slice(5).trim();
      if (!line || line === '[DONE]') continue;
    }
    buffer = buffer ? `${buffer}\n${line}` : line;
    updateDepth(line);
    if (braceDepth < 0 || bracketDepth < 0) {
      throw new Error(`存在不匹配的 JSON 括号：${buffer.slice(0, 80)}`);
    }
    if (!inString && braceDepth === 0 && bracketDepth === 0) {
      const obj = JSON.parse(buffer);
      if (Array.isArray(obj)) {
        for (const el of obj) {
          items.push(el);
          if (items.length > MAX_STREAM_MESSAGES) {
            throw new Error(`A2UI 消息条数超过上限（最多 ${MAX_STREAM_MESSAGES} 条）`);
          }
        }
      } else {
        items.push(obj);
        if (items.length > MAX_STREAM_MESSAGES) {
          throw new Error(`A2UI 消息条数超过上限（最多 ${MAX_STREAM_MESSAGES} 条）`);
        }
      }
      buffer = '';
    }
  }
  if (buffer.trim()) {
    throw new Error(`存在未闭合或语法错误的 JSON 片段：${buffer.slice(0, 80)}`);
  }
  return items;
}

/** 解析对象、消息数组、JSONL 或 Markdown 代码块为归一化 A2UI 消息流。 */
export function parseA2UIStream(input) {
  const errors = [];
  let rawItems = [];
  if (typeof input === 'string') {
    try {
      rawItems = splitJsonObjectsFromText(input);
    } catch (err) {
      return { messages: [], detectedVersion: 'v0.9', errors: [err.message] };
    }
  } else if (Array.isArray(input)) {
    if (input.length > MAX_STREAM_MESSAGES) {
      return { messages: [], detectedVersion: 'v0.9', errors: [`A2UI 消息条数超过上限（最多 ${MAX_STREAM_MESSAGES} 条）`] };
    }
    rawItems = input;
  } else if (input && typeof input === 'object') {
    rawItems = [input];
  } else {
    return { messages: [], detectedVersion: 'v0.9', errors: ['输入必须是 A2UI JSON/JSONL 字符串、对象或数组'] };
  }

  const messages = [];
  const versionVotes = new Set();
  for (let i = 0; i < rawItems.length; i++) {
    try {
      const norm = normalizeA2UIMessage(rawItems[i]);
      messages.push(norm);
      if (norm.version) versionVotes.add(norm.version);
    } catch (err) {
      errors.push(`第 ${i + 1} 条消息无效：${err.message}`);
    }
  }

  const detectedVersion = versionVotes.has('v1.0')
    ? 'v1.0'
    : versionVotes.has('v0.9')
      ? 'v0.9'
      : versionVotes.has('v0.8')
        ? 'v0.8'
        : 'v0.9';

  return { messages, detectedVersion, errors };
}

function detectComponentGraphCycles(surface) {
  const cycles = [];
  const state = new Map();
  const stack = [];
  const visit = (id) => {
    const mark = state.get(id);
    if (mark === 2) return;
    if (mark === 1) {
      const idx = stack.indexOf(id);
      cycles.push(stack.slice(Math.max(0, idx)).concat(id).join(' -> '));
      return;
    }
    const comp = surface.components.get(id);
    if (!comp) return;
    state.set(id, 1);
    stack.push(id);
    for (const childId of comp.children) {
      visit(childId);
    }
    stack.pop();
    state.set(id, 2);
  };
  for (const id of surface.components.keys()) {
    if (!state.has(id)) visit(id);
  }
  return cycles;
}

const MAX_VALIDATION_REGEXP_LEN = 256;

function collectSurfaceDiagnostics(surface, { strictCatalog = false } = {}) {
  const errors = [];
  const warnings = [];
  if (surface.rootId && surface.components.size > 0 && !surface.components.has(surface.rootId)) {
    warnings.push(`Surface「${surface.surfaceId}」缺少根组件「${surface.rootId}」`);
  }
  for (const comp of surface.components.values()) {
    if (!KNOWN_COMPONENT_TYPES.has(comp.type)) {
      const msg = `Surface「${surface.surfaceId}」包含非标准目录组件「${comp.type}」(${comp.id})`;
      if (strictCatalog) errors.push(msg);
      else warnings.push(msg);
    }
    for (const childId of comp.children) {
      if (!surface.components.has(childId)) {
        warnings.push(`组件「${comp.id}」引用了尚未定义的子组件「${childId}」`);
      }
    }
    if (comp.template && comp.template.componentId && !surface.components.has(comp.template.componentId)) {
      warnings.push(`列表组件「${comp.id}」的模板引用了尚未定义的组件「${comp.template.componentId}」`);
    }
    if (comp.type === 'TextField' && typeof comp.props?.validationRegexp === 'string' && comp.props.validationRegexp.trim()) {
      const pattern = comp.props.validationRegexp.trim();
      if (pattern.length > MAX_VALIDATION_REGEXP_LEN) {
        warnings.push(`组件「${comp.id}」的 validationRegexp 超过 ${MAX_VALIDATION_REGEXP_LEN} 字符安全上限`);
      } else {
        try {
          // 仅验证正则语法有效性
          new RegExp(pattern);
        } catch {
          warnings.push(`组件「${comp.id}」的 validationRegexp 语法无效：${pattern}`);
        }
      }
    }
  }
  const cycles = detectComponentGraphCycles(surface);
  for (const cyc of cycles) {
    errors.push(`Surface「${surface.surfaceId}」存在组件循环引用：${cyc}`);
  }
  return { errors, warnings };
}

/** 仅执行静态解析与结构校验（不修改任何运行时状态）。 */
export function validateA2UIMessages(input, options = {}) {
  const strictCatalog = Boolean(options.strictCatalog);
  const parsed = parseA2UIStream(input);
  const errors = [...parsed.errors];
  const warnings = [];
  const preview = new A2UISurfaceRegistry();

  for (const msg of parsed.messages) {
    try {
      preview.applyNormalizedMessage(msg);
    } catch (err) {
      errors.push(err.message);
    }
  }

  const surfacesPreview = [];
  for (const surface of preview.surfaces.values()) {
    const diag = collectSurfaceDiagnostics(surface, { strictCatalog });
    errors.push(...diag.errors);
    warnings.push(...diag.warnings);
    surfacesPreview.push({
      surfaceId: surface.surfaceId,
      rootId: surface.rootId,
      version: surface.version,
      catalogId: surface.catalogId,
      componentCount: surface.components.size,
      dataKeys: Object.keys(surface.dataModel || {}),
    });
  }

  return {
    ok: errors.length === 0,
    detectedVersion: parsed.detectedVersion,
    messageCount: parsed.messages.length,
    surfacesPreview,
    errors,
    warnings,
  };
}

/** 管理当前插件实例维护的所有 A2UI Surface 与交互事件日志。 */
export class A2UISurfaceRegistry {
  constructor() {
    this.surfaces = new Map();
  }

  clear() {
    this.surfaces.clear();
  }

  ensureSurface(surfaceId, defaults = {}) {
    const id = String(surfaceId || '').trim();
    if (!id) throw new Error('surfaceId 不能为空');
    if (this.surfaces.has(id)) {
      const existing = this.surfaces.get(id);
      if (defaults.rootId) existing.rootId = defaults.rootId;
      if (defaults.catalogId) existing.catalogId = defaults.catalogId;
      if (defaults.version) existing.version = defaults.version;
      if (defaults.styles && Object.keys(defaults.styles).length > 0) {
        existing.styles = { ...existing.styles, ...defaults.styles };
      }
      if (defaults.theme && Object.keys(defaults.theme).length > 0) {
        existing.theme = { ...existing.theme, ...defaults.theme };
      }
      return existing;
    }
    if (this.surfaces.size >= MAX_SURFACES) {
      const oldestKey = this.surfaces.keys().next().value;
      if (oldestKey) this.surfaces.delete(oldestKey);
    }
    const surface = {
      surfaceId: id,
      rootId: defaults.rootId || 'root',
      catalogId: defaults.catalogId || A2UI_STANDARD_CATALOG.catalogId,
      version: defaults.version || 'v0.9',
      styles: defaults.styles ? deepCloneSafe(defaults.styles) : {},
      theme: defaults.theme ? deepCloneSafe(defaults.theme) : {},
      components: new Map(),
      dataModel: {},
      actionLog: [],
      updatedAt: new Date().toISOString(),
    };
    this.surfaces.set(id, surface);
    return surface;
  }

  applyNormalizedMessage(msg) {
    if (!msg || typeof msg !== 'object') return null;
    if (msg.kind === 'createSurface') {
      const surface = this.ensureSurface(msg.surfaceId, {
        rootId: msg.rootId,
        catalogId: msg.catalogId,
        version: msg.version,
        styles: msg.styles,
        theme: msg.theme,
      });
      surface.updatedAt = new Date().toISOString();
      return { kind: msg.kind, surfaceId: surface.surfaceId };
    }

    if (msg.kind === 'updateComponents') {
      const surface = this.ensureSurface(msg.surfaceId, { version: msg.version });
      for (const comp of msg.components) {
        if (!surface.components.has(comp.id) && surface.components.size >= MAX_COMPONENTS_PER_SURFACE) {
          throw new Error(`Surface「${surface.surfaceId}」组件数已达上限（${MAX_COMPONENTS_PER_SURFACE}）`);
        }
        surface.components.set(comp.id, comp);
      }
      if (!surface.components.has(surface.rootId) && msg.components.length > 0) {
        const rootCandidate = msg.components.find((c) => c.id === 'root');
        if (rootCandidate) surface.rootId = 'root';
      }
      surface.updatedAt = new Date().toISOString();
      return { kind: msg.kind, surfaceId: surface.surfaceId, componentCount: msg.components.length };
    }

    if (msg.kind === 'updateDataModel') {
      const surface = this.ensureSurface(msg.surfaceId, { version: msg.version });
      if (msg.remove) {
        surface.dataModel = deleteByJsonPointer(surface.dataModel, msg.path);
      } else {
        surface.dataModel = setByJsonPointer(surface.dataModel, msg.path, msg.value);
      }
      surface.updatedAt = new Date().toISOString();
      return { kind: msg.kind, surfaceId: surface.surfaceId, path: msg.path };
    }

    if (msg.kind === 'deleteSurface') {
      const existed = this.surfaces.delete(msg.surfaceId);
      return { kind: msg.kind, surfaceId: msg.surfaceId, deleted: existed };
    }

    if (msg.kind === 'userAction' && msg.surfaceId) {
      const surface = this.surfaces.get(msg.surfaceId);
      if (surface) {
        this.recordAction(msg.surfaceId, msg);
      }
      return { kind: msg.kind, surfaceId: msg.surfaceId, name: msg.name };
    }

    return { kind: msg.kind || 'unknown', surfaceId: msg.surfaceId || '' };
  }

  applyNormalizedMessages(messages, detectedVersion = 'v0.9', parseErrors = []) {
    const applied = [];
    const affectedSurfaces = new Set();
    for (const msg of messages) {
      const res = this.applyNormalizedMessage(msg);
      if (res) {
        applied.push(res);
        if (res.surfaceId) affectedSurfaces.add(res.surfaceId);
      }
    }
    const warnings = [];
    for (const id of affectedSurfaces) {
      const surf = this.surfaces.get(id);
      if (!surf) continue;
      const diag = collectSurfaceDiagnostics(surf, { strictCatalog: false });
      warnings.push(...diag.errors, ...diag.warnings);
    }
    return {
      ok: parseErrors.length === 0,
      detectedVersion,
      appliedCount: applied.length,
      affectedSurfaces: [...affectedSurfaces],
      errors: parseErrors,
      warnings,
      surfaces: [...affectedSurfaces]
        .filter((id) => this.surfaces.has(id))
        .map((id) => this.summarizeSurface(this.surfaces.get(id))),
    };
  }

  applyMessages(input) {
    const parsed = parseA2UIStream(input);
    if (parsed.errors.length > 0 && parsed.messages.length === 0) {
      throw new Error(parsed.errors.join('；'));
    }
    return this.applyNormalizedMessages(parsed.messages, parsed.detectedVersion, parsed.errors);
  }

  summarizeSurface(surface) {
    return {
      surfaceId: surface.surfaceId,
      rootId: surface.rootId,
      version: surface.version,
      catalogId: surface.catalogId,
      componentCount: surface.components.size,
      dataKeys: Object.keys(surface.dataModel || {}),
      actionCount: surface.actionLog.length,
      updatedAt: surface.updatedAt,
    };
  }

  listSurfaces() {
    return [...this.surfaces.values()].map((s) => this.summarizeSurface(s));
  }

  getSurface(surfaceId) {
    return this.surfaces.get(String(surfaceId || '').trim()) || null;
  }

  serializeSurface(surfaceId) {
    const surface = this.getSurface(surfaceId);
    if (!surface) return null;
    return {
      surfaceId: surface.surfaceId,
      rootId: surface.rootId,
      version: surface.version,
      catalogId: surface.catalogId,
      styles: deepCloneSafe(surface.styles),
      theme: deepCloneSafe(surface.theme),
      components: [...surface.components.values()],
      dataModel: deepCloneSafe(surface.dataModel),
      actionLog: surface.actionLog.slice(-15),
      updatedAt: surface.updatedAt,
    };
  }

  updateDataModel(surfaceId, pointerPath, value, remove = false) {
    const surface = this.getSurface(surfaceId);
    if (!surface) {
      throw new Error(`未找到 Surface：${surfaceId}`);
    }
    if (remove) {
      surface.dataModel = deleteByJsonPointer(surface.dataModel, pointerPath);
    } else {
      surface.dataModel = setByJsonPointer(surface.dataModel, pointerPath, value);
    }
    surface.updatedAt = new Date().toISOString();
    return this.serializeSurface(surface.surfaceId);
  }

  deleteSurface(surfaceId) {
    const id = String(surfaceId || '').trim();
    return this.surfaces.delete(id);
  }

  resolveActionContext(surfaceId, contextSpec, itemScope = null) {
    const surface = this.getSurface(surfaceId);
    const dataModel = surface ? surface.dataModel : {};
    const resolveNested = (val, depth = 0) => {
      if (depth > MAX_RECURSION_DEPTH) {
        throw new Error('A2UI 上下文嵌套层级超过安全上限');
      }
      if (val === null || val === undefined || typeof val !== 'object') {
        return val;
      }
      if (Array.isArray(val)) {
        return val.map((item) => resolveNested(item, depth + 1));
      }
      const hasBindingKey =
        extractBoundPath(val) !== null ||
        Object.hasOwn(val, 'literalString') ||
        Object.hasOwn(val, 'literalNumber') ||
        Object.hasOwn(val, 'literalBoolean') ||
        Object.hasOwn(val, 'literalArray') ||
        Object.hasOwn(val, 'literal');
      if (hasBindingKey) {
        return resolveBoundValue(val, dataModel, itemScope, depth + 1);
      }
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        if (isForbiddenPointerSegment(k)) continue;
        out[k] = resolveNested(v, depth + 1);
      }
      return out;
    };

    const resolved = {};
    if (Array.isArray(contextSpec)) {
      for (const entry of contextSpec) {
        if (!entry || typeof entry !== 'object') continue;
        const key = String(entry.key || '').trim();
        if (!key || isForbiddenPointerSegment(key)) continue;
        resolved[key] = resolveNested(entry.value ?? entry, 0);
      }
      return resolved;
    }
    if (contextSpec && typeof contextSpec === 'object') {
      for (const [key, val] of Object.entries(contextSpec)) {
        if (isForbiddenPointerSegment(key)) continue;
        resolved[key] = resolveNested(val, 0);
      }
    }
    return resolved;
  }

  recordAction(surfaceId, actionPayload) {
    const surface = this.getSurface(surfaceId);
    if (!surface) return null;
    const entry = {
      surfaceId: surface.surfaceId,
      name: String(actionPayload.name || ''),
      sourceComponentId: String(actionPayload.sourceComponentId || ''),
      timestamp: String(actionPayload.timestamp || new Date().toISOString()),
      context: deepCloneSafe(actionPayload.context || {}),
    };
    surface.actionLog.push(entry);
    if (surface.actionLog.length > MAX_ACTION_LOG) {
      surface.actionLog.splice(0, surface.actionLog.length - MAX_ACTION_LOG);
    }
    surface.updatedAt = entry.timestamp;
    return entry;
  }
}

function convertBindingKeySyntax(val, useAtPath, depth = 0) {
  if (depth > MAX_RECURSION_DEPTH) {
    throw new Error('A2UI 导出嵌套层级超过安全上限');
  }
  if (val === null || val === undefined || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map((item) => convertBindingKeySyntax(item, useAtPath, depth + 1));
  const out = {};
  const keys = Object.keys(val);
  const isBindingObj =
    keys.length <= 2 &&
    ((Object.hasOwn(val, '@path') && typeof val['@path'] === 'string') ||
      (Object.hasOwn(val, 'path') && typeof val.path === 'string' && !Object.hasOwn(val, 'componentId')));
  for (const [k, v] of Object.entries(val)) {
    if (isForbiddenPointerSegment(k)) continue;
    if (isBindingObj && k === '@path' && !useAtPath) {
      out.path = v;
    } else if (isBindingObj && k === 'path' && useAtPath) {
      out['@path'] = v;
    } else {
      out[k] = convertBindingKeySyntax(v, useAtPath, depth + 1);
    }
  }
  return out;
}

function toLegacyV08Component(comp) {
  const props = convertBindingKeySyntax(deepCloneSafe(comp.props), false);
  if (Array.isArray(props.children)) {
    props.children = { explicitList: props.children };
  }
  if (props.itemTemplate && typeof props.itemTemplate === 'object') {
    props.children = {
      template: {
        componentId: props.itemTemplate.componentId,
        dataBinding: props.itemTemplate.path || props.itemTemplate.dataBinding || '',
      },
    };
    delete props.itemTemplate;
  }
  if (props.action && typeof props.action === 'object' && props.action.context && !Array.isArray(props.action.context)) {
    props.action = {
      ...props.action,
      context: Object.entries(props.action.context).map(([key, value]) => ({ key, value })),
    };
  }
  const legacyType = comp.type === 'ListView' ? 'List' : comp.type === 'ChoicePicker' ? 'MultipleChoice' : comp.type;
  return {
    id: comp.id,
    ...(typeof comp.weight === 'number' ? { weight: comp.weight } : {}),
    component: {
      [legacyType]: props,
    },
  };
}

function toV09Component(comp, useAtPath = false) {
  const props = convertBindingKeySyntax(deepCloneSafe(comp.props), useAtPath);
  if (props.children && !Array.isArray(props.children) && typeof props.children === 'object') {
    if (Array.isArray(props.children.explicitList)) {
      props.children = props.children.explicitList;
    } else if (props.children.template && typeof props.children.template === 'object') {
      props.itemTemplate = {
        componentId: props.children.template.componentId,
        path: props.children.template.dataBinding || props.children.template.path || '',
      };
      delete props.children;
    }
  }
  return {
    id: comp.id,
    component: comp.type,
    ...(typeof comp.weight === 'number' ? { weight: comp.weight } : {}),
    ...props,
  };
}

function encodeAdjacencyEntries(obj, depth = 0) {
  if (depth > MAX_RECURSION_DEPTH) {
    throw new Error('A2UI adjacency 导出嵌套层级超过安全上限');
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return [];
  const entries = [];
  for (const [key, val] of Object.entries(obj)) {
    if (isForbiddenPointerSegment(key) || val === undefined || val === null) continue;
    if (typeof val === 'string') {
      entries.push({ key, valueString: val });
    } else if (typeof val === 'number') {
      entries.push({ key, valueNumber: val });
    } else if (typeof val === 'boolean') {
      entries.push({ key, valueBoolean: val });
    } else if (Array.isArray(val)) {
      entries.push({
        key,
        valueList: val.map((item) =>
          item && typeof item === 'object' && !Array.isArray(item)
            ? { valueMap: encodeAdjacencyEntries(item, depth + 1) }
            : { value: item },
        ),
      });
    } else if (val && typeof val === 'object') {
      entries.push({ key, valueMap: encodeAdjacencyEntries(val, depth + 1) });
    }
  }
  return entries;
}

/** 将 Surface 导出为指定协议版本的标准 JSONL 文本。 */
export function exportSurfaceToJsonl(surface, targetVersion = 'v0.9') {
  if (!surface) throw new Error('Surface 不能为空');
  const ver = A2UI_PROTOCOL_VERSIONS.includes(targetVersion) ? targetVersion : 'v0.9';
  const comps = surface.components instanceof Map ? [...surface.components.values()] : surface.components || [];
  const lines = [];

  if (ver === 'v0.8') {
    lines.push(
      JSON.stringify({
        beginRendering: {
          surfaceId: surface.surfaceId,
          root: surface.rootId,
          catalogId: A2UI_STANDARD_CATALOG.legacyCatalogId,
          ...(surface.styles && Object.keys(surface.styles).length > 0 ? { styles: surface.styles } : {}),
        },
      }),
    );
    lines.push(
      JSON.stringify({
        surfaceUpdate: {
          surfaceId: surface.surfaceId,
          components: comps.map(toLegacyV08Component),
        },
      }),
    );
    lines.push(
      JSON.stringify({
        dataModelUpdate: {
          surfaceId: surface.surfaceId,
          path: '/',
          contents: encodeAdjacencyEntries(surface.dataModel || {}),
        },
      }),
    );
  } else if (ver === 'v1.0') {
    lines.push(
      JSON.stringify({
        version: 'v1.0',
        agent_to_renderer: {
          createSurface: {
            surfaceId: surface.surfaceId,
            root: surface.rootId,
            '@catalogId': A2UI_STANDARD_CATALOG.v1CatalogId,
            ...(surface.styles && Object.keys(surface.styles).length > 0 ? { styles: surface.styles } : {}),
          },
        },
      }),
    );
    lines.push(
      JSON.stringify({
        version: 'v1.0',
        agent_to_renderer: {
          updateComponents: {
            surfaceId: surface.surfaceId,
            components: comps.map((c) => toV09Component(c, true)),
          },
        },
      }),
    );
    lines.push(
      JSON.stringify({
        version: 'v1.0',
        agent_to_renderer: {
          updateDataModel: {
            surfaceId: surface.surfaceId,
            '@path': '/',
            value: surface.dataModel || {},
          },
        },
      }),
    );
  } else {
    lines.push(
      JSON.stringify({
        version: 'v0.9',
        createSurface: {
          surfaceId: surface.surfaceId,
          root: surface.rootId,
          catalogId: A2UI_STANDARD_CATALOG.catalogId,
          ...(surface.styles && Object.keys(surface.styles).length > 0 ? { styles: surface.styles } : {}),
        },
      }),
    );
    lines.push(
      JSON.stringify({
        version: 'v0.9',
        updateComponents: {
          surfaceId: surface.surfaceId,
          components: comps.map((c) => toV09Component(c, false)),
        },
      }),
    );
    lines.push(
      JSON.stringify({
        version: 'v0.9',
        updateDataModel: {
          surfaceId: surface.surfaceId,
          path: '/',
          value: surface.dataModel || {},
        },
      }),
    );
  }

  return lines.join('\n');
}

/** 内置三套完整的 A2UI 交互模板，用于即开即用的演示与测试。 */
export const A2UI_TEMPLATES = {
  'travel-booking': {
    id: 'travel-booking',
    title: '行程预订交互表单',
    description: '演示 Card、TextField、ChoicePicker、DateTimeInput、Slider、CheckBox 与 Button 双向数据绑定。',
    messages: [
      {
        version: 'v0.9',
        createSurface: {
          surfaceId: 'travel_booking',
          root: 'booking_root',
          catalogId: A2UI_STANDARD_CATALOG.catalogId,
        },
      },
      {
        version: 'v0.9',
        updateComponents: {
          surfaceId: 'travel_booking',
          components: [
            { id: 'booking_root', component: 'Column', children: ['booking_card'] },
            {
              id: 'booking_card',
              component: 'Card',
              children: [
                'booking_title',
                'booking_subtitle',
                'booking_divider',
                'dest_input',
                'cabin_picker',
                'depart_date',
                'budget_slider',
                'insurance_check',
                'action_row',
              ],
            },
            { id: 'booking_title', component: 'Text', text: { '@path': '/header/title' }, usageHint: 'h2' },
            { id: 'booking_subtitle', component: 'Text', text: { '@path': '/header/subtitle' }, usageHint: 'caption' },
            { id: 'booking_divider', component: 'Divider' },
            {
              id: 'dest_input',
              component: 'TextField',
              label: '目的地城市',
              placeholder: '例如：东京 / 上海',
              text: { '@path': '/form/destination' },
            },
            {
              id: 'cabin_picker',
              component: 'ChoicePicker',
              label: '舱位等级',
              value: { '@path': '/form/cabin' },
              options: [
                { label: '经济舱', value: 'economy' },
                { label: '超级经济舱', value: 'premium' },
                { label: '商务舱', value: 'business' },
              ],
            },
            {
              id: 'depart_date',
              component: 'DateTimeInput',
              label: '出发日期',
              enableDate: true,
              enableTime: false,
              value: { '@path': '/form/departDate' },
            },
            {
              id: 'budget_slider',
              component: 'Slider',
              label: '预算上限（千元）',
              minValue: 2,
              maxValue: 30,
              step: 1,
              value: { '@path': '/form/budgetK' },
            },
            {
              id: 'insurance_check',
              component: 'CheckBox',
              label: '包含航班延误与取消保障',
              value: { '@path': '/form/includeInsurance' },
            },
            { id: 'action_row', component: 'Row', children: ['submit_btn', 'reset_btn'] },
            {
              id: 'submit_btn',
              component: 'Button',
              child: 'submit_btn_label',
              primary: true,
              action: {
                name: 'submit_booking',
                context: {
                  destination: { '@path': '/form/destination' },
                  cabin: { '@path': '/form/cabin' },
                  departDate: { '@path': '/form/departDate' },
                  budgetK: { '@path': '/form/budgetK' },
                  includeInsurance: { '@path': '/form/includeInsurance' },
                },
              },
            },
            { id: 'submit_btn_label', component: 'Text', text: '提交查询航班' },
            {
              id: 'reset_btn',
              component: 'Button',
              child: 'reset_btn_label',
              action: {
                name: 'reset_booking',
                context: { destination: { '@path': '/form/destination' } },
              },
            },
            { id: 'reset_btn_label', component: 'Text', text: '重置偏好' },
          ],
        },
      },
      {
        version: 'v0.9',
        updateDataModel: {
          surfaceId: 'travel_booking',
          path: '/',
          value: {
            header: {
              title: '智能差旅预订向导',
              subtitle: '由 A2UI v0.9 数据模型驱动的动态生成式表单',
            },
            form: {
              destination: '东京 (HND)',
              cabin: 'premium',
              departDate: '2026-12-15',
              budgetK: 12,
              includeInsurance: true,
            },
          },
        },
      },
    ],
  },
  'release-dashboard': {
    id: 'release-dashboard',
    title: '版本发布监控看板',
    description: '演示 Tabs、ListView 数据模板展开、Text 语义标题与状态按钮交互。',
    messages: [
      {
        version: 'v0.9',
        createSurface: {
          surfaceId: 'release_dashboard',
          root: 'dash_root',
          catalogId: A2UI_STANDARD_CATALOG.catalogId,
        },
      },
      {
        version: 'v0.9',
        updateComponents: {
          surfaceId: 'release_dashboard',
          components: [
            { id: 'dash_root', component: 'Column', children: ['dash_title', 'dash_tabs'] },
            { id: 'dash_title', component: 'Text', text: { '@path': '/release/name' }, usageHint: 'h2' },
            {
              id: 'dash_tabs',
              component: 'Tabs',
              tabItems: [
                { title: '检查项列表', child: 'checks_list' },
                { title: '发布审批', child: 'approval_card' },
              ],
            },
            {
              id: 'checks_list',
              component: 'ListView',
              itemTemplate: { componentId: 'check_item_card', path: '/checks' },
            },
            {
              id: 'check_item_card',
              component: 'Card',
              children: ['check_item_title', 'check_item_detail'],
            },
            { id: 'check_item_title', component: 'Text', text: { '@path': 'title' }, usageHint: 'h4' },
            { id: 'check_item_detail', component: 'Text', text: { '@path': 'statusText' }, usageHint: 'caption' },
            {
              id: 'approval_card',
              component: 'Card',
              children: ['approval_note', 'approval_btn'],
            },
            { id: 'approval_note', component: 'TextField', label: '发布备注', text: { '@path': '/release/note' } },
            {
              id: 'approval_btn',
              component: 'Button',
              child: 'approval_btn_text',
              primary: true,
              action: {
                name: 'approve_release',
                context: {
                  release: { '@path': '/release/name' },
                  note: { '@path': '/release/note' },
                },
              },
            },
            { id: 'approval_btn_text', component: 'Text', text: '批准全量发布' },
          ],
        },
      },
      {
        version: 'v0.9',
        updateDataModel: {
          surfaceId: 'release_dashboard',
          path: '/',
          value: {
            release: {
              name: 'Reeve v0.1.015 灰度发布看板',
              note: '所有端到端冒烟测试与性能门禁均已通过',
            },
            checks: [
              { title: 'Go 后端单测 (-race)', statusText: '通过 · 耗时 18.4s · 覆盖率 82%' },
              { title: '桌面端打包签名校验', statusText: '通过 · macOS Universal 已就绪' },
              { title: 'A2UI 插件协议一致性', statusText: '通过 · 支持 v0.8 / v0.9 / v1.0' },
            ],
          },
        },
      },
    ],
  },
  'incident-triage': {
    id: 'incident-triage',
    title: '线上故障排查工单',
    description: '演示 v1.0 agent_to_renderer 信封、Modal 折叠详情与高优先级事件流转。',
    messages: [
      {
        version: 'v1.0',
        agent_to_renderer: {
          createSurface: {
            surfaceId: 'incident_triage',
            root: 'inc_root',
            '@catalogId': A2UI_STANDARD_CATALOG.v1CatalogId,
          },
        },
      },
      {
        version: 'v1.0',
        agent_to_renderer: {
          updateComponents: {
            surfaceId: 'incident_triage',
            components: [
              { id: 'inc_root', component: 'Column', children: ['inc_card', 'inc_modal'] },
              {
                id: 'inc_card',
                component: 'Card',
                children: ['inc_title', 'inc_severity', 'inc_summary', 'inc_ack_btn'],
              },
              { id: 'inc_title', component: 'Text', text: { '@path': '/incident/title' }, usageHint: 'h2' },
              {
                id: 'inc_severity',
                component: 'ChoicePicker',
                label: '定级评估',
                value: { '@path': '/incident/severity' },
                options: [
                  { label: 'P0 阻断', value: 'P0' },
                  { label: 'P1 严重', value: 'P1' },
                  { label: 'P2 一般', value: 'P2' },
                ],
              },
              {
                id: 'inc_summary',
                component: 'TextField',
                label: '处置结论',
                textFieldType: 'longText',
                text: { '@path': '/incident/actionPlan' },
              },
              {
                id: 'inc_ack_btn',
                component: 'Button',
                child: 'inc_ack_label',
                primary: true,
                action: {
                  name: 'escalate_incident',
                  context: {
                    incidentId: { '@path': '/incident/id' },
                    severity: { '@path': '/incident/severity' },
                    actionPlan: { '@path': '/incident/actionPlan' },
                  },
                },
              },
              { id: 'inc_ack_label', component: 'Text', text: '确认响应并同步值班频道' },
              {
                id: 'inc_modal',
                component: 'Modal',
                title: '最近错误堆栈与影响面',
                entryPointChild: 'inc_modal_entry',
                contentChild: 'inc_modal_body',
              },
              { id: 'inc_modal_entry', component: 'Text', text: '查看诊断细节' },
              { id: 'inc_modal_body', component: 'Text', text: { '@path': '/incident/trace' } },
            ],
          },
        },
      },
      {
        version: 'v1.0',
        agent_to_renderer: {
          updateDataModel: {
            surfaceId: 'incident_triage',
            '@path': '/',
            value: {
              incident: {
                id: 'INC-2026-884',
                title: '支付网关上游延迟毛刺 (ap-east-1)',
                severity: 'P1',
                actionPlan: '切换至备用节点池并保持限流阈值 800 RPS 观察 10 分钟。',
                trace: 'upstream timeout after 3000ms at gateway/pool.go:214 (affected 1.8% requests)',
              },
            },
          },
        },
      },
    ],
  },
};
