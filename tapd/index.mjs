const DEFAULT_BASE_URL = 'https://api.tapd.cn';
const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;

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

function assertSafeHttpBaseUrl(rawUrl, label = 'TAPD_API_BASE_URL') {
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

function buildSafeHttpUrl(baseUrl, apiPath, label = 'TAPD_API_BASE_URL') {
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

function getTapdBaseUrl() {
  return assertSafeHttpBaseUrl(
    process.env.TAPD_API_BASE_URL || DEFAULT_BASE_URL,
    'TAPD_API_BASE_URL',
  );
}

/** 脱敏 TAPD 错误信息中的 API 账号与密码，严禁泄露凭据明文。 */
function sanitizeTapdMessage(raw) {
  let msg = String(raw || '');
  const secrets = [process.env.TAPD_API_USER, process.env.TAPD_API_PASSWORD]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg.replace(/\bBasic\s+\S+/gi, 'Basic ***');
}

function inspectTapdEnvStatus() {
  const hasUser = Boolean(String(process.env.TAPD_API_USER || '').trim());
  const hasPassword = Boolean(String(process.env.TAPD_API_PASSWORD || '').trim());
  const ready = hasUser && hasPassword;
  const hasWorkspaceId = Boolean(String(process.env.TAPD_WORKSPACE_ID || '').trim());
  const hasCustomBase = Boolean(String(process.env.TAPD_API_BASE_URL || '').trim());
  return { ready, hasWorkspaceId, hasCustomBase };
}

function resolveWorkspaceId(explicitId) {
  const id = String(explicitId || process.env.TAPD_WORKSPACE_ID || '').trim();
  if (!id) {
    throw new Error('缺少 TAPD 项目 workspace_id，请传入参数 workspaceId 或配置环境变量 TAPD_WORKSPACE_ID');
  }
  return id;
}

function unwrapTapdEntity(entry, key) {
  if (!entry || typeof entry !== 'object') return {};
  if (entry[key] && typeof entry[key] === 'object') return entry[key];
  return entry;
}

async function tapdRequest(method, apiPath, options = {}) {
  const apiUser = String(process.env.TAPD_API_USER || '').trim();
  const apiPassword = String(process.env.TAPD_API_PASSWORD || '').trim();
  if (!apiUser || !apiPassword) {
    throw new Error('缺少 TAPD API 凭据，请配置环境变量 TAPD_API_USER 与 TAPD_API_PASSWORD');
  }

  const url = buildSafeHttpUrl(getTapdBaseUrl(), apiPath, 'TAPD_API_BASE_URL');
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }
  }

  const authHeader = `Basic ${Buffer.from(`${apiUser}:${apiPassword}`, 'utf8').toString('base64')}`;
  const headers = {
    Authorization: authHeader,
    Accept: 'application/json',
    'User-Agent': 'Reeve-TAPD-Plugin/1.1',
  };

  let body;
  if (options.form && typeof options.form === 'object') {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(options.form)) {
      if (v !== undefined && v !== null && v !== '') {
        params.set(k, String(v));
      }
    }
    body = params.toString();
  }

  let res;
  try {
    res = await fetch(url.toString(), {
      method,
      headers,
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new Error(`TAPD 网络请求失败：${sanitizeTapdMessage(err?.message || err)}`);
  }

  const parsed = await readBoundedJson(res);
  if (!res.ok || (parsed && typeof parsed.status === 'number' && parsed.status !== 1)) {
    const rawMsg = parsed?.info || parsed?.message || res.statusText || '请求失败';
    throw new Error(`TAPD API 错误 (${res.status})：${sanitizeTapdMessage(rawMsg)}`);
  }
  return parsed?.data;
}

function buildTapdPanelResult(state = {}) {
  const envStatus = inspectTapdEnvStatus();
  const lastProbe = state?.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

  let badgeText = envStatus.ready ? '凭据就绪' : '待配置';
  let badgeTone = envStatus.ready ? 'accent' : 'warning';
  if (lastProbe) {
    if (lastProbe.ok) {
      badgeText = '已连通';
      badgeTone = 'success';
    } else {
      badgeText = '诊断异常';
      badgeTone = 'danger';
    }
  }

  const probeChildren = [];
  if (!lastProbe) {
    probeChildren.push({
      type: 'empty',
      title: envStatus.ready ? '尚未执行 TAPD 迭代诊断' : '未检测到 TAPD API 凭据',
      subtitle: envStatus.ready
        ? envStatus.hasWorkspaceId
          ? '点击上方「立即诊断 TAPD 连通性」拉取当前项目迭代列表。'
          : '请补充默认项目 ID（TAPD_WORKSPACE_ID）以便面板一键诊断。'
        : '请配置环境变量 TAPD_API_USER、TAPD_API_PASSWORD 与 TAPD_WORKSPACE_ID。',
    });
  } else if (!lastProbe.ok) {
    probeChildren.push({
      type: 'text',
      text: `诊断未通过：${lastProbe.error || '未知错误'}`,
      size: 'sm',
      tone: 'danger',
    });
  } else if (Array.isArray(lastProbe.iterations) && lastProbe.iterations.length > 0) {
    for (const it of lastProbe.iterations) {
      probeChildren.push({
        type: 'list_item',
        title: it.name || '未命名迭代',
        subtitle: [it.startDate, it.endDate].filter(Boolean).join(' ~ ') || 'TAPD 迭代',
        meta: it.status || '迭代',
        tone: 'default',
      });
    }
  } else {
    probeChildren.push({
      type: 'empty',
      title: 'TAPD 连接正常，当前项目暂无迭代记录',
      subtitle: '可通过 search_stories 或 search_bugs 检索项目内所有需求与缺陷。',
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
          children: [
            { type: 'text', text: '迭代 · 需求 Story · 缺陷 Bug 流转', size: 'xs', tone: 'muted', grow: 1 },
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
              label: 'Basic Auth 凭据',
              value: envStatus.ready ? '已就绪' : '未配置',
              meta: envStatus.hasWorkspaceId ? '已设默认 workspace_id' : '建议设 TAPD_WORKSPACE_ID',
              tone: envStatus.ready ? 'success' : 'warning',
            },
            {
              type: 'stat',
              grow: 1,
              label: '项目迭代数',
              value: lastProbe?.ok ? String(lastProbe.count ?? 0) : '—',
              meta: envStatus.hasCustomBase ? '私有化部署端点' : '官方 api.tapd.cn',
              tone: lastProbe ? (lastProbe.ok ? 'accent' : 'danger') : 'neutral',
            },
          ],
        },
        {
          type: 'button',
          label: '立即诊断 TAPD 连通性',
          variant: 'primary',
          action: { type: 'dispatch', handler: 'probe' },
        },
        {
          type: 'card',
          title: '最近诊断快照',
          subtitle: lastProbe?.checkedAt ? `检查时间：${lastProbe.checkedAt}` : '点击上方按钮验证 TAPD 项目迭代连通性',
          gap: 6,
          children: probeChildren,
        },
        {
          type: 'card',
          title: '快捷 TAPD 协同指令',
          subtitle: '一键填入对话输入框',
          gap: 6,
          children: [
            {
              type: 'button',
              label: '拉取未修复缺陷并定位根因',
              variant: 'default',
              action: {
                type: 'insert_text',
                text: '请调用 TAPD 插件的 search_bugs 查询当前项目未关闭缺陷，并结合工作区代码排查触发位置与修复方案。',
              },
            },
            {
              type: 'button',
              label: '梳理当前迭代需求列表',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请调用 TAPD 插件的 list_iterations 与 search_stories 汇总当前进行中迭代的需求列表与进度。',
              },
            },
            {
              type: 'button',
              label: '更新 TAPD 单据状态并附评论',
              variant: 'quiet',
              action: {
                type: 'insert_text',
                text: '请整理本次修复验证结论，经我确认单据 ID 与目标状态后调用 update_work_item 同步至 TAPD。',
              },
            },
          ],
        },
      ],
    },
  };
}

export async function activate() {}
export async function deactivate() {}

export const tools = {
  async list_iterations(args = {}) {
    const workspaceId = resolveWorkspaceId(args.workspaceId);
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
    const data = await tapdRequest('GET', '/iterations', {
      query: {
        workspace_id: workspaceId,
        status: args.status || undefined,
        limit,
      },
    });
    const list = Array.isArray(data) ? data : [];
    return {
      workspaceId,
      count: list.length,
      iterations: list.map((item) => {
        const it = unwrapTapdEntity(item, 'Iteration');
        return {
          id: it.id || null,
          name: it.name || '',
          status: it.status || '',
          startDate: it.startdate || null,
          endDate: it.enddate || null,
        };
      }),
    };
  },

  async search_stories(args = {}) {
    const workspaceId = resolveWorkspaceId(args.workspaceId);
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
    const data = await tapdRequest('GET', '/stories', {
      query: {
        workspace_id: workspaceId,
        name: args.name || undefined,
        status: args.status || undefined,
        owner: args.owner || undefined,
        iteration_id: args.iterationId || undefined,
        limit,
      },
    });
    const list = Array.isArray(data) ? data : [];
    return {
      workspaceId,
      count: list.length,
      stories: list.map((item) => {
        const st = unwrapTapdEntity(item, 'Story');
        return {
          id: st.id || null,
          name: st.name || '',
          status: st.status || '',
          priority: st.priority || null,
          owner: st.owner || null,
          iterationId: st.iteration_id || null,
          modified: st.modified || null,
        };
      }),
    };
  },

  async search_bugs(args = {}) {
    const workspaceId = resolveWorkspaceId(args.workspaceId);
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
    const data = await tapdRequest('GET', '/bugs', {
      query: {
        workspace_id: workspaceId,
        title: args.title || undefined,
        status: args.status || undefined,
        current_owner: args.currentOwner || undefined,
        severity: args.severity || undefined,
        limit,
      },
    });
    const list = Array.isArray(data) ? data : [];
    return {
      workspaceId,
      count: list.length,
      bugs: list.map((item) => {
        const bug = unwrapTapdEntity(item, 'Bug');
        return {
          id: bug.id || null,
          title: bug.title || '',
          status: bug.status || '',
          severity: bug.severity || null,
          priority: bug.priority || null,
          currentOwner: bug.current_owner || null,
          modified: bug.modified || null,
        };
      }),
    };
  },

  async create_story(args = {}) {
    const workspaceId = resolveWorkspaceId(args.workspaceId);
    const name = String(args.name || '').trim();
    if (!name) throw new Error('name 不能为空');
    const data = await tapdRequest('POST', '/stories', {
      form: {
        workspace_id: workspaceId,
        name,
        description: args.description || undefined,
        owner: args.owner || undefined,
        priority: args.priority || undefined,
        iteration_id: args.iterationId || undefined,
      },
    });
    const st = unwrapTapdEntity(data, 'Story');
    return {
      ok: true,
      workspaceId,
      id: st.id || null,
      name: st.name || name,
      status: st.status || null,
    };
  },

  async create_bug(args = {}) {
    const workspaceId = resolveWorkspaceId(args.workspaceId);
    const title = String(args.title || '').trim();
    if (!title) throw new Error('title 不能为空');
    const data = await tapdRequest('POST', '/bugs', {
      form: {
        workspace_id: workspaceId,
        title,
        description: args.description || undefined,
        current_owner: args.currentOwner || undefined,
        severity: args.severity || undefined,
        priority: args.priority || undefined,
      },
    });
    const bug = unwrapTapdEntity(data, 'Bug');
    return {
      ok: true,
      workspaceId,
      id: bug.id || null,
      title: bug.title || title,
      status: bug.status || null,
    };
  },

  async update_work_item(args = {}) {
    const workspaceId = resolveWorkspaceId(args.workspaceId);
    const entryType = String(args.entryType || '').trim().toLowerCase();
    const id = String(args.id || '').trim();
    if ((entryType !== 'story' && entryType !== 'bug') || !id) {
      throw new Error('entryType 必须为 story 或 bug，且 id 不能为空');
    }

    let updated = false;
    if (args.status || args.owner) {
      const apiPath = entryType === 'bug' ? '/bugs' : '/stories';
      const form = {
        workspace_id: workspaceId,
        id,
        status: args.status || undefined,
      };
      if (args.owner) {
        if (entryType === 'bug') {
          form.current_owner = args.owner;
        } else {
          form.owner = args.owner;
        }
      }
      await tapdRequest('POST', apiPath, { form });
      updated = true;
    }

    let commented = false;
    if (args.comment && String(args.comment).trim()) {
      await tapdRequest('POST', '/comments', {
        form: {
          workspace_id: workspaceId,
          entry_type: entryType,
          entry_id: id,
          description: String(args.comment).trim(),
        },
      });
      commented = true;
    }

    if (!updated && !commented) {
      throw new Error('请至少提供 status、owner 或 comment 中的一项用于更新');
    }

    return {
      ok: true,
      workspaceId,
      entryType,
      id,
      updated,
      commented,
    };
  },
};

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      return buildTapdPanelResult(state);
    },

    async action(handler, _payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        return buildTapdPanelResult(prevState);
      }

      const checkedAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
      try {
        const res = await tools.list_iterations({ limit: 10 });
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            checkedAt,
            count: res.count,
            iterations: (res.iterations || []).slice(0, 5),
          },
        };
        const rendered = buildTapdPanelResult(nextState);
        return {
          ...rendered,
          toast: `TAPD 连通成功，共查询到 ${res.count} 个迭代`,
        };
      } catch (err) {
        const safeErr = sanitizeTapdMessage(err?.message || err);
        const nextState = {
          ...prevState,
          lastProbe: {
            ok: false,
            checkedAt,
            error: safeErr,
          },
        };
        const rendered = buildTapdPanelResult(nextState);
        return {
          ...rendered,
          toast: `TAPD 诊断未通过：${safeErr}`,
        };
      }
    },
  },
};
