import { execFile } from 'node:child_process';
import dns from 'node:dns/promises';
import net from 'node:net';
import tls from 'node:tls';

function execOutput(bin, args) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: 5000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      // lsof 在无匹配行时退出码为 1 但 stdout 为空
      if (err && err.code === 'ENOENT') {
        reject(Object.assign(new Error(`未找到命令 ${bin}`), { code: 'ENOENT' }));
        return;
      }
      if (err && typeof err.code === 'number' && err.code === 1 && !String(stderr || '').trim()) {
        resolve(String(stdout || ''));
        return;
      }
      if (err && !String(stdout || '').trim()) {
        reject(new Error((stderr || err.message || '').trim()));
        return;
      }
      resolve(String(stdout || ''));
    });
  });
}

/** 解析 `lsof -F pcnPt -iTCP -sTCP:LISTEN -n -P` 机器可读输出。 */
export function parseLsofMachineOutput(raw) {
  const entries = [];
  let current = null;
  for (const line of String(raw || '').split(/\r?\n/)) {
    if (!line) continue;
    const tag = line[0];
    const val = line.slice(1);
    if (tag === 'p') {
      current = { pid: Number(val) || 0, command: '', address: '', port: 0 };
    } else if (!current) {
      continue;
    } else if (tag === 'c') {
      current.command = val;
    } else if (tag === 'n') {
      const idx = val.lastIndexOf(':');
      const host = idx > 0 ? val.slice(0, idx) : val;
      const port = idx > 0 ? Number(val.slice(idx + 1)) || 0 : 0;
      if (port > 0) {
        entries.push({
          pid: current.pid,
          command: current.command,
          protocol: 'tcp',
          address: host,
          port,
        });
      }
    }
  }
  return entries;
}

/** 解析 Linux `ss -tlnpH` 输出。 */
export function parseSsOutput(raw) {
  const entries = [];
  for (const line of String(raw || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const cols = trimmed.split(/\s+/);
    if (cols.length < 4) continue;
    const local = cols[3];
    const idx = local.lastIndexOf(':');
    const port = idx > 0 ? Number(local.slice(idx + 1)) || 0 : 0;
    if (port <= 0) continue;
    const procCol = cols.slice(5).join(' ');
    const pidMatch = procCol.match(/pid=(\d+)/);
    const cmdMatch = procCol.match(/\(\("([^"]+)"/);
    entries.push({
      pid: pidMatch ? Number(pidMatch[1]) : 0,
      command: cmdMatch ? cmdMatch[1] : '',
      protocol: 'tcp',
      address: local.slice(0, idx),
      port,
    });
  }
  return entries;
}

async function queryListeningPorts(portFilter = 0) {
  if (process.platform === 'win32') {
    const raw = await execOutput('netstat', ['-ano', '-p', 'TCP']);
    const entries = [];
    for (const line of raw.split(/\r?\n/)) {
      const m = line.trim().match(/^TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)/i);
      if (!m) continue;
      const port = Number(m[2]);
      if (portFilter && port !== portFilter) continue;
      entries.push({ pid: Number(m[3]), command: '', protocol: 'tcp', address: m[1], port });
    }
    return entries;
  }

  try {
    const args = ['-n', '-P', '-F', 'pcn'];
    if (portFilter > 0) {
      args.push(`-iTCP:${portFilter}`, '-sTCP:LISTEN');
    } else {
      args.push('-iTCP', '-sTCP:LISTEN');
    }
    const raw = await execOutput('lsof', args);
    return parseLsofMachineOutput(raw);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
    const raw = await execOutput('ss', ['-tlnpH']);
    const parsed = parseSsOutput(raw);
    return portFilter > 0 ? parsed.filter((item) => item.port === portFilter) : parsed;
  }
}

export function probeTcpConnection(host, port, timeoutMs = 3000) {
  const started = Date.now();
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let done = false;
    const finish = (reachable, error = '') => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve({
        host,
        port,
        reachable,
        latencyMs: Date.now() - started,
        error: error || undefined,
      });
    };
    socket.setTimeout(timeoutMs, () => finish(false, '连接超时'));
    socket.once('connect', () => finish(true));
    socket.once('error', (err) => finish(false, err.message));
  });
}

export function probeTlsCertificate(host, port = 443, servername = host, timeoutMs = 5000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const socket = tls.connect(
      {
        host,
        port,
        servername: net.isIP(servername) ? undefined : servername,
        rejectUnauthorized: false,
      },
      () => {
        const cert = socket.getPeerCertificate(false);
        const validTo = cert?.valid_to ? new Date(cert.valid_to) : null;
        const daysRemaining = validTo
          ? Math.floor((validTo.getTime() - Date.now()) / (24 * 3600 * 1000))
          : null;
        const out = {
          host,
          port,
          latencyMs: Date.now() - started,
          authorized: socket.authorized,
          authorizationError: socket.authorizationError || null,
          protocol: socket.getProtocol() || '',
          subject: cert?.subject || null,
          issuer: cert?.issuer || null,
          subjectAltName: cert?.subjectaltname || '',
          validFrom: cert?.valid_from || '',
          validTo: cert?.valid_to || '',
          daysRemaining,
          fingerprint256: cert?.fingerprint256 || '',
        };
        socket.end();
        resolve(out);
      }
    );
    socket.setTimeout(timeoutMs, () => {
      socket.destroy();
      reject(new Error(`TLS 探测超时（${host}:${port}）`));
    });
    socket.once('error', (err) => {
      socket.destroy();
      reject(new Error(`TLS 连接失败（${host}:${port}）：${err.message}`));
    });
  });
}

function assertSafeHost(rawHost, fieldName = 'host') {
  const host = String(rawHost || '').trim();
  if (!host) throw new Error(`请提供目标 ${fieldName}`);
  if (host.startsWith('-') || !/^[A-Za-z0-9._:\[\]-]+$/.test(host)) {
    throw new Error(`${fieldName} 格式非法`);
  }
  return host;
}

export async function activate() {}
export async function deactivate() {}

export const tools = {
  async list_listening(args = {}) {
    let portFilter = 0;
    if (args.port !== undefined && args.port !== null && args.port !== '') {
      portFilter = Number(args.port);
      if (!Number.isInteger(portFilter) || portFilter < 1 || portFilter > 65535) {
        throw new Error('端口号必须是 1..65535 的整数');
      }
    }
    const cmdFilter = String(args.command || '').trim().toLowerCase();
    const limit = Math.max(1, Math.min(Number(args.limit) || 50, 200));

    let items = await queryListeningPorts(portFilter);
    if (cmdFilter) {
      items = items.filter((item) => item.command.toLowerCase().includes(cmdFilter));
    }
    const seen = new Set();
    const deduped = [];
    for (const item of items) {
      const key = `${item.pid}:${item.address}:${item.port}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(item);
    }
    deduped.sort((a, b) => a.port - b.port || a.pid - b.pid);
    return {
      count: Math.min(deduped.length, limit),
      totalFound: deduped.length,
      listeners: deduped.slice(0, limit),
    };
  },

  async check_port(args = {}) {
    const port = Number(args.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('端口号必须是 1..65535 的整数');
    }
    const host = assertSafeHost(args.host || '127.0.0.1', 'host');
    const [listeners, tcp] = await Promise.all([
      queryListeningPorts(port).catch(() => []),
      probeTcpConnection(host, port, 1500),
    ]);
    return {
      port,
      host,
      inUse: listeners.length > 0 || tcp.reachable,
      tcpReachable: tcp.reachable,
      latencyMs: tcp.latencyMs,
      listeners,
    };
  },

  async probe_tcp(args = {}) {
    const host = assertSafeHost(args.host, 'host');
    const port = Number(args.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('端口号必须是 1..65535 的整数');
    }
    const timeoutMs = Math.max(200, Math.min(Number(args.timeoutMs) || 3000, 15000));
    return probeTcpConnection(host, port, timeoutMs);
  },

  async probe_tls(args = {}) {
    const host = assertSafeHost(args.host, 'host');
    const port = args.port !== undefined ? Number(args.port) : 443;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('端口号必须是 1..65535 的整数');
    }
    const servername = args.servername ? assertSafeHost(args.servername, 'servername') : host;
    const timeoutMs = Math.max(500, Math.min(Number(args.timeoutMs) || 5000, 15000));
    return probeTlsCertificate(host, port, servername, timeoutMs);
  },

  async dns_lookup(args = {}) {
    const hostname = assertSafeHost(args.hostname, 'hostname');
    const type = String(args.type || 'ALL').toUpperCase();

    if (type === 'ALL') {
      const addresses = await dns.lookup(hostname, { all: true });
      return { hostname, type, addresses };
    }
    if (type === 'A') return { hostname, type, records: await dns.resolve4(hostname) };
    if (type === 'AAAA') return { hostname, type, records: await dns.resolve6(hostname) };
    if (type === 'CNAME') return { hostname, type, records: await dns.resolveCname(hostname) };
    if (type === 'MX') return { hostname, type, records: await dns.resolveMx(hostname) };
    if (type === 'TXT') return { hostname, type, records: await dns.resolveTxt(hostname) };
    throw new Error(`不支持的 DNS 记录类型：${type}`);
  },
};

function describePlatformBackend() {
  if (process.platform === 'win32') {
    return { mode: 'netstat + TCP', platformLabel: 'Windows 平台' };
  }
  if (process.platform === 'darwin') {
    return { mode: 'lsof + TCP/TLS', platformLabel: 'macOS 平台' };
  }
  return { mode: 'lsof / ss + TCP', platformLabel: 'Linux / POSIX 平台' };
}

export const slots = {
  panel: {
    async render(ctx = {}) {
      const backend = describePlatformBackend();
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      const lastProbe = state.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;
      const portInput = typeof state.port === 'string' ? state.port : '';

      let badgeText = '';
      let statusBadge = { type: 'badge', text: '只读就绪', tone: 'accent' };

      if (lastProbe?.ok === true) {
        if (lastProbe.mode === 'single') {
          badgeText = lastProbe.inUse ? `:${lastProbe.targetPort} 占用` : `:${lastProbe.targetPort} 空闲`;
          statusBadge = {
            type: 'badge',
            text: lastProbe.inUse ? '端口已监听' : '端口空闲',
            tone: lastProbe.inUse ? 'warning' : 'success',
          };
        } else {
          badgeText = `${lastProbe.totalFound ?? 0} 监听`;
          statusBadge = { type: 'badge', text: '扫描完成', tone: 'success' };
        }
      } else if (lastProbe?.ok === false) {
        badgeText = '异常';
        statusBadge = { type: 'badge', text: '扫描异常', tone: 'danger' };
      }

      const primaryStat =
        lastProbe?.ok === true
          ? lastProbe.mode === 'single'
            ? {
                type: 'stat',
                label: `目标端口 :${lastProbe.targetPort}`,
                value: lastProbe.inUse ? '已被占用' : '未占用',
                meta: lastProbe.tcpReachable ? `127.0.0.1 可达 (${lastProbe.latencyMs ?? 0}ms)` : '回环未响应连接',
                tone: lastProbe.inUse ? 'warning' : 'success',
                grow: 1,
              }
            : {
                type: 'stat',
                label: '活跃监听端口',
                value: `${lastProbe.totalFound ?? 0} 个`,
                meta: `展示前 ${Array.isArray(lastProbe.items) ? lastProbe.items.length : 0} 条记录`,
                tone: 'success',
                grow: 1,
              }
          : {
              type: 'stat',
              label: '探测引擎',
              value: backend.mode,
              meta: backend.platformLabel,
              tone: 'accent',
              grow: 1,
            };

      const secondaryStat =
        lastProbe?.ok === true
          ? {
              type: 'stat',
              label: '探测模式',
              value: lastProbe.mode === 'single' ? '单端口核验' : '本机全量监听',
              meta: backend.mode,
              tone: 'accent',
              grow: 1,
            }
          : lastProbe?.ok === false
            ? {
                type: 'stat',
                label: '最近状态',
                value: '探测失败',
                meta: '请核对端口号或系统权限',
                tone: 'danger',
                grow: 1,
              }
            : {
                type: 'stat',
                label: '安全门禁',
                value: '100% 只读',
                meta: '兼容 plan 只读规划模式',
                tone: 'muted',
                grow: 1,
              };

      const probeItems = Array.isArray(lastProbe?.items) ? lastProbe.items.slice(0, 8) : [];
      let summaryChildren;
      if (lastProbe?.ok === false) {
        summaryChildren = [
          {
            type: 'text',
            text: `扫描失败：${lastProbe.error || '端口扫描执行异常'}`,
            size: 'sm',
            tone: 'danger',
          },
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
                action: item.prompt ? { type: 'insert_text', text: item.prompt } : undefined,
              }))
            : [
                {
                  type: 'empty',
                  title: lastProbe.mode === 'single' ? `端口 ${lastProbe.targetPort} 当前空闲` : '未发现活跃 TCP 监听端口',
                  subtitle: '当前筛选条件下没有检测到监听进程',
                },
              ];
      } else {
        summaryChildren = [
          {
            type: 'empty',
            title: '尚未执行端口扫描',
            subtitle: '可留空直接扫描本机监听端口，或输入端口号检测冲突详情',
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
                    { type: 'text', text: '跨平台监听端口 · TCP / TLS / DNS', size: 'xs', tone: 'muted' },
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
              type: 'row',
              gap: 8,
              align: 'center',
              children: [
                {
                  type: 'input',
                  field: 'port',
                  placeholder: '可选端口号（如 3000 / 8080）',
                  value: portInput,
                  grow: 1,
          action: { type: 'dispatch', handler: 'probe' },
                },
                {
                  type: 'button',
                  label: '立即扫描端口',
                  variant: 'primary',
                  action: { type: 'dispatch', handler: 'probe' },
                },
              ],
            },
            {
              type: 'card',
              title: lastProbe ? '最近一次端口诊断' : '监听进程概览',
              subtitle: `${backend.platformLabel} · ${backend.mode}`,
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
                      label: '列出全部监听端口',
                      variant: 'quiet',
                      action: {
                        type: 'insert_text',
                        text: '请调用 plugin_ports__list_listening 列出本机所有正在监听的 TCP 端口及所属进程。',
                      },
                    },
                    {
                      type: 'button',
                      label: '排查端口冲突',
                      variant: 'quiet',
                      action: {
                        type: 'insert_text',
                        text: '请使用 plugin_ports__check_port 检查当前项目开发端口是否被其他进程占用并给出处理建议。',
                      },
                    },
                    {
                      type: 'button',
                      label: '诊断 DNS 与 TLS',
                      variant: 'quiet',
                      action: {
                        type: 'insert_text',
                        text: '请使用端口探针插件的 dns_lookup 与 probe_tls 检查目标服务域名的解析记录及证书剩余有效期。',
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

    async action(handler, payload = {}, ctx = {}) {
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      if (handler !== 'probe') {
        const rendered = await slots.panel.render({ ...ctx, state });
        return { ...rendered, state };
      }

      const submittedPort = payload?.field === 'port' ? payload.value : payload?.port;
      const rawPort = submittedPort !== undefined ? String(submittedPort).trim() : String(state.port || '').trim();
      state.port = rawPort;
      const updatedAt = new Date().toISOString();

      try {
        if (rawPort) {
          const checkRes = await tools.check_port({ port: Number(rawPort) });
          const listeners = Array.isArray(checkRes?.listeners) ? checkRes.listeners : [];
          const items =
            listeners.length > 0
              ? listeners.slice(0, 8).map((l) => ({
                  title: `:${l.port} · ${l.command || '未知进程'}`,
                  subtitle: `监听地址 ${l.address || '*'} · PID ${l.pid || '-'}`,
                  meta: checkRes.tcpReachable ? `${checkRes.latencyMs ?? 0}ms` : '已监听',
                  tone: 'warning',
                  prompt: `请分析占用本机端口 ${l.port} 的进程 ${l.command || ''} (PID ${l.pid}) 是否与当前项目冲突。`,
                }))
              : checkRes.tcpReachable
                ? [
                    {
                      title: `127.0.0.1:${checkRes.port}`,
                      subtitle: `TCP 回环连接可达（耗时 ${checkRes.latencyMs ?? 0}ms）`,
                      meta: '可达',
                      tone: 'warning',
                      prompt: `请进一步检查本机端口 ${checkRes.port} 背后的服务响应情况。`,
                    },
                  ]
                : [];

          state.lastProbe = {
            ok: true,
            mode: 'single',
            targetPort: checkRes.port,
            inUse: Boolean(checkRes.inUse),
            tcpReachable: Boolean(checkRes.tcpReachable),
            latencyMs: checkRes.latencyMs ?? 0,
            totalFound: listeners.length,
            items,
            updatedAt,
          };
          const rendered = await slots.panel.render({ ...ctx, state });
          return {
            ...rendered,
            state,
            toast: checkRes.inUse ? `端口 ${checkRes.port} 当前已被占用` : `端口 ${checkRes.port} 当前空闲可用`,
          };
        }

        const listRes = await tools.list_listening({ limit: 8 });
        const listeners = Array.isArray(listRes?.listeners) ? listRes.listeners : [];
        const items = listeners.slice(0, 8).map((l) => ({
          title: `:${l.port} · ${l.command || '监听服务'}`,
          subtitle: `绑定地址 ${l.address || '*'} · PID ${l.pid || '-'}`,
          meta: 'LISTEN',
          tone: 'accent',
          prompt: `请调用 plugin_ports__check_port 检查端口 ${l.port}（进程 ${l.command || l.pid}）的连通状态。`,
        }));

        state.lastProbe = {
          ok: true,
          mode: 'list',
          totalFound: listRes?.totalFound ?? listeners.length,
          items,
          updatedAt,
        };
        const rendered = await slots.panel.render({ ...ctx, state });
        return {
          ...rendered,
          state,
          toast: `已发现 ${listRes?.totalFound ?? listeners.length} 个活跃监听端口`,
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
          toast: `端口扫描失败：${errMsg.slice(0, 60)}`,
        };
      }
    },
  },
};
