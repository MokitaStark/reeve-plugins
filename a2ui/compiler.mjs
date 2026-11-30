// Google A2UI 双目标编译器（Reeve 原生 PluginUINode & render_ui GenUISpec）及安全远端 HTTP 客户端。
// 严禁向 stdout 写入任何非协议文本（禁止 console.log）。

import {
  extractBoundPath,
  getByJsonPointer,
  normalizeJsonPointer,
  parseA2UIStream,
  resolveBoundValue,
} from './protocol.mjs';

const MAX_PLUGIN_UI_DEPTH = 10;
const MAX_PLUGIN_UI_NODES = 180;
const MAX_LIST_ITEMS = 25;
const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_VALIDATION_REGEXP_LEN = 256;
const FIELD_KEY_PREFIX = 'a2uiField::';

export function resolveBoundPointer(comp, pointerSpec, itemScope, fallbackSuffix) {
  const boundPath = extractBoundPath(pointerSpec);
  if (boundPath) {
    if (boundPath.startsWith('/')) {
      return normalizeJsonPointer(boundPath);
    }
    if (itemScope && typeof itemScope.__basePath === 'string') {
      return normalizeJsonPointer(`${itemScope.__basePath.replace(/\/+$/, '')}/${boundPath.replace(/^\/+/, '')}`);
    }
    return normalizeJsonPointer(`/${boundPath}`);
  }
  return normalizeJsonPointer(`/__unbound/${comp.id}_${fallbackSuffix}`);
}

export function roundToStepPrecision(value, step) {
  const stepStr = String(step || 1);
  const dotIdx = stepStr.indexOf('.');
  const decimals = dotIdx >= 0 ? Math.min(6, stepStr.length - dotIdx - 1) : 0;
  return decimals > 0 ? Number(value.toFixed(decimals)) : Math.round(value * 1e6) / 1e6;
}

function checkValidationRegexp(patternRaw, valueStr) {
  if (!valueStr) return null;
  const pattern = typeof patternRaw === 'string' ? patternRaw.trim() : '';
  if (!pattern || pattern.length > MAX_VALIDATION_REGEXP_LEN) return null;
  try {
    const re = new RegExp(pattern);
    return re.test(valueStr) ? null : `格式未匹配规则：${pattern}`;
  } catch {
    return null;
  }
}

export function encodeFieldKey(surfaceId, pointer) {
  const sid = encodeURIComponent(String(surfaceId || 'default'));
  const ptr = encodeURIComponent(normalizeJsonPointer(pointer || '/value'));
  return `${FIELD_KEY_PREFIX}${sid}::${ptr}`;
}

export function decodeFieldKey(fieldKey) {
  const raw = String(fieldKey || '');
  if (!raw.startsWith(FIELD_KEY_PREFIX)) return null;
  const rest = raw.slice(FIELD_KEY_PREFIX.length);
  const idx = rest.indexOf('::');
  if (idx < 0) return null;
  try {
    return {
      surfaceId: decodeURIComponent(rest.slice(0, idx)),
      pointer: decodeURIComponent(rest.slice(idx + 2)),
    };
  } catch {
    return null;
  }
}

function isSafeHttpUrl(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

function mapTextHint(usageHint) {
  switch (String(usageHint || '').toLowerCase()) {
    case 'h1':
      return { size: 'xl', weight: 'bold', tone: 'default' };
    case 'h2':
      return { size: 'lg', weight: 'semibold', tone: 'default' };
    case 'h3':
      return { size: 'md', weight: 'semibold', tone: 'default' };
    case 'h4':
    case 'h5':
      return { size: 'sm', weight: 'semibold', tone: 'default' };
    case 'caption':
      return { size: 'xs', weight: 'normal', tone: 'muted' };
    default:
      return { size: 'sm', weight: 'normal', tone: 'default' };
  }
}

function normalizeOptions(rawOptions, dataModel, itemScope) {
  const resolved = resolveBoundValue(rawOptions, dataModel, itemScope);
  const list = Array.isArray(resolved) ? resolved : Array.isArray(rawOptions) ? rawOptions : [];
  return list
    .map((opt) => {
      if (typeof opt === 'string' || typeof opt === 'number') {
        const val = String(opt);
        return { label: val, value: val };
      }
      if (!opt || typeof opt !== 'object') return null;
      const lbl = resolveBoundValue(opt.label ?? opt.title ?? opt.value, dataModel, itemScope);
      const val = resolveBoundValue(opt.value ?? opt.id ?? opt.label, dataModel, itemScope);
      const labelStr = String(lbl ?? val ?? '').trim();
      const valueStr = String(val ?? lbl ?? '').trim();
      if (!labelStr && !valueStr) return null;
      return { label: labelStr || valueStr, value: valueStr || labelStr };
    })
    .filter(Boolean);
}

function resolveComponentText(surface, compId, itemScope) {
  const comp = surface.components.get(compId);
  if (!comp) return '';
  if (comp.type === 'Text') {
    const v = resolveBoundValue(comp.props.text, surface.dataModel, itemScope);
    return v == null ? '' : String(v);
  }
  if (comp.props.label) {
    const v = resolveBoundValue(comp.props.label, surface.dataModel, itemScope);
    if (v != null) return String(v);
  }
  return '';
}

function buildFieldStateKey(surface, comp, pointerSpec, itemScope, fallbackSuffix) {
  const pointer = resolveBoundPointer(comp, pointerSpec, itemScope, fallbackSuffix);
  return encodeFieldKey(surface.surfaceId, pointer);
}

function readEffectiveValue(state, fieldKey, spec, dataModel, itemScope, fallback) {
  if (state && Object.hasOwn(state, fieldKey) && state[fieldKey] !== undefined) {
    return state[fieldKey];
  }
  const bound = resolveBoundValue(spec, dataModel, itemScope);
  return bound !== undefined ? bound : fallback;
}

/** 将 A2UI Surface 编译为 Reeve 原生声明式 PluginUINode 树。 */
export function compileSurfaceToPluginUI(surface, options = {}) {
  if (!surface) {
    return { type: 'empty', title: '未选中 Surface', subtitle: '请先加载模板或导入 A2UI 消息流' };
  }
  const state = options.state && typeof options.state === 'object' ? options.state : {};
  const tabKey = `a2uiTab::${surface.surfaceId}`;
  let remainingNodes = MAX_PLUGIN_UI_NODES;
  const activeVisited = new Set();

  const takeNode = () => {
    if (remainingNodes <= 0) return false;
    remainingNodes -= 1;
    return true;
  };

  const compileById = (compId, depth, itemScope, scopeKey) => {
    if (depth >= MAX_PLUGIN_UI_DEPTH || !takeNode()) return null;
    const comp = surface.components.get(compId);
    if (!comp) {
      return { type: 'text', text: `缺失组件：${compId}`, size: 'xs', tone: 'muted' };
    }
    const visitKey = `${compId}@${scopeKey || 'root'}`;
    if (activeVisited.has(visitKey)) {
      return { type: 'badge', text: `循环引用：${compId}`, tone: 'warning' };
    }
    activeVisited.add(visitKey);
    try {
      return compileComponent(comp, depth, itemScope, scopeKey);
    } finally {
      activeVisited.delete(visitKey);
    }
  };

  const compileChildrenList = (ids, depth, itemScope, scopeKey) => {
    const out = [];
    for (const cid of ids) {
      if (remainingNodes <= 0) break;
      const node = compileById(cid, depth + 1, itemScope, scopeKey);
      if (node) out.push(node);
    }
    return out;
  };

  const compileComponent = (comp, depth, itemScope, scopeKey) => {
    const props = comp.props || {};
    const dataModel = surface.dataModel || {};
    const keyBase = scopeKey ? `${comp.id}-${scopeKey}` : comp.id;

    switch (comp.type) {
      case 'Column': {
        const childIds = Array.isArray(props.children)
          ? props.children
          : Array.isArray(props.children?.explicitList)
            ? props.children.explicitList
            : [];
        const children = compileChildrenList(childIds, depth, itemScope, scopeKey);
        return {
          type: 'column',
          key: keyBase,
          gap: 8,
          children: children.length > 0 ? children : [{ type: 'empty', title: '空列容器' }],
        };
      }

      case 'Row': {
        const childIds = Array.isArray(props.children)
          ? props.children
          : Array.isArray(props.children?.explicitList)
            ? props.children.explicitList
            : [];
        const children = compileChildrenList(childIds, depth, itemScope, scopeKey);
        return {
          type: 'row',
          key: keyBase,
          gap: 8,
          wrap: true,
          align: 'center',
          children,
        };
      }

      case 'Card': {
        const childIds = [];
        if (typeof props.child === 'string' && props.child.trim()) childIds.push(props.child.trim());
        if (Array.isArray(props.children)) childIds.push(...props.children);
        const title = resolveBoundValue(props.title, dataModel, itemScope);
        const subtitle = resolveBoundValue(props.subtitle, dataModel, itemScope);
        const children = compileChildrenList(childIds, depth, itemScope, scopeKey);
        return {
          type: 'card',
          key: keyBase,
          ...(title ? { title: String(title) } : {}),
          ...(subtitle ? { subtitle: String(subtitle) } : {}),
          gap: 8,
          children,
        };
      }

      case 'List':
      case 'ListView': {
        const children = [];
        if (comp.template && comp.template.componentId && comp.template.path) {
          const basePath = normalizeJsonPointer(comp.template.path);
          const arr = getByJsonPointer(dataModel, basePath, itemScope);
          if (Array.isArray(arr) && arr.length > 0) {
            const limit = Math.min(arr.length, MAX_LIST_ITEMS);
            for (let i = 0; i < limit; i++) {
              if (remainingNodes <= 0) break;
              const itemVal = arr[i];
              const nextScope =
                itemVal && typeof itemVal === 'object' && !Array.isArray(itemVal)
                  ? { ...itemVal, __index: i, __basePath: `${basePath}/${i}` }
                  : { value: itemVal, __index: i, __basePath: `${basePath}/${i}` };
              const node = compileById(comp.template.componentId, depth + 1, nextScope, `${scopeKey || 'list'}-${i}`);
              if (node) children.push(node);
            }
            if (arr.length > limit) {
              children.push({
                type: 'text',
                text: `仅展示前 ${limit} / ${arr.length} 项`,
                size: 'xs',
                tone: 'muted',
              });
            }
          } else {
            children.push({ type: 'empty', title: '列表暂无数据', subtitle: `绑定路径：${basePath}` });
          }
        } else if (Array.isArray(props.children)) {
          children.push(...compileChildrenList(props.children, depth, itemScope, scopeKey));
        }
        return {
          type: props.direction === 'horizontal' ? 'row' : 'column',
          key: keyBase,
          gap: 8,
          wrap: props.direction === 'horizontal',
          children,
        };
      }

      case 'Tabs': {
        const rawTabs = Array.isArray(props.tabItems)
          ? props.tabItems
          : Array.isArray(props.tabs)
            ? props.tabs
            : [];
        if (rawTabs.length === 0) {
          return { type: 'empty', key: keyBase, title: 'Tabs 暂无分页' };
        }
        const compTabKey = `a2uiTab::${surface.surfaceId}::${comp.id}`;
        const defaultTabRaw = resolveBoundValue(props.activeTab, dataModel, itemScope);
        const stateTabRaw = Object.hasOwn(state, compTabKey)
          ? state[compTabKey]
          : Object.hasOwn(state, tabKey)
            ? state[tabKey]
            : defaultTabRaw;
        const rawActive = Number(stateTabRaw ?? 0);
        const activeIdx = Number.isInteger(rawActive) && rawActive >= 0 && rawActive < rawTabs.length ? rawActive : 0;
        const buttons = rawTabs.map((tab, idx) => {
          const title = resolveBoundValue(tab.title ?? tab.label, dataModel, itemScope) || `分页 ${idx + 1}`;
          return {
            type: 'button',
            key: `${keyBase}-tabbtn-${idx}`,
            label: String(title),
            variant: idx === activeIdx ? 'primary' : 'quiet',
            action: {
              type: 'dispatch',
              handler: 'a2ui_select_tab',
              payload: { surfaceId: surface.surfaceId, componentId: comp.id, tabIndex: idx },
            },
          };
        });
        const activeTab = rawTabs[activeIdx];
        const activeChild =
          activeTab && typeof activeTab.child === 'string'
            ? compileById(activeTab.child, depth + 1, itemScope, `${scopeKey || 'tab'}-${activeIdx}`)
            : null;
        return {
          type: 'column',
          key: keyBase,
          gap: 8,
          children: [
            { type: 'row', gap: 6, wrap: true, children: buttons },
            ...(activeChild ? [activeChild] : []),
          ],
        };
      }

      case 'Modal': {
        const entryTitle = props.entryPointChild ? resolveComponentText(surface, props.entryPointChild, itemScope) : '';
        const title = resolveBoundValue(props.title, dataModel, itemScope) || entryTitle || '详情面板';
        const isOpen = Boolean(resolveBoundValue(props.open, dataModel, itemScope));
        const contentNode = props.contentChild
          ? compileById(props.contentChild, depth + 1, itemScope, scopeKey)
          : null;
        return {
          type: 'collapsible',
          key: keyBase,
          title: String(title),
          checked: isOpen,
          children: contentNode ? [contentNode] : [{ type: 'empty', title: '无弹窗正文' }],
        };
      }

      case 'Divider':
        return { type: 'divider', key: keyBase };

      case 'Text': {
        const raw = resolveBoundValue(props.text, dataModel, itemScope);
        const text = raw == null ? '' : String(raw);
        if (!props.usageHint && /(^|\n)\s*[-*#`>]|(\*\*[^*]+\*\*)|(\[[^\]]+\]\([^)]+\))/.test(text)) {
          return { type: 'markdown', key: keyBase, content: text };
        }
        const hint = mapTextHint(props.usageHint || props.variant);
        return {
          type: 'text',
          key: keyBase,
          text,
          size: hint.size,
          weight: hint.weight,
          tone: hint.tone,
          wrap: true,
        };
      }

      case 'Icon': {
        const name = resolveBoundValue(props.name, dataModel, itemScope) || 'spark';
        return { type: 'badge', key: keyBase, text: String(name), tone: 'neutral' };
      }

      case 'Image':
      case 'Video':
      case 'AudioPlayer': {
        const urlVal = String(resolveBoundValue(props.url, dataModel, itemScope) || '').trim();
        const desc = resolveBoundValue(props.alt ?? props.description, dataModel, itemScope);
        const kindLabel = comp.type === 'Image' ? '图片' : comp.type === 'Video' ? '视频' : '音频';
        return {
          type: 'list_item',
          key: keyBase,
          title: desc ? String(desc) : `${kindLabel}资源`,
          subtitle: urlVal || '未提供资源地址',
          meta: comp.type,
          icon: 'spark',
          ...(isSafeHttpUrl(urlVal) ? { action: { type: 'open_url', url: urlVal } } : {}),
        };
      }

      case 'TextField': {
        const label = String(resolveBoundValue(props.label, dataModel, itemScope) || comp.id);
        const placeholder = String(resolveBoundValue(props.placeholder, dataModel, itemScope) || '');
        const spec = props.text !== undefined ? props.text : props.value;
        const fieldKey = buildFieldStateKey(surface, comp, spec, itemScope, 'text');
        const val = String(readEffectiveValue(state, fieldKey, spec, dataModel, itemScope, '') ?? '');
        const isLong =
          props.textFieldType === 'longText' || props.textFieldType === 'multiline' || props.variant === 'longText';
        const validationErr = checkValidationRegexp(props.validationRegexp, val);
        const inputNode = isLong
          ? {
              type: 'textarea',
              key: validationErr ? `${keyBase}-ta` : keyBase,
              field: fieldKey,
              label,
              placeholder,
              value: val,
              height: 84,
            }
          : {
              type: 'input',
              key: validationErr ? `${keyBase}-in` : keyBase,
              field: fieldKey,
              label,
              placeholder,
              value: val,
              action: {
                type: 'dispatch',
                handler: 'a2ui_sync_field',
                payload: { surfaceId: surface.surfaceId, fieldKey },
              },
            };
        if (validationErr) {
          return {
            type: 'column',
            key: keyBase,
            gap: 2,
            children: [
              inputNode,
              { type: 'text', text: validationErr, size: 'xs', tone: 'warning', wrap: true },
            ],
          };
        }
        return inputNode;
      }

      case 'DateTimeInput': {
        const label = String(resolveBoundValue(props.label, dataModel, itemScope) || comp.id);
        const fieldKey = buildFieldStateKey(surface, comp, props.value, itemScope, 'datetime');
        const val = String(readEffectiveValue(state, fieldKey, props.value, dataModel, itemScope, '') ?? '');
        const hint =
          props.enableDate && props.enableTime
            ? 'YYYY-MM-DD HH:mm'
            : props.enableTime
              ? 'HH:mm'
              : 'YYYY-MM-DD';
        return {
          type: 'input',
          key: keyBase,
          field: fieldKey,
          label,
          placeholder: hint,
          value: val,
          action: {
            type: 'dispatch',
            handler: 'a2ui_sync_field',
            payload: { surfaceId: surface.surfaceId, fieldKey },
          },
        };
      }

      case 'CheckBox': {
        const label = String(resolveBoundValue(props.label, dataModel, itemScope) || comp.id);
        const spec = props.value !== undefined ? props.value : props.checked;
        const fieldKey = buildFieldStateKey(surface, comp, spec, itemScope, 'check');
        const checked = Boolean(readEffectiveValue(state, fieldKey, spec, dataModel, itemScope, false));
        return {
          type: 'toggle',
          key: keyBase,
          field: fieldKey,
          label,
          checked,
          action: {
            type: 'dispatch',
            handler: 'a2ui_sync_field',
            payload: { surfaceId: surface.surfaceId, fieldKey },
          },
        };
      }

      case 'ChoicePicker':
      case 'MultipleChoice': {
        const label = String(resolveBoundValue(props.label, dataModel, itemScope) || comp.id);
        const spec = props.value !== undefined ? props.value : props.selections;
        const fieldKey = buildFieldStateKey(surface, comp, spec, itemScope, 'choice');
        const optionsList = normalizeOptions(props.options, dataModel, itemScope);
        const rawVal = readEffectiveValue(state, fieldKey, spec, dataModel, itemScope, '');
        const currentVal = Array.isArray(rawVal) ? String(rawVal[0] ?? '') : String(rawVal ?? '');
        return {
          type: 'select',
          key: keyBase,
          field: fieldKey,
          label,
          value: currentVal || (optionsList[0]?.value ?? ''),
          options: optionsList.length > 0 ? optionsList : [{ label: '无选项', value: '' }],
          action: {
            type: 'dispatch',
            handler: 'a2ui_sync_field',
            payload: { surfaceId: surface.surfaceId, fieldKey },
          },
        };
      }

      case 'Slider': {
        const label = String(resolveBoundValue(props.label, dataModel, itemScope) || comp.id);
        const rawMin = Number(resolveBoundValue(props.minValue ?? props.min, dataModel, itemScope));
        const rawMax = Number(resolveBoundValue(props.maxValue ?? props.max, dataModel, itemScope));
        const minV = Number.isFinite(rawMin) ? rawMin : 0;
        const maxV = Number.isFinite(rawMax) && rawMax > minV ? rawMax : minV + 100;
        const rawStep = Number(resolveBoundValue(props.step, dataModel, itemScope));
        const stepV = Number.isFinite(rawStep) && rawStep > 0 ? Math.max(0.01, rawStep) : 1;
        const pointer = resolveBoundPointer(comp, props.value, itemScope, 'slider');
        const fieldKey = encodeFieldKey(surface.surfaceId, pointer);
        const rawNum = Number(readEffectiveValue(state, fieldKey, props.value, dataModel, itemScope, minV));
        const curNum = Number.isFinite(rawNum) ? Math.min(maxV, Math.max(minV, rawNum)) : minV;
        const ratio = maxV > minV ? (curNum - minV) / (maxV - minV) : 0;
        return {
          type: 'column',
          key: keyBase,
          gap: 4,
          children: [
            {
              type: 'progress',
              label,
              value: `${curNum}（${minV} ~ ${maxV}）`,
              progress: ratio,
              tone: 'accent',
            },
            {
              type: 'row',
              gap: 6,
              align: 'center',
              children: [
                {
                  type: 'button',
                  label: `-${stepV}`,
                  variant: 'quiet',
                  action: {
                    type: 'dispatch',
                    handler: 'a2ui_slider_step',
                    payload: { surfaceId: surface.surfaceId, pointer, delta: -stepV, min: minV, max: maxV, step: stepV },
                  },
                },
                {
                  type: 'button',
                  label: `+${stepV}`,
                  variant: 'quiet',
                  action: {
                    type: 'dispatch',
                    handler: 'a2ui_slider_step',
                    payload: { surfaceId: surface.surfaceId, pointer, delta: stepV, min: minV, max: maxV, step: stepV },
                  },
                },
              ],
            },
          ],
        };
      }

      case 'Button': {
        const childLabel = props.child ? resolveComponentText(surface, props.child, itemScope) : '';
        const explicitLabel = resolveBoundValue(props.label, dataModel, itemScope);
        const label = String(explicitLabel || childLabel || comp.id);
        const act = props.action && typeof props.action === 'object' ? props.action : {};
        const actionName = String(act.name || comp.id);
        const variantStr = String(resolveBoundValue(props.variant, dataModel, itemScope) || '').toLowerCase();
        const isPrimary = Boolean(resolveBoundValue(props.primary, dataModel, itemScope)) || variantStr === 'primary';
        return {
          type: 'button',
          key: keyBase,
          label,
          variant: isPrimary ? 'primary' : variantStr === 'danger' ? 'danger' : variantStr === 'quiet' ? 'quiet' : 'default',
          action: {
            type: 'dispatch',
            handler: 'a2ui_user_action',
            payload: {
              surfaceId: surface.surfaceId,
              componentId: comp.id,
              actionName,
              contextSpec: act.context || {},
              ...(itemScope && Number.isInteger(itemScope.__index)
                ? {
                    itemIndex: itemScope.__index,
                    ...(typeof itemScope.__basePath === 'string' ? { itemBasePath: itemScope.__basePath } : {}),
                  }
                : {}),
            },
          },
        };
      }

      default:
        return {
          type: 'card',
          key: keyBase,
          title: comp.id,
          subtitle: `自定义组件：${comp.type}`,
          children: [{ type: 'badge', text: comp.type, tone: 'neutral' }],
        };
    }
  };

  if (surface.components.size === 0) {
    return {
      type: 'empty',
      title: `Surface「${surface.surfaceId}」暂无组件`,
      subtitle: '请发送 updateComponents 消息添加组件树。',
    };
  }

  const rootComp = surface.components.get(surface.rootId) || surface.components.values().next().value;
  return compileById(rootComp.id, 0, null, 'root') || { type: 'empty', title: '无法渲染根组件' };
}

function resolveButtonContextSpec(contextSpec, dataModel, itemScope) {
  const out = {};
  if (Array.isArray(contextSpec)) {
    for (const entry of contextSpec) {
      if (!entry || typeof entry !== 'object') continue;
      const key = String(entry.key || '').trim();
      if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      out[key] = resolveBoundValue(entry.value ?? entry, dataModel, itemScope);
    }
    return out;
  }
  if (contextSpec && typeof contextSpec === 'object') {
    for (const [k, v] of Object.entries(contextSpec)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      const resolved = resolveBoundValue(v, dataModel, itemScope);
      out[k] = resolved !== undefined ? resolved : v;
    }
  }
  return out;
}

/** 将 A2UI Surface 智能编译为 Reeve 内置 render_ui 工具兼容的 GenUISpec。 */
export function compileSurfaceToRenderUISpec(surface, options = {}) {
  if (!surface) {
    throw new Error('Surface 不能为空');
  }
  const titleOverride = typeof options.title === 'string' ? options.title.trim() : '';
  const dataModel = surface.dataModel || {};
  const topActions = [];
  let inferredTitle = titleOverride;
  let inferredSubtitle = '';

  const compileSubtreeToBlocks = (startIds, { itemScope = null, blockDepth = 0, captureHeader = false } = {}) => {
    const blocks = [];
    const formFields = [];
    const activeVisited = new Set();

    const flushForm = () => {
      if (formFields.length === 0) return;
      blocks.push({
        type: 'form',
        title: '交互参数',
        fields: formFields.splice(0, formFields.length),
      });
    };

    const walk = (compId, scope, depth) => {
      if (!compId || depth > 8) return;
      const scopeTag = scope?.__basePath ?? (scope?.__index !== undefined ? String(scope.__index) : 'root');
      const visitKey = `${compId}@${scopeTag}`;
      if (activeVisited.has(visitKey)) return;
      const comp = surface.components.get(compId);
      if (!comp) return;
      activeVisited.add(visitKey);
      try {
        const props = comp.props || {};
        switch (comp.type) {
          case 'Column':
          case 'Row':
          case 'Card': {
            if (captureHeader && comp.type === 'Card' && props.title && !inferredTitle) {
              inferredTitle = String(resolveBoundValue(props.title, dataModel, scope) || '');
            }
            if (captureHeader && comp.type === 'Card' && props.subtitle && !inferredSubtitle) {
              inferredSubtitle = String(resolveBoundValue(props.subtitle, dataModel, scope) || '');
            }
            const ids = [];
            if (typeof props.child === 'string') ids.push(props.child);
            if (Array.isArray(props.children)) ids.push(...props.children);
            else if (Array.isArray(props.children?.explicitList)) ids.push(...props.children.explicitList);
            for (const cid of ids) walk(cid, scope, depth + 1);
            break;
          }

          case 'Text': {
            const raw = resolveBoundValue(props.text, dataModel, scope);
            const text = String(raw ?? '').trim();
            if (!text) break;
            const hint = String(props.usageHint || props.variant || '').toLowerCase();
            if (captureHeader && !inferredTitle && (hint === 'h1' || hint === 'h2')) {
              inferredTitle = text;
            } else if (captureHeader && !inferredSubtitle && hint === 'caption') {
              inferredSubtitle = text;
            } else {
              flushForm();
              const formatted =
                hint === 'h1' || hint === 'h2' || hint === 'h3' ? `### ${text}` : text;
              blocks.push({ type: 'markdown', content: formatted });
            }
            break;
          }

          case 'Image': {
            const urlVal = String(resolveBoundValue(props.url, dataModel, scope) || '').trim();
            const altVal = String(resolveBoundValue(props.alt ?? props.description, dataModel, scope) || '').trim();
            if (isSafeHttpUrl(urlVal)) {
              flushForm();
              blocks.push({
                type: 'image',
                items: [
                  {
                    url: urlVal,
                    ...(altVal ? { title: altVal, caption: altVal } : {}),
                  },
                ],
              });
            }
            break;
          }

          case 'Video':
          case 'AudioPlayer': {
            const urlVal = String(resolveBoundValue(props.url, dataModel, scope) || '').trim();
            const desc = String(resolveBoundValue(props.description ?? props.alt, dataModel, scope) || '').trim();
            if (urlVal || desc) {
              flushForm();
              const label = comp.type === 'Video' ? '视频资源' : '音频资源';
              blocks.push({
                type: 'callout',
                tone: 'info',
                title: desc || label,
                content: isSafeHttpUrl(urlVal) ? `${label}地址：${urlVal}` : urlVal || '未提供可访问链接',
              });
            }
            break;
          }

          case 'TextField':
          case 'DateTimeInput': {
            const label = String(resolveBoundValue(props.label, dataModel, scope) || comp.id);
            const spec = comp.type === 'DateTimeInput' ? props.value : props.text ?? props.value;
            const val = resolveBoundValue(spec, dataModel, scope);
            const placeholderVal = resolveBoundValue(props.placeholder, dataModel, scope);
            const isLong =
              props.textFieldType === 'longText' ||
              props.textFieldType === 'multiline' ||
              props.variant === 'longText';
            formFields.push({
              name: comp.id,
              label,
              type: isLong ? 'textarea' : 'text',
              value: val == null ? '' : String(val),
              ...(placeholderVal ? { placeholder: String(placeholderVal) } : {}),
            });
            break;
          }

          case 'CheckBox': {
            const label = String(resolveBoundValue(props.label, dataModel, scope) || comp.id);
            const spec = props.value !== undefined ? props.value : props.checked;
            formFields.push({
              name: comp.id,
              label,
              type: 'toggle',
              value: Boolean(resolveBoundValue(spec, dataModel, scope)),
            });
            break;
          }

          case 'ChoicePicker':
          case 'MultipleChoice': {
            const label = String(resolveBoundValue(props.label, dataModel, scope) || comp.id);
            const opts = normalizeOptions(props.options, dataModel, scope);
            if (opts.length > 0) {
              const spec = props.value !== undefined ? props.value : props.selections;
              const rawVal = resolveBoundValue(spec, dataModel, scope);
              const maxSel = Number(resolveBoundValue(props.maxAllowedSelections, dataModel, scope));
              const isMulti =
                props.variant === 'multipleSelection' ||
                (Number.isFinite(maxSel) && maxSel > 1) ||
                (Array.isArray(rawVal) && maxSel !== 1 && comp.type === 'MultipleChoice');
              if (isMulti) {
                const arrVal = Array.isArray(rawVal)
                  ? rawVal.map((v) => String(v ?? '')).filter(Boolean)
                  : rawVal
                    ? [String(rawVal)]
                    : [];
                formFields.push({
                  name: comp.id,
                  label,
                  type: 'multiselect',
                  value: arrVal,
                  options: opts,
                });
              } else {
                const val = Array.isArray(rawVal) ? String(rawVal[0] ?? '') : String(rawVal ?? opts[0].value);
                formFields.push({
                  name: comp.id,
                  label,
                  type: 'select',
                  value: val || opts[0].value,
                  options: opts,
                });
              }
            }
            break;
          }

          case 'Slider': {
            const label = String(resolveBoundValue(props.label, dataModel, scope) || comp.id);
            const rawMin = Number(resolveBoundValue(props.minValue ?? props.min, dataModel, scope));
            const rawMax = Number(resolveBoundValue(props.maxValue ?? props.max, dataModel, scope));
            const rawStep = Number(resolveBoundValue(props.step, dataModel, scope));
            const minV = Number.isFinite(rawMin) ? rawMin : 0;
            const maxV = Number.isFinite(rawMax) && rawMax > minV ? rawMax : minV + 100;
            const stepV = Number.isFinite(rawStep) && rawStep > 0 ? Math.max(0.01, rawStep) : 1;
            const val = Number(resolveBoundValue(props.value, dataModel, scope) ?? minV);
            formFields.push({
              name: comp.id,
              label,
              type: 'slider',
              min: minV,
              max: maxV,
              step: stepV,
              value: Number.isFinite(val) ? Math.min(maxV, Math.max(minV, val)) : minV,
            });
            break;
          }

          case 'List':
          case 'ListView': {
            flushForm();
            if (comp.template && comp.template.path) {
              const arr = getByJsonPointer(dataModel, normalizeJsonPointer(comp.template.path), scope);
              if (Array.isArray(arr) && arr.length > 0 && arr.every((x) => x && typeof x === 'object' && !Array.isArray(x))) {
                const keys = [...new Set(arr.flatMap((row) => Object.keys(row)))].slice(0, 12);
                if (keys.length > 0) {
                  blocks.push({
                    type: 'table',
                    title: comp.id,
                    columns: keys.map((k) => ({ key: k, label: k })),
                    rows: arr.slice(0, 50).map((row) => {
                      const out = {};
                      for (const k of keys) out[k] = row[k] == null ? '' : String(row[k]);
                      return out;
                    }),
                  });
                  break;
                }
              }
              if (Array.isArray(arr) && arr.length > 0) {
                blocks.push({
                  type: 'markdown',
                  content: arr.slice(0, 30).map((x) => `- ${String(x)}`).join('\n'),
                });
              }
            } else if (Array.isArray(props.children)) {
              for (const cid of props.children) walk(cid, scope, depth + 1);
            } else if (Array.isArray(props.children?.explicitList)) {
              for (const cid of props.children.explicitList) walk(cid, scope, depth + 1);
            }
            break;
          }

          case 'Tabs': {
            flushForm();
            const rawTabs = Array.isArray(props.tabItems) ? props.tabItems : Array.isArray(props.tabs) ? props.tabs : [];
            // render_ui 嵌套深度上限为 3，位于子层时平铺分页内容避免触发深度校验拒绝
            if (blockDepth >= 1) {
              for (let i = 0; i < rawTabs.length; i++) {
                const t = rawTabs[i];
                const label = String(resolveBoundValue(t.title ?? t.label, dataModel, scope) || `分页 ${i + 1}`);
                blocks.push({ type: 'markdown', content: `#### ${label}` });
                if (typeof t.child === 'string') {
                  walk(t.child, scope, depth + 1);
                  flushForm();
                }
              }
              break;
            }
            const compiledTabs = [];
            for (let i = 0; i < rawTabs.length; i++) {
              const t = rawTabs[i];
              const label = String(resolveBoundValue(t.title ?? t.label, dataModel, scope) || `分页 ${i + 1}`);
              const subBlocks =
                typeof t.child === 'string' && surface.components.has(t.child)
                  ? compileSubtreeToBlocks([t.child], { itemScope: scope, blockDepth: blockDepth + 1, captureHeader: false })
                  : [];
              if (subBlocks.length === 0) {
                subBlocks.push({
                  type: 'markdown',
                  content: `A2UI Tab 组件：\`${t.child || 'empty'}\``,
                });
              }
              compiledTabs.push({
                id: `tab-${i + 1}`,
                label,
                blocks: subBlocks.slice(0, 12),
              });
            }
            if (compiledTabs.length > 0) {
              blocks.push({ type: 'tabs', title: comp.id, tabs: compiledTabs });
            }
            break;
          }

          case 'Modal': {
            flushForm();
            const entryTitle = props.entryPointChild ? resolveComponentText(surface, props.entryPointChild, scope) : '';
            const title = String(resolveBoundValue(props.title, dataModel, scope) || entryTitle || '详情');
            const defaultOpen = Boolean(resolveBoundValue(props.open, dataModel, scope));
            const subBlocks =
              blockDepth < 1 && typeof props.contentChild === 'string' && surface.components.has(props.contentChild)
                ? compileSubtreeToBlocks([props.contentChild], { itemScope: scope, blockDepth: blockDepth + 1, captureHeader: false })
                : [];
            if (subBlocks.length > 0) {
              if (subBlocks.length === 1 && subBlocks[0].type === 'markdown' && !defaultOpen) {
                blocks.push({
                  type: 'callout',
                  title,
                  tone: 'info',
                  content: subBlocks[0].content,
                });
              } else {
                blocks.push({
                  type: 'accordion',
                  items: [
                    {
                      id: comp.id,
                      title,
                      defaultOpen,
                      blocks: subBlocks.slice(0, 8),
                    },
                  ],
                });
              }
            } else {
              const body = props.contentChild ? resolveComponentText(surface, props.contentChild, scope) : '';
              blocks.push({
                type: 'callout',
                title,
                tone: 'info',
                content: body || `关联组件：${props.contentChild || comp.id}`,
              });
            }
            break;
          }

          case 'Button': {
            const childLabel = props.child ? resolveComponentText(surface, props.child, scope) : '';
            const label = String(resolveBoundValue(props.label, dataModel, scope) || childLabel || comp.id);
            const act = props.action && typeof props.action === 'object' ? props.action : {};
            const actionName = String(act.name || comp.id);
            const resolvedCtx = resolveButtonContextSpec(act.context, dataModel, scope);
            const variantStr = String(resolveBoundValue(props.variant, dataModel, scope) || '').toLowerCase();
            const isPrimary = Boolean(resolveBoundValue(props.primary, dataModel, scope)) || variantStr === 'primary';
            if (topActions.length < 6) {
              topActions.push({
                label,
                type: 'send_prompt',
                variant: isPrimary ? 'primary' : variantStr === 'danger' ? 'danger' : variantStr === 'quiet' ? 'quiet' : 'default',
                prompt: `用户触发了 A2UI 交互动作「${actionName}」，上下文：${JSON.stringify({
                  surfaceId: surface.surfaceId,
                  name: actionName,
                  sourceComponentId: comp.id,
                  context: resolvedCtx,
                })}`,
              });
            }
            break;
          }

          default:
            break;
        }
      } finally {
        activeVisited.delete(visitKey);
      }
    };

    for (const sid of startIds) {
      walk(sid, itemScope, 0);
    }
    flushForm();
    return blocks;
  };

  const entryIds = surface.components.has(surface.rootId)
    ? [surface.rootId]
    : [...surface.components.keys()];
  const blocks = compileSubtreeToBlocks(entryIds, { itemScope: null, blockDepth: 0, captureHeader: true });

  if (blocks.length === 0) {
    const kvItems = Object.entries(dataModel)
      .slice(0, 12)
      .map(([k, v]) => ({
        label: k,
        value: typeof v === 'object' ? JSON.stringify(v) : String(v ?? ''),
      }));
    if (kvItems.length > 0) {
      blocks.push({ type: 'kv', title: '数据模型快照', items: kvItems });
    } else {
      blocks.push({
        type: 'callout',
        tone: 'info',
        title: `A2UI Surface：${surface.surfaceId}`,
        content: `共 ${surface.components.size} 个组件（协议 ${surface.version}）`,
      });
    }
  }

  return {
    title: inferredTitle || `A2UI · ${surface.surfaceId}`,
    ...(inferredSubtitle ? { subtitle: inferredSubtitle } : {}),
    badge: `A2UI ${surface.version}`,
    tone: 'accent',
    blocks: blocks.slice(0, 16),
    ...(topActions.length > 0 ? { actions: topActions } : {}),
  };
}

// ---------- 安全远端 A2UI Agent HTTP 客户端 ----------

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost');
}

export function sanitizeAuthHeaderName(raw) {
  const cleaned = String(raw || 'Authorization').trim() || 'Authorization';
  if (!/^[A-Za-z0-9-]+$/.test(cleaned) || cleaned.length > 64) {
    throw new Error('A2UI_AUTH_HEADER 仅允许 ASCII 字母、数字与连字符');
  }
  return cleaned;
}

export function assertSafeHttpBaseUrl(rawUrl, label = 'A2UI_ENDPOINT_URL') {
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
  if (
    !host ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '::ffff:0.0.0.0' ||
    host === '::ffff:0:0' ||
    host === 'metadata.google.internal' ||
    host === 'metadata' ||
    host === '100.100.100.200' ||
    host === '::ffff:100.100.100.200' ||
    host === '::ffff:6464:64c8' ||
    host === 'fd00:ec2::254' ||
    host.startsWith('fe80:') ||
    host.startsWith('169.254.') ||
    host.startsWith('::ffff:169.254.') ||
    host.startsWith('::ffff:a9fe:')
  ) {
    throw new Error(`${label} 禁止指向未指定地址、云厂商元数据或链路本地地址`);
  }
  if (u.protocol === 'https:') {
    return u.toString();
  }
  if (u.protocol === 'http:' && isLoopbackHost(host)) {
    return u.toString();
  }
  throw new Error(`${label} 仅支持 HTTPS（仅本机回环地址允许 HTTP）`);
}

export function sanitizeA2UIMessage(raw) {
  let msg = String(raw || '');
  const apiKey = String(process.env.A2UI_API_KEY || '').trim();
  if (apiKey.length >= 4) {
    msg = msg.split(apiKey).join('***');
  }
  const customHeader = String(process.env.A2UI_AUTH_HEADER || '').trim();
  if (customHeader && /^[A-Za-z0-9-]+$/.test(customHeader)) {
    const escaped = customHeader.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    msg = msg.replace(new RegExp(`\\b${escaped}\\s*[:=]\\s*[^\\s"',;)]+`, 'gi'), `${customHeader}: ***`);
  }
  return msg
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***')
    .replace(/\bAuthorization\s*[:=]\s*[^\s"',;)]+/gi, 'Authorization: ***')
    .replace(/\bX-API-Key\s*[:=]\s*[^\s"',;)]+/gi, 'X-API-Key: ***')
    .replace(/([?&](?:api_?key|token|secret|auth)=)[^&\s"']+/gi, '$1***');
}

export function inspectA2UIEnvStatus() {
  const rawEndpoint = String(process.env.A2UI_ENDPOINT_URL || '').trim();
  const hasApiKey = Boolean(String(process.env.A2UI_API_KEY || '').trim());
  let authHeader = 'Authorization';
  let authHeaderValid = true;
  try {
    authHeader = sanitizeAuthHeaderName(process.env.A2UI_AUTH_HEADER);
  } catch {
    authHeaderValid = false;
  }
  let safeEndpointHost = '';
  let endpointValid = false;
  if (rawEndpoint) {
    try {
      const checked = assertSafeHttpBaseUrl(rawEndpoint);
      safeEndpointHost = new URL(checked).host;
      endpointValid = true;
    } catch {
      endpointValid = false;
    }
  }
  return {
    endpointConfigured: Boolean(rawEndpoint),
    endpointValid,
    endpointHost: safeEndpointHost,
    hasApiKey,
    authHeader,
    authHeaderValid,
  };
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

/** 向已配置的 A2UI_ENDPOINT_URL 转发用户交互事件并解析回流消息。 */
export async function sendA2UIActionToEndpoint(actionPayload, timeoutMs = 15000) {
  const rawEndpoint = String(process.env.A2UI_ENDPOINT_URL || '').trim();
  if (!rawEndpoint) {
    return { forwarded: false, reason: '未配置 A2UI_ENDPOINT_URL', messages: [] };
  }
  const safeUrl = assertSafeHttpBaseUrl(rawEndpoint);
  const apiKey = String(process.env.A2UI_API_KEY || '').trim();
  const authHeader = sanitizeAuthHeaderName(process.env.A2UI_AUTH_HEADER);

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/a2ui+json, application/x-ndjson, text/event-stream, application/json',
  };
  if (apiKey) {
    if (/[\r\n]/.test(apiKey)) {
      throw new Error('A2UI_API_KEY 包含非法换行字符');
    }
    headers[authHeader] = authHeader.toLowerCase() === 'authorization' ? `Bearer ${apiKey}` : apiKey;
  }

  const clampedTimeout = Math.min(Math.max(1000, Number(timeoutMs) || 15000), 60000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), clampedTimeout);
  try {
    const res = await fetch(safeUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(actionPayload),
      redirect: 'error',
      signal: controller.signal,
    });
    const text = await readBoundedText(res, MAX_HTTP_RESPONSE_BYTES);
    if (!res.ok) {
      throw new Error(sanitizeA2UIMessage(`远端 A2UI 服务返回 HTTP ${res.status}：${text.slice(0, 240)}`));
    }
    if (!text.trim()) {
      return { forwarded: true, status: res.status, messages: [] };
    }
    const parsed = parseA2UIStream(text);
    return {
      forwarded: true,
      status: res.status,
      detectedVersion: parsed.detectedVersion,
      messages: parsed.messages,
      errors: parsed.errors.map(sanitizeA2UIMessage),
      rawCount: parsed.messages.length,
    };
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error(`远端 A2UI 请求超时（>${clampedTimeout}ms）`);
    }
    throw new Error(sanitizeA2UIMessage(err?.message || String(err)));
  } finally {
    clearTimeout(timer);
  }
}
