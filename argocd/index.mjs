const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const HTTP_TIMEOUT_MS = 15_000;

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost');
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
    h === '::' ||
    h === '0:0:0:0:0:0:0:0'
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

export function assertSafeHttpBaseUrl(rawUrl, label = 'ARGOCD_SERVER') {
  const trimmed = String(rawUrl || '').trim();
  const normalized = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`;
  let u;
  try {
    u = new URL(normalized);
  } catch {
    throw new Error(`${label} 格式无效`);
  }
  if (u.username || u.password) {
    throw new Error(`${label} 禁止包含 URL 凭据，请使用 ARGOCD_AUTH_TOKEN`);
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'ARGOCD_SERVER') {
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

/** 脱敏错误信息、同步日志与资源 Diff 中的 Bearer Token 与密钥。 */
export function sanitizeArgoText(raw) {
  let msg = String(raw ?? '');
  const secrets = [process.env.ARGOCD_AUTH_TOKEN, process.env.ARGOCD_TOKEN]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi, '$1 ***')
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^:\s/]+:)([^@\s/]+)(@)/g, '$1***$3')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(
      /("(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|authorization)"\s*:\s*")([^"]*)(")/gi,
      '$1***$3',
    );
}

function assertSafeAppName(name, fieldName = 'name') {
  const s = String(name || '').trim();
  if (!s) throw new Error(`${fieldName} 不能为空`);
  if (/[\s\x00-\x1f\x7f/\\]/.test(s) || s === '.' || s === '..' || s.includes('..')) {
    throw new Error(`${fieldName} 格式非法`);
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/.test(s)) {
    throw new Error(`${fieldName} 包含不允许的字符`);
  }
  return s;
}

function getArgoConfig() {
  const serverRaw = String(process.env.ARGOCD_SERVER || process.env.ARGOCD_URL || '').trim();
  const baseUrl = serverRaw ? assertSafeHttpBaseUrl(serverRaw, 'ARGOCD_SERVER') : '';
  const token = String(process.env.ARGOCD_AUTH_TOKEN || process.env.ARGOCD_TOKEN || '').trim();
  return {
    baseUrl,
    token,
    ready: Boolean(baseUrl && token),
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

async function argoRequest(apiPath, { method = 'GET', query, body } = {}) {
  const cfg = getArgoConfig();
  if (!cfg.baseUrl) {
    throw new Error('缺少 ArgoCD 配置：请设置环境变量 ARGOCD_SERVER（或 ARGOCD_URL）');
  }
  if (!cfg.token) {
    throw new Error('缺少 ArgoCD 认证令牌：请设置环境变量 ARGOCD_AUTH_TOKEN（或 ARGOCD_TOKEN）');
  }
  const url = buildSafeHttpUrl(cfg.baseUrl, apiPath, 'ARGOCD_SERVER');
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }
  }

  const headers = {
    Accept: 'application/json',
    Authorization: `Bearer ${cfg.token}`,
    'User-Agent': 'Reeve-ArgoCD-Plugin/1.0',
  };
  const init = {
    method,
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  let res;
  try {
    res = await fetch(url.toString(), init);
  } catch (err) {
    throw new Error(`ArgoCD HTTP 请求失败：${sanitizeArgoText(err?.message || err)}`);
  }
  const parsed = await readBoundedJson(res);
  if (!res.ok) {
    const detail = parsed?.message || parsed?.error || res.statusText || '请求失败';
    throw new Error(`ArgoCD API 错误 (${res.status})：${sanitizeArgoText(detail)}`);
  }
  return parsed;
}

function summarizeApplication(app) {
  const meta = app?.metadata || {};
  const spec = app?.spec || {};
  const status = app?.status || {};
  const syncStatus = status?.sync?.status || 'Unknown';
  const healthStatus = status?.health?.status || 'Unknown';
  const src = spec?.source || (Array.isArray(spec?.sources) ? spec.sources[0] : null) || {};
  return {
    name: meta.name || '',
    appNamespace: meta.namespace || null,
    project: spec.project || 'default',
    repoURL: sanitizeArgoText(src.repoURL || ''),
    path: src.path || src.chart || '',
    targetRevision: src.targetRevision || '',
    destinationServer: spec.destination?.server || spec.destination?.name || '',
    destinationNamespace: spec.destination?.namespace || '',
    syncStatus,
    syncRevision: status?.sync?.revision || null,
    healthStatus,
    healthMessage: sanitizeArgoText(status?.health?.message || ''),
    operationPhase: status?.operationState?.phase || null,
    abnormal: syncStatus !== 'Synced' || (healthStatus !== 'Healthy' && healthStatus !== 'Suspended'),
  };
}

function summarizeManifestDiff(liveStr, targetStr) {
  let liveObj = null;
  let targetObj = null;
  try {
    liveObj = liveStr ? JSON.parse(liveStr) : null;
  } catch {
    liveObj = null;
  }
  try {
    targetObj = targetStr ? JSON.parse(targetStr) : null;
  } catch {
    targetObj = null;
  }
  if (!liveObj && !targetObj) {
    return { changedKeys: [], summary: '检测到清单文本差异' };
  }
  if (!liveObj && targetObj) {
    return { changedKeys: ['(missing-in-cluster)'], summary: '目标清单尚未在集群中创建' };
  }
  if (liveObj && !targetObj) {
    return { changedKeys: ['(extra-in-cluster)'], summary: '集群中存在 Git 目标中已移除的资源' };
  }
  const changedKeys = [];
  const topKeys = new Set([...Object.keys(liveObj), ...Object.keys(targetObj)]);
  for (const key of topKeys) {
    if (key === 'status') continue;
    const a = JSON.stringify(liveObj[key]);
    const b = JSON.stringify(targetObj[key]);
    if (a !== b) {
      changedKeys.push(key);
    }
  }
  return {
    changedKeys,
    summary: changedKeys.length > 0 ? `差异字段：${changedKeys.join(', ')}` : '资源存在规范化差异',
  };
}

export async function activate() {}
export async function deactivate() {}

export const tools = {
  async list_applications(args = {}) {
    const query = {};
    if (args.project) {
      query.projects = assertSafeAppName(args.project, 'project');
    }
    const raw = await argoRequest('/api/v1/applications', { query });
    const items = Array.isArray(raw?.items) ? raw.items : [];
    const filter = String(args.filter || '').trim().toLowerCase();
    const limit = Math.max(1, Math.min(Number(args.limit) || 50, 200));

    let apps = items.map(summarizeApplication);
    if (args.syncStatus) {
      apps = apps.filter((a) => a.syncStatus === args.syncStatus);
    }
    if (args.healthStatus) {
      apps = apps.filter((a) => a.healthStatus === args.healthStatus);
    }
    if (args.onlyAbnormal) {
      apps = apps.filter((a) => a.abnormal);
    }
    if (filter) {
      apps = apps.filter((a) => a.name.toLowerCase().includes(filter));
    }
    apps.sort((a, b) => Number(b.abnormal) - Number(a.abnormal) || a.name.localeCompare(b.name));

    const outOfSyncCount = apps.filter((a) => a.syncStatus !== 'Synced').length;
    const degradedCount = apps.filter((a) => a.healthStatus === 'Degraded' || a.healthStatus === 'Missing').length;
    return {
      total: apps.length,
      outOfSyncCount,
      degradedCount,
      applications: apps.slice(0, limit),
    };
  },

  async get_application(args = {}) {
    const name = assertSafeAppName(args.name, 'name');
    const query = args.appNamespace ? { appNamespace: assertSafeAppName(args.appNamespace, 'appNamespace') } : undefined;
    const app = await argoRequest(`/api/v1/applications/${encodeURIComponent(name)}`, { query });
    const base = summarizeApplication(app || {});
    const conditions = Array.isArray(app?.status?.conditions)
      ? app.status.conditions.map((c) => ({
          type: c.type || '',
          message: sanitizeArgoText(c.message || ''),
          lastTransitionTime: c.lastTransitionTime || null,
        }))
      : [];
    const resources = Array.isArray(app?.status?.resources)
      ? app.status.resources.slice(0, 100).map((r) => ({
          group: r.group || '',
          kind: r.kind || '',
          namespace: r.namespace || '',
          name: r.name || '',
          status: r.status || '',
          health: r.health?.status || null,
          requiresPruning: Boolean(r.requiresPruning),
        }))
      : [];
    return {
      ...base,
      autoSyncEnabled: Boolean(app?.spec?.syncPolicy?.automated),
      conditions,
      resourceCount: Array.isArray(app?.status?.resources) ? app.status.resources.length : 0,
      resources,
    };
  },

  async get_resource_tree_diff(args = {}) {
    const name = assertSafeAppName(args.name, 'name');
    const query = args.appNamespace ? { appNamespace: assertSafeAppName(args.appNamespace, 'appNamespace') } : undefined;
    const onlyDrifted = args.onlyDrifted !== false;

    const [treeRaw, managedRaw] = await Promise.all([
      argoRequest(`/api/v1/applications/${encodeURIComponent(name)}/resource-tree`, { query }),
      argoRequest(`/api/v1/applications/${encodeURIComponent(name)}/managed-resources`, { query }),
    ]);

    const nodes = (Array.isArray(treeRaw?.nodes) ? treeRaw.nodes : []).map((n) => ({
      group: n.group || '',
      kind: n.kind || '',
      namespace: n.namespace || '',
      name: n.name || '',
      health: n.health?.status || null,
      healthMessage: sanitizeArgoText(n.health?.message || ''),
      parentCount: Array.isArray(n.parentRefs) ? n.parentRefs.length : 0,
    }));
    const unhealthyNodes = nodes.filter(
      (n) => n.health && n.health !== 'Healthy' && n.health !== 'Suspended',
    );

    const managedItems = Array.isArray(managedRaw?.items) ? managedRaw.items : [];
    let diffs = [];
    for (const item of managedItems) {
      const liveState = item.normalizedLiveState || item.liveState || '';
      const targetState = item.predictedLiveState || item.targetState || '';
      const isSecret = String(item.kind || '').toLowerCase() === 'secret';
      const hasDiff = Boolean(item.modified) || liveState !== targetState;
      if (onlyDrifted && !hasDiff) continue;

      let diffSummary;
      if (isSecret) {
        diffSummary = {
          changedKeys: hasDiff ? ['(secret-redacted)'] : [],
          summary: hasDiff ? '[Secret Diff Redacted]' : '一致',
        };
      } else {
        diffSummary = hasDiff
          ? summarizeManifestDiff(liveState, targetState)
          : { changedKeys: [], summary: '一致' };
      }

      diffs.push({
        group: item.group || '',
        kind: item.kind || '',
        namespace: item.namespace || '',
        name: item.name || '',
        drifted: hasDiff,
        redacted: isSecret,
        changedKeys: diffSummary.changedKeys,
        diffSummary: sanitizeArgoText(diffSummary.summary),
      });
    }

    return {
      application: name,
      treeNodeCount: nodes.length,
      unhealthyNodeCount: unhealthyNodes.length,
      unhealthyNodes: unhealthyNodes.slice(0, 50),
      managedResourceCount: managedItems.length,
      driftedCount: diffs.filter((d) => d.drifted).length,
      diffs: diffs.slice(0, 100),
    };
  },

  async get_sync_history(args = {}) {
    const name = assertSafeAppName(args.name, 'name');
    const limit = Math.max(1, Math.min(Number(args.limit) || 10, 50));
    const query = args.appNamespace ? { appNamespace: assertSafeAppName(args.appNamespace, 'appNamespace') } : undefined;
    const app = await argoRequest(`/api/v1/applications/${encodeURIComponent(name)}`, { query });

    const rawHistory = Array.isArray(app?.status?.history) ? app.status.history : [];
    const history = [...rawHistory]
      .sort((a, b) => Number(b.id ?? 0) - Number(a.id ?? 0))
      .slice(0, limit)
      .map((h) => ({
        id: h.id ?? null,
        revision: h.revision || '',
        deployedAt: h.deployedAt || null,
        deployStartedAt: h.deployStartedAt || null,
        repoURL: sanitizeArgoText(h.source?.repoURL || ''),
        path: h.source?.path || h.source?.chart || '',
      }));

    const op = app?.status?.operationState || null;
    const latestOperation = op
      ? {
          phase: op.phase || '',
          message: sanitizeArgoText(op.message || ''),
          startedAt: op.startedAt || null,
          finishedAt: op.finishedAt || null,
          revision: op.syncResult?.revision || op.operation?.sync?.revision || null,
          resources: Array.isArray(op.syncResult?.resources)
            ? op.syncResult.resources.slice(0, 50).map((r) => ({
                kind: r.kind || '',
                namespace: r.namespace || '',
                name: r.name || '',
                status: r.status || '',
                syncPhase: r.syncPhase || '',
                message: sanitizeArgoText(r.message || ''),
              }))
            : [],
        }
      : null;

    return {
      application: name,
      historyCount: history.length,
      history,
      latestOperation,
    };
  },

  async refresh_application(args = {}) {
    const name = assertSafeAppName(args.name, 'name');
    const refreshMode = args.mode === 'hard' ? 'hard' : 'normal';
    const query = { refresh: refreshMode };
    if (args.appNamespace) {
      query.appNamespace = assertSafeAppName(args.appNamespace, 'appNamespace');
    }
    const app = await argoRequest(`/api/v1/applications/${encodeURIComponent(name)}`, {
      method: 'GET',
      query,
    });
    return {
      refreshed: true,
      mode: refreshMode,
      application: summarizeApplication(app || {}),
    };
  },

  async sync_application(args = {}) {
    const name = assertSafeAppName(args.name, 'name');
    const dryRun = Boolean(args.dryRun);
    const prune = Boolean(args.prune);
    if (!dryRun) {
      const confirm = String(args.confirmAppName || '').trim();
      if (confirm !== name) {
        throw new Error('安全拦截：非 dryRun 同步必须传入与 name 一致的 confirmAppName 进行二次确认');
      }
    }
    const payload = {
      dryRun,
      prune,
    };
    if (args.revision) {
      const rev = String(args.revision).trim();
      if (/[\s\x00-\x1f\x7f]/.test(rev)) {
        throw new Error('revision 格式非法');
      }
      payload.revision = rev;
    }
    if (args.appNamespace) {
      payload.appNamespace = assertSafeAppName(args.appNamespace, 'appNamespace');
    }
    if (Array.isArray(args.resources) && args.resources.length > 0) {
      payload.resources = args.resources.map((r) => ({
        group: r.group || '',
        kind: assertSafeAppName(r.kind, 'resource.kind'),
        name: assertSafeAppName(r.name, 'resource.name'),
        namespace: r.namespace ? assertSafeAppName(r.namespace, 'resource.namespace') : undefined,
      }));
    }

    const res = await argoRequest(`/api/v1/applications/${encodeURIComponent(name)}/sync`, {
      method: 'POST',
      body: payload,
    });
    const op = res?.status?.operationState || {};
    return {
      triggered: true,
      dryRun,
      prune,
      application: name,
      phase: op.phase || (dryRun ? 'DryRunCompleted' : 'Running'),
      message: sanitizeArgoText(op.message || ''),
      syncStatus: res?.status?.sync?.status || null,
      healthStatus: res?.status?.health?.status || null,
    };
  },
};

function buildArgoPanel(state = {}) {
  let cfg;
  let configError = '';
  try {
    cfg = getArgoConfig();
  } catch (err) {
    cfg = { baseUrl: '', ready: false };
    configError = err?.message || String(err);
  }
  const lastProbe = state?.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;
  const projectInput = typeof state.project === 'string' ? state.project : '';

  let badgeText = cfg.ready ? '已配置' : '待配置';
  let badgeTone = cfg.ready ? 'accent' : 'warning';
  if (configError) {
    badgeText = '配置异常';
    badgeTone = 'danger';
  } else if (lastProbe?.ok === true) {
    badgeText = lastProbe.degradedCount > 0
      ? `${lastProbe.degradedCount} 降级`
      : lastProbe.outOfSyncCount > 0
        ? `${lastProbe.outOfSyncCount} 漂移`
        : '全部已同步';
    badgeTone = lastProbe.degradedCount > 0 ? 'danger' : lastProbe.outOfSyncCount > 0 ? 'warning' : 'success';
  } else if (lastProbe?.ok === false) {
    badgeText = '诊断异常';
    badgeTone = 'danger';
  }

  const children = [];
  if (configError) {
    children.push({ type: 'text', text: `配置错误：${configError}`, size: 'sm', tone: 'danger' });
  } else if (!lastProbe) {
    children.push({
      type: 'empty',
      title: cfg.ready ? '尚未探测 ArgoCD 应用状态' : '未配置 ArgoCD 连接凭据',
      subtitle: cfg.ready
        ? '点击上方「探测应用状态」获取所有应用的 Sync/Health 汇总。'
        : '请设置 ARGOCD_SERVER 与 ARGOCD_AUTH_TOKEN。',
    });
  } else if (!lastProbe.ok) {
    children.push({
      type: 'text',
      text: `探测失败：${lastProbe.error || '无法连接 ArgoCD'}`,
      size: 'sm',
      tone: 'danger',
    });
  } else if (Array.isArray(lastProbe.apps) && lastProbe.apps.length > 0) {
    for (const app of lastProbe.apps.slice(0, 8)) {
      const tone = app.healthStatus === 'Degraded' || app.healthStatus === 'Missing'
        ? 'danger'
        : app.syncStatus !== 'Synced'
          ? 'warning'
          : 'success';
      children.push({
        type: 'list_item',
        title: app.name,
        subtitle: `项目：${app.project} · 目标：${app.destinationNamespace || '-'} · ${app.syncStatus}`,
        meta: app.healthStatus,
        tone,
        action: {
          type: 'insert_text',
          text: `请调用 plugin_argocd__get_resource_tree_diff 与 plugin_argocd__get_sync_history 排查应用 ${app.name} 的漂移与健康状态。`,
        },
      });
    }
  } else {
    children.push({
      type: 'empty',
      title: '未查询到 ArgoCD Application',
      subtitle: projectInput ? `项目 ${projectInput} 下暂无应用` : '当前权限下暂无可见应用',
    });
  }

  return {
    badgeText,
    state,
    view: {
      type: 'column',
      gap: 10,
      children: [
        {
          type: 'row',
          gap: 8,
          align: 'center',
          justify: 'between',
          children: [
            { type: 'text', text: 'ArgoCD GitOps · 同步与漂移监控', size: 'xs', tone: 'muted' },
            { type: 'badge', text: badgeText, tone: badgeTone },
          ],
        },
        {
          type: 'row',
          gap: 8,
          wrap: true,
          children: [
            {
              type: 'stat',
              label: '应用总数',
              value: lastProbe?.ok ? `${lastProbe.total ?? 0}` : cfg.ready ? '就绪' : '未配置',
              meta: cfg.baseUrl || '需配置 ARGOCD_SERVER',
              tone: lastProbe?.ok ? 'accent' : 'muted',
              grow: 1,
            },
            {
              type: 'stat',
              label: '漂移 / 降级',
              value: lastProbe?.ok ? `${lastProbe.outOfSyncCount ?? 0} / ${lastProbe.degradedCount ?? 0}` : '待探测',
              meta: '首屏零阻塞',
              tone: lastProbe?.ok
                ? lastProbe.degradedCount > 0
                  ? 'danger'
                  : lastProbe.outOfSyncCount > 0
                    ? 'warning'
                    : 'success'
                : 'neutral',
              grow: 1,
            },
          ],
        },
        {
          type: 'row',
          gap: 8,
          align: 'center',
          children: [
            {
              type: 'input',
              field: 'project',
              placeholder: 'AppProject（留空查全部）',
              value: projectInput,
              grow: 1,
              action: { type: 'dispatch', handler: 'probe' },
            },
            {
              type: 'button',
              label: '探测应用状态',
              variant: 'primary',
              action: { type: 'dispatch', handler: 'probe' },
            },
          ],
        },
        {
          type: 'card',
          title: lastProbe ? '应用同步与健康摘要' : '连接配置指引',
          subtitle: lastProbe ? '优先排列 OutOfSync / Degraded 应用' : 'Bearer Token 鉴权',
          gap: 6,
          children,
        },
      ],
    },
  };
}

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      return buildArgoPanel(state);
    },

    async action(handler, payload = {}, ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        return buildArgoPanel(state);
      }
      const submittedProj = payload?.field === 'project' ? payload.value : payload?.project;
      if (submittedProj !== undefined) {
        state.project = String(submittedProj).trim();
      }
      try {
        const res = await tools.list_applications({
          project: state.project || undefined,
          limit: 8,
        });
        state.lastProbe = {
          ok: true,
          total: res.total,
          outOfSyncCount: res.outOfSyncCount,
          degradedCount: res.degradedCount,
          apps: res.applications,
          updatedAt: new Date().toISOString(),
        };
        const rendered = buildArgoPanel(state);
        return {
          ...rendered,
          toast: `ArgoCD 探测完成（应用 ${res.total}，漂移 ${res.outOfSyncCount}，降级 ${res.degradedCount}）`,
        };
      } catch (err) {
        const errMsg = sanitizeArgoText(err?.message || String(err));
        state.lastProbe = {
          ok: false,
          error: errMsg,
          updatedAt: new Date().toISOString(),
        };
        const rendered = buildArgoPanel(state);
        return {
          ...rendered,
          toast: `ArgoCD 探测失败：${errMsg.slice(0, 60)}`,
        };
      }
    },
  },
};
