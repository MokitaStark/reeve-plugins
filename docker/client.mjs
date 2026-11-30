import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_LOG_BYTES = 65_536;
const SENSITIVE_ENV_KEY_RE =
  /(pass(word|phrase)?|secret|token|api[_-]?key|apikey|private[_-]?key|access[_-]?key|credential|auth|cookie|dsn|connection[_-]?string)/i;
const URL_CREDENTIAL_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^:\s/]+:)([^@\s/]+)(@)/g;
const BEARER_RE = /\b(Bearer\s+)([A-Za-z0-9._~+/=-]{8,})/gi;
const CONTAINER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

const COMPOSE_FILE_CANDIDATES = [
  'compose.yaml',
  'compose.yml',
  'docker-compose.yaml',
  'docker-compose.yml',
];

/** 对文本中的凭据片段脱敏，避免错误日志或环境变量回传明文秘钥。 */
export function redactText(text) {
  if (!text) return '';
  return String(text)
    .replace(URL_CREDENTIAL_RE, '$1***$3')
    .replace(BEARER_RE, '$1***');
}

/** 对容器环境变量列表脱敏，保留键名并遮蔽敏感键值。 */
export function redactEnvList(envList) {
  if (!Array.isArray(envList)) return [];
  return envList.map((entry) => {
    const raw = String(entry ?? '');
    const eqIndex = raw.indexOf('=');
    if (eqIndex <= 0) return redactText(raw);
    const key = raw.slice(0, eqIndex);
    const val = raw.slice(eqIndex + 1);
    if (SENSITIVE_ENV_KEY_RE.test(key)) {
      return `${key}=***`;
    }
    return `${key}=${redactText(val)}`;
  });
}

/** 校验容器 ID 或名称格式，防止路径注入。 */
export function validateContainerRef(container) {
  const value = typeof container === 'string' ? container.trim() : '';
  if (!value || !CONTAINER_NAME_RE.test(value)) {
    throw new Error('容器 ID 或名称格式无效');
  }
  return value;
}

function pathExistsOrSymlink(targetPath) {
  try {
    lstatSync(targetPath);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
}

function assertNotOutsideOrDanglingSymlinkSync(targetPath, realRoot, errorMsg) {
  let st = null;
  try {
    st = lstatSync(targetPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    let realTarget;
    try {
      realTarget = realpathSync(targetPath);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        throw new Error(errorMsg);
      }
      throw err;
    }
    const relTarget = path.relative(realRoot, realTarget);
    if (relTarget.startsWith('..') || path.isAbsolute(relTarget)) {
      throw new Error(errorMsg);
    }
  }
}

/** 校验并解析项目工作区内的相对文件路径，禁止路径穿越与符号链接逃逸。 */
export function resolveWorkspaceFile(projectRoot, relativePath) {
  if (!projectRoot) {
    throw new Error('当前插件上下文缺少项目根目录');
  }
  const rootAbs = path.resolve(projectRoot);
  const rel = typeof relativePath === 'string' ? relativePath.trim() : '';
  if (!rel) {
    throw new Error('请提供有效的相对文件路径');
  }
  if (rel.includes('\0')) {
    throw new Error('文件路径禁止包含空字节');
  }
  if (path.isAbsolute(rel)) {
    throw new Error('文件路径必须位于项目工作区内，请使用相对路径');
  }
  const target = path.resolve(rootAbs, rel);
  if (target !== rootAbs && !target.startsWith(rootAbs + path.sep)) {
    throw new Error('文件路径超出项目工作区范围');
  }
  const realRoot = existsSync(rootAbs) ? realpathSync(rootAbs) : rootAbs;
  let probe = target;
  while (probe && probe !== path.dirname(probe) && !pathExistsOrSymlink(probe)) {
    probe = path.dirname(probe);
  }
  if (pathExistsOrSymlink(probe)) {
    assertNotOutsideOrDanglingSymlinkSync(
      probe,
      realRoot,
      '不允许通过符号链接访问项目工作区之外的路径',
    );
    const realProbe = realpathSync(probe);
    if (realProbe !== realRoot && !realProbe.startsWith(realRoot + path.sep)) {
      throw new Error('不允许通过符号链接访问项目工作区之外的路径');
    }
  }
  assertNotOutsideOrDanglingSymlinkSync(
    target,
    realRoot,
    '不允许通过符号链接访问项目工作区之外的路径',
  );
  return target;
}

/** 解析 Docker 连接端点字符串为结构化传输配置。 */
export function parseEndpoint(rawEndpoint, options = {}) {
  const raw = typeof rawEndpoint === 'string' ? rawEndpoint.trim() : '';
  if (!raw) {
    throw new Error('Docker 连接端点不能为空');
  }

  if (raw.startsWith('ssh://')) {
    throw new Error(
      '暂不支持直接通过 ssh:// 建立连接，请先在本机建立 SSH 端口转发后使用 tcp://127.0.0.1:<端口>'
    );
  }

  if (raw.startsWith('npipe://')) {
    const pipePath = raw.slice('npipe://'.length);
    if (!pipePath) throw new Error('无效的 Named Pipe 端点');
    return {
      transport: 'npipe',
      socketPath: pipePath,
      endpoint: raw,
      tls: false,
      skipTlsVerify: Boolean(options.skipTlsVerify),
      certPath: options.certPath || '',
    };
  }

  if (raw.startsWith('//./pipe/')) {
    return {
      transport: 'npipe',
      socketPath: raw,
      endpoint: `npipe://${raw}`,
      tls: false,
      skipTlsVerify: Boolean(options.skipTlsVerify),
      certPath: options.certPath || '',
    };
  }

  if (raw.startsWith('unix://')) {
    const socketPath = raw.slice('unix://'.length);
    if (!socketPath) throw new Error('无效的 Unix Socket 端点');
    return {
      transport: 'unix',
      socketPath,
      endpoint: `unix://${socketPath}`,
      tls: false,
      skipTlsVerify: Boolean(options.skipTlsVerify),
      certPath: options.certPath || '',
    };
  }

  if (raw.startsWith('/')) {
    return {
      transport: 'unix',
      socketPath: raw,
      endpoint: `unix://${raw}`,
      tls: false,
      skipTlsVerify: Boolean(options.skipTlsVerify),
      certPath: options.certPath || '',
    };
  }

  let normalizedUrl = raw;
  const isTcp = raw.startsWith('tcp://');
  const hasTls =
    raw.startsWith('https://') ||
    Boolean(options.tlsVerify) ||
    Boolean(options.certPath);

  if (isTcp) {
    normalizedUrl = `${hasTls ? 'https://' : 'http://'}${raw.slice('tcp://'.length)}`;
  }

  let parsed;
  try {
    parsed = new URL(normalizedUrl);
  } catch {
    throw new Error(`无法解析 Docker 连接端点：${raw}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`不支持的 Docker 端点协议：${parsed.protocol}`);
  }
  if (!parsed.hostname) {
    throw new Error(`Docker 端点缺少主机地址：${raw}`);
  }

  const useHttps = parsed.protocol === 'https:';
  const port = Number(parsed.port || (useHttps ? 2376 : 2375));
  return {
    transport: useHttps ? 'https' : 'http',
    host: parsed.hostname,
    port,
    basePath: parsed.pathname && parsed.pathname !== '/' ? parsed.pathname.replace(/\/+$/, '') : '',
    endpoint: isTcp ? raw : `${parsed.protocol}//${parsed.hostname}:${port}`,
    tls: useHttps,
    tlsVerify: options.tlsVerify !== undefined ? Boolean(options.tlsVerify) : useHttps,
    skipTlsVerify: Boolean(options.skipTlsVerify),
    certPath: options.certPath || '',
  };
}

/** 读取本机 ~/.docker 配置与 contexts 元数据（仅读取非凭据字段）。 */
export async function discoverDockerContexts(homeDir = os.homedir()) {
  const dockerDir = path.join(homeDir, '.docker');
  let currentContext = 'default';
  try {
    const configRaw = await readFile(path.join(dockerDir, 'config.json'), 'utf8');
    const config = JSON.parse(configRaw);
    if (typeof config?.currentContext === 'string' && config.currentContext.trim()) {
      currentContext = config.currentContext.trim();
    }
  } catch {
    // 无 ~/.docker/config.json 时保持 default
  }

  const contexts = [];
  const metaRoot = path.join(dockerDir, 'contexts', 'meta');
  try {
    const entries = await readdir(metaRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const metaPath = path.join(metaRoot, entry.name, 'meta.json');
      try {
        const meta = JSON.parse(await readFile(metaPath, 'utf8'));
        const name = typeof meta?.Name === 'string' ? meta.Name.trim() : '';
        const host = typeof meta?.Endpoints?.docker?.Host === 'string' ? meta.Endpoints.docker.Host.trim() : '';
        if (!name || !host) continue;
        contexts.push({
          name,
          description: typeof meta?.Metadata?.Description === 'string' ? meta.Metadata.Description : '',
          host,
          skipTlsVerify: Boolean(meta?.Endpoints?.docker?.SkipTLSVerify),
          current: name === currentContext,
        });
      } catch {
        // 忽略损坏的单个 context 文件
      }
    }
  } catch {
    // contexts 目录不存在时忽略
  }

  contexts.sort((a, b) => a.name.localeCompare(b.name));
  return { currentContext, contexts };
}

async function lookupContextByName(name, homeDir = os.homedir()) {
  const target = name.trim();
  if (!target) return null;
  if (target === 'default') {
    const candidate = defaultSocketCandidates(homeDir).find((p) => existsSync(p));
    if (candidate) {
      return {
        name: 'default',
        description: '本地默认 Docker 端点',
        host: candidate.startsWith('//./') ? `npipe://${candidate}` : `unix://${candidate}`,
        skipTlsVerify: false,
      };
    }
  }
  const digest = createHash('sha256').update(target).digest('hex');
  const directMetaPath = path.join(homeDir, '.docker', 'contexts', 'meta', digest, 'meta.json');
  try {
    const meta = JSON.parse(await readFile(directMetaPath, 'utf8'));
    const host = meta?.Endpoints?.docker?.Host;
    if (typeof host === 'string' && host.trim()) {
      return {
        name: meta.Name || target,
        description: meta?.Metadata?.Description || '',
        host: host.trim(),
        skipTlsVerify: Boolean(meta?.Endpoints?.docker?.SkipTLSVerify),
      };
    }
  } catch {
    // 回退全量扫描
  }
  const { contexts } = await discoverDockerContexts(homeDir);
  return contexts.find((ctx) => ctx.name === target) || null;
}

function defaultSocketCandidates(homeDir = os.homedir()) {
  if (process.platform === 'win32') {
    return ['//./pipe/docker_engine'];
  }
  const list = [
    '/var/run/docker.sock',
    path.join(homeDir, '.docker', 'run', 'docker.sock'),
    path.join(homeDir, '.colima', 'default', 'docker.sock'),
    path.join(homeDir, '.orbstack', 'run', 'docker.sock'),
    path.join(homeDir, '.rd', 'docker.sock'),
  ];
  if (typeof process.getuid === 'function') {
    list.push(`/run/user/${process.getuid()}/docker.sock`);
  }
  return list;
}

/** 读取项目级持久化连接配置（.reeve/docker.json，校验工作区与符号链接边界）。 */
export async function loadProjectDockerConfig(projectRoot) {
  if (!projectRoot) return null;
  try {
    const configPath = resolveWorkspaceFile(projectRoot, '.reeve/docker.json');
    const raw = await readFile(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return parsed;
    }
  } catch {
    // 配置文件不存在、越界或无效时返回 null
  }
  return null;
}

/** 保存项目级 Docker 连接配置到 .reeve/docker.json（拦截悬空与越界符号链接）。 */
export async function saveProjectDockerConfig(projectRoot, config) {
  if (!projectRoot) {
    throw new Error('缺少项目根目录，无法保存项目 Docker 配置');
  }
  const dir = resolveWorkspaceFile(projectRoot, '.reeve');
  const filePath = resolveWorkspaceFile(projectRoot, '.reeve/docker.json');
  const rootAbs = path.resolve(projectRoot);
  const realRoot = existsSync(rootAbs) ? await realpath(rootAbs) : rootAbs;
  await mkdir(dir, { recursive: true });
  const realDir = await realpath(dir);
  const relDir = path.relative(realRoot, realDir);
  if (relDir.startsWith('..') || path.isAbsolute(relDir)) {
    throw new Error('目标目录符号链接越界，拒绝保存项目 Docker 配置');
  }
  const safePath = path.join(realDir, 'docker.json');
  let st = null;
  try {
    st = lstatSync(safePath);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  if (st?.isSymbolicLink()) {
    let realTarget;
    try {
      realTarget = await realpath(safePath);
    } catch {
      throw new Error('目标文件为悬空符号链接，拒绝保存项目 Docker 配置');
    }
    const relTarget = path.relative(realRoot, realTarget);
    if (relTarget.startsWith('..') || path.isAbsolute(relTarget)) {
      throw new Error('目标文件符号链接越界，拒绝保存项目 Docker 配置');
    }
  }
  const sanitized = {
    endpoint: config.endpoint || undefined,
    context: config.context || undefined,
    certPath: config.certPath || undefined,
    tlsVerify: config.tlsVerify,
    updatedAt: new Date().toISOString(),
  };
  await writeFile(safePath, JSON.stringify(sanitized, null, 2) + '\n', 'utf8');
  return filePath;
}

/** 按优先级解析最终使用的 Docker 连接配置。 */
export async function resolveDockerTarget(options = {}) {
  const {
    override = null,
    activeConfig = null,
    projectRoot = '',
    env = process.env,
    homeDir = os.homedir(),
  } = options;

  const certFallback = env.DOCKER_CERT_PATH || '';
  const tlsFallback = env.DOCKER_TLS_VERIFY === '1' || env.DOCKER_TLS_VERIFY === 'true';

  if (override?.endpoint) {
    const parsed = parseEndpoint(override.endpoint, {
      certPath: override.certPath || certFallback,
      tlsVerify: override.tlsVerify !== undefined ? override.tlsVerify : tlsFallback,
      skipTlsVerify: override.tlsVerify === false,
    });
    return { ...parsed, source: 'argument' };
  }

  if (override?.context) {
    const ctx = await lookupContextByName(override.context, homeDir);
    if (!ctx) {
      throw new Error(`未找到 Docker Context「${override.context}」`);
    }
    const parsed = parseEndpoint(ctx.host, {
      certPath: override.certPath || certFallback,
      tlsVerify: override.tlsVerify !== undefined ? override.tlsVerify : !ctx.skipTlsVerify && tlsFallback,
      skipTlsVerify: override.tlsVerify === false || ctx.skipTlsVerify,
    });
    return { ...parsed, context: ctx.name, source: 'argument-context' };
  }

  if (activeConfig?.endpoint) {
    const parsed = parseEndpoint(activeConfig.endpoint, {
      certPath: activeConfig.certPath || certFallback,
      tlsVerify: activeConfig.tlsVerify !== undefined ? activeConfig.tlsVerify : tlsFallback,
      skipTlsVerify: activeConfig.tlsVerify === false,
    });
    return { ...parsed, context: activeConfig.context || '', source: 'session' };
  }

  const projectCfg = await loadProjectDockerConfig(projectRoot);
  if (projectCfg?.endpoint) {
    const parsed = parseEndpoint(projectCfg.endpoint, {
      certPath: projectCfg.certPath || certFallback,
      tlsVerify: projectCfg.tlsVerify !== undefined ? projectCfg.tlsVerify : tlsFallback,
      skipTlsVerify: projectCfg.tlsVerify === false,
    });
    return { ...parsed, context: projectCfg.context || '', source: 'project-config' };
  }
  if (projectCfg?.context) {
    const ctx = await lookupContextByName(projectCfg.context, homeDir);
    if (ctx) {
      const parsed = parseEndpoint(ctx.host, {
        certPath: projectCfg.certPath || certFallback,
        tlsVerify: projectCfg.tlsVerify !== undefined ? projectCfg.tlsVerify : !ctx.skipTlsVerify && tlsFallback,
        skipTlsVerify: projectCfg.tlsVerify === false || ctx.skipTlsVerify,
      });
      return { ...parsed, context: ctx.name, source: 'project-config' };
    }
  }

  if (env.DOCKER_HOST && env.DOCKER_HOST.trim()) {
    const parsed = parseEndpoint(env.DOCKER_HOST, {
      certPath: certFallback,
      tlsVerify: tlsFallback,
    });
    return { ...parsed, source: 'env:DOCKER_HOST' };
  }

  const { currentContext, contexts } = await discoverDockerContexts(homeDir);
  if (currentContext && currentContext !== 'default') {
    const matched = contexts.find((item) => item.name === currentContext);
    if (matched) {
      const parsed = parseEndpoint(matched.host, {
        certPath: certFallback,
        tlsVerify: tlsFallback && !matched.skipTlsVerify,
        skipTlsVerify: matched.skipTlsVerify,
      });
      return { ...parsed, context: matched.name, source: `docker-context:${matched.name}` };
    }
  }

  for (const sock of defaultSocketCandidates(homeDir)) {
    if (existsSync(sock)) {
      const parsed = parseEndpoint(sock);
      return { ...parsed, context: currentContext, source: 'auto-socket' };
    }
  }

  const fallbackEndpoint = process.platform === 'win32' ? '//./pipe/docker_engine' : '/var/run/docker.sock';
  return { ...parseEndpoint(fallbackEndpoint), context: currentContext, source: 'default-fallback' };
}

function loadTlsOptions(target) {
  if (!target.tls) return {};
  const tlsOpts = {
    rejectUnauthorized: target.tlsVerify !== false && !target.skipTlsVerify,
  };
  if (target.certPath) {
    const caFile = path.join(target.certPath, 'ca.pem');
    const certFile = path.join(target.certPath, 'cert.pem');
    const keyFile = path.join(target.certPath, 'key.pem');
    if (existsSync(caFile)) tlsOpts.ca = readFileSync(caFile);
    if (existsSync(certFile)) tlsOpts.cert = readFileSync(certFile);
    if (existsSync(keyFile)) tlsOpts.key = readFileSync(keyFile);
  }
  return tlsOpts;
}

function formatSocketError(err, target) {
  const code = err?.code || '';
  if (code === 'ENOENT') {
    return `Docker 端点不存在（${target.endpoint}），请确认 Docker 守护进程已安装并运行`;
  }
  if (code === 'ECONNREFUSED') {
    return `无法连接到 Docker 守护进程（${target.endpoint}）：连接被拒绝，请检查 Docker Desktop 或 dockerd 是否已启动`;
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return `无权限访问 Docker 端点（${target.endpoint}）：当前用户缺少 socket 访问权限`;
  }
  if (code === 'ETIMEDOUT' || err?.message === 'REQUEST_TIMEOUT') {
    return `连接 Docker 守护进程超时（${target.endpoint}）`;
  }
  return `连接 Docker 守护进程失败（${target.endpoint}）：${redactText(err?.message || String(err))}`;
}

/** 向 Docker Engine API 发起 HTTP 请求（支持 Unix Socket / Named Pipe / HTTP / HTTPS）。 */
export function dockerRequest(target, options = {}) {
  const {
    method = 'GET',
    apiPath = '/_ping',
    query = null,
    body = null,
    headers = {},
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    rawResponse = false,
  } = options;

  return new Promise((resolve, reject) => {
    let fullPath = (target.basePath || '') + apiPath;
    if (query && typeof query === 'object') {
      const search = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null || value === '') continue;
        search.set(key, String(value));
      }
      const qs = search.toString();
      if (qs) {
        fullPath += (fullPath.includes('?') ? '&' : '?') + qs;
      }
    }

    const reqHeaders = { ...headers };
    let payload = null;
    if (body !== null && body !== undefined) {
      payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
      if (!reqHeaders['Content-Type']) {
        reqHeaders['Content-Type'] = 'application/json';
      }
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }

    const reqOpts = {
      method,
      path: fullPath,
      headers: reqHeaders,
    };

    if (target.transport === 'unix' || target.transport === 'npipe') {
      reqOpts.socketPath = target.socketPath;
      reqOpts.headers.Host = 'localhost';
    } else {
      reqOpts.hostname = target.host;
      reqOpts.port = target.port;
      Object.assign(reqOpts, loadTlsOptions(target));
    }

    const transportMod = target.transport === 'https' ? https : http;
    let settled = false;
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const maxResponseBytes = Number(options.maxResponseBytes) || 16 * 1024 * 1024;
    const req = transportMod.request(reqOpts, (res) => {
      const chunks = [];
      let totalBytes = 0;
      res.on('data', (chunk) => {
        const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += bufChunk.length;
        if (totalBytes > maxResponseBytes) {
          req.destroy(new Error('DOCKER_RESPONSE_TOO_LARGE'));
          return;
        }
        chunks.push(bufChunk);
      });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        const buf = Buffer.concat(chunks);
        const statusCode = res.statusCode || 0;
        const contentType = String(res.headers['content-type'] || '').toLowerCase();

        if (statusCode >= 400) {
          const errText = buf.toString('utf8').trim();
          let daemonMsg = errText;
          try {
            const parsed = JSON.parse(errText);
            if (parsed?.message) daemonMsg = parsed.message;
          } catch {
            // 非 JSON 错误体直接回传文本
          }
          const err = new Error(`Docker API 错误 (${statusCode})：${redactText(daemonMsg || res.statusMessage || '请求失败')}`);
          err.statusCode = statusCode;
          reject(err);
          return;
        }

        if (rawResponse) {
          resolve({ statusCode, headers: res.headers, contentType, buffer: buf });
          return;
        }

        if (buf.length === 0) {
          resolve(null);
          return;
        }
        const text = buf.toString('utf8');
        if (contentType.includes('application/json') || text.startsWith('{') || text.startsWith('[')) {
          try {
            resolve(JSON.parse(text));
            return;
          } catch {
            // 非法 JSON 时回退文本
          }
        }
        resolve(text);
      });
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('REQUEST_TIMEOUT'));
    });
    req.on('error', (err) => {
      finishErr(new Error(formatSocketError(err, target)));
    });

    if (payload !== null) {
      req.write(payload);
    }
    req.end();
  });
}

/** 解复用 Docker 多路复用流（8 字节帧头）或透传 TTY 原始流，并按字节上限安全截断。 */
export function demuxDockerStream(buffer, contentType = '', maxBytes = DEFAULT_MAX_LOG_BYTES) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '');
  const limit = Math.max(512, Math.min(Number(maxBytes) || DEFAULT_MAX_LOG_BYTES, 262_144));
  const isRaw = String(contentType).toLowerCase().includes('raw-stream');

  if (buf.length === 0) {
    return { stdout: '', stderr: '', combined: '', truncated: false, bytesRead: 0 };
  }

  const looksMultiplexed =
    !isRaw &&
    buf.length >= 8 &&
    (buf[0] === 0 || buf[0] === 1 || buf[0] === 2) &&
    buf[1] === 0 &&
    buf[2] === 0 &&
    buf[3] === 0;

  if (!looksMultiplexed) {
    const truncated = buf.length > limit;
    const slice = truncated ? buf.subarray(buf.length - limit) : buf;
    const text = slice.toString('utf8');
    return { stdout: text, stderr: '', combined: text, truncated, bytesRead: buf.length };
  }

  const stdoutChunks = [];
  const stderrChunks = [];
  const combinedChunks = [];
  let offset = 0;

  while (offset + 8 <= buf.length) {
    const streamType = buf[offset];
    const validHeader =
      (streamType === 0 || streamType === 1 || streamType === 2) &&
      buf[offset + 1] === 0 &&
      buf[offset + 2] === 0 &&
      buf[offset + 3] === 0;
    if (!validHeader) {
      const rest = buf.subarray(offset);
      stdoutChunks.push(rest);
      combinedChunks.push(rest);
      break;
    }
    const payloadSize = buf.readUInt32BE(offset + 4);
    offset += 8;
    const end = Math.min(offset + payloadSize, buf.length);
    const frame = buf.subarray(offset, end);
    if (streamType === 2) {
      stderrChunks.push(frame);
    } else {
      stdoutChunks.push(frame);
    }
    combinedChunks.push(frame);
    offset = end;
  }

  const trimEnd = (chunks) => {
    const total = Buffer.concat(chunks);
    if (total.length <= limit) return { text: total.toString('utf8'), truncated: false };
    return { text: total.subarray(total.length - limit).toString('utf8'), truncated: true };
  };

  const outRes = trimEnd(stdoutChunks);
  const errRes = trimEnd(stderrChunks);
  const combRes = trimEnd(combinedChunks);
  return {
    stdout: outRes.text,
    stderr: errRes.text,
    combined: combRes.text,
    truncated: combRes.truncated || outRes.truncated || errRes.truncated,
    bytesRead: buf.length,
  };
}

/** 计算 Docker stats 的 CPU 占用百分比与内存用量。 */
export function summarizeContainerStats(raw) {
  const cpuTotal = Number(raw?.cpu_stats?.cpu_usage?.total_usage || 0);
  const preCpuTotal = Number(raw?.precpu_stats?.cpu_usage?.total_usage || 0);
  const systemTotal = Number(raw?.cpu_stats?.system_cpu_usage || 0);
  const preSystemTotal = Number(raw?.precpu_stats?.system_cpu_usage || 0);
  const onlineCpus =
    Number(raw?.cpu_stats?.online_cpus) ||
    (Array.isArray(raw?.cpu_stats?.cpu_usage?.percpu_usage)
      ? raw.cpu_stats.cpu_usage.percpu_usage.length
      : 1) ||
    1;

  const cpuDelta = cpuTotal - preCpuTotal;
  const systemDelta = systemTotal - preSystemTotal;
  const cpuPercent =
    cpuDelta > 0 && systemDelta > 0
      ? Number(((cpuDelta / systemDelta) * onlineCpus * 100).toFixed(2))
      : 0;

  const memStats = raw?.memory_stats || {};
  const cache = Number(memStats?.stats?.inactive_file ?? memStats?.stats?.cache ?? 0);
  const rawUsage = Number(memStats?.usage || 0);
  const memUsageBytes = Math.max(0, rawUsage - cache);
  const memLimitBytes = Number(memStats?.limit || 0);
  const memPercent =
    memLimitBytes > 0 ? Number(((memUsageBytes / memLimitBytes) * 100).toFixed(2)) : 0;

  let netRxBytes = 0;
  let netTxBytes = 0;
  if (raw?.networks && typeof raw.networks === 'object') {
    for (const iface of Object.values(raw.networks)) {
      netRxBytes += Number(iface?.rx_bytes || 0);
      netTxBytes += Number(iface?.tx_bytes || 0);
    }
  }

  let blkReadBytes = 0;
  let blkWriteBytes = 0;
  const ioEntries = raw?.blkio_stats?.io_service_bytes_recursive || [];
  if (Array.isArray(ioEntries)) {
    for (const item of ioEntries) {
      const op = String(item?.op || '').toLowerCase();
      if (op === 'read') blkReadBytes += Number(item?.value || 0);
      if (op === 'write') blkWriteBytes += Number(item?.value || 0);
    }
  }

  return {
    id: raw?.id || '',
    name: typeof raw?.name === 'string' ? raw.name.replace(/^\//, '') : '',
    readAt: raw?.read || '',
    cpuPercent,
    onlineCpus,
    memoryUsageBytes: memUsageBytes,
    memoryLimitBytes: memLimitBytes,
    memoryPercent: memPercent,
    networkRxBytes: netRxBytes,
    networkTxBytes: netTxBytes,
    blockReadBytes: blkReadBytes,
    blockWriteBytes: blkWriteBytes,
    pids: Number(raw?.pids_stats?.current || 0),
  };
}

/** 查找并解析项目工作区中的 Compose 文件路径与默认项目名。 */
export async function findComposeFile(projectRoot, explicitFile = '') {
  if (!projectRoot) {
    throw new Error('缺少项目根目录，无法定位 Compose 文件');
  }
  if (explicitFile && explicitFile.trim()) {
    const resolved = resolveWorkspaceFile(projectRoot, explicitFile);
    const info = await stat(resolved).catch(() => null);
    if (!info || !info.isFile()) {
      throw new Error(`指定的 Compose 文件不存在：${explicitFile}`);
    }
    return {
      filePath: resolved,
      relativePath: path.relative(projectRoot, resolved),
      projectName: await inferComposeProjectName(projectRoot, resolved),
    };
  }

  for (const candidate of COMPOSE_FILE_CANDIDATES) {
    const resolved = path.join(projectRoot, candidate);
    const info = await stat(resolved).catch(() => null);
    if (info && info.isFile()) {
      return {
        filePath: resolved,
        relativePath: candidate,
        projectName: await inferComposeProjectName(projectRoot, resolved),
      };
    }
  }
  return null;
}

async function inferComposeProjectName(projectRoot, composeFilePath) {
  try {
    const content = await readFile(composeFilePath, 'utf8');
    const match = content.match(/^name:\s*['"]?([a-zA-Z0-9][a-zA-Z0-9_.-]*)['"]?\s*(?:#.*)?$/m);
    if (match?.[1]) {
      return match[1].toLowerCase();
    }
  } catch {
    // 忽略读取异常，回退目录名
  }
  const base = path.basename(path.resolve(projectRoot)).toLowerCase().replace(/[^a-z0-9_-]/g, '');
  return base || 'default';
}

/** 构造用于外部 docker compose CLI 的环境参数，使其遵循当前插件连接配置。 */
export function buildDockerCliEnv(target, baseEnv = process.env) {
  const next = { ...baseEnv };
  if (target?.endpoint) {
    next.DOCKER_HOST = target.endpoint;
  }
  if (target?.tls && target?.tlsVerify !== false && !target?.skipTlsVerify) {
    next.DOCKER_TLS_VERIFY = '1';
  } else {
    delete next.DOCKER_TLS_VERIFY;
  }
  if (target?.certPath) {
    next.DOCKER_CERT_PATH = target.certPath;
  } else {
    delete next.DOCKER_CERT_PATH;
  }
  return next;
}

/** 执行 docker compose 命令并返回结构化结果。 */
export function runDockerComposeCli(args, options = {}) {
  const { cwd, env = process.env, timeoutMs = 20_000 } = options;
  const boundedTimeout = Math.max(1000, Math.min(Number(timeoutMs) || 20_000, 25_000));

  const execOnce = (bin, cliArgs) =>
    new Promise((resolve, reject) => {
      execFile(
        bin,
        cliArgs,
        { cwd, env, timeout: boundedTimeout, maxBuffer: 1024 * 1024 },
        (err, stdout, stderr) => {
          if (err && err.code === 'ENOENT') {
            reject(Object.assign(new Error(`未找到命令 ${bin}`), { code: 'ENOENT' }));
            return;
          }
          if (err) {
            const detail = redactText((stderr || stdout || err.message || '').trim());
            reject(new Error(`${bin} 执行失败：${detail}`));
            return;
          }
          resolve({
            stdout: redactText(stdout || ''),
            stderr: redactText(stderr || ''),
          });
        }
      );
    });

  return execOnce('docker', ['compose', ...args]).catch(async (err) => {
    if (err?.code !== 'ENOENT') throw err;
    try {
      return await execOnce('docker-compose', args);
    } catch (fallbackErr) {
      if (fallbackErr?.code === 'ENOENT') {
        throw new Error('本机未安装 docker compose 或 docker-compose CLI');
      }
      throw fallbackErr;
    }
  });
}
