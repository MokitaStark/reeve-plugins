import { rm, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  buildDockerCliEnv,
  demuxDockerStream,
  discoverDockerContexts,
  dockerRequest,
  findComposeFile,
  redactEnvList,
  redactText,
  resolveDockerTarget,
  runDockerComposeCli,
  saveProjectDockerConfig,
  summarizeContainerStats,
  validateContainerRef,
} from './client.mjs';

let pluginContext = null;
let activeConfig = null;

function projectRootFrom(ctx) {
  return ctx?.project?.rootPath || pluginContext?.project?.rootPath || '';
}

async function getTarget(ctx, override = null) {
  return resolveDockerTarget({
    override,
    activeConfig,
    projectRoot: projectRootFrom(ctx),
  });
}

function formatPorts(ports) {
  if (!Array.isArray(ports)) return [];
  return ports.map((p) => ({
    ip: p.IP || '',
    privatePort: p.PrivatePort,
    publicPort: p.PublicPort || null,
    type: p.Type || 'tcp',
  }));
}

function formatContainerSummary(item) {
  const fullId = String(item?.Id || '');
  const names = Array.isArray(item?.Names)
    ? item.Names.map((n) => String(n).replace(/^\//, ''))
    : [];
  const labels = item?.Labels || {};
  const networks = item?.NetworkSettings?.Networks
    ? Object.keys(item.NetworkSettings.Networks)
    : [];
  return {
    id: fullId.slice(0, 12),
    fullId,
    names,
    image: item?.Image || '',
    state: item?.State || '',
    status: item?.Status || '',
    createdAt: item?.Created ? new Date(item.Created * 1000).toISOString() : '',
    ports: formatPorts(item?.Ports),
    networks,
    composeProject: labels['com.docker.compose.project'] || '',
    composeService: labels['com.docker.compose.service'] || '',
  };
}

/** 插件激活钩子：记录项目上下文。 */
export async function activate(ctx) {
  pluginContext = ctx || null;
}

/** 插件停用钩子：清理会话级内存连接状态。 */
export async function deactivate() {
  activeConfig = null;
  pluginContext = null;
}

export const tools = {
  async status(args = {}, ctx) {
    const override =
      args.endpoint || args.context || args.certPath || args.tlsVerify !== undefined
        ? {
            endpoint: args.endpoint,
            context: args.context,
            certPath: args.certPath,
            tlsVerify: args.tlsVerify,
          }
        : null;

    const { currentContext, contexts } = await discoverDockerContexts();
    let target;
    try {
      target = await getTarget(ctx, override);
    } catch (err) {
      return {
        connected: false,
        error: err.message,
        currentCliContext: currentContext,
        availableContexts: contexts,
      };
    }

    try {
      await dockerRequest(target, { method: 'GET', apiPath: '/_ping', timeoutMs: 5_000 });
      const [version, info] = await Promise.all([
        dockerRequest(target, { method: 'GET', apiPath: '/version', timeoutMs: 5_000 }),
        dockerRequest(target, { method: 'GET', apiPath: '/info', timeoutMs: 5_000 }),
      ]);
      return {
        connected: true,
        endpoint: target.endpoint,
        transport: target.transport,
        source: target.source,
        context: target.context || currentContext,
        serverName: info?.Name || '',
        version: version?.Version || info?.ServerVersion || '',
        apiVersion: version?.ApiVersion || '',
        os: info?.OperatingSystem || version?.Os || '',
        arch: info?.Architecture || version?.Arch || '',
        kernelVersion: info?.KernelVersion || version?.KernelVersion || '',
        containers: info?.Containers ?? 0,
        containersRunning: info?.ContainersRunning ?? 0,
        containersPaused: info?.ContainersPaused ?? 0,
        containersStopped: info?.ContainersStopped ?? 0,
        images: info?.Images ?? 0,
        currentCliContext: currentContext,
        availableContexts: contexts,
      };
    } catch (err) {
      return {
        connected: false,
        endpoint: target.endpoint,
        transport: target.transport,
        source: target.source,
        context: target.context || currentContext,
        error: err.message,
        currentCliContext: currentContext,
        availableContexts: contexts,
      };
    }
  },

  async connect(args = {}, ctx) {
    const root = projectRootFrom(ctx);
    if (args.reset) {
      activeConfig = null;
      let removedConfig = false;
      if (args.persist && root) {
        await rm(path.join(root, '.reeve', 'docker.json'), { force: true });
        removedConfig = true;
      }
      const nextStatus = await tools.status({}, ctx);
      return { reset: true, removedConfig, ...nextStatus };
    }

    if (!args.endpoint && !args.context) {
      throw new Error('请指定 endpoint 或 context，或传入 reset: true 恢复自动发现');
    }

    const candidate = await resolveDockerTarget({
      override: {
        endpoint: args.endpoint,
        context: args.context,
        certPath: args.certPath,
        tlsVerify: args.tlsVerify,
      },
      projectRoot: root,
    });

    await dockerRequest(candidate, { method: 'GET', apiPath: '/_ping', timeoutMs: 5_000 });
    const version = await dockerRequest(candidate, { method: 'GET', apiPath: '/version', timeoutMs: 5_000 });

    activeConfig = {
      endpoint: candidate.endpoint,
      context: candidate.context || args.context || '',
      certPath: candidate.certPath || '',
      tlsVerify: candidate.tls ? candidate.tlsVerify !== false && !candidate.skipTlsVerify : undefined,
    };

    let savedPath = '';
    if (args.persist) {
      savedPath = await saveProjectDockerConfig(root, activeConfig);
    }

    return {
      connected: true,
      endpoint: candidate.endpoint,
      transport: candidate.transport,
      context: activeConfig.context,
      version: version?.Version || '',
      apiVersion: version?.ApiVersion || '',
      persisted: Boolean(savedPath),
      configPath: savedPath ? path.relative(root, savedPath) : '',
    };
  },

  async list_containers(args = {}, ctx) {
    const target = await getTarget(ctx);
    const limit = Math.max(1, Math.min(Number(args.limit) || 50, 200));
    const filters = {};
    if (args.status) filters.status = [String(args.status).trim()];
    if (args.name) filters.name = [String(args.name).trim()];
    if (args.composeProject) {
      filters.label = [`com.docker.compose.project=${String(args.composeProject).trim()}`];
    }

    const query = {
      all: args.all ? 'true' : 'false',
      limit: String(limit),
    };
    if (Object.keys(filters).length > 0) {
      query.filters = JSON.stringify(filters);
    }

    const list = await dockerRequest(target, {
      method: 'GET',
      apiPath: '/containers/json',
      query,
    });
    const containers = Array.isArray(list) ? list.slice(0, limit).map(formatContainerSummary) : [];
    return {
      endpoint: target.endpoint,
      count: containers.length,
      containers,
    };
  },

  async inspect_container(args = {}, ctx) {
    const ref = validateContainerRef(args.container);
    const target = await getTarget(ctx);
    const data = await dockerRequest(target, {
      method: 'GET',
      apiPath: `/containers/${encodeURIComponent(ref)}/json`,
    });

    const mounts = Array.isArray(data?.Mounts)
      ? data.Mounts.map((m) => ({
          type: m.Type || '',
          name: m.Name || '',
          source: m.Source || '',
          destination: m.Destination || '',
          mode: m.Mode || '',
          rw: Boolean(m.RW),
        }))
      : [];

    const networkEntries = {};
    const rawNetworks = data?.NetworkSettings?.Networks || {};
    for (const [netName, netInfo] of Object.entries(rawNetworks)) {
      networkEntries[netName] = {
        networkId: netInfo?.NetworkID || '',
        ipAddress: netInfo?.IPAddress || '',
        gateway: netInfo?.Gateway || '',
        macAddress: netInfo?.MacAddress || '',
        aliases: netInfo?.Aliases || [],
      };
    }

    return {
      endpoint: target.endpoint,
      id: data?.Id || '',
      name: typeof data?.Name === 'string' ? data.Name.replace(/^\//, '') : '',
      image: data?.Config?.Image || data?.Image || '',
      created: data?.Created || '',
      platform: data?.Platform || '',
      restartCount: data?.RestartCount ?? 0,
      state: {
        status: data?.State?.Status || '',
        running: Boolean(data?.State?.Running),
        paused: Boolean(data?.State?.Paused),
        restarting: Boolean(data?.State?.Restarting),
        oomKilled: Boolean(data?.State?.OOMKilled),
        dead: Boolean(data?.State?.Dead),
        pid: data?.State?.Pid ?? 0,
        exitCode: data?.State?.ExitCode ?? 0,
        error: redactText(data?.State?.Error || ''),
        startedAt: data?.State?.StartedAt || '',
        finishedAt: data?.State?.FinishedAt || '',
        health: data?.State?.Health
          ? {
              status: data.State.Health.Status || '',
              failingStreak: data.State.Health.FailingStreak ?? 0,
              log: Array.isArray(data.State.Health.Log)
                ? data.State.Health.Log.slice(-3).map((entry) => ({
                    exitCode: entry.ExitCode,
                    output: redactText(entry.Output || ''),
                    end: entry.End || '',
                  }))
                : [],
            }
          : null,
      },
      workingDir: data?.Config?.WorkingDir || '',
      entrypoint: data?.Config?.Entrypoint || null,
      cmd: data?.Config?.Cmd || null,
      env: redactEnvList(data?.Config?.Env || []),
      ports: data?.NetworkSettings?.Ports || {},
      mounts,
      networks: networkEntries,
      labels: data?.Config?.Labels || {},
    };
  },

  async container_logs(args = {}, ctx) {
    const ref = validateContainerRef(args.container);
    const target = await getTarget(ctx);
    const tail = Math.max(1, Math.min(Number(args.tail) || 200, 2000));
    const res = await dockerRequest(target, {
      method: 'GET',
      apiPath: `/containers/${encodeURIComponent(ref)}/logs`,
      query: {
        stdout: args.stdout === false ? 'false' : 'true',
        stderr: args.stderr === false ? 'false' : 'true',
        timestamps: args.timestamps === false ? 'false' : 'true',
        tail: String(tail),
        since: args.since !== undefined ? String(args.since) : undefined,
      },
      rawResponse: true,
      timeoutMs: 15_000,
    });
    const demuxed = demuxDockerStream(res.buffer, res.contentType, args.maxBytes);
    return {
      container: ref,
      endpoint: target.endpoint,
      stdout: redactText(demuxed.stdout),
      stderr: redactText(demuxed.stderr),
      logs: redactText(demuxed.combined),
      truncated: demuxed.truncated,
      bytesRead: demuxed.bytesRead,
    };
  },

  async container_stats(args = {}, ctx) {
    const ref = validateContainerRef(args.container);
    const target = await getTarget(ctx);
    const raw = await dockerRequest(target, {
      method: 'GET',
      apiPath: `/containers/${encodeURIComponent(ref)}/stats`,
      query: { stream: 'false' },
      timeoutMs: 15_000,
    });
    return {
      endpoint: target.endpoint,
      ...summarizeContainerStats(raw),
    };
  },

  async start_container(args = {}, ctx) {
    const ref = validateContainerRef(args.container);
    const target = await getTarget(ctx);
    const res = await dockerRequest(target, {
      method: 'POST',
      apiPath: `/containers/${encodeURIComponent(ref)}/start`,
      rawResponse: true,
      timeoutMs: 15_000,
    });
    return {
      container: ref,
      endpoint: target.endpoint,
      action: 'start',
      status: res.statusCode === 304 ? 'already_running' : 'started',
    };
  },

  async stop_container(args = {}, ctx) {
    const ref = validateContainerRef(args.container);
    const target = await getTarget(ctx);
    const timeoutSeconds =
      args.timeoutSeconds !== undefined
        ? Math.max(0, Math.min(Number(args.timeoutSeconds), 25))
        : 10;
    const res = await dockerRequest(target, {
      method: 'POST',
      apiPath: `/containers/${encodeURIComponent(ref)}/stop`,
      query: { t: String(timeoutSeconds) },
      rawResponse: true,
      timeoutMs: (timeoutSeconds + 5) * 1000,
    });
    return {
      container: ref,
      endpoint: target.endpoint,
      action: 'stop',
      status: res.statusCode === 304 ? 'already_stopped' : 'stopped',
    };
  },

  async restart_container(args = {}, ctx) {
    const ref = validateContainerRef(args.container);
    const target = await getTarget(ctx);
    const timeoutSeconds =
      args.timeoutSeconds !== undefined
        ? Math.max(0, Math.min(Number(args.timeoutSeconds), 25))
        : 10;
    await dockerRequest(target, {
      method: 'POST',
      apiPath: `/containers/${encodeURIComponent(ref)}/restart`,
      query: { t: String(timeoutSeconds) },
      rawResponse: true,
      timeoutMs: (timeoutSeconds + 5) * 1000,
    });
    return {
      container: ref,
      endpoint: target.endpoint,
      action: 'restart',
      status: 'restarted',
    };
  },

  async exec_container(args = {}, ctx) {
    const ref = validateContainerRef(args.container);
    if (!Array.isArray(args.cmd) || args.cmd.length === 0) {
      throw new Error('cmd 必须是非空的命令与参数数组');
    }
    const cmd = args.cmd.map((part) => String(part));
    const timeoutMs = Math.max(500, Math.min(Number(args.timeoutMs) || 15_000, 25_000));
    const target = await getTarget(ctx);

    const created = await dockerRequest(target, {
      method: 'POST',
      apiPath: `/containers/${encodeURIComponent(ref)}/exec`,
      body: {
        AttachStdin: false,
        AttachStdout: true,
        AttachStderr: true,
        Tty: false,
        Cmd: cmd,
        WorkingDir: args.workdir || undefined,
        User: args.user || undefined,
        Env: Array.isArray(args.env) ? args.env.map(String) : undefined,
      },
      timeoutMs: 10_000,
    });
    const execId = created?.Id;
    if (!execId) {
      throw new Error('创建容器 exec 会话失败：未返回 exec ID');
    }

    const startRes = await dockerRequest(target, {
      method: 'POST',
      apiPath: `/exec/${encodeURIComponent(execId)}/start`,
      body: { Detach: false, Tty: false },
      rawResponse: true,
      timeoutMs,
    });
    const inspectRes = await dockerRequest(target, {
      method: 'GET',
      apiPath: `/exec/${encodeURIComponent(execId)}/json`,
      timeoutMs: 5_000,
    });

    const demuxed = demuxDockerStream(startRes.buffer, startRes.contentType);
    return {
      container: ref,
      endpoint: target.endpoint,
      execId,
      exitCode: inspectRes?.ExitCode ?? null,
      running: Boolean(inspectRes?.Running),
      stdout: redactText(demuxed.stdout),
      stderr: redactText(demuxed.stderr),
      truncated: demuxed.truncated,
    };
  },

  async list_images(args = {}, ctx) {
    const target = await getTarget(ctx);
    const limit = Math.max(1, Math.min(Number(args.limit) || 50, 200));
    const query = { all: args.all ? 'true' : 'false' };
    if (args.reference) {
      query.filters = JSON.stringify({ reference: [String(args.reference).trim()] });
    }
    const list = await dockerRequest(target, {
      method: 'GET',
      apiPath: '/images/json',
      query,
    });
    const images = Array.isArray(list)
      ? list.slice(0, limit).map((img) => ({
          id: String(img.Id || '').replace(/^sha256:/, '').slice(0, 12),
          fullId: img.Id || '',
          repoTags: img.RepoTags || [],
          sizeBytes: img.Size ?? 0,
          createdAt: img.Created ? new Date(img.Created * 1000).toISOString() : '',
          containers: img.Containers ?? -1,
        }))
      : [];
    return {
      endpoint: target.endpoint,
      count: images.length,
      images,
    };
  },

  async list_networks(args = {}, ctx) {
    const target = await getTarget(ctx);
    const query = {};
    if (args.name) {
      query.filters = JSON.stringify({ name: [String(args.name).trim()] });
    }
    const list = await dockerRequest(target, {
      method: 'GET',
      apiPath: '/networks',
      query,
    });
    const networks = Array.isArray(list)
      ? list.map((net) => ({
          id: String(net.Id || '').slice(0, 12),
          name: net.Name || '',
          driver: net.Driver || '',
          scope: net.Scope || '',
          internal: Boolean(net.Internal),
          attachable: Boolean(net.Attachable),
          subnets: Array.isArray(net.IPAM?.Config)
            ? net.IPAM.Config.map((cfg) => cfg.Subnet).filter(Boolean)
            : [],
        }))
      : [];
    return {
      endpoint: target.endpoint,
      count: networks.length,
      networks,
    };
  },

  async list_volumes(args = {}, ctx) {
    const target = await getTarget(ctx);
    const query = {};
    if (args.name) {
      query.filters = JSON.stringify({ name: [String(args.name).trim()] });
    }
    const data = await dockerRequest(target, {
      method: 'GET',
      apiPath: '/volumes',
      query,
    });
    const rawList = Array.isArray(data?.Volumes) ? data.Volumes : [];
    const volumes = rawList.map((vol) => ({
      name: vol.Name || '',
      driver: vol.Driver || '',
      scope: vol.Scope || '',
      mountpoint: vol.Mountpoint || '',
      createdAt: vol.CreatedAt || '',
      labels: vol.Labels || {},
    }));
    return {
      endpoint: target.endpoint,
      count: volumes.length,
      volumes,
    };
  },

  async compose_status(args = {}, ctx) {
    const root = projectRootFrom(ctx);
    const composeInfo = await findComposeFile(root, args.file);
    if (!composeInfo && !args.projectName) {
      return {
        found: false,
        projectRoot: root,
        message: '项目工作区中未发现 compose.yaml 或 docker-compose.yml',
      };
    }
    const projectName = (args.projectName || composeInfo.projectName).trim();
    const target = await getTarget(ctx);
    const list = await dockerRequest(target, {
      method: 'GET',
      apiPath: '/containers/json',
      query: {
        all: 'true',
        filters: JSON.stringify({ label: [`com.docker.compose.project=${projectName}`] }),
      },
    });
    const containers = Array.isArray(list) ? list.map(formatContainerSummary) : [];
    return {
      found: Boolean(composeInfo),
      file: composeInfo ? composeInfo.relativePath : '',
      projectName,
      endpoint: target.endpoint,
      count: containers.length,
      containers,
    };
  },

  async compose_up(args = {}, ctx) {
    const root = projectRootFrom(ctx);
    const composeInfo = await findComposeFile(root, args.file);
    if (!composeInfo) {
      throw new Error('项目工作区中未找到 Compose 文件（compose.yaml / docker-compose.yml）');
    }
    const target = await getTarget(ctx);
    const cliArgs = ['-f', composeInfo.filePath];
    if (args.projectName) {
      const pName = String(args.projectName).trim();
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(pName)) {
        throw new Error('Compose projectName 格式非法');
      }
      cliArgs.push('-p', pName);
    }
    cliArgs.push('up', '-d');
    if (args.build) {
      cliArgs.push('--build');
    }
    if (Array.isArray(args.services) && args.services.length > 0) {
      const cleanServices = [];
      for (const svc of args.services) {
        const clean = String(svc).trim();
        if (!clean) continue;
        if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(clean)) {
          throw new Error(`Compose 服务名称格式非法：${clean}`);
        }
        cleanServices.push(clean);
      }
      if (cleanServices.length > 0) {
        cliArgs.push('--', ...cleanServices);
      }
    }
    const res = await runDockerComposeCli(cliArgs, {
      cwd: root,
      env: buildDockerCliEnv(target),
      timeoutMs: args.timeoutMs || 20_000,
    });
    return {
      action: 'up',
      file: composeInfo.relativePath,
      projectName: args.projectName || composeInfo.projectName,
      endpoint: target.endpoint,
      stdout: res.stdout,
      stderr: res.stderr,
    };
  },

  async compose_down(args = {}, ctx) {
    const root = projectRootFrom(ctx);
    const composeInfo = await findComposeFile(root, args.file);
    if (!composeInfo) {
      throw new Error('项目工作区中未找到 Compose 文件（compose.yaml / docker-compose.yml）');
    }
    const target = await getTarget(ctx);
    const cliArgs = ['-f', composeInfo.filePath];
    if (args.projectName) {
      const pName = String(args.projectName).trim();
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(pName)) {
        throw new Error('Compose projectName 格式非法');
      }
      cliArgs.push('-p', pName);
    }
    cliArgs.push('down');
    if (args.volumes) {
      cliArgs.push('--volumes');
    }
    const res = await runDockerComposeCli(cliArgs, {
      cwd: root,
      env: buildDockerCliEnv(target),
      timeoutMs: args.timeoutMs || 20_000,
    });
    return {
      action: 'down',
      file: composeInfo.relativePath,
      projectName: args.projectName || composeInfo.projectName,
      endpoint: target.endpoint,
      volumesRemoved: Boolean(args.volumes),
      stdout: res.stdout,
      stderr: res.stderr,
    };
  },
};

const DOCKER_WORKSPACE_CANDIDATES = [
  'Dockerfile',
  'Containerfile',
  'compose.yaml',
  'compose.yml',
  'docker-compose.yml',
  'docker-compose.yaml',
  '.dockerignore',
  '.reeve/docker.json',
];

/** 极速检查本地工作区中的 Docker / Compose 特征文件（无子进程与网络开销）。 */
async function inspectDockerWorkspace(rootPath) {
  if (!rootPath) {
    return { files: [], hasDockerfile: false, hasCompose: false, hasProjectConfig: false };
  }
  const checks = await Promise.all(
    DOCKER_WORKSPACE_CANDIDATES.map(async (relPath) => {
      try {
        const info = await stat(path.join(rootPath, relPath));
        return info.isFile() ? relPath : null;
      } catch {
        return null;
      }
    })
  );
  const files = checks.filter(Boolean);
  return {
    files,
    hasDockerfile: files.some((f) => f === 'Dockerfile' || f === 'Containerfile'),
    hasCompose: files.some((f) => f.includes('compose')),
    hasProjectConfig: files.includes('.reeve/docker.json'),
  };
}

export const slots = {
  panel: {
    async render(ctx = {}) {
      const root = projectRootFrom(ctx);
      const ws = await inspectDockerWorkspace(root);
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      const lastProbe = state.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;

      let badgeText = '';
      let statusBadge = {
        type: 'badge',
        text: ws.files.length > 0 ? '待诊断' : '就绪',
        tone: ws.files.length > 0 ? 'accent' : 'neutral',
      };

      if (lastProbe?.ok === true) {
        badgeText = `运行 ${lastProbe.containersRunning ?? 0}`;
        statusBadge = { type: 'badge', text: '已连接', tone: 'success' };
      } else if (lastProbe?.ok === false) {
        badgeText = '未连接';
        statusBadge = { type: 'badge', text: '连接异常', tone: 'danger' };
      } else if (ws.files.length > 0) {
        badgeText = `${ws.files.length} 配置`;
      }

      const primaryStat =
        lastProbe?.ok === true
          ? {
              type: 'stat',
              label: '运行中容器',
              value: `${lastProbe.containersRunning ?? 0} / ${lastProbe.containers ?? 0}`,
              meta: lastProbe.version ? `Engine v${lastProbe.version}` : lastProbe.context || '守护进程在线',
              tone: 'success',
              grow: 1,
            }
          : {
              type: 'stat',
              label: '工作区配置',
              value: `${ws.files.length} 项`,
              meta: ws.hasCompose ? '检测到 Compose 清单' : ws.hasDockerfile ? '检测到 Dockerfile' : '未发现编排文件',
              tone: ws.files.length > 0 ? 'accent' : 'neutral',
              grow: 1,
            };

      const secondaryStat =
        lastProbe?.ok === true
          ? {
              type: 'stat',
              label: '本地镜像',
              value: `${lastProbe.images ?? 0} 个`,
              meta: lastProbe.context || lastProbe.transport || '活跃端点',
              tone: 'accent',
              grow: 1,
            }
          : lastProbe?.ok === false
            ? {
                type: 'stat',
                label: '守护进程状态',
                value: '不可达',
                meta: lastProbe.context || (process.env.DOCKER_HOST ? 'DOCKER_HOST' : '默认套接字'),
                tone: 'danger',
                grow: 1,
              }
            : {
                type: 'stat',
                label: '端点解析模式',
                value: ws.hasProjectConfig ? '项目配置' : process.env.DOCKER_HOST ? '环境变量' : '自动发现',
                meta: '按需探测守护进程',
                tone: 'muted',
                grow: 1,
              };

      const probeItems = Array.isArray(lastProbe?.items) ? lastProbe.items.slice(0, 8) : [];
      const workspaceItems = ws.files.slice(0, 8).map((file) => ({
        type: 'list_item',
        title: file,
        subtitle: file.includes('compose') ? 'Docker Compose 服务编排文件' : '工作区容器构建/连接配置',
        meta: '本地文件',
        tone: 'accent',
        action: {
          type: 'insert_text',
          text: `请结合工作区中的 ${file} 检查当前 Docker 构建与容器运行状态。`,
        },
      }));

      let summaryChildren;
      if (lastProbe?.ok === false) {
        summaryChildren = [
          {
            type: 'text',
            text: `诊断失败：${lastProbe.error || '无法连接到 Docker 守护进程'}`,
            size: 'sm',
            tone: 'danger',
          },
          ...workspaceItems.slice(0, 6),
        ];
      } else if (lastProbe?.ok === true) {
        summaryChildren =
          probeItems.length > 0
            ? probeItems.map((item) => ({
                type: 'list_item',
                title: item.title,
                subtitle: item.subtitle,
                meta: item.meta,
                tone: item.tone || 'default',
                action: item.prompt
                  ? { type: 'insert_text', text: item.prompt }
                  : undefined,
              }))
            : [
                {
                  type: 'empty',
                  title: '当前无容器实例',
                  subtitle: `已连接 ${lastProbe.endpoint || 'Docker 守护进程'}，暂无运行或已停止容器`,
                },
              ];
      } else {
        summaryChildren =
          workspaceItems.length > 0
            ? workspaceItems
            : [
                {
                  type: 'empty',
                  title: '尚未探测守护进程',
                  subtitle: '点击上方「立即诊断 Docker 状态」获取活跃端点与容器运行摘要',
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
              justify: 'between',
              children: [
                {
                  type: 'row',
                  gap: 8,
                  align: 'center',
                  children: [
                    { type: 'text', text: '守护进程 · 容器与 Compose 编排', size: 'xs', tone: 'muted' },
                  ],
                },
                statusBadge,
              ],
            },
            {
              type: 'row',
              gap: 8,
              wrap: true,
              children: [primaryStat, secondaryStat],
            },
            {
              type: 'button',
              label: '立即诊断 Docker 状态',
              variant: 'primary',
              action: { type: 'dispatch', handler: 'probe' },
            },
            {
              type: 'card',
              title: lastProbe ? '最近一次诊断摘要' : '工作区容器特征',
              subtitle: lastProbe?.endpoint || (root ? '本地快速扫描（零阻塞）' : '未绑定项目目录'),
              gap: 6,
              children: summaryChildren,
            },
            {
              type: 'card',
              title: '快捷排障指令',
              tone: 'subtle',
              gap: 8,
              children: [
                {
                  type: 'row',
                  gap: 6,
                  wrap: true,
                  children: [
                    {
                      type: 'button',
                      label: '巡检全部容器',
                      variant: 'quiet',
                      action: {
                        type: 'insert_text',
                        text: '请调用 plugin_docker__status 与 plugin_docker__list_containers 检查 Docker 守护进程连接及全部容器状态。',
                      },
                    },
                    {
                      type: 'button',
                      label: '排查异常退出日志',
                      variant: 'quiet',
                      action: {
                        type: 'insert_text',
                        text: '请找出所有非 running 状态的 Docker 容器，读取最近日志并分析退出或重启原因。',
                      },
                    },
                    {
                      type: 'button',
                      label: 'Compose 编排状态',
                      variant: 'quiet',
                      action: {
                        type: 'insert_text',
                        text: '请调用 plugin_docker__compose_status 检查当前项目 Compose 服务的运行与端口映射状态。',
                      },
                    },
                  ],
                },
              ],
            },
          ],
        },
      };
    },

    async action(handler, _payload = {}, ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        const rendered = await slots.panel.render({ ...ctx, state });
        return { ...rendered, state };
      }

      const updatedAt = new Date().toISOString();
      try {
        const st = await tools.status({}, ctx);
        if (!st || st.connected === false) {
          const errMsg = st?.error || 'Docker 守护进程不可达';
          state.lastProbe = {
            ok: false,
            error: errMsg,
            endpoint: st?.endpoint || '',
            context: st?.context || st?.currentCliContext || '',
            updatedAt,
          };
          const rendered = await slots.panel.render({ ...ctx, state });
          return {
            ...rendered,
            state,
            toast: `Docker 未连接：${errMsg.slice(0, 60)}`,
          };
        }

        let items = [];
        try {
          const listed = await tools.list_containers({ all: true, limit: 8 }, ctx);
          if (Array.isArray(listed?.containers) && listed.containers.length > 0) {
            items = listed.containers.slice(0, 8).map((c) => {
              const name = c.names?.[0] || c.id || 'unnamed';
              const isRunning = c.state === 'running';
              return {
                title: name,
                subtitle: `${c.image || '未知镜像'} · ${c.status || c.state || ''}`,
                meta: isRunning ? '运行中' : c.state || '已停止',
                tone: isRunning ? 'success' : 'warning',
                prompt: `请使用 Docker 插件检查容器 ${name} 的详细配置与最近日志。`,
              };
            });
          }
        } catch {
          // 容器列表获取失败时保留守护进程基础摘要
        }

        if (items.length === 0) {
          items.push({
            title: st.serverName || 'Docker Engine',
            subtitle: `${st.os || 'Linux'} (${st.arch || 'unknown'}) · API v${st.apiVersion || '-'}`,
            meta: st.version ? `v${st.version}` : '在线',
            tone: 'success',
            prompt: '请调用 plugin_docker__list_images 查看当前本地 Docker 镜像列表。',
          });
        }

        state.lastProbe = {
          ok: true,
          endpoint: st.endpoint || '',
          transport: st.transport || '',
          context: st.context || st.currentCliContext || '',
          version: st.version || '',
          containers: st.containers ?? 0,
          containersRunning: st.containersRunning ?? 0,
          images: st.images ?? 0,
          items: items.slice(0, 8),
          updatedAt,
        };
        const rendered = await slots.panel.render({ ...ctx, state });
        return {
          ...rendered,
          state,
          toast: `Docker 已连接（运行容器 ${st.containersRunning ?? 0}/${st.containers ?? 0}）`,
        };
      } catch (err) {
        const errMsg = err?.message || String(err);
        state.lastProbe = {
          ok: false,
          error: errMsg,
          updatedAt,
        };
        const rendered = await slots.panel.render({ ...ctx, state });
        return {
          ...rendered,
          state,
          toast: `Docker 诊断失败：${errMsg.slice(0, 60)}`,
        };
      }
    },
  },
};
