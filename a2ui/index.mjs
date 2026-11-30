// Reeve Google A2UI 生成式 UI 插件入口。
// 严禁向 stdout 写入任何非协议文本（禁止 console.log）。

import { lstat, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  compileSurfaceToPluginUI,
  compileSurfaceToRenderUISpec,
  decodeFieldKey,
  encodeFieldKey,
  inspectA2UIEnvStatus,
  roundToStepPrecision,
  sanitizeA2UIMessage,
  sendA2UIActionToEndpoint,
} from './compiler.mjs';
import {
  A2UI_PROTOCOL_VERSIONS,
  A2UI_STANDARD_CATALOG,
  A2UI_TEMPLATES,
  A2UISurfaceRegistry,
  exportSurfaceToJsonl,
  getByJsonPointer,
  normalizeJsonPointer,
  validateA2UIMessages,
} from './protocol.mjs';

const MAX_SURFACE_FILE_BYTES = 2 * 1024 * 1024;

let registry = new A2UISurfaceRegistry();
let runtimeContext = {};

function isSubPath(baseReal, targetReal) {
  const rel = path.relative(baseReal, targetReal);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function sanitizeSurfaceFileSlug(surfaceId) {
  const cleaned = String(surfaceId || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^\.+/, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return 'surface';
  }
  return cleaned.slice(0, 80);
}

export function resolveInsideWorkspace(rootPath, subPath = '.') {
  const base = path.resolve(rootPath || '.');
  const rawSub = String(subPath || '.').trim() || '.';
  if (path.isAbsolute(rawSub)) {
    throw new Error('不允许使用绝对路径，请提供相对于项目根目录的路径');
  }
  const resolved = path.resolve(base, rawSub);
  const rel = path.relative(base, resolved);
  if (rel.startsWith(`..${path.sep}`) || rel === '..' || path.isAbsolute(rel)) {
    throw new Error('不允许访问项目工作区之外的路径');
  }
  return { base, resolved, relative: rel || '.' };
}

async function resolveSafeReadFilePath(rootPath, subPath) {
  const target = resolveInsideWorkspace(rootPath, subPath);
  const baseReal = await realpath(target.base);
  const lst = await lstat(target.resolved);
  if (lst.isSymbolicLink()) {
    throw new Error('不允许读取工作区内的符号链接文件');
  }
  if (!lst.isFile()) {
    throw new Error('目标路径不是普通文件');
  }
  const resolvedReal = await realpath(target.resolved);
  if (!isSubPath(baseReal, resolvedReal)) {
    throw new Error('不允许访问项目工作区之外的路径');
  }
  return { ...target, resolved: resolvedReal };
}

async function prepareSafeWriteFilePath(rootPath, subPath) {
  const target = resolveInsideWorkspace(rootPath, subPath);
  const baseReal = await realpath(target.base);
  const relParts = target.relative === '.' ? [] : target.relative.split(path.sep).filter(Boolean);
  if (relParts.length === 0) {
    throw new Error('目标路径必须是文件路径');
  }
  let cur = baseReal;
  for (let i = 0; i < relParts.length - 1; i++) {
    cur = path.join(cur, relParts[i]);
    try {
      const st = await lstat(cur);
      if (st.isSymbolicLink()) {
        throw new Error('不允许经由符号链接目录写入文件');
      }
      if (!st.isDirectory()) {
        throw new Error('父路径不是有效目录');
      }
    } catch (err) {
      if (err?.code === 'ENOENT') {
        await mkdir(cur);
      } else {
        throw err;
      }
    }
    const curReal = await realpath(cur);
    if (!isSubPath(baseReal, curReal)) {
      throw new Error('不允许访问项目工作区之外的路径');
    }
  }
  const finalPath = path.join(cur, relParts[relParts.length - 1]);
  try {
    const st = await lstat(finalPath);
    if (st.isSymbolicLink()) {
      throw new Error('不允许覆盖符号链接文件');
    }
    if (!st.isFile()) {
      throw new Error('目标路径不是普通文件');
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw err;
    }
  }
  return { ...target, resolved: finalPath };
}

export async function activate(context = {}) {
  runtimeContext = context && typeof context === 'object' ? context : {};
  registry = new A2UISurfaceRegistry();
}

export async function deactivate() {
  registry.clear();
  runtimeContext = {};
}

export function getRegistry() {
  return registry;
}

function resolveProjectRoot(ctx) {
  return ctx?.project?.rootPath || runtimeContext?.project?.rootPath || process.cwd();
}

function syncStateFieldsIntoSurface(surfaceId, stateObj) {
  if (!surfaceId || !stateObj || typeof stateObj !== 'object') return;
  const surface = registry.getSurface(surfaceId);
  if (!surface) return;
  for (const [k, v] of Object.entries(stateObj)) {
    if (v === undefined) continue;
    const decoded = decodeFieldKey(k);
    if (!decoded || decoded.surfaceId !== surface.surfaceId) continue;
    registry.updateDataModel(surface.surfaceId, decoded.pointer, v, false);
  }
}

async function executeUserAction(surfaceId, { name, sourceComponentId, context, contextSpec, itemIndex, itemBasePath, forwardRemote = true }) {
  const surface = registry.getSurface(surfaceId);
  if (!surface) {
    throw new Error(`未找到 Surface：${surfaceId}`);
  }
  let itemScope = null;
  if (Number.isInteger(itemIndex)) {
    const baseVal = itemBasePath ? getByJsonPointer(surface.dataModel, itemBasePath) : null;
    itemScope =
      baseVal && typeof baseVal === 'object' && !Array.isArray(baseVal)
        ? { ...baseVal, __index: itemIndex, ...(itemBasePath ? { __basePath: itemBasePath } : {}) }
        : { __index: itemIndex, ...(itemBasePath ? { __basePath: itemBasePath } : {}) };
  }
  const resolvedContext =
    context && typeof context === 'object' && Object.keys(context).length > 0
      ? context
      : registry.resolveActionContext(surface.surfaceId, contextSpec, itemScope);

  const timestamp = new Date().toISOString();
  const userAction = {
    surfaceId: surface.surfaceId,
    name: String(name || 'action').trim() || 'action',
    sourceComponentId: String(sourceComponentId || '').trim() || 'unknown',
    timestamp,
    context: resolvedContext,
  };
  const recorded = registry.recordAction(surface.surfaceId, userAction);

  let remoteResult = null;
  let remoteError = '';
  if (forwardRemote && inspectA2UIEnvStatus().endpointValid) {
    try {
      const envelope =
        surface.version === 'v1.0'
          ? { version: 'v1.0', renderer_to_agent: { action: userAction } }
          : surface.version === 'v0.9'
            ? { version: 'v0.9', action: userAction }
            : { userAction };
      const resp = await sendA2UIActionToEndpoint(envelope);
      if (resp.forwarded && resp.messages.length > 0) {
        const applied = registry.applyNormalizedMessages(resp.messages, resp.detectedVersion, resp.errors || []);
        remoteResult = {
          forwarded: true,
          status: resp.status,
          appliedCount: applied.appliedCount,
          affectedSurfaces: applied.affectedSurfaces,
        };
      } else {
        remoteResult = { forwarded: resp.forwarded, status: resp.status || 200, appliedCount: 0 };
      }
    } catch (err) {
      remoteError = sanitizeA2UIMessage(err?.message || String(err));
    }
  }

  return {
    ok: true,
    userAction: recorded,
    envelopeV08: { userAction: recorded },
    envelopeV09: { version: 'v0.9', action: recorded },
    envelopeV10: { version: 'v1.0', renderer_to_agent: { action: recorded } },
    remoteResult,
    ...(remoteError ? { remoteError } : {}),
  };
}

export const tools = {
  async get_catalog() {
    return {
      ok: true,
      protocols: A2UI_PROTOCOL_VERSIONS,
      standardCatalog: A2UI_STANDARD_CATALOG,
      templates: Object.values(A2UI_TEMPLATES).map((t) => ({
        id: t.id,
        title: t.title,
        description: t.description,
      })),
      env: inspectA2UIEnvStatus(),
    };
  },

  async validate_stream(args = {}) {
    const input = args.messages ?? args.jsonl ?? args.payload;
    if (input === undefined || input === null || input === '') {
      throw new Error('请提供待校验的 A2UI 消息流（messages 或 jsonl）');
    }
    return validateA2UIMessages(input, { strictCatalog: Boolean(args.strictCatalog) });
  },

  async apply_messages(args = {}) {
    const input = args.messages ?? args.jsonl ?? args.payload;
    if (input === undefined || input === null || input === '') {
      throw new Error('请提供要应用的 A2UI 消息流（messages 或 jsonl）');
    }
    return registry.applyMessages(input);
  },

  async list_surfaces() {
    const surfaces = registry.listSurfaces();
    return {
      ok: true,
      count: surfaces.length,
      surfaces,
      env: inspectA2UIEnvStatus(),
    };
  },

  async get_surface(args = {}) {
    const surfaceId = String(args.surfaceId || '').trim();
    if (!surfaceId) throw new Error('surfaceId 不能为空');
    const serialized = registry.serializeSurface(surfaceId);
    if (!serialized) throw new Error(`未找到 Surface：${surfaceId}`);
    return { ok: true, surface: serialized };
  },

  async update_data_model(args = {}) {
    const surfaceId = String(args.surfaceId || '').trim();
    if (!surfaceId) throw new Error('surfaceId 不能为空');
    const pointerPath = normalizeJsonPointer(args.path || '/');
    const surface = registry.updateDataModel(surfaceId, pointerPath, args.value, Boolean(args.remove));
    return { ok: true, surfaceId, path: pointerPath, surface };
  },

  async delete_surface(args = {}) {
    const surfaceId = String(args.surfaceId || '').trim();
    if (!surfaceId) throw new Error('surfaceId 不能为空');
    const deleted = registry.deleteSurface(surfaceId);
    return { ok: true, surfaceId, deleted };
  },

  async compile_to_render_ui(args = {}) {
    const surfaceId = String(args.surfaceId || '').trim();
    if (!surfaceId) throw new Error('surfaceId 不能为空');
    const surface = registry.getSurface(surfaceId);
    if (!surface) throw new Error(`未找到 Surface：${surfaceId}`);
    const spec = compileSurfaceToRenderUISpec(surface, { title: args.title });
    return { ok: true, surfaceId, renderUiSpec: spec };
  },

  async export_jsonl(args = {}) {
    const surfaceId = String(args.surfaceId || '').trim();
    if (!surfaceId) throw new Error('surfaceId 不能为空');
    const surface = registry.getSurface(surfaceId);
    if (!surface) throw new Error(`未找到 Surface：${surfaceId}`);
    const targetVersion = String(args.version || surface.version || 'v0.9').trim();
    const jsonl = exportSurfaceToJsonl(surface, targetVersion);
    return { ok: true, surfaceId, version: targetVersion, jsonl };
  },

  async dispatch_user_action(args = {}) {
    const surfaceId = String(args.surfaceId || '').trim();
    if (!surfaceId) throw new Error('surfaceId 不能为空');
    return executeUserAction(surfaceId, {
      name: args.name,
      sourceComponentId: args.sourceComponentId,
      context: args.context,
      forwardRemote: args.forwardRemote !== false,
    });
  },

  async load_template(args = {}) {
    const templateId = String(args.templateId || 'travel-booking').trim();
    const tpl = A2UI_TEMPLATES[templateId];
    if (!tpl) {
      throw new Error(`未知模板「${templateId}」，可选：${Object.keys(A2UI_TEMPLATES).join(' / ')}`);
    }
    const applied = registry.applyMessages(tpl.messages);
    return {
      ok: true,
      templateId: tpl.id,
      title: tpl.title,
      ...applied,
    };
  },

  async save_surface_file(args = {}, ctx = {}) {
    const surfaceId = String(args.surfaceId || '').trim();
    if (!surfaceId) throw new Error('surfaceId 不能为空');
    const surface = registry.getSurface(surfaceId);
    if (!surface) throw new Error(`未找到 Surface：${surfaceId}`);
    const defaultRel = `.reeve/a2ui/${sanitizeSurfaceFileSlug(surfaceId)}.a2ui.jsonl`;
    const relPath = String(args.filePath || defaultRel).trim() || defaultRel;
    const target = await prepareSafeWriteFilePath(resolveProjectRoot(ctx), relPath);
    const version = String(args.version || surface.version || 'v0.9').trim();
    const content = exportSurfaceToJsonl(surface, version) + '\n';
    await writeFile(target.resolved, content, 'utf8');
    return {
      ok: true,
      surfaceId,
      version,
      path: target.relative,
      bytes: Buffer.byteLength(content, 'utf8'),
    };
  },

  async load_surface_file(args = {}, ctx = {}) {
    const relPath = String(args.filePath || '').trim();
    if (!relPath) throw new Error('filePath 不能为空');
    const target = await resolveSafeReadFilePath(resolveProjectRoot(ctx), relPath);
    const info = await stat(target.resolved);
    if (!info.isFile()) throw new Error('目标路径不是普通文件');
    if (info.size > MAX_SURFACE_FILE_BYTES) {
      throw new Error(`文件超过 ${MAX_SURFACE_FILE_BYTES} 字节安全上限`);
    }
    const raw = await readFile(target.resolved, 'utf8');
    const validation = validateA2UIMessages(raw, { strictCatalog: Boolean(args.strictCatalog) });
    return {
      ok: validation.ok,
      path: target.relative,
      content: raw,
      validation,
    };
  },
};

function selectActiveSurface(state) {
  const surfaces = registry.listSurfaces();
  if (surfaces.length === 0) return null;
  const preferredId = String(state?.activeSurfaceId || '').trim();
  if (preferredId && registry.getSurface(preferredId)) {
    return registry.getSurface(preferredId);
  }
  return registry.getSurface(surfaces[0].surfaceId);
}

function buildTemplateButtonsRow() {
  return {
    type: 'row',
    gap: 6,
    wrap: true,
    children: Object.values(A2UI_TEMPLATES).map((tpl) => ({
      type: 'button',
      key: `tpl-${tpl.id}`,
      label: tpl.title,
      variant: 'quiet',
      action: {
        type: 'dispatch',
        handler: 'load_template',
        payload: { templateId: tpl.id },
      },
    })),
  };
}

function renderPanelView(ctx = {}) {
  const state = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
  const surfaces = registry.listSurfaces();
  const active = selectActiveSurface(state);
  const env = inspectA2UIEnvStatus();
  const badgeText = active ? `${surfaces.length} 面板` : '待加载';

  const children = [];
  if (surfaces.length === 0) {
    children.push({
      type: 'card',
      title: 'Google A2UI 生成式画布',
      subtitle: '兼容 A2UI v0.8 / v0.9 / v1.0 协议，零依赖原生渲染交互界面。',
      gap: 8,
      children: [
        {
          type: 'text',
          text: '可点击下方示例模板立即预览动态表单与列表，或在对话中让智能体通过 apply_messages 推送界面流。',
          size: 'sm',
          tone: 'muted',
          wrap: true,
        },
        buildTemplateButtonsRow(),
        {
          type: 'row',
          gap: 8,
          wrap: true,
          children: [
            {
              type: 'button',
              label: '打开全幅 A2UI 工作台',
              variant: 'primary',
              action: { type: 'open_slot', target: 'studio' },
            },
            {
              type: 'button',
              label: '写入生成式 UI 提示词',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请使用 A2UI 插件的 apply_messages 创建并渲染一个交互式界面，并同步用 compile_to_render_ui 输出对话卡片：',
              },
            },
          ],
        },
      ],
    });
  } else {
    if (surfaces.length > 1) {
      children.push({
        type: 'select',
        field: 'activeSurfaceId',
        label: '当前 Surface',
        value: active.surfaceId,
        options: surfaces.map((s) => ({
          label: `${s.surfaceId}（${s.version} · ${s.componentCount} 组件）`,
          value: s.surfaceId,
        })),
        action: { type: 'dispatch', handler: 'select_surface' },
      });
    }

    children.push({
      type: 'card',
      title: `Surface：${active.surfaceId}`,
      subtitle: `协议 ${active.version} · ${active.components.size} 个组件 · 远端 ${env.endpointValid ? env.endpointHost : '本地模式'}`,
      gap: 8,
      children: [compileSurfaceToPluginUI(active, { state })],
    });

    const lastAction = active.actionLog.length > 0 ? active.actionLog[active.actionLog.length - 1] : null;
    if (lastAction) {
      children.push({
        type: 'card',
        title: `最近交互：${lastAction.name}`,
        subtitle: `来源组件 ${lastAction.sourceComponentId}`,
        gap: 6,
        children: [
          {
            type: 'code',
            language: 'json',
            content: JSON.stringify(lastAction, null, 2),
          },
          {
            type: 'button',
            label: '将事件回传到对话',
            variant: 'quiet',
            action: {
              type: 'insert_text',
              text: `请处理 A2UI 用户交互事件：\n\`\`\`json\n${JSON.stringify(lastAction, null, 2)}\n\`\`\``,
            },
          },
        ],
      });
    }

    children.push({
      type: 'row',
      gap: 8,
      wrap: true,
      children: [
        {
          type: 'button',
          label: '打开全幅工作台',
          variant: 'quiet',
          action: { type: 'open_slot', target: 'studio' },
        },
        {
          type: 'button',
          label: '保存至工作区',
          variant: 'quiet',
          action: { type: 'dispatch', handler: 'save_active_surface', payload: { surfaceId: active.surfaceId } },
        },
        {
          type: 'button',
          label: '清空画布',
          variant: 'quiet',
          action: { type: 'dispatch', handler: 'clear_surfaces' },
        },
      ],
    });
  }

  return {
    badgeText,
    state: { ...state, ...(active ? { activeSurfaceId: active.surfaceId } : {}) },
    view: {
      type: 'column',
      gap: 10,
      children,
    },
  };
}

function renderStudioView(ctx = {}) {
  const state = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
  const surfaces = registry.listSurfaces();
  const active = selectActiveSurface(state);
  const env = inspectA2UIEnvStatus();
  const totalActions = surfaces.reduce((acc, s) => acc + s.actionCount, 0);

  const children = [
    {
      type: 'row',
      gap: 10,
      wrap: true,
      children: [
        {
          type: 'stat',
          label: '活跃 Surfaces',
          value: String(surfaces.length),
          meta: active ? `当前：${active.surfaceId}` : '点击下方模板体验',
          tone: 'accent',
          grow: 1,
        },
        {
          type: 'stat',
          label: '交互事件流',
          value: String(totalActions),
          meta: env.endpointValid ? `已接远端 ${env.endpointHost}` : '本地实时事件总线',
          tone: 'success',
          grow: 1,
        },
      ],
    },
    {
      type: 'card',
      title: '快速模板与协议版本',
      subtitle: '支持 Google A2UI v0.8（beginRendering/surfaceUpdate）、v0.9（createSurface/updateComponents）与 v1.0（agent_to_renderer）。',
      gap: 8,
      children: [buildTemplateButtonsRow()],
    },
  ];

  if (surfaces.length > 1 && active) {
    children.push({
      type: 'select',
      field: 'activeSurfaceId',
      label: '切换当前 Surface',
      value: active.surfaceId,
      options: surfaces.map((s) => ({
        label: `${s.surfaceId}（${s.version} · ${s.componentCount} 组件）`,
        value: s.surfaceId,
      })),
      action: { type: 'dispatch', handler: 'select_surface' },
    });
  }

  if (active) {
    const jsonlPreview = exportSurfaceToJsonl(active, active.version || 'v0.9');
    const renderUiPreview = compileSurfaceToRenderUISpec(active);
    children.push({
      type: 'card',
      title: `实时交互画布 · ${active.surfaceId}`,
      subtitle: `协议 ${active.version} · 根组件 ${active.rootId} · 共 ${active.components.size} 个组件`,
      gap: 8,
      children: [
        compileSurfaceToPluginUI(active, { state }),
        { type: 'divider' },
        {
          type: 'row',
          gap: 8,
          wrap: true,
          children: [
            {
              type: 'button',
              label: '载入 JSONL 到编辑器',
              variant: 'quiet',
              action: { type: 'dispatch', handler: 'load_active_to_draft', payload: { surfaceId: active.surfaceId } },
            },
            {
              type: 'button',
              label: '保存到工作区',
              variant: 'quiet',
              action: { type: 'dispatch', handler: 'save_active_surface', payload: { surfaceId: active.surfaceId } },
            },
            {
              type: 'button',
              label: '移除当前 Surface',
              variant: 'danger',
              action: { type: 'dispatch', handler: 'delete_active_surface', payload: { surfaceId: active.surfaceId } },
            },
          ],
        },
      ],
    });

    const lastAction = active.actionLog.length > 0 ? active.actionLog[active.actionLog.length - 1] : null;
    if (lastAction) {
      children.push({
        type: 'card',
        title: `最近交互事件：${lastAction.name}`,
        subtitle: `来源组件 ${lastAction.sourceComponentId} · 共记录 ${active.actionLog.length} 条`,
        gap: 6,
        children: [
          {
            type: 'code',
            language: 'json',
            content: JSON.stringify(lastAction, null, 2),
          },
          {
            type: 'button',
            label: '将事件回传到对话',
            variant: 'quiet',
            action: {
              type: 'insert_text',
              text: `请响应 A2UI 用户交互事件：\n\`\`\`json\n${JSON.stringify(lastAction, null, 2)}\n\`\`\``,
            },
          },
        ],
      });
    }

    children.push({
      type: 'collapsible',
      title: '导出协议 JSONL 与 render_ui 编译预览',
      subtitle: '可复制标准 JSONL 或直接用于 Reeve render_ui 对话卡片',
      children: [
        { type: 'code', language: 'jsonl', content: jsonlPreview },
        { type: 'code', language: 'json', content: JSON.stringify(renderUiPreview, null, 2) },
      ],
    });
  } else {
    children.push({
      type: 'empty',
      title: '尚无活跃 Surface',
      subtitle: '可点击上方任意模板，或在下方粘贴 A2UI JSONL 流立即渲染。',
    });
  }

  const draftFeedback = state.draftFeedback && typeof state.draftFeedback === 'object' ? state.draftFeedback : null;
  children.push({
    type: 'card',
    title: '粘贴或调试 A2UI JSON / JSONL 消息流',
    subtitle: '支持单条 JSON、JSON 数组、JSONL 多行流或 Markdown 代码块，支持先静态校验再应用。',
    gap: 8,
    children: [
      {
        type: 'textarea',
        field: 'draftJsonl',
        label: 'A2UI 消息流内容',
        placeholder: '{"version":"v0.9","createSurface":{"surfaceId":"demo","root":"root"}}...',
        value: String(state.draftJsonl || ''),
        height: 120,
      },
      ...(draftFeedback?.message
        ? [
            {
              type: 'box',
              tone: draftFeedback.tone || 'warning',
              padding: 8,
              children: [{ type: 'text', text: String(draftFeedback.message), size: 'xs', tone: draftFeedback.tone || 'warning', wrap: true }],
            },
          ]
        : []),
      {
        type: 'row',
        gap: 8,
        wrap: true,
        children: [
          {
            type: 'button',
            label: '应用并渲染',
            variant: 'primary',
            action: { type: 'dispatch', handler: 'apply_draft' },
          },
          {
            type: 'button',
            label: '仅静态校验',
            variant: 'default',
            action: { type: 'dispatch', handler: 'validate_draft' },
          },
          {
            type: 'button',
            label: '清空画布',
            variant: 'quiet',
            action: { type: 'dispatch', handler: 'clear_surfaces' },
          },
        ],
      },
    ],
  });

  return {
    badgeText: active ? `${surfaces.length}` : '',
    state: { ...state, ...(active ? { activeSurfaceId: active.surfaceId } : {}) },
    view: {
      type: 'column',
      gap: 12,
      children,
    },
  };
}

async function handleSlotAction(slotId, handler, payload = {}, ctx = {}) {
  const nextState = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
  if (payload?.field) {
    if (Object.hasOwn(payload, 'value')) {
      nextState[payload.field] = payload.value;
    } else if (Object.hasOwn(payload, 'checked')) {
      nextState[payload.field] = Boolean(payload.checked);
    }
  }

  const targetSurfaceId = String(payload?.surfaceId || nextState.activeSurfaceId || '').trim();
  if (targetSurfaceId) {
    syncStateFieldsIntoSurface(targetSurfaceId, nextState);
  }

  const renderForSlot = (st) => (slotId === 'studio' ? renderStudioView({ ...ctx, state: st }) : renderPanelView({ ...ctx, state: st }));

  switch (handler) {
    case 'load_template': {
      const tplId = String(payload?.templateId || 'travel-booking').trim();
      const res = await tools.load_template({ templateId: tplId });
      nextState.activeSurfaceId = res.affectedSurfaces?.[0] || nextState.activeSurfaceId;
      delete nextState.draftFeedback;
      const rendered = renderForSlot(nextState);
      return { ...rendered, state: rendered.state, toast: `已加载模板「${res.title}」` };
    }

    case 'select_surface': {
      const sid = String(payload?.field === 'activeSurfaceId' ? payload.value : nextState.activeSurfaceId || '').trim();
      if (sid) nextState.activeSurfaceId = sid;
      const rendered = renderForSlot(nextState);
      return { ...rendered, state: rendered.state };
    }

    case 'a2ui_select_tab': {
      if (targetSurfaceId && Number.isInteger(payload?.tabIndex)) {
        const compId = String(payload?.componentId || '').trim();
        const surface = registry.getSurface(targetSurfaceId);
        let tabsCount = 0;
        if (surface) {
          for (const c of surface.components.values()) {
            if (c.type === 'Tabs') tabsCount += 1;
          }
        }
        if (compId) {
          nextState[`a2uiTab::${targetSurfaceId}::${compId}`] = payload.tabIndex;
        }
        if (!compId || tabsCount <= 1) {
          nextState[`a2uiTab::${targetSurfaceId}`] = payload.tabIndex;
        }
      }
      const rendered = renderForSlot(nextState);
      return { ...rendered, state: rendered.state };
    }

    case 'a2ui_sync_field': {
      const fieldKey = String(payload?.field || payload?.fieldKey || '').trim();
      const decoded = decodeFieldKey(fieldKey);
      if (decoded && registry.getSurface(decoded.surfaceId)) {
        let val = nextState[fieldKey];
        if (payload?.field === fieldKey) {
          if (Object.hasOwn(payload, 'value')) {
            val = payload.value;
          } else if (Object.hasOwn(payload, 'checked')) {
            val = Boolean(payload.checked);
          }
        }
        if (val !== undefined) {
          nextState[fieldKey] = val;
          registry.updateDataModel(decoded.surfaceId, decoded.pointer, val, false);
        }
      }
      const rendered = renderForSlot(nextState);
      return { ...rendered, state: rendered.state };
    }

    case 'a2ui_slider_step': {
      const sid = String(payload?.surfaceId || targetSurfaceId || '').trim();
      const pointer = normalizeJsonPointer(payload?.pointer || '/value');
      const surface = registry.getSurface(sid);
      if (surface) {
        const rawMin = Number(payload?.min ?? 0);
        const rawMax = Number(payload?.max ?? 100);
        const minV = Number.isFinite(rawMin) ? rawMin : 0;
        const maxV = Number.isFinite(rawMax) && rawMax > minV ? rawMax : minV + 100;
        const delta = Number(payload?.delta ?? 1);
        const step = Number(payload?.step ?? Math.abs(delta)) || 1;
        const cur = Number(getByJsonPointer(surface.dataModel, pointer) ?? minV);
        const rawNext = (Number.isFinite(cur) ? cur : minV) + (Number.isFinite(delta) ? delta : 0);
        const clamped = Math.min(maxV, Math.max(minV, rawNext));
        const nextVal = roundToStepPrecision(clamped, step);
        registry.updateDataModel(sid, pointer, nextVal, false);
        const fKey = encodeFieldKey(sid, pointer);
        nextState[fKey] = nextVal;
      }
      const rendered = renderForSlot(nextState);
      return { ...rendered, state: rendered.state };
    }

    case 'a2ui_user_action': {
      const sid = String(payload?.surfaceId || targetSurfaceId || '').trim();
      if (!sid || !registry.getSurface(sid)) {
        const rendered = renderForSlot(nextState);
        return { ...rendered, state: rendered.state, toast: `未找到目标 Surface：${sid || '空'}` };
      }
      const res = await executeUserAction(sid, {
        name: payload?.actionName,
        sourceComponentId: payload?.componentId,
        contextSpec: payload?.contextSpec,
        itemIndex: payload?.itemIndex,
        itemBasePath: payload?.itemBasePath,
      });
      const rendered = renderForSlot(nextState);
      const actionSummary = `已触发 A2UI 动作「${res.userAction.name}」`;
      return {
        ...rendered,
        state: rendered.state,
        toast: res.remoteError ? `${actionSummary}（远端同步失败：${res.remoteError}）` : actionSummary,
        insertText: `请响应 A2UI 用户交互事件：\n\`\`\`json\n${JSON.stringify(res.userAction, null, 2)}\n\`\`\``,
      };
    }

    case 'load_active_to_draft': {
      const sid = String(payload?.surfaceId || targetSurfaceId || '').trim();
      const surface = registry.getSurface(sid);
      if (!surface) {
        const rendered = renderForSlot(nextState);
        return { ...rendered, state: rendered.state, toast: '当前没有可载入的活跃 Surface' };
      }
      nextState.draftJsonl = exportSurfaceToJsonl(surface, surface.version || 'v0.9');
      nextState.draftFeedback = { tone: 'success', message: `已将 Surface「${surface.surfaceId}」导出载入到编辑器` };
      const rendered = renderForSlot(nextState);
      return { ...rendered, state: rendered.state, toast: `已载入 ${surface.surfaceId} 到编辑器` };
    }

    case 'save_active_surface': {
      const sid = String(payload?.surfaceId || targetSurfaceId || '').trim();
      if (!sid || !registry.getSurface(sid)) {
        const rendered = renderForSlot(nextState);
        return { ...rendered, state: rendered.state, toast: '未找到可保存的活跃 Surface' };
      }
      try {
        const saved = await tools.save_surface_file({ surfaceId: sid }, ctx);
        const rendered = renderForSlot(nextState);
        return { ...rendered, state: rendered.state, toast: `已保存到 ${saved.path}` };
      } catch (err) {
        const rendered = renderForSlot(nextState);
        return { ...rendered, state: rendered.state, toast: `保存失败：${err?.message || String(err)}` };
      }
    }

    case 'delete_active_surface': {
      const sid = String(payload?.surfaceId || targetSurfaceId || '').trim();
      const deleted = sid ? registry.deleteSurface(sid) : false;
      if (nextState.activeSurfaceId === sid) {
        delete nextState.activeSurfaceId;
      }
      const rendered = renderForSlot(nextState);
      return {
        ...rendered,
        state: rendered.state,
        toast: deleted ? `已移除 Surface「${sid}」` : '目标 Surface 不存在',
      };
    }

    case 'validate_draft': {
      const rawDraft = String(payload?.field === 'draftJsonl' ? payload.value : nextState.draftJsonl || '').trim();
      if (!rawDraft) {
        nextState.draftFeedback = { tone: 'warning', message: '请先输入待校验的 A2UI JSON / JSONL 消息流' };
        const rendered = renderForSlot(nextState);
        return { ...rendered, state: rendered.state, toast: '请先输入 A2UI 消息流' };
      }
      const check = validateA2UIMessages(rawDraft);
      if (check.ok) {
        const warnText = check.warnings.length > 0 ? `（告警 ${check.warnings.length} 条：${check.warnings[0]}）` : '';
        nextState.draftFeedback = {
          tone: check.warnings.length > 0 ? 'warning' : 'success',
          message: `校验通过：${check.detectedVersion} · ${check.messageCount} 条消息 · ${check.surfacesPreview.length} 个 Surface${warnText}`,
        };
      } else {
        nextState.draftFeedback = {
          tone: 'danger',
          message: `校验失败（${check.errors.length} 项）：${check.errors.slice(0, 3).join('；')}`,
        };
      }
      const rendered = renderForSlot(nextState);
      return {
        ...rendered,
        state: rendered.state,
        toast: check.ok ? `校验通过（${check.messageCount} 条消息）` : `校验失败：${check.errors[0] || '格式错误'}`,
      };
    }

    case 'apply_draft': {
      const rawDraft = String(payload?.field === 'draftJsonl' ? payload.value : nextState.draftJsonl || '').trim();
      if (!rawDraft) {
        nextState.draftFeedback = { tone: 'warning', message: '请先输入 A2UI JSON / JSONL 消息流' };
        const rendered = renderForSlot(nextState);
        return { ...rendered, state: rendered.state, toast: '请先输入 A2UI JSON/JSONL 消息流' };
      }
      try {
        const res = registry.applyMessages(rawDraft);
        if (res.affectedSurfaces?.length > 0) {
          nextState.activeSurfaceId = res.affectedSurfaces[0];
        }
        nextState.draftFeedback = res.warnings?.length
          ? { tone: 'warning', message: `已应用 ${res.appliedCount} 条消息（${res.detectedVersion}），提示：${res.warnings[0]}` }
          : { tone: 'success', message: `已应用 ${res.appliedCount} 条消息（${res.detectedVersion}）` };
        const rendered = renderForSlot(nextState);
        return {
          ...rendered,
          state: rendered.state,
          toast: `已应用 ${res.appliedCount} 条消息（${res.detectedVersion}）`,
        };
      } catch (err) {
        const msg = err?.message || String(err);
        nextState.draftFeedback = { tone: 'danger', message: `应用失败：${msg}` };
        const rendered = renderForSlot(nextState);
        return { ...rendered, state: rendered.state, toast: `应用失败：${msg}` };
      }
    }

    case 'clear_surfaces': {
      registry.clear();
      delete nextState.activeSurfaceId;
      delete nextState.draftFeedback;
      const rendered = renderForSlot(nextState);
      return { ...rendered, state: rendered.state, toast: '已清空所有 A2UI Surface' };
    }

    default: {
      const rendered = renderForSlot(nextState);
      return { ...rendered, state: rendered.state };
    }
  }
}

export const slots = {
  panel: {
    render: (ctx) => renderPanelView(ctx),
    action: (handler, payload, ctx) => handleSlotAction('panel', handler, payload, ctx),
  },
  studio: {
    render: (ctx) => renderStudioView(ctx),
    action: (handler, payload, ctx) => handleSlotAction('studio', handler, payload, ctx),
  },
};
