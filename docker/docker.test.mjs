import { afterEach, describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  demuxDockerStream,
  discoverDockerContexts,
  loadProjectDockerConfig,
  parseEndpoint,
  redactEnvList,
  redactText,
  resolveDockerTarget,
  resolveWorkspaceFile,
  saveProjectDockerConfig,
} from './client.mjs';
import { activate, deactivate, slots, tools } from './index.mjs';

function encodeDockerFrame(streamType, text) {
  const payload = Buffer.from(text, 'utf8');
  const header = Buffer.alloc(8);
  header[0] = streamType;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

function createMockDockerServer(socketPath) {
  const calls = [];
  let execCounter = 0;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyRaw = Buffer.concat(chunks).toString('utf8');
      calls.push({ method: req.method, path: url.pathname, query: url.search, body: bodyRaw });

      if (req.method === 'GET' && url.pathname === '/_ping') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('OK');
        return;
      }
      if (req.method === 'GET' && url.pathname === '/version') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ Version: '28.4.0', ApiVersion: '1.49', Os: 'linux', Arch: 'arm64' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/info') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            Name: 'reeve-docker-mock',
            ServerVersion: '28.4.0',
            OperatingSystem: 'Docker Desktop',
            Architecture: 'aarch64',
            KernelVersion: '6.10.0',
            Containers: 2,
            ContainersRunning: 1,
            ContainersPaused: 0,
            ContainersStopped: 1,
            Images: 3,
          })
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/containers/json') {
        const filtersRaw = url.searchParams.get('filters');
        const filters = filtersRaw ? JSON.parse(filtersRaw) : {};
        const items = [
          {
            Id: '1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff',
            Names: ['/reeve-api'],
            Image: 'node:24-alpine',
            State: 'running',
            Status: 'Up 2 minutes',
            Created: 1763200000,
            Ports: [{ IP: '127.0.0.1', PrivatePort: 8080, PublicPort: 18080, Type: 'tcp' }],
            NetworkSettings: { Networks: { app_net: {} } },
            Labels: {
              'com.docker.compose.project': 'demo-stack',
              'com.docker.compose.service': 'api',
            },
          },
          {
            Id: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555ffff66667777888899990000',
            Names: ['/reeve-worker'],
            Image: 'alpine:3.20',
            State: 'exited',
            Status: 'Exited (0) 5 minutes ago',
            Created: 1763199000,
            Ports: [],
            NetworkSettings: { Networks: { bridge: {} } },
            Labels: {},
          },
        ];
        const filtered = items.filter((item) => {
          if (filters.label?.includes('com.docker.compose.project=demo-stack')) {
            return item.Labels['com.docker.compose.project'] === 'demo-stack';
          }
          if (url.searchParams.get('all') !== 'true') {
            return item.State === 'running';
          }
          return true;
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(filtered));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/containers/reeve-api/json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            Id: '1111222233334444',
            Name: '/reeve-api',
            Created: '2026-11-15T10:00:00Z',
            Platform: 'linux',
            RestartCount: 0,
            State: {
              Status: 'running',
              Running: true,
              Paused: false,
              Restarting: false,
              OOMKilled: false,
              Dead: false,
              Pid: 42,
              ExitCode: 0,
              Error: '',
              StartedAt: '2026-11-15T10:00:01Z',
              FinishedAt: '0001-01-01T00:00:00Z',
              Health: { Status: 'healthy', FailingStreak: 0, Log: [{ ExitCode: 0, Output: 'ok', End: '2026-11-15T10:01:00Z' }] },
            },
            Config: {
              Image: 'node:24-alpine',
              WorkingDir: '/app',
              Entrypoint: ['docker-entrypoint.sh'],
              Cmd: ['node', 'server.js'],
              Env: [
                'NODE_ENV=production',
                'DB_PASSWORD=super-secret-pass',
                'API_TOKEN=tok-123456',
                'DATABASE_URL=postgres://admin:pwd999@db:5432/app',
              ],
              Labels: { env: 'dev' },
            },
            Mounts: [{ Type: 'bind', Name: '', Source: '/tmp/src', Destination: '/app', Mode: 'rw', RW: true }],
            NetworkSettings: {
              Ports: { '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '18080' }] },
              Networks: { app_net: { NetworkID: 'net1', IPAddress: '172.20.0.2', Gateway: '172.20.0.1', MacAddress: '02:42:ac:14:00:02', Aliases: ['api'] } },
            },
          })
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/containers/reeve-api/logs') {
        const frame1 = encodeDockerFrame(1, 'stdout line 1\n');
        const frame2 = encodeDockerFrame(2, 'stderr warning Bearer abcd1234efgh\n');
        res.writeHead(200, { 'Content-Type': 'application/vnd.docker.multiplexed-stream' });
        res.end(Buffer.concat([frame1, frame2]));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/containers/reeve-api/stats') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: '111122223333',
            name: '/reeve-api',
            read: '2026-11-15T10:05:00Z',
            cpu_stats: {
              cpu_usage: { total_usage: 2_000_000_000 },
              system_cpu_usage: 20_000_000_000,
              online_cpus: 2,
            },
            precpu_stats: {
              cpu_usage: { total_usage: 1_000_000_000 },
              system_cpu_usage: 10_000_000_000,
            },
            memory_stats: {
              usage: 200 * 1024 * 1024,
              limit: 1024 * 1024 * 1024,
              stats: { inactive_file: 40 * 1024 * 1024 },
            },
            networks: { eth0: { rx_bytes: 1024, tx_bytes: 2048 } },
            blkio_stats: {
              io_service_bytes_recursive: [
                { op: 'Read', value: 4096 },
                { op: 'Write', value: 8192 },
              ],
            },
            pids_stats: { current: 7 },
          })
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/containers/reeve-worker/start') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === 'POST' && url.pathname === '/containers/reeve-api/stop') {
        res.writeHead(304);
        res.end();
        return;
      }
      if (req.method === 'POST' && url.pathname === '/containers/reeve-api/restart') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === 'POST' && url.pathname === '/containers/reeve-api/exec') {
        execCounter += 1;
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ Id: `exec-${execCounter}` }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/exec/exec-1/start') {
        res.writeHead(200, { 'Content-Type': 'application/vnd.docker.multiplexed-stream' });
        res.end(Buffer.concat([encodeDockerFrame(1, 'hello from container\n'), encodeDockerFrame(2, 'minor notice\n')]));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/exec/exec-1/json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ID: 'exec-1', Running: false, ExitCode: 0 }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/images/json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify([
            { Id: 'sha256:abcdef1234567890', RepoTags: ['node:24-alpine'], Size: 135_000_000, Created: 1763100000, Containers: 1 },
          ])
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/networks') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify([
            { Id: 'net1234567890', Name: 'app_net', Driver: 'bridge', Scope: 'local', Internal: false, Attachable: true, IPAM: { Config: [{ Subnet: '172.20.0.0/16' }] } },
          ])
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/volumes') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            Volumes: [{ Name: 'pgdata', Driver: 'local', Scope: 'local', Mountpoint: '/var/lib/docker/volumes/pgdata/_data', CreatedAt: '2026-11-15T09:00:00Z', Labels: {} }],
          })
        );
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: `not found: ${req.method} ${url.pathname}` }));
    });
  });

  return new Promise((resolve) => {
    server.listen(socketPath, () => resolve({ server, calls }));
  });
}

const tempDirs = [];
const servers = [];

function makeTempDir(prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await deactivate();
  while (servers.length > 0) {
    const s = servers.pop();
    await new Promise((resolve) => s.close(resolve));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Reeve Docker 插件清单与辅助函数', () => {
  it('清单声明的工具与插件导出完全一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('docker');
    expect(manifest.kind).toBe('worker');
    expect(manifest.entry).toBe('index.mjs');
    const declared = manifest.tools.map((t) => t.name).sort();
    const exported = Object.keys(tools).sort();
    expect(exported).toEqual(declared);
  });

  it('正确解析多种 Docker 端点协议并拒绝不安全或无效端点', () => {
    expect(parseEndpoint('unix:///var/run/docker.sock')).toMatchObject({
      transport: 'unix',
      socketPath: '/var/run/docker.sock',
    });
    expect(parseEndpoint('tcp://127.0.0.1:2375')).toMatchObject({
      transport: 'http',
      host: '127.0.0.1',
      port: 2375,
      tls: false,
    });
    expect(parseEndpoint('tcp://docker.internal:2376', { tlsVerify: true })).toMatchObject({
      transport: 'https',
      host: 'docker.internal',
      port: 2376,
      tls: true,
    });
    expect(parseEndpoint('npipe:////./pipe/docker_engine')).toMatchObject({
      transport: 'npipe',
      socketPath: '//./pipe/docker_engine',
    });
    expect(() => parseEndpoint('ssh://root@10.0.0.1')).toThrow(/ssh:\/\//);
    expect(() => parseEndpoint('')).toThrow();
  });

  it('按优先级解析 Docker Context 与项目配置且忽略 auths 凭据', async () => {
    const fakeHome = makeTempDir('reeve-docker-home-');
    const projectRoot = makeTempDir('reeve-docker-proj-');
    const ctxName = 'colima';
    const digest = createHash('sha256').update(ctxName).digest('hex');
    mkdirSync(path.join(fakeHome, '.docker', 'contexts', 'meta', digest), { recursive: true });
    writeFileSync(
      path.join(fakeHome, '.docker', 'config.json'),
      JSON.stringify({ currentContext: ctxName, auths: { 'registry.example.com': { auth: 'secret' } } })
    );
    writeFileSync(
      path.join(fakeHome, '.docker', 'contexts', 'meta', digest, 'meta.json'),
      JSON.stringify({
        Name: ctxName,
        Metadata: { Description: 'Colima VM' },
        Endpoints: { docker: { Host: 'unix:///tmp/colima.sock', SkipTLSVerify: false } },
      })
    );

    const discovered = await discoverDockerContexts(fakeHome);
    expect(discovered.currentContext).toBe('colima');
    expect(discovered.contexts).toHaveLength(1);
    expect(discovered.contexts[0].host).toBe('unix:///tmp/colima.sock');

    const target = await resolveDockerTarget({ projectRoot, env: {}, homeDir: fakeHome });
    expect(target.endpoint).toBe('unix:///tmp/colima.sock');
    expect(target.source).toBe('docker-context:colima');

    const envTarget = await resolveDockerTarget({
      projectRoot,
      env: { DOCKER_HOST: 'tcp://10.1.1.2:2375' },
      homeDir: fakeHome,
    });
    expect(envTarget.endpoint).toBe('tcp://10.1.1.2:2375');
    expect(envTarget.source).toBe('env:DOCKER_HOST');
  });

  it('正确解复用 Docker 多路复用流并脱敏凭据与敏感环境变量', () => {
    const buf = Buffer.concat([encodeDockerFrame(1, 'hello\n'), encodeDockerFrame(2, 'warn\n')]);
    const demuxed = demuxDockerStream(buf, 'application/vnd.docker.multiplexed-stream');
    expect(demuxed.stdout).toBe('hello\n');
    expect(demuxed.stderr).toBe('warn\n');
    expect(demuxed.combined).toBe('hello\nwarn\n');
    expect(demuxed.truncated).toBe(false);

    const redacted = redactEnvList([
      'PORT=8080',
      'JWT_SECRET=abc',
      'DATABASE_URL=postgres://user:pass123@localhost:5432/db',
    ]);
    expect(redacted).toEqual([
      'PORT=8080',
      'JWT_SECRET=***',
      'DATABASE_URL=postgres://user:***@localhost:5432/db',
    ]);
    expect(redactText('Authorization: Bearer token12345678')).toBe('Authorization: Bearer ***');
  });

  it('阻止 Compose 路径穿越项目工作区之外', () => {
    const root = makeTempDir('reeve-docker-ws-');
    expect(() => resolveWorkspaceFile(root, '../etc/passwd')).toThrow(/超出项目工作区/);
    expect(() => resolveWorkspaceFile(root, '/etc/passwd')).toThrow(/相对路径/);
  });
});

describe('Reeve Docker 插件集成流程（真实 Unix Socket Mock）', () => {
  it('完成连接探测、持久化配置、容器检查/日志/统计/启停/exec 与 Compose 状态查询', async () => {
    const sockDir = makeTempDir('reeve-docker-sock-');
    const projectRoot = makeTempDir('reeve-docker-project-');
    const socketPath = path.join(sockDir, 'docker.sock');
    const { server } = await createMockDockerServer(socketPath);
    servers.push(server);

    writeFileSync(
      path.join(projectRoot, 'compose.yaml'),
      'name: demo-stack\nservices:\n  api:\n    image: node:24-alpine\n'
    );

    const ctx = { project: { id: 'proj-1', rootPath: projectRoot } };
    await activate(ctx);

    // 1. 接入并持久化连接
    const conn = await tools.connect({ endpoint: `unix://${socketPath}`, persist: true }, ctx);
    expect(conn.connected).toBe(true);
    expect(conn.version).toBe('28.4.0');
    expect(conn.persisted).toBe(true);
    const saved = JSON.parse(readFileSync(path.join(projectRoot, '.reeve', 'docker.json'), 'utf8'));
    expect(saved.endpoint).toBe(`unix://${socketPath}`);

    // 2. status 验证
    const st = await tools.status({}, ctx);
    expect(st.connected).toBe(true);
    expect(st.containersRunning).toBe(1);
    expect(st.images).toBe(3);

    // 3. 容器列表、详情脱敏、日志解复用、资源统计
    const listed = await tools.list_containers({ all: true }, ctx);
    expect(listed.count).toBe(2);
    expect(listed.containers[0].names).toEqual(['reeve-api']);

    const inspected = await tools.inspect_container({ container: 'reeve-api' }, ctx);
    expect(inspected.state.health.status).toBe('healthy');
    expect(inspected.env).toContain('DB_PASSWORD=***');
    expect(inspected.env).toContain('API_TOKEN=***');
    expect(inspected.env).toContain('DATABASE_URL=postgres://admin:***@db:5432/app');
    expect(inspected.env).toContain('NODE_ENV=production');

    const logs = await tools.container_logs({ container: 'reeve-api', tail: 50 }, ctx);
    expect(logs.stdout).toBe('stdout line 1\n');
    expect(logs.stderr).toBe('stderr warning Bearer ***\n');

    const stats = await tools.container_stats({ container: 'reeve-api' }, ctx);
    expect(stats.cpuPercent).toBe(20);
    expect(stats.memoryUsageBytes).toBe(160 * 1024 * 1024);
    expect(stats.pids).toBe(7);

    // 4. 容器启停与 exec 执行
    const started = await tools.start_container({ container: 'reeve-worker' }, ctx);
    expect(started.status).toBe('started');
    const stopped = await tools.stop_container({ container: 'reeve-api', timeoutSeconds: 5 }, ctx);
    expect(stopped.status).toBe('already_stopped');
    const restarted = await tools.restart_container({ container: 'reeve-api' }, ctx);
    expect(restarted.status).toBe('restarted');

    const execRes = await tools.exec_container({ container: 'reeve-api', cmd: ['echo', 'hello'] }, ctx);
    expect(execRes.exitCode).toBe(0);
    expect(execRes.stdout).toBe('hello from container\n');
    expect(execRes.stderr).toBe('minor notice\n');

    // 5. 镜像、网络、卷、Compose 状态
    const images = await tools.list_images({}, ctx);
    expect(images.images[0].repoTags).toEqual(['node:24-alpine']);
    const networks = await tools.list_networks({}, ctx);
    expect(networks.networks[0].subnets).toEqual(['172.20.0.0/16']);
    const volumes = await tools.list_volumes({}, ctx);
    expect(volumes.volumes[0].name).toBe('pgdata');

    const compose = await tools.compose_status({}, ctx);
    expect(compose.found).toBe(true);
    expect(compose.projectName).toBe('demo-stack');
    expect(compose.count).toBe(1);
    expect(compose.containers[0].composeService).toBe('api');

    // 6. 不可达端点返回清晰诊断而非崩溃
    const broken = await tools.status({ endpoint: `unix://${path.join(sockDir, 'missing.sock')}` }, ctx);
    expect(broken.connected).toBe(false);
    expect(broken.error).toContain('不存在');
  });

  it('校验 icon.svg、manifest.slots 声明以及侧栏面板首屏渲染与 probe 交互', async () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.version).toBe('1.1.0');
    expect(manifest.icon).toBe('icon.svg');
    expect(Array.isArray(manifest.slots)).toBe(true);
    expect(manifest.slots[0]).toMatchObject({
      id: 'panel',
      slot: 'right_panel',
      icon: 'icon.svg',
    });
    expect(manifest.slots[0].view?.type).toBe('column');

    const svgRaw = readFileSync(path.join(import.meta.dir, 'icon.svg'), 'utf8');
    expect(Buffer.byteLength(svgRaw, 'utf8')).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|foreignObject|\son[a-z]+=/i);

    const projectRoot = makeTempDir('reeve-docker-slot-proj-');
    writeFileSync(path.join(projectRoot, 'Dockerfile'), 'FROM node:24-alpine\n');
    writeFileSync(path.join(projectRoot, 'compose.yaml'), 'services:\n  api:\n    image: node:24-alpine\n');

    const ctx = { project: { id: 'proj-slot', rootPath: projectRoot }, state: {} };
    const t0 = performance.now();
    const initial = await slots.panel.render(ctx);
    expect(performance.now() - t0).toBeLessThan(200);
    expect(initial.badgeText).toBe('2 配置');
    expect(initial.view?.type).toBe('column');
    expect(JSON.stringify(initial.view)).toContain('Dockerfile');

    // 连接真实 Mock Unix Socket 后触发 probe
    const sockDir = makeTempDir('reeve-docker-slot-sock-');
    const socketPath = path.join(sockDir, 'docker.sock');
    const { server } = await createMockDockerServer(socketPath);
    servers.push(server);

    await activate(ctx);
    await tools.connect({ endpoint: `unix://${socketPath}` }, ctx);
    const probed = await slots.panel.action('probe', {}, ctx);
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.containersRunning).toBe(1);
    expect(probed.badgeText).toBe('运行 1');
    expect(probed.toast).toContain('Docker 已连接');
    expect(JSON.stringify(probed.view)).toContain('reeve-api');

    // 指向不存在套接字时 probe 优雅捕获错误并返回提示
    writeFileSync(
      path.join(projectRoot, '.reeve-missing-check'),
      'noop'
    );
    await deactivate();
    mkdirSync(path.join(projectRoot, '.reeve'), { recursive: true });
    writeFileSync(
      path.join(projectRoot, '.reeve', 'docker.json'),
      JSON.stringify({ endpoint: `unix://${path.join(sockDir, 'not-exist.sock')}` })
    );
    const failedProbe = await slots.panel.action('probe', {}, { project: { rootPath: projectRoot }, state: {} });
    expect(failedProbe.state.lastProbe.ok).toBe(false);
    expect(failedProbe.badgeText).toBe('未连接');
    expect(failedProbe.toast).toContain('Docker 未连接');
  });

  it('拦截 .reeve/docker.json 悬空符号链接写入与越界符号链接读取', async () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), 'reeve-docker-sym-ws-'));
    const outside = mkdtempSync(path.join(os.tmpdir(), 'reeve-docker-sym-out-'));
    try {
      mkdirSync(path.join(ws, '.reeve'), { recursive: true });
      const danglingTarget = path.join(outside, 'nonexistent-docker.json');
      symlinkSync(danglingTarget, path.join(ws, '.reeve', 'docker.json'));

      await expect(saveProjectDockerConfig(ws, { endpoint: 'unix:///var/run/docker.sock' })).rejects.toThrow('符号链接');
      expect(existsSync(danglingTarget)).toBe(false);
      expect(await loadProjectDockerConfig(ws)).toBeNull();
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
