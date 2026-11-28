import { readFile } from 'node:fs/promises';
import path from 'node:path';

let pluginContext = null;

function projectRootFrom(ctx) {
  return ctx?.project?.rootPath || pluginContext?.project?.rootPath || '';
}

const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost');
}

function assertSafeHttpBaseUrl(rawUrl, label = 'CLOUDFLARE_API_BASE_URL') {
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
  if (host === '169.254.169.254' || host === 'metadata.google.internal') {
    throw new Error(`${label} 禁止指向云厂商元数据地址`);
  }
  if (u.protocol === 'https:') {
    return u.toString().replace(/\/+$/, '');
  }
  if (u.protocol === 'http:' && isLoopbackHost(host)) {
    return u.toString().replace(/\/+$/, '');
  }
  throw new Error(`${label} 仅支持 HTTPS（仅本机回环地址允许 HTTP）`);
}

function buildSafeHttpUrl(baseUrl, apiPath, label = 'CLOUDFLARE_API_BASE_URL') {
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

function sanitizeCloudflareMessage(raw) {
  let msg = String(raw || '');
  const secrets = [process.env.CLOUDFLARE_API_TOKEN, process.env.CF_API_TOKEN]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg.replace(/\bBearer\s+\S+/gi, 'Bearer ***');
}

function resolveApiToken() {
  return String(process.env.CLOUDFLARE_API_TOKEN || process.env.CF_API_TOKEN || '').trim();
}

function resolveApiBaseUrl() {
  return assertSafeHttpBaseUrl(
    process.env.CLOUDFLARE_API_BASE_URL || 'https://api.cloudflare.com/client/v4',
    'CLOUDFLARE_API_BASE_URL',
  );
}

/** 读取项目根目录下的 wrangler.toml 或 wrangler.jsonc/wrangler.json 配置线索。 */
export async function readLocalWranglerConfig(rootPath) {
  if (!rootPath) return null;
  const base = path.resolve(rootPath);

  for (const filename of ['wrangler.json', 'wrangler.jsonc']) {
    try {
      const raw = await readFile(path.join(base, filename), 'utf8');
      const stripped = raw.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
      const parsed = JSON.parse(stripped);
      return {
        source: filename,
        name: String(parsed?.name || '').trim(),
        accountId: String(parsed?.account_id || '').trim(),
        compatibilityDate: String(parsed?.compatibility_date || '').trim(),
      };
    } catch {
      // 忽略不存在或无法解析的文件
    }
  }

  try {
    const toml = await readFile(path.join(base, 'wrangler.toml'), 'utf8');
    const nameMatch = toml.match(/^\s*name\s*=\s*["']([^"']+)["']/m);
    const accMatch = toml.match(/^\s*account_id\s*=\s*["']([^"']+)["']/m);
    const dateMatch = toml.match(/^\s*compatibility_date\s*=\s*["']([^"']+)["']/m);
    return {
      source: 'wrangler.toml',
      name: nameMatch?.[1]?.trim() || '',
      accountId: accMatch?.[1]?.trim() || '',
      compatibilityDate: dateMatch?.[1]?.trim() || '',
    };
  } catch {
    return null;
  }
}

async function cfRequest(args, method, apiPath, options = {}) {
  const token = resolveApiToken();
  if (!token) {
    throw new Error('缺少 Cloudflare 访问令牌，请配置环境变量 CLOUDFLARE_API_TOKEN');
  }
  const url = buildSafeHttpUrl(resolveApiBaseUrl(), apiPath, 'CLOUDFLARE_API_BASE_URL');
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }
  }
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'User-Agent': 'Reeve-Cloudflare-Plugin/1.0',
  };
  let body;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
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
    throw new Error(`Cloudflare 网络请求失败：${sanitizeCloudflareMessage(err?.message || err)}`);
  }
  const text = await readBoundedText(res);
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  if (!res.ok || (parsed && typeof parsed === 'object' && parsed.success === false)) {
    const firstErr = Array.isArray(parsed?.errors) ? parsed.errors[0]?.message : '';
    const msg = firstErr || parsed?.message || res.statusText || '请求失败';
    throw new Error(`Cloudflare API 错误 (${res.status})：${sanitizeCloudflareMessage(msg)}`);
  }
  return parsed?.result ?? parsed;
}

async function resolveAccountId(args = {}, ctx = {}) {
  const local = await readLocalWranglerConfig(projectRootFrom(ctx));
  const explicit = String(
    args.accountId ||
      process.env.CLOUDFLARE_ACCOUNT_ID ||
      process.env.CF_ACCOUNT_ID ||
      local?.accountId ||
      '',
  ).trim();
  if (explicit) return explicit;

  const accounts = await cfRequest(args, 'GET', '/accounts', { query: { per_page: 5 } });
  const list = Array.isArray(accounts) ? accounts : [];
  if (list.length === 0) {
    throw new Error('未找到可用的 Cloudflare 账户，请显式传入 accountId');
  }
  return list[0].id;
}

export async function activate(context) {
  pluginContext = context || null;
}

export async function deactivate() {
  pluginContext = null;
}

export const tools = {
  async account_overview(args = {}, ctx = {}) {
    const local = await readLocalWranglerConfig(projectRootFrom(ctx));
    const [tokenInfo, accounts] = await Promise.all([
      cfRequest(args, 'GET', '/user/tokens/verify'),
      cfRequest(args, 'GET', '/accounts', { query: { per_page: 20 } }),
    ]);
    const list = Array.isArray(accounts) ? accounts : [];
    return {
      localConfig: local,
      tokenStatus: tokenInfo?.status || 'active',
      accounts: list.map((a) => ({
        id: a.id,
        name: a.name,
        type: a.type || null,
      })),
    };
  },

  async list_workers(args = {}, ctx = {}) {
    const accountId = await resolveAccountId(args, ctx);
    const workers = await cfRequest(
      args,
      'GET',
      `/accounts/${encodeURIComponent(accountId)}/workers/scripts`,
    );
    const list = Array.isArray(workers) ? workers : [];
    return {
      accountId,
      count: list.length,
      workers: list.map((w) => ({
        id: w.id,
        usageModel: w.usage_model || null,
        modifiedOn: w.modified_on || null,
        compatibilityDate: w.compatibility_date || null,
      })),
    };
  },

  async list_pages_projects(args = {}, ctx = {}) {
    const accountId = await resolveAccountId(args, ctx);
    const projects = await cfRequest(
      args,
      'GET',
      `/accounts/${encodeURIComponent(accountId)}/pages/projects`,
    );
    const list = Array.isArray(projects) ? projects : [];
    return {
      accountId,
      count: list.length,
      projects: list.map((p) => ({
        name: p.name,
        subdomain: p.subdomain || null,
        domains: Array.isArray(p.domains) ? p.domains : [],
        productionBranch: p.production_branch || null,
        latestDeploymentStatus: p.latest_deployment?.latest_stage?.status || null,
      })),
    };
  },

  async list_pages_deployments(args = {}, ctx = {}) {
    const local = await readLocalWranglerConfig(projectRootFrom(ctx));
    const projectName = String(args.projectName || local?.name || '').trim();
    if (!projectName) {
      throw new Error('缺少 projectName，且本地 wrangler 配置中未定义 name');
    }
    const accountId = await resolveAccountId(args, ctx);
    const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 50);
    const deployments = await cfRequest(
      args,
      'GET',
      `/accounts/${encodeURIComponent(accountId)}/pages/projects/${encodeURIComponent(projectName)}/deployments`,
      { query: { per_page: limit } },
    );
    const list = Array.isArray(deployments) ? deployments : [];
    return {
      accountId,
      projectName,
      count: list.length,
      deployments: list.map((d) => ({
        id: d.id,
        url: d.url || null,
        environment: d.environment || null,
        stage: d.latest_stage?.name || null,
        status: d.latest_stage?.status || null,
        commitHash: d.deployment_trigger?.metadata?.commit_hash || null,
        branch: d.deployment_trigger?.metadata?.branch || null,
        createdOn: d.created_on || null,
      })),
    };
  },

  async list_dns_records(args = {}) {
    const zoneId = String(args.zoneId || '').trim();
    if (!zoneId) throw new Error('zoneId 不能为空');
    const records = await cfRequest(
      args,
      'GET',
      `/zones/${encodeURIComponent(zoneId)}/dns_records`,
      {
        query: {
          type: args.type,
          name: args.name,
          per_page: 100,
        },
      },
    );
    const list = Array.isArray(records) ? records : [];
    return {
      zoneId,
      count: list.length,
      records: list.map((r) => ({
        id: r.id,
        type: r.type,
        name: r.name,
        content: r.content,
        proxied: Boolean(r.proxied),
        ttl: r.ttl,
      })),
    };
  },

  async list_kv_namespaces(args = {}, ctx = {}) {
    const accountId = await resolveAccountId(args, ctx);
    const namespaces = await cfRequest(
      args,
      'GET',
      `/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces`,
    );
    const list = Array.isArray(namespaces) ? namespaces : [];
    return {
      accountId,
      count: list.length,
      namespaces: list.map((ns) => ({
        id: ns.id,
        title: ns.title,
      })),
    };
  },

  async purge_cache(args = {}) {
    const zoneId = String(args.zoneId || '').trim();
    if (!zoneId) throw new Error('zoneId 不能为空');
    const files = Array.isArray(args.files) ? args.files.filter(Boolean) : [];
    const purgeEverything = Boolean(args.purgeEverything);
    if (files.length === 0 && !purgeEverything) {
      throw new Error('请指定要清理的 files URL 列表，或显式设置 purgeEverything: true');
    }
    const body = files.length > 0 ? { files } : { purge_everything: true };
    const result = await cfRequest(
      args,
      'POST',
      `/zones/${encodeURIComponent(zoneId)}/purge_cache`,
      { body },
    );
    return {
      ok: true,
      zoneId,
      id: result?.id || null,
      mode: files.length > 0 ? 'files' : 'purge_everything',
      purgedCount: files.length > 0 ? files.length : null,
    };
  },
};

function redactCloudflareText(text) {
  return String(text || '')
    .replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]+/gi, '$1***')
    .replace(/((?:token|api[_-]?key|secret|password)\s*[=:]\s*)[^\s'",;]+/gi, '$1***');
}

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? ctx.state : {};
      const local = await readLocalWranglerConfig(projectRootFrom(ctx));
      const hasToken = Boolean(resolveApiToken());
      const lastProbe = state.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

      let badgeText = '待配令牌';
      let badgeTone = 'warning';
      if (lastProbe?.ok) {
        badgeText = lastProbe.workerCount > 0 ? `${lastProbe.workerCount} Workers` : '已同步';
        badgeTone = 'success';
      } else if (lastProbe?.error) {
        badgeText = '同步异常';
        badgeTone = 'danger';
      } else if (hasToken && local) {
        badgeText = '已就绪';
        badgeTone = 'accent';
      } else if (hasToken) {
        badgeText = '已配令牌';
        badgeTone = 'neutral';
      }

      const configValue = local?.name || (local ? '已识别配置' : '无本地配置');
      const configMeta = local
        ? `${local.source}${local.compatibilityDate ? ` · ${local.compatibilityDate}` : ''}`
        : '未检测到 wrangler.toml / jsonc';

      const workers = Array.isArray(lastProbe?.workers) ? lastProbe.workers.slice(0, 6) : [];
      const accounts = Array.isArray(lastProbe?.accounts) ? lastProbe.accounts.slice(0, 6) : [];

      let listChildren;
      if (lastProbe?.error) {
        listChildren = [
          {
            type: 'text',
            text: `边缘概览拉取失败：${redactCloudflareText(lastProbe.error)}`,
            size: 'sm',
            tone: 'danger',
          },
          {
            type: 'text',
            text: '请确认环境变量 CLOUDFLARE_API_TOKEN 有效且具备账户与 Workers 只读权限。',
            size: 'xs',
            tone: 'muted',
          },
        ];
      } else if (lastProbe?.ok) {
        if (workers.length > 0) {
          listChildren = workers.map((w) => ({
            type: 'list_item',
            title: w.id,
            subtitle: `${w.compatibilityDate ? `兼容日期 ${w.compatibilityDate}` : 'Workers 脚本'}${w.usageModel ? ` · ${w.usageModel}` : ''}`,
            meta: '边缘就绪',
            tone: 'accent',
            action: {
              type: 'insert_text',
              text: `请调用 cloudflare 插件检查 Worker 脚本 ${w.id} 所在账户的关联 KV 命名空间与部署状态。`,
            },
          }));
        } else if (accounts.length > 0) {
          listChildren = accounts.map((acc) => ({
            type: 'list_item',
            title: acc.name || acc.id,
            subtitle: `账户 ID：${acc.id}`,
            meta: acc.type || '账户',
            tone: 'success',
            action: {
              type: 'insert_text',
              text: `请调用 cloudflare 插件查看账户 ${acc.id} 下的 Pages 项目、Workers 脚本与 KV 命名空间。`,
            },
          }));
        } else {
          listChildren = [
            {
              type: 'empty',
              title: '未发现 Workers 脚本',
              subtitle: `令牌状态：${lastProbe.tokenStatus || 'active'}`,
            },
          ];
        }
      } else if (!hasToken) {
        listChildren = [
          {
            type: 'empty',
            title: '尚未配置 CLOUDFLARE_API_TOKEN',
            subtitle: '请在系统环境变量中设置 CLOUDFLARE_API_TOKEN 后点击上方按钮拉取边缘概览。',
          },
        ];
      } else {
        listChildren = [
          {
            type: 'empty',
            title: '尚未同步边缘状态',
            subtitle: local
              ? `已检测到 ${local.source} 与边缘令牌，点击上方按钮同步账户与 Workers 列表。`
              : '已检测到 CLOUDFLARE_API_TOKEN，点击上方按钮拉取账户与 Workers 列表。',
          },
        ];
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
                { type: 'text', text: 'Workers · Pages · DNS · KV 边缘', size: 'xs', tone: 'muted' },
                { type: 'spacer', grow: 1 },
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
                  label: 'Wrangler 项目',
                  value: configValue,
                  meta: configMeta,
                  tone: local ? 'accent' : 'neutral',
                },
                {
                  type: 'stat',
                  label: 'Workers / 账户',
                  value: lastProbe?.ok ? `${lastProbe.workerCount ?? 0} / ${lastProbe.accountCount ?? 0}` : hasToken ? '待同步' : '缺令牌',
                  meta: lastProbe?.ok
                    ? `令牌 ${lastProbe.tokenStatus || 'active'}`
                    : hasToken
                      ? 'CLOUDFLARE_API_TOKEN 已就绪'
                      : '需配置 CLOUDFLARE_API_TOKEN',
                  tone: lastProbe?.ok ? 'success' : hasToken ? 'neutral' : 'warning',
                },
              ],
            },
            {
              type: 'button',
              label: '拉取边缘概览',
              variant: 'primary',
              action: { type: 'dispatch', handler: 'probe' },
            },
            {
              type: 'card',
              title: 'Workers 与账户摘要',
              subtitle: '点击条目可快速生成边缘巡检提示词',
              gap: 6,
              children: listChildren,
            },
            {
              type: 'card',
              title: '高频边缘指令',
              gap: 6,
              children: [
                {
                  type: 'button',
                  label: '巡检 Pages 最近部署',
                  variant: 'default',
                  action: {
                    type: 'insert_text',
                    text: '请调用 cloudflare 插件查看当前账户下的 Cloudflare Pages 项目及最近部署状态，检查是否有失败阶段。',
                  },
                },
                {
                  type: 'button',
                  label: '核查 Workers 与 KV 绑定',
                  variant: 'quiet',
                  action: {
                    type: 'insert_text',
                    text: '请调用 cloudflare 插件列出当前账户下的 Workers 脚本与 KV 命名空间，并对照本地 wrangler 配置核对一致性。',
                  },
                },
                {
                  type: 'button',
                  label: '排查 DNS 解析与缓存策略',
                  variant: 'quiet',
                  action: {
                    type: 'insert_text',
                    text: '请结合当前域名需求，协助使用 cloudflare 插件核查目标 Zone 的 DNS 记录，并评估是否需要按 URL 精准清理 CDN 缓存。',
                  },
                },
              ],
            },
          ],
        },
      };
    },

    async action(handler, payload = {}, ctx = {}) {
      const prevState = ctx?.state && typeof ctx.state === 'object' ? ctx.state : {};
      if (handler !== 'probe') {
        const rendered = await slots.panel.render({ ...ctx, state: prevState });
        return { state: prevState, view: rendered.view, badgeText: rendered.badgeText };
      }

      let nextState;
      let toast;
      try {
        const overview = await tools.account_overview({}, ctx);
        const accounts = Array.isArray(overview?.accounts) ? overview.accounts : [];
        const preferredAccountId =
          payload?.accountId ||
          overview?.localConfig?.accountId ||
          accounts[0]?.id ||
          undefined;
        const workersRes = await tools
          .list_workers(preferredAccountId ? { accountId: preferredAccountId } : {}, ctx)
          .catch(() => ({ count: 0, workers: [] }));
        const workerList = Array.isArray(workersRes?.workers) ? workersRes.workers.slice(0, 6) : [];

        nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            tokenStatus: overview?.tokenStatus || 'active',
            accountCount: accounts.length,
            accounts: accounts.slice(0, 6),
            workerCount: workersRes?.count ?? workerList.length,
            workers: workerList,
            checkedAt: new Date().toISOString(),
          },
        };
        toast = `已同步 Cloudflare 概览（账户 ${accounts.length} 个，Workers ${workerList.length} 个）`;
      } catch (err) {
        const safeError = redactCloudflareText(err?.message || String(err));
        nextState = {
          ...prevState,
          lastProbe: {
            ok: false,
            error: safeError,
            checkedAt: new Date().toISOString(),
          },
        };
        toast = `Cloudflare 同步失败：${safeError}`;
      }

      const rendered = await slots.panel.render({ ...ctx, state: nextState });
      return {
        state: nextState,
        view: rendered.view,
        badgeText: rendered.badgeText,
        toast,
      };
    },
  },
};
