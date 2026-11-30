import { execFile } from 'node:child_process';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const DEFAULT_EXPO_GRAPHQL_URL = 'https://api.expo.dev/graphql';
const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_LOCAL_CONFIG_BYTES = 512 * 1024;
const MAX_CLI_BUFFER_BYTES = 2 * 1024 * 1024;
const CLI_TIMEOUT_MS = 20_000;
const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

let pluginContext = null;

function projectRootFrom(ctx) {
  return ctx?.project?.rootPath || pluginContext?.project?.rootPath || '';
}

/** 对日志、CLI 输出和异常中的 Bearer 令牌、JWT 及敏感键值进行脱敏。 */
export function redactSecretText(text) {
  return String(text || '')
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
    .replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]+/gi, '$1***')
    .replace(/((?:EXPO_TOKEN|token|api[_-]?key|secret|password|private_key)\s*[=:]\s*["']?)[^\s'",;}\]]+/gi, '$1***');
}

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

/** 校验远程或回环 HTTP(S) 基础地址，阻断云元数据与保留网段 SSRF。 */
export function assertSafeHttpBaseUrl(rawUrl, label = 'EXPO_API_BASE_URL') {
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

/**
 * 经 lstat 与 realpath 严格校验工作区内配置文件，阻断符号链接与路径穿越。
 */
function resolveSafeWorkspaceFile(rootPath, ...relSegments) {
  if (!rootPath) return { path: null, rejectedSymlink: false };
  const base = path.resolve(rootPath);
  if (!existsSync(base)) return { path: null, rejectedSymlink: false };
  let realRoot;
  try {
    realRoot = realpathSync(base);
  } catch {
    return { path: null, rejectedSymlink: false };
  }
  const candidate = path.resolve(base, ...relSegments);
  const rel = path.relative(base, candidate);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return { path: null, rejectedSymlink: false };
  }
  let st;
  try {
    st = lstatSync(candidate);
  } catch {
    return { path: null, rejectedSymlink: false };
  }
  if (st.isSymbolicLink()) {
    return { path: null, rejectedSymlink: true };
  }
  if (!st.isFile() || st.size > MAX_LOCAL_CONFIG_BYTES) {
    return { path: null, rejectedSymlink: false };
  }
  let realTarget;
  try {
    realTarget = realpathSync(candidate);
  } catch {
    return { path: null, rejectedSymlink: false };
  }
  const relReal = path.relative(realRoot, realTarget);
  if (!relReal || relReal.startsWith('..') || path.isAbsolute(relReal)) {
    return { path: null, rejectedSymlink: true };
  }
  return { path: realTarget, rejectedSymlink: false };
}

/**
 * 离线读取并健康检查本地 eas.json、app.json 及 package.json（严格防符号链接并脱敏 env 值）。
 */
export async function readLocalExpoConfig(rootPath) {
  const warnings = [];
  if (!rootPath) {
    return {
      found: false,
      appJsonFound: false,
      easJsonFound: false,
      dynamicAppConfigFound: false,
      projectId: '',
      app: null,
      eas: null,
      expoSdkFromPackageJson: null,
      warnings: ['当前上下文未提供项目根目录'],
      healthy: false,
    };
  }

  const appRef = resolveSafeWorkspaceFile(rootPath, 'app.json');
  const easRef = resolveSafeWorkspaceFile(rootPath, 'eas.json');
  const pkgRef = resolveSafeWorkspaceFile(rootPath, 'package.json');
  const dynJsRef = resolveSafeWorkspaceFile(rootPath, 'app.config.js');
  const dynTsRef = resolveSafeWorkspaceFile(rootPath, 'app.config.ts');
  const dynamicAppConfigFound = Boolean(dynJsRef.path || dynTsRef.path);

  if (appRef.rejectedSymlink) {
    warnings.push('已拦截 app.json 符号链接或越界路径，拒绝读取');
  }
  if (easRef.rejectedSymlink) {
    warnings.push('已拦截 eas.json 符号链接或越界路径，拒绝读取');
  }
  if (pkgRef.rejectedSymlink) {
    warnings.push('已拦截 package.json 符号链接或越界路径，拒绝读取');
  }

  let app = null;
  let appJsonFound = false;
  if (appRef.path) {
    try {
      const parsed = JSON.parse(await readFile(appRef.path, 'utf8'));
      appJsonFound = true;
      const expo = parsed?.expo && typeof parsed.expo === 'object' ? parsed.expo : parsed;
      const projectId = String(expo?.extra?.eas?.projectId || '').trim();
      const updatesUrl = String(expo?.updates?.url || '').trim() || null;
      const runtimeVersion =
        typeof expo?.runtimeVersion === 'string'
          ? expo.runtimeVersion
          : expo?.runtimeVersion && typeof expo.runtimeVersion === 'object'
            ? JSON.stringify(expo.runtimeVersion)
            : null;
      app = {
        name: String(expo?.name || '').trim() || null,
        slug: String(expo?.slug || '').trim() || null,
        version: String(expo?.version || '').trim() || null,
        owner: String(expo?.owner || '').trim() || null,
        sdkVersion: String(expo?.sdkVersion || '').trim() || null,
        projectId: projectId || null,
        iosBundleIdentifier: String(expo?.ios?.bundleIdentifier || '').trim() || null,
        androidPackage: String(expo?.android?.package || '').trim() || null,
        updatesUrl,
        runtimeVersion,
        pluginsCount: Array.isArray(expo?.plugins) ? expo.plugins.length : 0,
      };
    } catch {
      warnings.push('app.json 不是合法的 JSON 格式');
    }
  }

  let eas = null;
  let easJsonFound = false;
  if (easRef.path) {
    try {
      const parsed = JSON.parse(await readFile(easRef.path, 'utf8'));
      easJsonFound = true;
      const buildProfiles = {};
      if (parsed?.build && typeof parsed.build === 'object') {
        for (const [profileName, cfg] of Object.entries(parsed.build)) {
          if (!cfg || typeof cfg !== 'object') continue;
          const envKeys =
            cfg.env && typeof cfg.env === 'object' ? Object.keys(cfg.env).sort() : [];
          buildProfiles[profileName] = {
            distribution: cfg.distribution || null,
            channel: cfg.channel || null,
            developmentClient: Boolean(cfg.developmentClient),
            autoIncrement: Boolean(cfg.autoIncrement),
            envKeys,
            envRedacted: true,
          };
        }
      }
      const submitProfiles =
        parsed?.submit && typeof parsed.submit === 'object' ? Object.keys(parsed.submit).sort() : [];
      eas = {
        cliVersion: String(parsed?.cli?.version || '').trim() || null,
        appVersionSource: String(parsed?.cli?.appVersionSource || '').trim() || null,
        buildProfiles,
        submitProfiles,
      };
    } catch {
      warnings.push('eas.json 不是合法的 JSON 格式');
    }
  }

  let expoSdkFromPackageJson = null;
  if (pkgRef.path) {
    try {
      const pkg = JSON.parse(await readFile(pkgRef.path, 'utf8'));
      expoSdkFromPackageJson =
        pkg?.dependencies?.expo || pkg?.devDependencies?.expo || null;
    } catch {
      // package.json 非必需，忽略解析失败
    }
  }

  const projectId = app?.projectId || '';
  if (easJsonFound && !projectId && !dynamicAppConfigFound) {
    warnings.push('检测到 eas.json，但 app.json 中缺少 extra.eas.projectId');
  }
  if (app?.updatesUrl && !app?.runtimeVersion) {
    warnings.push('app.json 配置了 updates.url，但未声明 runtimeVersion（EAS Update 必需）');
  }
  if (eas?.buildProfiles) {
    const channels = Object.values(eas.buildProfiles)
      .map((p) => p.channel)
      .filter(Boolean);
    if (channels.length > 0 && appJsonFound && !app?.updatesUrl) {
      warnings.push(
        `eas.json 构建 Profile 使用了 EAS Update 通道 (${channels.join(', ')})，但 app.json 缺少 updates.url`,
      );
    }
    if (eas.buildProfiles.production && appJsonFound) {
      if (!app?.iosBundleIdentifier) {
        warnings.push('存在 production 构建 Profile，但 app.json 缺少 ios.bundleIdentifier');
      }
      if (!app?.androidPackage) {
        warnings.push('存在 production 构建 Profile，但 app.json 缺少 android.package');
      }
    }
  }

  return {
    found: appJsonFound || easJsonFound || dynamicAppConfigFound,
    appJsonFound,
    easJsonFound,
    dynamicAppConfigFound,
    projectId,
    app,
    eas,
    expoSdkFromPackageJson,
    warnings,
    healthy: (appJsonFound || easJsonFound) && warnings.length === 0,
  };
}

function resolveExpoToken() {
  return String(process.env.EXPO_TOKEN || '').trim();
}

function resolveExpoGraphqlUrl() {
  return assertSafeHttpBaseUrl(
    process.env.EXPO_API_BASE_URL || DEFAULT_EXPO_GRAPHQL_URL,
    'EXPO_API_BASE_URL',
  );
}

async function expoGraphqlRequest(query, variables = {}) {
  const token = resolveExpoToken();
  if (!token) {
    throw new Error('缺少 Expo 访问令牌，请配置环境变量 EXPO_TOKEN 或改用本机 eas CLI');
  }

  const endpoint = resolveExpoGraphqlUrl();
  let res;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'Reeve-ExpoEAS-Plugin/1.0',
      },
      body: JSON.stringify({ query, variables }),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new Error(`Expo GraphQL 网络请求失败：${redactSecretText(err?.message || err)}`);
  }

  const text = await readBoundedText(res);
  let parsed = null;
  if (text && text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      if (res.ok) {
        throw new Error(`Expo API 返回了非 JSON 响应 (HTTP ${res.status})`);
      }
      parsed = null;
    }
  }

  if (!res.ok) {
    const errMsg =
      (Array.isArray(parsed?.errors) && parsed.errors[0]?.message) ||
      parsed?.message ||
      res.statusText ||
      '请求失败';
    throw new Error(`Expo API 错误 (${res.status})：${redactSecretText(errMsg)}`);
  }

  if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
    const messages = parsed.errors.map((e) => redactSecretText(e?.message || 'GraphQL 错误')).join('; ');
    throw new Error(`Expo GraphQL 返回错误：${messages}`);
  }

  return parsed?.data || {};
}

function resolveEasCliBinary() {
  const custom = String(process.env.EXPO_EAS_CLI_PATH || '').trim();
  if (custom) {
    if (/[\x00-\x1f\x7f]/.test(custom)) {
      throw new Error('EXPO_EAS_CLI_PATH 包含非法控制字符');
    }
    return custom;
  }
  return 'eas';
}

function runEasCliJson(cliArgs, cwd) {
  const bin = resolveEasCliBinary();
  const safeCwd = cwd && existsSync(cwd) ? cwd : undefined;
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      cliArgs,
      {
        cwd: safeCwd,
        timeout: CLI_TIMEOUT_MS,
        maxBuffer: MAX_CLI_BUFFER_BYTES,
        windowsHide: true,
        env: {
          ...process.env,
          CI: '1',
          EXPO_NO_TELEMETRY: '1',
        },
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = redactSecretText(stderr || stdout || err.message || err);
          reject(new Error(`eas CLI 执行失败：${detail}`));
          return;
        }
        const trimmed = String(stdout || '').trim();
        if (!trimmed) {
          resolve(null);
          return;
        }
        try {
          resolve(JSON.parse(trimmed));
        } catch {
          reject(new Error(`eas CLI 返回了非 JSON 输出：${redactSecretText(trimmed.slice(0, 200))}`));
        }
      },
    );
  });
}

function chooseSource(requestedSource) {
  const src = String(requestedSource || 'auto').trim().toLowerCase();
  if (src === 'api' || src === 'cli') return src;
  return resolveExpoToken() ? 'api' : 'cli';
}

async function resolveProjectId(args = {}, ctx = {}) {
  const direct = String(args.projectId || '').trim();
  if (direct) return direct;
  const envId = String(process.env.EXPO_PROJECT_ID || process.env.EAS_PROJECT_ID || '').trim();
  if (envId) return envId;
  const local = await readLocalExpoConfig(projectRootFrom(ctx));
  if (local.projectId) return local.projectId;
  throw new Error('未指定 projectId，且未在 EXPO_PROJECT_ID 或本地 app.json (extra.eas.projectId) 中检测到项目 ID');
}

function normalizeBuildItem(b) {
  return {
    id: b?.id || null,
    status: b?.status || null,
    platform: b?.platform ? String(b.platform).toUpperCase() : null,
    buildProfile: b?.buildProfile || null,
    distribution: b?.distribution || null,
    channel: b?.channel || null,
    appVersion: b?.appVersion || null,
    appBuildVersion: b?.appBuildVersion || null,
    sdkVersion: b?.sdkVersion || null,
    runtimeVersion: b?.runtimeVersion || null,
    gitCommitHash: b?.gitCommitHash || null,
    createdAt: b?.createdAt || null,
    completedAt: b?.completedAt || null,
    buildUrl: b?.buildUrl || b?.artifacts?.buildUrl || null,
    errorCode: b?.error?.errorCode || null,
    errorMessage: b?.error?.message ? redactSecretText(b.error.message) : null,
  };
}

function normalizeSubmissionItem(s) {
  return {
    id: s?.id || null,
    status: s?.status || null,
    platform: s?.platform ? String(s.platform).toUpperCase() : null,
    submittedBuildId: s?.submittedBuild?.id || s?.submittedBuildId || null,
    submittedBuildVersion: s?.submittedBuild?.appVersion || null,
    createdAt: s?.createdAt || null,
    completedAt: s?.completedAt || null,
    errorCode: s?.error?.errorCode || null,
    errorMessage: s?.error?.message ? redactSecretText(s.error.message) : null,
  };
}

const LIST_BUILDS_QUERY = `
  query ListBuilds($appId: String!, $limit: Int!, $filter: BuildFilter) {
    app {
      byId(appId: $appId) {
        id
        fullName
        builds(offset: 0, limit: $limit, filter: $filter) {
          id
          status
          platform
          buildProfile
          distribution
          channel
          appVersion
          appBuildVersion
          sdkVersion
          runtimeVersion
          gitCommitHash
          createdAt
          completedAt
          error {
            errorCode
            message
          }
        }
      }
    }
  }
`;

const GET_BUILD_QUERY = `
  query GetBuild($buildId: ID!) {
    builds {
      byId(buildId: $buildId) {
        id
        status
        platform
        buildProfile
        distribution
        channel
        appVersion
        appBuildVersion
        sdkVersion
        runtimeVersion
        gitCommitHash
        createdAt
        completedAt
        logFiles
        artifacts {
          buildUrl
        }
        error {
          errorCode
          message
        }
      }
    }
  }
`;

const LIST_UPDATES_QUERY = `
  query ListUpdateChannelsAndBranches($appId: String!, $limit: Int!) {
    app {
      byId(appId: $appId) {
        id
        fullName
        updateChannels(offset: 0, limit: $limit) {
          id
          name
          createdAt
          updatedAt
          branchMapping
          updateBranches(offset: 0, limit: 5) {
            id
            name
          }
        }
        updateBranches(offset: 0, limit: $limit) {
          id
          name
          updateGroups(offset: 0, limit: 3) {
            id
            group
            runtimeVersion
            platform
            message
            createdAt
          }
        }
      }
    }
  }
`;

const LIST_SUBMISSIONS_QUERY = `
  query ListSubmissions($appId: String!, $limit: Int!, $filter: SubmissionFilter) {
    app {
      byId(appId: $appId) {
        id
        fullName
        submissions(offset: 0, limit: $limit, filter: $filter) {
          id
          status
          platform
          createdAt
          completedAt
          submittedBuild {
            id
            appVersion
          }
          error {
            errorCode
            message
          }
        }
      }
    }
  }
`;

export async function activate(context) {
  pluginContext = context || null;
}

export async function deactivate() {
  pluginContext = null;
}

export const tools = {
  async inspect_local_config(_args = {}, ctx = {}) {
    const local = await readLocalExpoConfig(projectRootFrom(ctx));
    return {
      ...local,
      tokenConfigured: Boolean(resolveExpoToken()),
      cliBinary: resolveEasCliBinary(),
    };
  },

  async list_builds(args = {}, ctx = {}) {
    const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 50);
    const platform = String(args.platform || 'all').toLowerCase();
    const source = chooseSource(args.source);

    if (source === 'cli') {
      const cliArgs = ['build:list', '--json', '--non-interactive', '--limit', String(limit)];
      if (platform !== 'all') cliArgs.push('--platform', platform);
      if (args.status) cliArgs.push('--status', String(args.status).toLowerCase());
      if (args.buildProfile) {
        if (!PROFILE_NAME_RE.test(String(args.buildProfile))) {
          throw new Error('buildProfile 包含非法字符');
        }
        cliArgs.push('--build-profile', String(args.buildProfile));
      }
      const raw = await runEasCliJson(cliArgs, projectRootFrom(ctx));
      const list = Array.isArray(raw) ? raw : Array.isArray(raw?.builds) ? raw.builds : [];
      return {
        source: 'cli',
        count: list.length,
        builds: list.slice(0, limit).map(normalizeBuildItem),
      };
    }

    const projectId = await resolveProjectId(args, ctx);
    const filter = {};
    if (platform !== 'all') filter.platform = platform.toUpperCase();
    if (args.status) filter.status = args.status;
    if (args.buildProfile) filter.buildProfile = args.buildProfile;

    const data = await expoGraphqlRequest(LIST_BUILDS_QUERY, {
      appId: projectId,
      limit,
      filter: Object.keys(filter).length > 0 ? filter : undefined,
    });
    const appNode = data?.app?.byId;
    const rawBuilds = Array.isArray(appNode?.builds) ? appNode.builds : [];
    return {
      source: 'api',
      projectId,
      appFullName: appNode?.fullName || null,
      count: rawBuilds.length,
      builds: rawBuilds.map(normalizeBuildItem),
    };
  },

  async get_build(args = {}, ctx = {}) {
    const buildId = String(args.buildId || '').trim();
    if (!buildId || /[\x00-\x1f\x7f\s]/.test(buildId) || buildId.startsWith('-')) {
      throw new Error('buildId 不能为空或包含非法字符');
    }
    const source = chooseSource(args.source);

    if (source === 'cli') {
      const raw = await runEasCliJson(
        ['build:view', buildId, '--json', '--non-interactive'],
        projectRootFrom(ctx),
      );
      return {
        source: 'cli',
        ...normalizeBuildItem(raw),
        logFilesCount: Array.isArray(raw?.logFiles) ? raw.logFiles.length : 0,
      };
    }

    const data = await expoGraphqlRequest(GET_BUILD_QUERY, { buildId });
    const b = data?.builds?.byId;
    if (!b) {
      throw new Error(`未找到 Build ${buildId}`);
    }
    return {
      source: 'api',
      ...normalizeBuildItem(b),
      logFilesCount: Array.isArray(b.logFiles) ? b.logFiles.length : 0,
      logFiles: Array.isArray(b.logFiles) ? b.logFiles.slice(0, 5) : [],
    };
  },

  async list_update_channels(args = {}, ctx = {}) {
    const limit = Math.min(Math.max(Number(args.limit) || 15, 1), 50);
    const source = chooseSource(args.source);

    if (source === 'cli') {
      const [channelsRaw, branchesRaw] = await Promise.all([
        runEasCliJson(
          ['channel:list', '--json', '--non-interactive', '--limit', String(limit)],
          projectRootFrom(ctx),
        ),
        runEasCliJson(
          ['branch:list', '--json', '--non-interactive', '--limit', String(limit)],
          projectRootFrom(ctx),
        ).catch(() => []),
      ]);
      const rawChannels = Array.isArray(channelsRaw)
        ? channelsRaw
        : Array.isArray(channelsRaw?.currentPage)
          ? channelsRaw.currentPage
          : [];
      const rawBranches = Array.isArray(branchesRaw)
        ? branchesRaw
        : Array.isArray(branchesRaw?.currentPage)
          ? branchesRaw.currentPage
          : [];
      return {
        source: 'cli',
        channelsCount: rawChannels.length,
        channels: rawChannels.map((c) => ({
          id: c.id || null,
          name: c.name || null,
          branchMapping: c.branchMapping || null,
          branches: Array.isArray(c.updateBranches) ? c.updateBranches.map((b) => b.name) : [],
        })),
        branchesCount: rawBranches.length,
        branches: rawBranches.map((br) => ({
          id: br.id || null,
          name: br.name || null,
          latestUpdates: Array.isArray(br.updates)
            ? br.updates.slice(0, 3).map((u) => ({
                group: u.group || null,
                runtimeVersion: u.runtimeVersion || null,
                platform: u.platform || null,
                message: u.message ? redactSecretText(u.message) : null,
                createdAt: u.createdAt || null,
              }))
            : [],
        })),
      };
    }

    const projectId = await resolveProjectId(args, ctx);
    const data = await expoGraphqlRequest(LIST_UPDATES_QUERY, { appId: projectId, limit });
    const appNode = data?.app?.byId;
    const channels = Array.isArray(appNode?.updateChannels) ? appNode.updateChannels : [];
    const branches = Array.isArray(appNode?.updateBranches) ? appNode.updateBranches : [];

    return {
      source: 'api',
      projectId,
      appFullName: appNode?.fullName || null,
      channelsCount: channels.length,
      channels: channels.map((c) => ({
        id: c.id || null,
        name: c.name || null,
        createdAt: c.createdAt || null,
        updatedAt: c.updatedAt || null,
        branchMapping: c.branchMapping || null,
        branches: Array.isArray(c.updateBranches) ? c.updateBranches.map((b) => b.name) : [],
      })),
      branchesCount: branches.length,
      branches: branches.map((br) => {
        const groups = Array.isArray(br.updateGroups) ? br.updateGroups : [];
        const flattened = groups.flatMap((g) => (Array.isArray(g) ? g : [g]));
        return {
          id: br.id || null,
          name: br.name || null,
          latestUpdates: flattened.slice(0, 4).map((u) => ({
            group: u?.group || u?.id || null,
            runtimeVersion: u?.runtimeVersion || null,
            platform: u?.platform || null,
            message: u?.message ? redactSecretText(u.message) : null,
            createdAt: u?.createdAt || null,
          })),
        };
      }),
    };
  },

  async list_submissions(args = {}, ctx = {}) {
    const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 50);
    const platform = String(args.platform || 'all').toLowerCase();
    const source = chooseSource(args.source);

    if (source === 'cli') {
      const cliArgs = ['submit:list', '--json', '--non-interactive', '--limit', String(limit)];
      if (platform !== 'all') cliArgs.push('--platform', platform);
      const raw = await runEasCliJson(cliArgs, projectRootFrom(ctx));
      const list = Array.isArray(raw) ? raw : Array.isArray(raw?.submissions) ? raw.submissions : [];
      return {
        source: 'cli',
        count: list.length,
        submissions: list.slice(0, limit).map(normalizeSubmissionItem),
      };
    }

    const projectId = await resolveProjectId(args, ctx);
    const filter = {};
    if (platform !== 'all') filter.platform = platform.toUpperCase();

    const data = await expoGraphqlRequest(LIST_SUBMISSIONS_QUERY, {
      appId: projectId,
      limit,
      filter: Object.keys(filter).length > 0 ? filter : undefined,
    });
    const appNode = data?.app?.byId;
    const rawSubs = Array.isArray(appNode?.submissions) ? appNode.submissions : [];
    return {
      source: 'api',
      projectId,
      appFullName: appNode?.fullName || null,
      count: rawSubs.length,
      submissions: rawSubs.map(normalizeSubmissionItem),
    };
  },

  async trigger_build(args = {}, ctx = {}) {
    const platform = String(args.platform || '').toLowerCase();
    if (!['ios', 'android', 'all'].includes(platform)) {
      throw new Error('platform 必须为 ios、android 或 all');
    }
    const profile = String(args.profile || 'preview').trim();
    if (!PROFILE_NAME_RE.test(profile)) {
      throw new Error('profile 名称格式非法');
    }
    const cliArgs = [
      'build',
      '--platform',
      platform,
      '--profile',
      profile,
      '--non-interactive',
      '--no-wait',
      '--json',
    ];
    if (args.message && String(args.message).trim()) {
      const cleanMsg = String(args.message).trim().slice(0, 200);
      if (/[\x00-\x1f\x7f]/.test(cleanMsg)) {
        throw new Error('message 禁止包含控制字符');
      }
      cliArgs.push('--message', cleanMsg);
    }

    const raw = await runEasCliJson(cliArgs, projectRootFrom(ctx));
    const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
    return {
      ok: true,
      platform,
      profile,
      count: list.length,
      builds: list.map(normalizeBuildItem),
    };
  },
};

function buildStatusTone(status) {
  const s = String(status || '').toUpperCase();
  if (s === 'FINISHED') return 'success';
  if (s === 'ERRORED' || s === 'CANCELED') return 'danger';
  if (s === 'IN_PROGRESS' || s === 'IN_QUEUE' || s === 'NEW') return 'warning';
  return 'neutral';
}

export const slots = {
  panel: {
    async render(ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? ctx.state : {};
      const local = await readLocalExpoConfig(projectRootFrom(ctx));
      const hasToken = Boolean(resolveExpoToken());
      const lastProbe = state.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

      let badgeText = '待检测';
      let badgeTone = 'neutral';
      if (lastProbe?.ok) {
        badgeText = lastProbe.erroredCount > 0 ? `${lastProbe.erroredCount} 构建失败` : '运行正常';
        badgeTone = lastProbe.erroredCount > 0 ? 'danger' : 'success';
      } else if (lastProbe?.error) {
        badgeText = '同步异常';
        badgeTone = 'danger';
      } else if (local.found && local.warnings.length > 0) {
        badgeText = `${local.warnings.length} 告警`;
        badgeTone = 'warning';
      } else if (local.found && hasToken) {
        badgeText = '已就绪';
        badgeTone = 'accent';
      } else if (local.found) {
        badgeText = '本地已识别';
        badgeTone = 'neutral';
      } else if (!hasToken) {
        badgeText = '待配置';
        badgeTone = 'warning';
      }

      const appLabel = local.app?.name || local.app?.slug || local.projectId || '未识别 Expo 项目';
      const profiles = local.eas?.buildProfiles ? Object.keys(local.eas.buildProfiles) : [];
      const appMeta = local.found
        ? `Profiles: ${profiles.length > 0 ? profiles.join(', ') : '无'}`
        : '未检测到 eas.json / app.json';

      const builds = Array.isArray(lastProbe?.builds) ? lastProbe.builds.slice(0, 6) : [];
      let listChildren;
      if (lastProbe?.error) {
        listChildren = [
          {
            type: 'text',
            text: `EAS 构建同步失败：${redactSecretText(lastProbe.error)}`,
            size: 'sm',
            tone: 'danger',
          },
          {
            type: 'text',
            text: '请确认 EXPO_TOKEN 或本机 eas CLI 登录态及 app.json 中 extra.eas.projectId 配置。',
            size: 'xs',
            tone: 'muted',
          },
        ];
      } else if (lastProbe?.ok) {
        listChildren =
          builds.length > 0
            ? builds.map((b) => ({
                type: 'list_item',
                title: `${b.platform || 'APP'} · ${b.buildProfile || 'default'} (${b.appVersion || '-'})`,
                subtitle: `Channel: ${b.channel || '未绑定'}${b.gitCommitHash ? ` · ${String(b.gitCommitHash).slice(0, 7)}` : ''}`,
                meta: String(b.status || 'UNKNOWN'),
                tone: buildStatusTone(b.status),
                action: {
                  type: 'insert_text',
                  text: `请调用 expo-eas 插件查看构建 ${b.id} 的详情、失败原因与关联日志。`,
                },
              }))
            : [
                {
                  type: 'empty',
                  title: '暂无最近 EAS 构建记录',
                  subtitle: `数据来源：${lastProbe.source || 'api'}`,
                },
              ];
      } else if (local.warnings.length > 0) {
        listChildren = local.warnings.slice(0, 4).map((w) => ({
          type: 'list_item',
          title: w,
          subtitle: 'eas.json / app.json 本地健康检查告警',
          meta: 'WARN',
          tone: 'warning',
        }));
      } else {
        listChildren = [
          {
            type: 'empty',
            title: hasToken ? '配置已就绪，点击上方按钮同步构建' : '已支持 EXPO_TOKEN 或本机 eas CLI',
            subtitle: hasToken
              ? '已识别 EXPO_TOKEN，可拉取 Builds、Update 渠道与 Submit 记录。'
              : '未设 EXPO_TOKEN 时将尝试调用本机 eas CLI（--json）。',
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
                { type: 'text', text: 'Expo / EAS · 配置健康 / Builds / Update / Submit', size: 'xs', tone: 'muted' },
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
                  label: 'Expo 工程',
                  value: appLabel,
                  meta: appMeta,
                  tone: local.found ? (local.warnings.length > 0 ? 'warning' : 'accent') : 'neutral',
                },
                {
                  type: 'stat',
                  label: '最近构建',
                  value: lastProbe?.ok ? `${lastProbe.count ?? 0} 条` : hasToken ? 'API 就绪' : 'CLI 模式',
                  meta: lastProbe?.ok
                    ? `失败 ${lastProbe.erroredCount ?? 0} 条`
                    : `本地告警 ${local.warnings.length} 条`,
                  tone: lastProbe?.erroredCount > 0 ? 'danger' : lastProbe?.ok ? 'success' : 'neutral',
                },
              ],
            },
            {
              type: 'button',
              label: '同步 EAS 构建与配置状态',
              variant: 'primary',
              action: { type: 'dispatch', handler: 'probe' },
            },
            {
              type: 'card',
              title: '最近 EAS Builds 与本地告警',
              subtitle: '点击构建记录可填入详情排障提示词',
              gap: 6,
              children: listChildren,
            },
            {
              type: 'card',
              title: '快捷移动构建巡检',
              gap: 6,
              children: [
                {
                  type: 'button',
                  label: '检查 EAS Update 渠道与分支映射',
                  variant: 'default',
                  action: {
                    type: 'insert_text',
                    text: '请调用 expo-eas 插件的 list_update_channels 核对 EAS Update 渠道、分支与最新 runtimeVersion 发布状态。',
                  },
                },
                {
                  type: 'button',
                  label: '查看 EAS Submit 提审记录',
                  variant: 'quiet',
                  action: {
                    type: 'insert_text',
                    text: '请调用 expo-eas 插件的 list_submissions 检查最近 iOS 与 Android 应用商店提审记录及错误详情。',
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
        const buildsRes = await tools.list_builds({ limit: 6, projectId: payload?.projectId }, ctx);
        const builds = Array.isArray(buildsRes?.builds) ? buildsRes.builds : [];
        const erroredCount = builds.filter((b) => String(b.status || '').toUpperCase() === 'ERRORED').length;

        nextState = {
          ...prevState,
          lastProbe: {
            ok: true,
            source: buildsRes.source,
            count: buildsRes.count,
            erroredCount,
            builds,
            checkedAt: new Date().toISOString(),
          },
        };
        toast =
          erroredCount > 0
            ? `已同步 ${builds.length} 条 EAS 构建，发现 ${erroredCount} 条失败构建`
            : `已同步 ${builds.length} 条最新 EAS 构建（${buildsRes.source}）`;
      } catch (err) {
        const safeError = redactSecretText(err?.message || String(err));
        nextState = {
          ...prevState,
          lastProbe: {
            ok: false,
            error: safeError,
            checkedAt: new Date().toISOString(),
          },
        };
        toast = `Expo/EAS 同步失败：${safeError}`;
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
