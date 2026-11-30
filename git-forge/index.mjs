import { execFile } from 'node:child_process';
import { lstat, readFile, realpath } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';

let pluginContext = null;

function projectRootFrom(ctx) {
  return ctx?.project?.rootPath || pluginContext?.project?.rootPath || '';
}

function execText(bin, args, cwd) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { cwd, timeout: 5000, maxBuffer: 256 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error((stderr || err.message || '').trim()));
        return;
      }
      resolve(String(stdout || '').trim());
    });
  });
}

function validateRepoPath(rawRepo, platform) {
  const repo = String(rawRepo || '').trim().replace(/^\/+|\/+$/g, '');
  if (!repo || /[\s?#\\]/.test(repo)) {
    throw new Error(`仓库坐标格式非法：${rawRepo}`);
  }
  const segments = repo.split('/');
  if (
    (platform === 'github' && segments.length !== 2) ||
    (platform !== 'github' && segments.length < 2) ||
    segments.some((s) => !s || s === '.' || s === '..' || !/^[A-Za-z0-9_.-]+$/.test(s))
  ) {
    throw new Error(`仓库坐标格式非法（期望 owner/repo）：${rawRepo}`);
  }
  return repo;
}

/** 解析 Git remote URL（支持 https、ssh://、git@host:path.git）为平台坐标。 */
export function parseGitRemoteUrl(rawUrl, hints = {}) {
  const raw = String(rawUrl || '').trim();
  if (!raw) throw new Error('Git remote URL 不能为空');

  let host = '';
  let repoPath = '';
  let scheme = 'https';

  const scpMatch = raw.match(/^(?:[^@]+@)?([^:]+):(.+?)(?:\.git)?$/);
  if (scpMatch && !raw.includes('://')) {
    host = scpMatch[1];
    repoPath = scpMatch[2];
  } else {
    const parsed = new URL(raw);
    host = parsed.hostname;
    scheme = parsed.protocol === 'http:' ? 'http' : 'https';
    repoPath = parsed.pathname.replace(/^\/+/, '').replace(/\.git$/, '');
  }

  if (!host || !repoPath) {
    throw new Error(`无法从 remote URL 解析仓库坐标：${raw}`);
  }

  let platform = hints.platform || '';
  if (!platform) {
    platform = host.toLowerCase().includes('gitlab') ? 'gitlab' : 'github';
  }
  repoPath = validateRepoPath(repoPath, platform);

  let apiBaseUrl = '';
  if (platform === 'github') {
    apiBaseUrl = host === 'github.com' ? 'https://api.github.com' : `${scheme}://${host}/api/v3`;
  } else {
    apiBaseUrl = `${scheme}://${host}/api/v4`;
  }

  return { platform, host, repo: repoPath, apiBaseUrl };
}

const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost');
}

function isBlockedMetadataOrLinkLocalIP(rawIp) {
  const cleaned = String(rawIp || '').trim().toLowerCase().split('%')[0];
  if (!cleaned) return true;
  if (cleaned.startsWith('::ffff:')) {
    const tail = cleaned.slice('::ffff:'.length);
    if (net.isIPv4(tail)) {
      return isBlockedMetadataOrLinkLocalIP(tail);
    }
    const hexParts = tail.split(':');
    if (hexParts.length === 2 && /^[0-9a-f]{1,4}$/.test(hexParts[0]) && /^[0-9a-f]{1,4}$/.test(hexParts[1])) {
      const hi = parseInt(hexParts[0], 16);
      const lo = parseInt(hexParts[1], 16);
      const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isBlockedMetadataOrLinkLocalIP(ipv4);
    }
  }
  if (net.isIPv4(cleaned)) {
    return cleaned.startsWith('169.254.') || cleaned.startsWith('0.') || cleaned === '100.100.100.200';
  }
  if (net.isIPv6(cleaned)) {
    return cleaned === '::' || cleaned === 'fd00:ec2::254' || /^fe[89ab][0-9a-f]:/.test(cleaned);
  }
  return false;
}

export function assertSafeHttpBaseUrl(rawUrl, label = 'API Base URL') {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error(`${label} 格式无效`);
  }
  if (u.username || u.password) {
    throw new Error(`${label} 禁止包含 URL 凭据`);
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === '169.254.169.254' ||
    host === '100.100.100.200' ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog' ||
    host === 'metadata.azure.internal' ||
    host === 'instance-data' ||
    host === 'instance-data.ec2.internal' ||
    isBlockedMetadataOrLinkLocalIP(host)
  ) {
    throw new Error(`${label} 禁止指向云厂商元数据或链路本地地址`);
  }
  if (u.protocol === 'https:') {
    return u.toString().replace(/\/+$/, '');
  }
  if (u.protocol === 'http:' && isLoopbackHost(host)) {
    return u.toString().replace(/\/+$/, '');
  }
  throw new Error(`${label} 仅支持 HTTPS（仅本机回环地址允许 HTTP）`);
}

function buildSafeHttpUrl(baseUrl, apiPath, label = 'API Base URL') {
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

function sanitizeGitForgeMessage(raw) {
  let msg = String(raw || '');
  const secrets = [
    process.env.GITHUB_TOKEN,
    process.env.GH_TOKEN,
    process.env.GITLAB_TOKEN,
    process.env.GL_TOKEN,
  ]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 4);
  for (const sec of secrets) {
    msg = msg.split(sec).join('***');
  }
  return msg
    .replace(/\b(?:Bearer|PRIVATE-TOKEN)\s*[:=]?\s*\S+/gi, '***')
    .replace(/\bgh[pousr]_[A-Za-z0-9_]+/g, 'gh***');
}

function resolveEnvApiBaseUrl(platform) {
  const globalOverride = String(process.env.GIT_FORGE_API_BASE_URL || '').trim();
  if (globalOverride) return assertSafeHttpBaseUrl(globalOverride, 'GIT_FORGE_API_BASE_URL');
  if (platform === 'gitlab') {
    const raw = String(process.env.GITLAB_API_BASE_URL || '').trim();
    return raw ? assertSafeHttpBaseUrl(raw, 'GITLAB_API_BASE_URL') : '';
  }
  const raw = String(process.env.GITHUB_API_BASE_URL || '').trim();
  return raw ? assertSafeHttpBaseUrl(raw, 'GITHUB_API_BASE_URL') : '';
}

async function resolveTarget(args, ctx) {
  const envGithubBase = resolveEnvApiBaseUrl('github');
  const envGitlabBase = resolveEnvApiBaseUrl('gitlab');

  if (args.repo) {
    const platform = args.platform || (envGitlabBase && !envGithubBase ? 'gitlab' : 'github');
    const envBase = resolveEnvApiBaseUrl(platform);
    const apiBaseUrl =
      envBase || (platform === 'github' ? 'https://api.github.com' : 'https://gitlab.com/api/v4');
    const host = new URL(apiBaseUrl).hostname;
    return { platform, host, repo: validateRepoPath(args.repo, platform), apiBaseUrl };
  }

  const root = projectRootFrom(ctx);
  if (!root) {
    throw new Error('缺少项目根目录且未显式指定 repo');
  }
  const remoteName = (args.remote || 'origin').trim();
  if (!remoteName || remoteName.startsWith('-') || /\s/.test(remoteName)) {
    throw new Error('Git remote 名称非法');
  }
  const remoteUrl = await execText('git', ['remote', 'get-url', '--', remoteName], root);
  const parsed = parseGitRemoteUrl(remoteUrl, { platform: args.platform });
  const envBase = resolveEnvApiBaseUrl(parsed.platform);
  if (envBase) {
    return { ...parsed, apiBaseUrl: envBase, host: new URL(envBase).hostname };
  }
  const remoteHost = parsed.host.toLowerCase();
  if (
    (parsed.platform === 'github' && remoteHost !== 'github.com') ||
    (parsed.platform === 'gitlab' && remoteHost !== 'gitlab.com')
  ) {
    throw new Error(
      `出于安全限制，拒绝自动向非官方远端域名（${parsed.host}）发送凭据；如需接入自建实例，请通过环境变量 GITHUB_API_BASE_URL / GITLAB_API_BASE_URL 显式配置`,
    );
  }
  return parsed;
}

async function resolveAuthToken(target) {
  let targetHost = '';
  try {
    targetHost = new URL(target.apiBaseUrl).hostname.toLowerCase();
  } catch {
    return '';
  }

  if (target.platform === 'github') {
    const envBase = resolveEnvApiBaseUrl('github');
    const isTrustedEnvBase = Boolean(envBase && target.apiBaseUrl === envBase);
    if (targetHost !== 'api.github.com' && !isTrustedEnvBase) {
      return '';
    }
    const envTok = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
    if (envTok) return envTok.trim();
    // 仅官方 api.github.com 允许读取本机 gh CLI 凭据，防止企业/测试端点外泄用户个人 OAuth 令牌
    if (targetHost === 'api.github.com') {
      try {
        const ghTok = await execText('gh', ['auth', 'token'], process.cwd());
        if (ghTok) return ghTok;
      } catch {
        // 未安装或未登录 gh CLI 时允许匿名访问公开仓库
      }
    }
    return '';
  }

  const envBase = resolveEnvApiBaseUrl('gitlab');
  const isTrustedEnvBase = Boolean(envBase && target.apiBaseUrl === envBase);
  if (targetHost !== 'gitlab.com' && !isTrustedEnvBase) {
    return '';
  }
  return (process.env.GITLAB_TOKEN || process.env.GL_TOKEN || '').trim();
}

async function forgeRequest(target, method, apiPath, options = {}) {
  const token = await resolveAuthToken(target);
  if (options.requireAuth && !token) {
    const hint = target.platform === 'github' ? 'GITHUB_TOKEN / GH_TOKEN' : 'GITLAB_TOKEN';
    throw new Error(`执行写入操作需要设置环境变量 ${hint}`);
  }

  const url = buildSafeHttpUrl(target.apiBaseUrl, apiPath, 'Git Forge API Base URL');
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
  }

  const headers = {
    Accept: 'application/json',
    'User-Agent': 'Reeve-Git-Forge-Plugin/1.0',
  };
  if (token) {
    if (target.platform === 'github') {
      headers.Authorization = `Bearer ${token}`;
      headers['X-GitHub-Api-Version'] = '2022-11-28';
    } else {
      headers['PRIVATE-TOKEN'] = token;
    }
  }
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
      signal: AbortSignal.timeout(12_000),
    });
  } catch (err) {
    throw new Error(`${target.platform} 网络请求失败：${sanitizeGitForgeMessage(err?.message || err)}`);
  }
  const text = await readBoundedText(res);
  let parsed = null;
  let jsonParseFailed = false;
  if (res.status !== 204 && text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      jsonParseFailed = true;
      parsed = text;
    }
  }
  if (!res.ok) {
    const msg =
      (parsed && typeof parsed === 'object' && (parsed.message || parsed.error)) ||
      (typeof parsed === 'string' && parsed.trim().slice(0, 160)) ||
      res.statusText ||
      '请求失败';
    throw new Error(`${target.platform} API 错误 (${res.status})：${sanitizeGitForgeMessage(msg)}`);
  }
  if (jsonParseFailed) {
    const preview = sanitizeGitForgeMessage(text.trim().slice(0, 120).replace(/\s+/g, ' '));
    throw new Error(`${target.platform} API 返回非合法 JSON 响应（HTTP ${res.status}）：${preview}`);
  }
  return { data: parsed, authenticated: Boolean(token) };
}

export async function activate(ctx) {
  pluginContext = ctx || null;
}

export async function deactivate() {
  pluginContext = null;
}

export const tools = {
  async repo_info(args = {}, ctx) {
    const target = await resolveTarget(args, ctx);
    if (target.platform === 'github') {
      const { data, authenticated } = await forgeRequest(target, 'GET', `/repos/${target.repo}`);
      return {
        platform: 'github',
        repo: data.full_name || target.repo,
        description: data.description || '',
        private: Boolean(data.private),
        defaultBranch: data.default_branch || '',
        stars: data.stargazers_count ?? 0,
        openIssues: data.open_issues_count ?? 0,
        htmlUrl: data.html_url || '',
        authenticated,
      };
    }
    const encoded = encodeURIComponent(target.repo);
    const { data, authenticated } = await forgeRequest(target, 'GET', `/projects/${encoded}`);
    return {
      platform: 'gitlab',
      repo: data.path_with_namespace || target.repo,
      description: data.description || '',
      visibility: data.visibility || '',
      defaultBranch: data.default_branch || '',
      stars: data.star_count ?? 0,
      openIssues: data.open_issues_count ?? 0,
      htmlUrl: data.web_url || '',
      authenticated,
    };
  },

  async list_pull_requests(args = {}, ctx) {
    const target = await resolveTarget(args, ctx);
    const limit = Math.max(1, Math.min(Number(args.limit) || 20, 100));
    const state = args.state || 'open';

    if (target.platform === 'github') {
      const { data } = await forgeRequest(target, 'GET', `/repos/${target.repo}/pulls`, {
        query: { state, per_page: limit },
      });
      const items = (Array.isArray(data) ? data : []).map((pr) => ({
        number: pr.number,
        title: pr.title,
        state: pr.state,
        draft: Boolean(pr.draft),
        author: pr.user?.login || '',
        head: pr.head?.ref || '',
        base: pr.base?.ref || '',
        updatedAt: pr.updated_at || '',
        url: pr.html_url || '',
      }));
      return { platform: 'github', repo: target.repo, count: items.length, pullRequests: items };
    }

    const glState = state === 'open' ? 'opened' : state;
    const encoded = encodeURIComponent(target.repo);
    const { data } = await forgeRequest(target, 'GET', `/projects/${encoded}/merge_requests`, {
      query: { state: glState, per_page: limit },
    });
    const items = (Array.isArray(data) ? data : []).map((mr) => ({
      number: mr.iid,
      title: mr.title,
      state: mr.state,
      draft: Boolean(mr.draft || mr.work_in_progress),
      author: mr.author?.username || '',
      head: mr.source_branch || '',
      base: mr.target_branch || '',
      updatedAt: mr.updated_at || '',
      url: mr.web_url || '',
    }));
    return { platform: 'gitlab', repo: target.repo, count: items.length, pullRequests: items };
  },

  async get_pull_request(args = {}, ctx) {
    const target = await resolveTarget(args, ctx);
    const num = Number(args.number);
    if (!Number.isInteger(num) || num <= 0) throw new Error('PR/MR 编号必须是正整数');

    if (target.platform === 'github') {
      const [{ data: pr }, { data: comments }] = await Promise.all([
        forgeRequest(target, 'GET', `/repos/${target.repo}/pulls/${num}`),
        forgeRequest(target, 'GET', `/repos/${target.repo}/issues/${num}/comments`, { query: { per_page: 20 } }),
      ]);
      return {
        platform: 'github',
        repo: target.repo,
        number: pr.number,
        title: pr.title,
        state: pr.state,
        merged: Boolean(pr.merged),
        mergeableState: pr.mergeable_state || '',
        author: pr.user?.login || '',
        head: pr.head?.ref || '',
        base: pr.base?.ref || '',
        additions: pr.additions ?? 0,
        deletions: pr.deletions ?? 0,
        changedFiles: pr.changed_files ?? 0,
        body: String(pr.body || '').slice(0, 4000),
        url: pr.html_url || '',
        comments: (Array.isArray(comments) ? comments : []).map((c) => ({
          author: c.user?.login || '',
          createdAt: c.created_at || '',
          body: String(c.body || '').slice(0, 1000),
        })),
      };
    }

    const encoded = encodeURIComponent(target.repo);
    const [{ data: mr }, { data: notes }] = await Promise.all([
      forgeRequest(target, 'GET', `/projects/${encoded}/merge_requests/${num}`),
      forgeRequest(target, 'GET', `/projects/${encoded}/merge_requests/${num}/notes`, { query: { per_page: 20 } }),
    ]);
    return {
      platform: 'gitlab',
      repo: target.repo,
      number: mr.iid,
      title: mr.title,
      state: mr.state,
      merged: mr.state === 'merged',
      mergeStatus: mr.detailed_merge_status || mr.merge_status || '',
      author: mr.author?.username || '',
      head: mr.source_branch || '',
      base: mr.target_branch || '',
      body: String(mr.description || '').slice(0, 4000),
      url: mr.web_url || '',
      comments: (Array.isArray(notes) ? notes : [])
        .filter((n) => !n.system)
        .map((n) => ({
          author: n.author?.username || '',
          createdAt: n.created_at || '',
          body: String(n.body || '').slice(0, 1000),
        })),
    };
  },

  async list_issues(args = {}, ctx) {
    const target = await resolveTarget(args, ctx);
    const limit = Math.max(1, Math.min(Number(args.limit) || 20, 100));
    const state = args.state || 'open';

    if (target.platform === 'github') {
      const { data } = await forgeRequest(target, 'GET', `/repos/${target.repo}/issues`, {
        query: { state, labels: args.labels || undefined, per_page: limit },
      });
      const items = (Array.isArray(data) ? data : [])
        .filter((item) => !item.pull_request)
        .map((item) => ({
          number: item.number,
          title: item.title,
          state: item.state,
          author: item.user?.login || '',
          labels: (item.labels || []).map((l) => l.name),
          updatedAt: item.updated_at || '',
          url: item.html_url || '',
        }));
      return { platform: 'github', repo: target.repo, count: items.length, issues: items };
    }

    const glState = state === 'open' ? 'opened' : state;
    const encoded = encodeURIComponent(target.repo);
    const { data } = await forgeRequest(target, 'GET', `/projects/${encoded}/issues`, {
      query: { state: glState, labels: args.labels || undefined, per_page: limit },
    });
    const items = (Array.isArray(data) ? data : []).map((item) => ({
      number: item.iid,
      title: item.title,
      state: item.state,
      author: item.author?.username || '',
      labels: item.labels || [],
      updatedAt: item.updated_at || '',
      url: item.web_url || '',
    }));
    return { platform: 'gitlab', repo: target.repo, count: items.length, issues: items };
  },

  async list_ci_runs(args = {}, ctx) {
    const target = await resolveTarget(args, ctx);
    const limit = Math.max(1, Math.min(Number(args.limit) || 15, 50));

    if (target.platform === 'github') {
      const { data } = await forgeRequest(target, 'GET', `/repos/${target.repo}/actions/runs`, {
        query: { branch: args.branch || undefined, per_page: limit },
      });
      const runs = (Array.isArray(data?.workflow_runs) ? data.workflow_runs : []).map((r) => ({
        id: r.id,
        name: r.name || '',
        status: r.status || '',
        conclusion: r.conclusion || null,
        branch: r.head_branch || '',
        sha: String(r.head_sha || '').slice(0, 7),
        event: r.event || '',
        createdAt: r.created_at || '',
        url: r.html_url || '',
      }));
      return { platform: 'github', repo: target.repo, count: runs.length, runs };
    }

    const encoded = encodeURIComponent(target.repo);
    const { data } = await forgeRequest(target, 'GET', `/projects/${encoded}/pipelines`, {
      query: { ref: args.branch || undefined, per_page: limit },
    });
    const runs = (Array.isArray(data) ? data : []).map((p) => ({
      id: p.id,
      status: p.status || '',
      branch: p.ref || '',
      sha: String(p.sha || '').slice(0, 7),
      source: p.source || '',
      createdAt: p.created_at || '',
      url: p.web_url || '',
    }));
    return { platform: 'gitlab', repo: target.repo, count: runs.length, runs };
  },

  async create_pull_request(args = {}, ctx) {
    const target = await resolveTarget(args, ctx);
    if (target.platform === 'github') {
      const { data } = await forgeRequest(target, 'POST', `/repos/${target.repo}/pulls`, {
        requireAuth: true,
        body: {
          title: args.title,
          head: args.head,
          base: args.base,
          body: args.body || '',
          draft: Boolean(args.draft),
        },
      });
      return {
        platform: 'github',
        number: data.number,
        title: data.title,
        state: data.state,
        url: data.html_url || '',
      };
    }

    const encoded = encodeURIComponent(target.repo);
    const { data } = await forgeRequest(target, 'POST', `/projects/${encoded}/merge_requests`, {
      requireAuth: true,
      body: {
        title: args.draft ? `Draft: ${args.title}` : args.title,
        source_branch: args.head,
        target_branch: args.base,
        description: args.body || '',
      },
    });
    return {
      platform: 'gitlab',
      number: data.iid,
      title: data.title,
      state: data.state,
      url: data.web_url || '',
    };
  },

  async comment_issue_or_pr(args = {}, ctx) {
    const target = await resolveTarget(args, ctx);
    const num = Number(args.number);
    if (!Number.isInteger(num) || num <= 0) throw new Error('编号必须是正整数');

    if (target.platform === 'github') {
      const { data } = await forgeRequest(target, 'POST', `/repos/${target.repo}/issues/${num}/comments`, {
        requireAuth: true,
        body: { body: args.body },
      });
      return { platform: 'github', id: data.id, url: data.html_url || '' };
    }

    const encoded = encodeURIComponent(target.repo);
    const kind = args.targetType === 'issue' ? 'issues' : 'merge_requests';
    const { data } = await forgeRequest(target, 'POST', `/projects/${encoded}/${kind}/${num}/notes`, {
      requireAuth: true,
      body: { body: args.body },
    });
    return { platform: 'gitlab', id: data.id };
  },
};

function redactForgeText(text) {
  return String(text || '')
    .replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]+/gi, '$1***')
    .replace(/((?:token|api[_-]?key|secret|password)\s*[=:]\s*)[^\s'",;]+/gi, '$1***');
}

function extractRemoteFromGitConfig(rawConfig) {
  const lines = String(rawConfig || '').split(/\r?\n/);
  let currentRemote = '';
  let fallback = null;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const secMatch = line.match(/^\[remote\s+"([^"]+)"\]$/i);
    if (secMatch) {
      currentRemote = secMatch[1];
      continue;
    }
    if (line.startsWith('[')) {
      currentRemote = '';
      continue;
    }
    if (currentRemote) {
      const urlMatch = line.match(/^url\s*=\s*(.+)$/i);
      if (urlMatch) {
        const url = urlMatch[1].trim().replace(/^["']|["']$/g, '');
        if (currentRemote === 'origin') {
          return { remoteName: 'origin', url };
        }
        if (!fallback) {
          fallback = { remoteName: currentRemote, url };
        }
      }
    }
  }
  return fallback;
}

function isSubPath(baseReal, targetReal) {
  const rel = path.relative(baseReal, targetReal);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

async function readSafeConfigFile(filePath, allowedRootReal = '') {
  const lst = await lstat(filePath);
  if (lst.isSymbolicLink() || !lst.isFile() || lst.size > 256 * 1024) {
    return '';
  }
  const realTarget = await realpath(filePath);
  if (allowedRootReal && !isSubPath(allowedRootReal, realTarget)) {
    return '';
  }
  return readFile(realTarget, 'utf8');
}

async function inspectLocalGitForge(rootPath) {
  const hasGithubToken = Boolean(String(process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim());
  const hasGitlabToken = Boolean(String(process.env.GITLAB_TOKEN || process.env.GL_TOKEN || '').trim());

  let repoInfo = null;
  if (rootPath) {
    const base = path.resolve(rootPath);
    let configRaw = '';
    try {
      const baseReal = await realpath(base);
      const dotGitPath = path.join(baseReal, '.git');
      const dotGitStat = await lstat(dotGitPath);
      if (!dotGitStat.isSymbolicLink()) {
        if (dotGitStat.isDirectory()) {
          configRaw = await readSafeConfigFile(path.join(dotGitPath, 'config'), baseReal);
        } else if (dotGitStat.isFile() && dotGitStat.size <= 4096) {
          const dotGit = await readSafeConfigFile(dotGitPath, baseReal);
          const m = dotGit.match(/^gitdir:\s*(.+)$/m);
          if (m?.[1]) {
            const gitDir = path.resolve(baseReal, m[1].trim());
            const gitDirReal = await realpath(gitDir).catch(() => '');
            if (gitDirReal && isSubPath(baseReal, gitDirReal)) {
              configRaw =
                (await readSafeConfigFile(path.join(gitDirReal, 'config'), baseReal).catch(() => '')) ||
                (await readSafeConfigFile(path.join(gitDirReal, '..', '..', 'config'), baseReal).catch(() => ''));
            }
          }
        }
      }
    } catch {
      // 忽略非 Git 目录、符号链接越界或无法读取配置的情况
    }
    const extracted = extractRemoteFromGitConfig(configRaw);
    if (extracted?.url) {
      try {
        const parsed = parseGitRemoteUrl(extracted.url);
        repoInfo = {
          remoteName: extracted.remoteName,
          platform: parsed.platform,
          host: parsed.host,
          repo: parsed.repo,
        };
      } catch {
        // 忽略非常规 remote URL
      }
    }
  }

  const platform = repoInfo?.platform || (hasGitlabToken && !hasGithubToken ? 'gitlab' : 'github');
  const hasToken =
    platform === 'gitlab' ? hasGitlabToken : repoInfo?.platform === 'github' ? hasGithubToken : hasGithubToken || hasGitlabToken;

  return {
    repoInfo,
    platform,
    hasToken,
    hasGithubToken,
    hasGitlabToken,
  };
}

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? ctx.state : {};
      const local = await inspectLocalGitForge(projectRootFrom(ctx));
      const lastProbe = state.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

      let badgeText = '待配置';
      let badgeTone = 'warning';
      if (lastProbe?.ok) {
        badgeText = lastProbe.prCount > 0 ? `${lastProbe.prCount} PR` : '已同步';
        badgeTone = 'success';
      } else if (lastProbe?.error) {
        badgeText = '同步异常';
        badgeTone = 'danger';
      } else if (local.repoInfo && local.hasToken) {
        badgeText = '已就绪';
        badgeTone = 'accent';
      } else if (local.repoInfo) {
        badgeText = '只读就绪';
        badgeTone = 'neutral';
      }

      const repoDisplay = lastProbe?.repo || local.repoInfo?.repo || '未识别远端';
      const platformDisplay = (lastProbe?.platform || local.repoInfo?.platform || local.platform) === 'gitlab' ? 'GitLab' : 'GitHub';
      const tokenMeta = local.hasToken ? `${platformDisplay} · 令牌已就绪` : `${platformDisplay} · 未配令牌`;

      const prList = Array.isArray(lastProbe?.pullRequests) ? lastProbe.pullRequests.slice(0, 6) : [];
      let summaryChildren;
      if (lastProbe?.error) {
        summaryChildren = [
          {
            type: 'text',
            text: `上次同步失败：${redactForgeText(lastProbe.error)}`,
            size: 'sm',
            tone: 'danger',
          },
          {
            type: 'text',
            text: '请检查工作区 .git/config 的 origin 远端地址，并配置 GITHUB_TOKEN / GH_TOKEN 或 GITLAB_TOKEN。',
            size: 'xs',
            tone: 'muted',
          },
        ];
      } else if (lastProbe?.ok) {
        summaryChildren =
          prList.length > 0
            ? prList.map((pr) => ({
                type: 'list_item',
                title: `#${pr.number} ${pr.title}`,
                subtitle: `${pr.head || 'branch'} -> ${pr.base || 'main'}${pr.author ? ` · @${pr.author}` : ''}`,
                meta: pr.draft ? '草稿' : '待审',
                tone: pr.draft ? 'muted' : 'accent',
                action: {
                  type: 'insert_text',
                  text: `请调用 git-forge 插件查看 PR/MR #${pr.number}（${pr.title}）的详细变更与评论，并给出代码审查建议。`,
                },
              }))
            : [
                {
                  type: 'empty',
                  title: '暂无开放的 PR / MR',
                  subtitle: `默认分支 ${lastProbe.defaultBranch || 'main'} · 未关闭 Issue ${lastProbe.openIssues ?? 0} 个`,
                },
              ];
      } else if (!local.repoInfo) {
        summaryChildren = [
          {
            type: 'empty',
            title: '未检测到本地 Git 远端',
            subtitle: '请在包含 .git/config origin 远端的项目中使用，并配置 GITHUB_TOKEN 或 GITLAB_TOKEN。',
          },
        ];
      } else {
        summaryChildren = [
          {
            type: 'empty',
            title: '尚未拉取远端状态',
            subtitle: local.hasToken
              ? '已检测到本地远端与访问令牌，点击上方按钮同步开放 PR/MR 列表。'
              : '未检测到 GITHUB_TOKEN / GITLAB_TOKEN（公开仓库仍可尝试只读拉取）。',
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
                { type: 'text', text: 'GitHub / GitLab · PR 与流水线', size: 'xs', tone: 'muted' },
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
                  label: '远端仓库',
                  value: repoDisplay,
                  meta: tokenMeta,
                  tone: local.repoInfo ? 'accent' : 'warning',
                },
                {
                  type: 'stat',
                  label: '待审 PR / Issue',
                  value: lastProbe?.ok ? `${lastProbe.prCount ?? 0} / ${lastProbe.openIssues ?? 0}` : '待同步',
                  meta: lastProbe?.ok ? `Stars ${lastProbe.stars ?? 0}` : local.hasToken ? '凭据已配置' : '缺少环境变量令牌',
                  tone: lastProbe?.ok ? 'success' : 'neutral',
                },
              ],
            },
            {
              type: 'button',
              label: '同步远端状态',
              variant: 'primary',
              action: { type: 'dispatch', handler: 'probe' },
            },
            {
              type: 'card',
              title: '开放 PR / MR 摘要',
              subtitle: lastProbe?.repo ? `仓库：${lastProbe.repo}` : '点击条目可将审查指令填入输入框',
              gap: 6,
              children: summaryChildren,
            },
            {
              type: 'card',
              title: '高频协同指令',
              gap: 6,
              children: [
                {
                  type: 'button',
                  label: '排查最近 CI 流水线',
                  variant: 'default',
                  action: {
                    type: 'insert_text',
                    text: '请调用 git-forge 插件查看当前仓库最近的 CI 运行记录，若有失败流水线请定位原因并给出修复方案。',
                  },
                },
                {
                  type: 'button',
                  label: '汇总待审 PR / MR 重点',
                  variant: 'quiet',
                  action: {
                    type: 'insert_text',
                    text: '请调用 git-forge 插件列出当前所有开放的 PR/MR，按改动风险与紧急度汇总评审重点。',
                  },
                },
                {
                  type: 'button',
                  label: '梳理未解决 Issue',
                  variant: 'quiet',
                  action: {
                    type: 'insert_text',
                    text: '请调用 git-forge 插件列出当前仓库未关闭的 Issue，按标签与时间梳理优先处理建议。',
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
        const local = await inspectLocalGitForge(projectRootFrom(ctx));
        const probeArgs = {};
        if (payload?.repo) {
          probeArgs.repo = String(payload.repo);
          if (payload?.platform) probeArgs.platform = String(payload.platform);
        } else if (local.repoInfo) {
          const isOfficialHost =
            (local.repoInfo.platform === 'github' && local.repoInfo.host.toLowerCase() === 'github.com') ||
            (local.repoInfo.platform === 'gitlab' && local.repoInfo.host.toLowerCase() === 'gitlab.com') ||
            Boolean(resolveEnvApiBaseUrl(local.repoInfo.platform));
          if (isOfficialHost) {
            probeArgs.repo = local.repoInfo.repo;
            probeArgs.platform = local.repoInfo.platform;
          }
        }

        const info = await tools.repo_info(probeArgs, ctx);
        const prs = await tools
          .list_pull_requests({ ...probeArgs, state: 'open', limit: 6 }, ctx)
          .catch(() => ({ count: 0, pullRequests: [] }));

        nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            platform: info.platform,
            repo: info.repo,
            defaultBranch: info.defaultBranch || 'main',
            stars: info.stars ?? 0,
            openIssues: info.openIssues ?? 0,
            authenticated: Boolean(info.authenticated),
            prCount: prs.count ?? 0,
            pullRequests: Array.isArray(prs.pullRequests) ? prs.pullRequests.slice(0, 6) : [],
            checkedAt: new Date().toISOString(),
          },
        };
        toast = `已同步 ${info.repo}（开放 PR/MR ${prs.count ?? 0} 个）`;
      } catch (err) {
        const safeError = redactForgeText(err?.message || String(err));
        nextState = {
          ...prevState,
          lastProbe: {
            ok: false,
            error: safeError,
            checkedAt: new Date().toISOString(),
          },
        };
        toast = `远端同步失败：${safeError}`;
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
