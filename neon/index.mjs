const DEFAULT_NEON_API_BASE_URL = 'https://console.neon.tech/api/v2';
const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const HTTP_TIMEOUT_MS = 15_000;

const NEON_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,79}$/;
const BRANCH_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,79}$/;

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost');
}

/** 纵深拦截云元数据、链路本地、保留 IPv4/IPv6 与映射地址。 */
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
  if (h.startsWith('169.254.') || h.startsWith('0.')) {
    return true;
  }
  if (/^fe[89ab][0-9a-f]:/i.test(h) || h.startsWith('::ffff:')) {
    return true;
  }
  return false;
}

export function assertSafeHttpBaseUrl(rawUrl, label = 'NEON_API_BASE_URL') {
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
  if (u.protocol === 'https:') {
    return u.toString().replace(/\/+$/, '');
  }
  if (u.protocol === 'http:' && isLoopbackHost(host)) {
    return u.toString().replace(/\/+$/, '');
  }
  throw new Error(`${label} 仅支持 HTTPS（仅本机回环地址允许 HTTP）`);
}

function buildSafeHttpUrl(baseUrl, apiPath, label = 'NEON_API_BASE_URL') {
  const safeBase = assertSafeHttpBaseUrl(baseUrl, label);
  const raw = String(apiPath || '');
  if (!raw.startsWith('/') || /[\x00-\x1f\x7f\\]/.test(raw) || raw.startsWith('//')) {
    throw new Error('API 路径非法');
  }
  const pathOnly = raw.split('?')[0].split('#')[0];
  let decoded;
  try {
    decoded = decodeURIComponent(pathOnly);
  } catch {
    throw new Error('API 路径包含无效编码');
  }
  const hasTraversal = (p) => p.split('/').some((seg) => seg === '..' || seg === '.');
  if (hasTraversal(pathOnly) || hasTraversal(decoded)) {
    throw new Error('API 路径禁止包含目录穿越段');
  }
  const baseObj = new URL(safeBase);
  const url = new URL(`${safeBase}${raw}`);
  if (url.origin !== baseObj.origin) {
    throw new Error('API 路径企图跨越目标域源');
  }
  return url;
}

export function maskPostgresUri(raw) {
  return String(raw || '').replace(/(postgres(?:ql)?:\/\/)([^/@\s]+)@/gi, (_m, prefix, creds) => {
    const colon = creds.indexOf(':');
    return colon >= 0 ? `${prefix}${creds.slice(0, colon)}:***@` : `${prefix}***@`;
  });
}

function sanitizeMessage(raw) {
  let msg = String(raw || '');
  const secrets = [process.env.NEON_API_KEY]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return maskPostgresUri(msg)
    .replace(/\bnapi_[A-Za-z0-9_-]+/g, 'napi_***')
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***')
    .replace(/((?:api[-_]?key|token|password|secret)\s*[=:]\s*)[^\s'",;]+/gi, '$1***');
}

function assertSafeNeonId(raw, fieldName) {
  const val = String(raw || '').trim();
  if (!NEON_ID_RE.test(val)) {
    throw new Error(`${fieldName} 格式非法`);
  }
  return val;
}

export function assertSafeBranchName(raw, fieldName = 'name') {
  const val = String(raw || '').trim();
  if (!val || !BRANCH_NAME_RE.test(val) || val.includes('..') || val.endsWith('/')) {
    throw new Error(`${fieldName} 分支名称格式非法`);
  }
  return val;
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

function getConfig() {
  const apiKey = String(process.env.NEON_API_KEY || '').trim();
  const apiBaseUrl = String(process.env.NEON_API_BASE_URL || DEFAULT_NEON_API_BASE_URL).trim();
  const defaultProjectId = String(process.env.NEON_PROJECT_ID || '').trim();
  const defaultOrgId = String(process.env.NEON_ORG_ID || '').trim();
  return { apiKey, apiBaseUrl, defaultProjectId, defaultOrgId, hasApiKey: Boolean(apiKey) };
}

function resolveProjectId(args, cfg) {
  const candidate = String(args.projectId || cfg.defaultProjectId || '').trim();
  if (!candidate) {
    throw new Error('缺少 projectId，请显式传入或在环境变量 NEON_PROJECT_ID 中配置');
  }
  return assertSafeNeonId(candidate, 'projectId');
}

async function neonRequest(method, apiPath, body) {
  const cfg = getConfig();
  if (!cfg.apiKey) {
    throw new Error('缺少环境变量 NEON_API_KEY，无法调用 Neon REST API');
  }
  const url = buildSafeHttpUrl(cfg.apiBaseUrl, apiPath, 'NEON_API_BASE_URL');
  const headers = {
    Authorization: `Bearer ${cfg.apiKey}`,
    Accept: 'application/json',
    'User-Agent': 'Reeve-Neon-Plugin/1.0',
  };
  let payload;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }

  let res;
  try {
    res = await fetch(url.toString(), {
      method,
      headers,
      body: payload,
      redirect: 'error',
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`Neon 网络请求失败：${sanitizeMessage(err?.message || err)}`);
  }

  if (res.status === 204) return null;
  const text = await readBoundedText(res);
  let parsed = null;
  if (text && text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      if (res.ok) {
        throw new Error(`Neon 上游返回了非 JSON 响应 (HTTP ${res.status})`);
      }
      parsed = null;
    }
  }
  if (!res.ok) {
    const msg =
      (parsed && typeof parsed === 'object' && (parsed.message || parsed.code || parsed.error)) ||
      res.statusText ||
      '请求失败';
    throw new Error(`Neon API 错误 (${res.status})：${sanitizeMessage(msg)}`);
  }
  return parsed;
}

function formatBranch(b) {
  return {
    id: b.id,
    projectId: b.project_id || null,
    parentId: b.parent_id || null,
    name: b.name,
    currentState: b.current_state || null,
    isDefault: Boolean(b.default || b.primary),
    protected: Boolean(b.protected),
    logicalSizeBytes: Number(b.logical_size) || 0,
    parentLsn: b.parent_lsn || null,
    createdAt: b.created_at || null,
    updatedAt: b.updated_at || null,
  };
}

/** 构造分支父子拓扑结构。 */
function buildBranchTopology(branches) {
  const byId = new Map();
  for (const b of branches) {
    byId.set(b.id, { id: b.id, name: b.name, isDefault: b.isDefault, protected: b.protected, children: [] });
  }
  const roots = [];
  for (const b of branches) {
    const node = byId.get(b.id);
    if (b.parentId && byId.has(b.parentId)) {
      byId.get(b.parentId).children.push(node);
    } else {
      roots.push(node);
    }
  }
  return roots;
}

export async function activate() {}
export async function deactivate() {}

export const tools = {
  async list_projects(args = {}) {
    const cfg = getConfig();
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
    const params = new URLSearchParams({ limit: String(limit) });
    const orgId = String(args.orgId || cfg.defaultOrgId || '').trim();
    if (orgId) {
      params.set('org_id', assertSafeNeonId(orgId, 'orgId'));
    }
    const res = await neonRequest('GET', `/projects?${params.toString()}`);
    const list = Array.isArray(res?.projects) ? res.projects.slice(0, limit) : [];
    return {
      defaultProjectId: cfg.defaultProjectId || null,
      count: list.length,
      projects: list.map((p) => ({
        id: p.id,
        name: p.name,
        regionId: p.region_id || null,
        pgVersion: p.pg_version ?? null,
        platformId: p.platform_id || null,
        createdAt: p.created_at || null,
        updatedAt: p.updated_at || null,
      })),
    };
  },

  async list_branches(args = {}) {
    const cfg = getConfig();
    const projectId = resolveProjectId(args, cfg);
    const res = await neonRequest('GET', `/projects/${encodeURIComponent(projectId)}/branches`);
    const list = (Array.isArray(res?.branches) ? res.branches : []).map(formatBranch);
    return {
      projectId,
      count: list.length,
      branches: list,
      topology: buildBranchTopology(list),
    };
  },

  async list_endpoints(args = {}) {
    const cfg = getConfig();
    const projectId = resolveProjectId(args, cfg);
    const branchFilter = args.branchId ? assertSafeNeonId(args.branchId, 'branchId') : '';
    const res = await neonRequest('GET', `/projects/${encodeURIComponent(projectId)}/endpoints`);
    const list = (Array.isArray(res?.endpoints) ? res.endpoints : [])
      .filter((ep) => !branchFilter || ep.branch_id === branchFilter)
      .map((ep) => ({
        id: ep.id,
        branchId: ep.branch_id || null,
        type: ep.type || null,
        host: ep.host || null,
        currentState: ep.current_state || null,
        minCu: ep.autoscaling_limit_min_cu ?? null,
        maxCu: ep.autoscaling_limit_max_cu ?? null,
        suspendTimeoutSeconds: ep.suspend_timeout_seconds ?? null,
        disabled: Boolean(ep.disabled),
        createdAt: ep.created_at || null,
      }));
    return { projectId, count: list.length, endpoints: list };
  },

  async list_databases(args = {}) {
    const cfg = getConfig();
    const projectId = resolveProjectId(args, cfg);
    const branchId = assertSafeNeonId(args.branchId, 'branchId');
    const dbRes = await neonRequest(
      'GET',
      `/projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}/databases`,
    );
    const dbs = (Array.isArray(dbRes?.databases) ? dbRes.databases : []).map((d) => ({
      id: d.id,
      name: d.name,
      ownerName: d.owner_name || null,
      createdAt: d.created_at || null,
    }));

    let roles = undefined;
    if (args.includeRoles) {
      const roleRes = await neonRequest(
        'GET',
        `/projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}/roles`,
      );
      roles = (Array.isArray(roleRes?.roles) ? roleRes.roles : []).map((r) => ({
        name: r.name,
        protected: Boolean(r.protected),
        createdAt: r.created_at || null,
      }));
    }

    return {
      projectId,
      branchId,
      databaseCount: dbs.length,
      databases: dbs,
      ...(roles !== undefined ? { roles } : {}),
    };
  },

  async create_dev_branch(args = {}) {
    const cfg = getConfig();
    const projectId = resolveProjectId(args, cfg);
    const name = assertSafeBranchName(args.name, 'name');
    const branchPayload = { name, protected: false };
    if (args.parentId) {
      branchPayload.parent_id = assertSafeNeonId(args.parentId, 'parentId');
    }

    const createEndpoint = args.createEndpoint !== false;
    const body = { branch: branchPayload };
    if (createEndpoint) {
      const minCu = Math.min(Math.max(Number(args.minCu ?? 0.25) || 0.25, 0.25), 4);
      const maxCu = Math.min(Math.max(Number(args.maxCu ?? Math.max(minCu, 1)) || 1, minCu), 4);
      body.endpoints = [
        {
          type: 'read_write',
          autoscaling_limit_min_cu: minCu,
          autoscaling_limit_max_cu: maxCu,
        },
      ];
    }

    const res = await neonRequest('POST', `/projects/${encodeURIComponent(projectId)}/branches`, body);
    const branch = res?.branch ? formatBranch(res.branch) : null;
    const endpoints = (Array.isArray(res?.endpoints) ? res.endpoints : []).map((ep) => ({
      id: ep.id,
      host: ep.host || null,
      type: ep.type || null,
      currentState: ep.current_state || null,
      minCu: ep.autoscaling_limit_min_cu ?? null,
      maxCu: ep.autoscaling_limit_max_cu ?? null,
    }));
    const connectionUrisMasked = (Array.isArray(res?.connection_uris) ? res.connection_uris : []).map((u) =>
      maskPostgresUri(u?.connection_uri || ''),
    );

    return {
      ok: true,
      projectId,
      branch,
      endpoints,
      connectionUrisMasked,
      operationsCount: Array.isArray(res?.operations) ? res.operations.length : 0,
    };
  },

  async reset_dev_branch(args = {}) {
    const cfg = getConfig();
    const projectId = resolveProjectId(args, cfg);
    const branchId = assertSafeNeonId(args.branchId, 'branchId');

    // 前置安全检查：先读取目标分支状态，硬拦截主分支与受保护分支
    const current = await neonRequest(
      'GET',
      `/projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}`,
    );
    const branchInfo = current?.branch;
    if (!branchInfo) {
      throw new Error(`未找到目标分支：${branchId}`);
    }
    if (branchInfo.default || branchInfo.primary || branchInfo.protected) {
      throw new Error(`安全门禁拦截：禁止重置主分支或受保护分支「${branchInfo.name || branchId}」`);
    }

    const sourceBranchId = args.sourceBranchId
      ? assertSafeNeonId(args.sourceBranchId, 'sourceBranchId')
      : branchInfo.parent_id
        ? assertSafeNeonId(branchInfo.parent_id, 'parent_id')
        : '';
    if (!sourceBranchId) {
      throw new Error('目标分支无父分支且未提供 sourceBranchId，无法执行安全重置');
    }

    const payload = { source_branch_id: sourceBranchId };
    if (args.preserveUnderName) {
      payload.preserve_under_name = assertSafeBranchName(args.preserveUnderName, 'preserveUnderName');
    }

    const res = await neonRequest(
      'POST',
      `/projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}/restore`,
      payload,
    );
    return {
      ok: true,
      projectId,
      branch: res?.branch ? formatBranch(res.branch) : formatBranch(branchInfo),
      restoredFromBranchId: sourceBranchId,
      preservedBackupName: payload.preserve_under_name || null,
      operationsCount: Array.isArray(res?.operations) ? res.operations.length : 0,
    };
  },
};

function renderNeonPanel(ctx = {}) {
  const state = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
  const cfg = getConfig();
  const ready = cfg.hasApiKey;
  const probe = state.lastProbe || null;

  const listNodes = [];
  if (probe) {
    if (probe.ok) {
      for (const item of (probe.items || []).slice(0, 6)) {
        listNodes.push({
          type: 'list_item',
          title: item.title,
          subtitle: item.subtitle,
          meta: item.meta,
          action: {
            type: 'insert_text',
            text: item.prompt,
          },
        });
      }
      if ((probe.items || []).length === 0) {
        listNodes.push({ type: 'empty', title: '暂无项目或分支', subtitle: '请确认 NEON_API_KEY 对应账号权限' });
      }
    } else {
      listNodes.push({ type: 'text', text: `探测失败：${probe.error}`, size: 'sm', tone: 'danger' });
    }
  } else {
    listNodes.push({
      type: 'empty',
      title: ready ? '点击同步 Neon 项目与分支拓扑' : '待配置 NEON_API_KEY 环境变量',
      subtitle: cfg.defaultProjectId ? `默认项目：${cfg.defaultProjectId}` : '可选配置 NEON_PROJECT_ID 与 NEON_ORG_ID，首屏零阻塞',
    });
  }

  return {
    badgeText: probe?.ok ? probe.badge : ready ? '已就绪' : '待配置',
    state,
    view: {
      type: 'column',
      gap: 10,
      children: [
        {
          type: 'row',
          justify: 'between',
          align: 'center',
          children: [
            { type: 'text', text: 'Projects · Branches · Endpoints', size: 'xs', tone: 'muted' },
            {
              type: 'badge',
              text: ready ? 'API Key 就绪' : '缺少 NEON_API_KEY',
              tone: ready ? 'success' : 'warning',
            },
          ],
        },
        {
          type: 'row',
          gap: 8,
          children: [
            {
              type: 'stat',
              grow: 1,
              label: '默认项目',
              value: cfg.defaultProjectId || (probe?.projectId || '未指定'),
              meta: probe?.ok ? probe.subMeta : '按需探测',
            },
            {
              type: 'stat',
              grow: 1,
              label: '分支 / 项目',
              value: probe?.ok ? `${probe.count}` : '—',
              meta: probe?.updatedAt || '零阻塞',
            },
          ],
        },
        {
          type: 'button',
          label: '同步 Neon 项目与分支拓扑',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        ...listNodes,
        { type: 'divider' },
        {
          type: 'card',
          title: '分支管理快捷指令',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '派生新的隔离开发分支',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请先列出当前 Neon 分支拓扑，然后帮我创建一条新的开发分支（使用 plugin_neon__create_dev_branch）：',
              },
            },
            {
              type: 'button',
              label: '检查计算节点扩缩容状态',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 plugin_neon__list_endpoints 检查当前 Neon 项目的计算节点状态与 CU 扩缩容配置。',
              },
            },
          ],
        },
      ],
    },
  };
}

export const slots = {
  panel: {
    async render(ctx = {}) {
      return renderNeonPanel(ctx);
    },
    async action(handler, _payload = {}, ctx = {}) {
      const nextState = ctx.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler === 'probe') {
        try {
          const cfg = getConfig();
          if (cfg.defaultProjectId) {
            const br = await tools.list_branches({ projectId: cfg.defaultProjectId });
            nextState.lastProbe = {
              ok: true,
              projectId: cfg.defaultProjectId,
              badge: `${br.count} 分支`,
              subMeta: '分支拓扑已同步',
              count: br.count,
              items: br.branches.map((b) => ({
                title: b.name,
                subtitle: `${b.id} · ${b.currentState || 'ready'}`,
                meta: b.isDefault ? '主分支' : b.protected ? '受保护' : '开发分支',
                prompt: `请调用 plugin_neon__list_databases 检查 Neon 分支 ${b.id}（${b.name}）的数据库列表。`,
              })),
              updatedAt: new Date().toISOString().slice(11, 19),
            };
            const rendered = renderNeonPanel({ ...ctx, state: nextState });
            return { ...rendered, toast: `已同步 ${br.count} 条 Neon 分支` };
          }
          const proj = await tools.list_projects({ limit: 10 });
          nextState.lastProbe = {
            ok: true,
            projectId: proj.projects[0]?.id || '',
            badge: `${proj.count} 项目`,
            subMeta: '项目列表已同步',
            count: proj.count,
            items: proj.projects.map((p) => ({
              title: p.name,
              subtitle: `${p.id} · PG ${p.pgVersion ?? '?'} · ${p.regionId || ''}`,
              meta: '项目',
              prompt: `请调用 plugin_neon__list_branches 与 list_endpoints 查看 Neon 项目 ${p.id}（${p.name}）的分支拓扑与计算节点。`,
            })),
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderNeonPanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `已同步 ${proj.count} 个 Neon 项目` };
        } catch (err) {
          nextState.lastProbe = {
            ok: false,
            error: sanitizeMessage(err?.message || err),
            updatedAt: new Date().toISOString().slice(11, 19),
          };
          const rendered = renderNeonPanel({ ...ctx, state: nextState });
          return { ...rendered, toast: `同步失败：${nextState.lastProbe.error}` };
        }
      }
      return renderNeonPanel({ ...ctx, state: nextState });
    },
  },
};
