import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

let customExecRunner = null;

/** 仅用于单测注入 mock kubectl 执行器。 */
export function setExecRunner(fn) {
  customExecRunner = fn || null;
}

function redactText(text) {
  return String(text || '')
    .replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]+/gi, '$1***')
    .replace(/((?:token|api[_-]?key|secret|password)\s*[=:]\s*)[^\s'",;]+/gi, '$1***');
}

function runKubectl(args) {
  if (customExecRunner) {
    return customExecRunner('kubectl', args);
  }
  return new Promise((resolve, reject) => {
    execFile('kubectl', args, { timeout: 15_000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(redactText((stderr || err.message || 'kubectl 执行失败').trim())));
        return;
      }
      resolve(String(stdout || ''));
    });
  });
}

const ALLOWED_DESCRIBE_KINDS = new Set([
  'pod',
  'pods',
  'po',
  'deployment',
  'deployments',
  'deploy',
  'service',
  'services',
  'svc',
  'statefulset',
  'statefulsets',
  'sts',
  'daemonset',
  'daemonsets',
  'ds',
  'replicaset',
  'replicasets',
  'rs',
  'job',
  'jobs',
  'cronjob',
  'cronjobs',
  'cj',
  'ingress',
  'ingresses',
  'ing',
  'configmap',
  'configmaps',
  'cm',
  'node',
  'nodes',
  'no',
  'namespace',
  'namespaces',
  'ns',
  'persistentvolumeclaim',
  'persistentvolumeclaims',
  'pvc',
  'persistentvolume',
  'persistentvolumes',
  'pv',
  'serviceaccount',
  'serviceaccounts',
  'sa',
  'horizontalpodautoscaler',
  'horizontalpodautoscalers',
  'hpa',
  'endpoints',
  'ep',
]);

function assertSafeKubeToken(value, fieldName, { allowSlash = false } = {}) {
  const s = String(value || '').trim();
  if (!s) throw new Error(`${fieldName} 不能为空`);
  if (s.startsWith('-') || /\s/.test(s)) {
    throw new Error(`${fieldName} 格式非法：禁止以 '-' 开头或包含空白字符`);
  }
  const re = allowSlash ? /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,252}$/ : /^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$/;
  if (!re.test(s)) {
    throw new Error(`${fieldName} 格式非法：包含不允许的特殊字符`);
  }
  return s;
}

function appendScopeArgs(baseArgs, opts = {}) {
  const out = [...baseArgs];
  if (opts.context) out.push('--context', assertSafeKubeToken(opts.context, 'context', { allowSlash: true }));
  if (opts.namespace === 'all') out.push('--all-namespaces');
  else if (opts.namespace) out.push('-n', assertSafeKubeToken(opts.namespace, 'namespace'));
  return out;
}

export async function activate() {}
export async function deactivate() {
  customExecRunner = null;
}

export const tools = {
  async cluster_context(args = {}) {
    const ctxArgs = args.context
      ? ['--context', assertSafeKubeToken(args.context, 'context', { allowSlash: true })]
      : [];
    const [current, nsRaw] = await Promise.all([
      runKubectl(['config', 'current-context', ...ctxArgs]).then((s) => s.trim()).catch(() => ''),
      runKubectl(['get', 'namespaces', '-o', 'json', ...ctxArgs]).then((s) => JSON.parse(s)).catch(() => null),
    ]);
    const namespaces = Array.isArray(nsRaw?.items) ? nsRaw.items.map((n) => n.metadata?.name).filter(Boolean) : [];
    return {
      currentContext: current || null,
      namespaces,
    };
  },

  async list_pods(args = {}) {
    const cmdArgs = appendScopeArgs(['get', 'pods', '-o', 'json'], {
      context: args.context,
      namespace: args.namespace || 'default',
    });
    if (args.selector) {
      const sel = String(args.selector).trim();
      if (sel.startsWith('-') || /[\r\n\0]/.test(sel)) {
        throw new Error('selector 格式非法');
      }
      cmdArgs.push('-l', sel);
    }
    const data = JSON.parse(await runKubectl(cmdArgs));
    const items = Array.isArray(data?.items) ? data.items : [];
    return {
      count: items.length,
      pods: items.map((p) => {
        const statuses = Array.isArray(p.status?.containerStatuses) ? p.status.containerStatuses : [];
        const restarts = statuses.reduce((sum, c) => sum + (Number(c.restartCount) || 0), 0);
        const readyCount = statuses.filter((c) => c.ready).length;
        return {
          name: p.metadata?.name,
          namespace: p.metadata?.namespace,
          phase: p.status?.phase || null,
          ready: `${readyCount}/${statuses.length}`,
          restarts,
          nodeName: p.spec?.nodeName || null,
          podIP: p.status?.podIP || null,
        };
      }),
    };
  },

  async get_pod_logs(args = {}) {
    const pod = assertSafeKubeToken(args.pod, 'pod');
    const tail = Math.min(Math.max(Number(args.tailLines) || 120, 1), 1000);
    const cmdArgs = appendScopeArgs(['logs', pod, `--tail=${tail}`], {
      context: args.context,
      namespace: args.namespace || 'default',
    });
    if (args.container) cmdArgs.push('-c', assertSafeKubeToken(args.container, 'container'));
    if (args.previous) cmdArgs.push('--previous');
    const logs = await runKubectl(cmdArgs);
    return {
      pod,
      namespace: args.namespace || 'default',
      logs: redactText(logs).slice(-16_000),
    };
  },

  async describe_resource(args = {}) {
    const kind = assertSafeKubeToken(args.kind, 'kind').toLowerCase();
    const name = assertSafeKubeToken(args.name, 'name');
    if (kind === 'secret' || kind === 'secrets' || kind === 'se' || kind.startsWith('secret.')) {
      throw new Error('出于安全限制，禁止通过 describe_resource 读取 Secret 资源');
    }
    if (!ALLOWED_DESCRIBE_KINDS.has(kind)) {
      throw new Error(`出于安全限制，describe_resource 不支持资源类型：${kind}`);
    }
    const cmdArgs = appendScopeArgs(['describe', kind, name], {
      context: args.context,
      namespace: kind === 'node' || kind === 'nodes' || kind === 'no' ? undefined : args.namespace || 'default',
    });
    const out = await runKubectl(cmdArgs);
    return {
      kind,
      name,
      output: redactText(out).slice(0, 16_000),
    };
  },

  async list_events(args = {}) {
    const cmdArgs = appendScopeArgs(['get', 'events', '--sort-by=.lastTimestamp', '-o', 'json'], {
      context: args.context,
      namespace: args.namespace || 'default',
    });
    const data = JSON.parse(await runKubectl(cmdArgs));
    let items = Array.isArray(data?.items) ? data.items : [];
    if (args.onlyWarnings) {
      items = items.filter((e) => e.type === 'Warning');
    }
    return {
      count: items.length,
      events: items.slice(-50).map((e) => ({
        type: e.type,
        reason: e.reason,
        object: `${e.involvedObject?.kind || ''}/${e.involvedObject?.name || ''}`,
        message: redactText(e.message),
        count: e.count ?? 1,
        lastTimestamp: e.lastTimestamp || e.eventTime || null,
      })),
    };
  },

  async rollout_restart(args = {}) {
    const deployment = assertSafeKubeToken(args.deployment, 'deployment');
    const cmdArgs = appendScopeArgs(['rollout', 'restart', `deployment/${deployment}`], {
      context: args.context,
      namespace: args.namespace || 'default',
    });
    const out = await runKubectl(cmdArgs);
    return {
      ok: true,
      deployment,
      namespace: args.namespace || 'default',
      message: out.trim(),
    };
  },
};

const KUBE_WORKSPACE_CANDIDATES = [
  'k8s',
  'kubernetes',
  'manifests',
  'deploy',
  'helm',
  'Chart.yaml',
  'kustomization.yaml',
  'skaffold.yaml',
];

/** 极速检查工作区 K8s/Helm 编排清单与本机 kubeconfig 文件存在性（无子进程开销）。 */
async function inspectKubeWorkspace(rootPath) {
  const manifestChecks = rootPath
    ? await Promise.all(
        KUBE_WORKSPACE_CANDIDATES.map(async (relPath) => {
          try {
            const info = await stat(path.join(rootPath, relPath));
            if (info.isFile() || info.isDirectory()) {
              return info.isDirectory() ? `${relPath}/` : relPath;
            }
            return null;
          } catch {
            return null;
          }
        })
      )
    : [];
  const manifests = manifestChecks.filter(Boolean);

  const envKubeconfig = String(process.env.KUBECONFIG || '').trim();
  const candidateConfig = envKubeconfig
    ? envKubeconfig.split(path.delimiter).map((s) => s.trim()).find(Boolean) || ''
    : path.join(os.homedir(), '.kube', 'config');

  let hasKubeconfig = false;
  if (candidateConfig) {
    try {
      const info = await stat(candidateConfig);
      hasKubeconfig = info.isFile();
    } catch {
      hasKubeconfig = false;
    }
  }

  return {
    manifests,
    hasKubeconfig,
    kubeconfigSource: envKubeconfig ? 'KUBECONFIG' : '~/.kube/config',
  };
}

export const slots = {
  panel: {
    async render(ctx = {}) {
      const rootPath = ctx?.project?.rootPath || '';
      const ws = await inspectKubeWorkspace(rootPath);
      const state = ctx?.state && typeof ctx.state === 'object' ? { ...ctx.state } : {};
      const lastProbe = state.lastProbe && typeof state.lastProbe === 'object' ? state.lastProbe : null;
      const namespaceInput = typeof state.namespace === 'string' ? state.namespace : '';

      let badgeText = '';
      let statusBadge = {
        type: 'badge',
        text: ws.hasKubeconfig ? '已配凭据' : '待检测',
        tone: ws.hasKubeconfig ? 'accent' : 'neutral',
      };

      if (lastProbe?.ok === true) {
        badgeText = lastProbe.currentContext ? String(lastProbe.currentContext).slice(0, 16) : '已就绪';
        statusBadge = { type: 'badge', text: '集群可达', tone: 'success' };
      } else if (lastProbe?.ok === false) {
        badgeText = '不可达';
        statusBadge = { type: 'badge', text: '连接异常', tone: 'danger' };
      } else if (ws.manifests.length > 0) {
        badgeText = `${ws.manifests.length} 清单`;
      }

      const primaryStat =
        lastProbe?.ok === true
          ? {
              type: 'stat',
              label: '当前上下文',
              value: lastProbe.currentContext || '默认集群',
              meta: `可用命名空间 ${lastProbe.namespaceCount ?? 0} 个`,
              tone: 'success',
              grow: 1,
            }
          : {
              type: 'stat',
              label: '工作区编排',
              value: `${ws.manifests.length} 项`,
              meta: ws.manifests.length > 0 ? ws.manifests.slice(0, 2).join('、') : '未发现 K8s/Helm 目录',
              tone: ws.manifests.length > 0 ? 'accent' : 'neutral',
              grow: 1,
            };

      const secondaryStat =
        lastProbe?.ok === true
          ? {
              type: 'stat',
              label: `Pod 概览 (${lastProbe.namespace || 'default'})`,
              value: lastProbe.podCount !== null && lastProbe.podCount !== undefined ? `${lastProbe.podCount} 个` : `${lastProbe.namespaceCount ?? 0} NS`,
              meta: lastProbe.abnormalPods > 0 ? `${lastProbe.abnormalPods} 个需关注` : '工作负载状态已同步',
              tone: lastProbe.abnormalPods > 0 ? 'warning' : 'accent',
              grow: 1,
            }
          : lastProbe?.ok === false
            ? {
                type: 'stat',
                label: 'Kubeconfig',
                value: ws.hasKubeconfig ? '已就绪' : '未检出',
                meta: ws.kubeconfigSource,
                tone: 'danger',
                grow: 1,
              }
            : {
                type: 'stat',
                label: 'Kubeconfig',
                value: ws.hasKubeconfig ? '已检测到' : '未检测到',
                meta: ws.kubeconfigSource,
                tone: ws.hasKubeconfig ? 'success' : 'muted',
                grow: 1,
              };

      const probeItems = Array.isArray(lastProbe?.items) ? lastProbe.items.slice(0, 8) : [];
      const manifestItems = ws.manifests.slice(0, 8).map((entry) => ({
        type: 'list_item',
        title: entry,
        subtitle: entry.includes('Chart') || entry.includes('helm') ? 'Helm Chart 部署清单' : 'Kubernetes 资源编排目录/文件',
        meta: '工作区',
        tone: 'accent',
        action: {
          type: 'insert_text',
          text: `请结合工作区中的 ${entry} 审查 Kubernetes 资源配置并对照集群运行状态。`,
        },
      }));

      let summaryChildren;
      if (lastProbe?.ok === false) {
        summaryChildren = [
          {
            type: 'text',
            text: `诊断失败：${lastProbe.error || '无法连接 Kubernetes 集群'}`,
            size: 'sm',
            tone: 'danger',
          },
          ...manifestItems.slice(0, 6),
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
                  title: '命名空间暂无 Pod',
                  subtitle: `上下文 ${lastProbe.currentContext || '默认'} 下暂无可见资源`,
                },
              ];
      } else {
        summaryChildren =
          manifestItems.length > 0
            ? manifestItems
            : [
                {
                  type: 'empty',
                  title: '尚未执行集群探测',
                  subtitle: '点击「立即诊断集群上下文」检查活跃上下文、命名空间与 Pod 状态',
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
                    { type: 'text', text: 'kubectl 上下文 · Pod 与事件诊断', size: 'xs', tone: 'muted' },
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
                  field: 'namespace',
                  placeholder: '命名空间（默认 default）',
                  value: namespaceInput,
                  grow: 1,
          action: { type: 'dispatch', handler: 'probe' },
                },
                {
                  type: 'button',
                  label: '立即诊断集群上下文',
                  variant: 'primary',
                  action: { type: 'dispatch', handler: 'probe' },
                },
              ],
            },
            {
              type: 'card',
              title: lastProbe ? '最近一次集群诊断' : '本地编排清单特征',
              subtitle: lastProbe?.currentContext ? `Context: ${lastProbe.currentContext}` : '零子进程首屏快速扫描',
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
                      label: '排查异常 Pod',
                      variant: 'quiet',
                      action: {
                        type: 'insert_text',
                        text: '请调用 plugin_kubernetes__list_pods 检查异常状态或频繁重启的 Pod，并定位根因。',
                      },
                    },
                    {
                      type: 'button',
                      label: '检索 Warning 事件',
                      variant: 'quiet',
                      action: {
                        type: 'insert_text',
                        text: '请调用 plugin_kubernetes__list_events（开启 onlyWarnings: true）汇总最近的集群告警事件。',
                      },
                    },
                    {
                      type: 'button',
                      label: '查看崩溃前日志',
                      variant: 'quiet',
                      action: {
                        type: 'insert_text',
                        text: '请对 CrashLoopBackOff 状态的 Pod 调用 plugin_kubernetes__get_pod_logs（previous: true）分析崩溃堆栈。',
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

      const submittedNs = payload?.field === 'namespace' ? payload.value : payload?.namespace;
      const rawNs = submittedNs !== undefined ? String(submittedNs).trim() : String(state.namespace || '').trim();
      state.namespace = rawNs;
      const targetNs = rawNs || 'default';
      const updatedAt = new Date().toISOString();

      try {
        const cluster = await tools.cluster_context({});
        const namespaces = Array.isArray(cluster?.namespaces) ? cluster.namespaces : [];
        const currentContext = cluster?.currentContext || '';

        if (!currentContext && namespaces.length === 0) {
          const errMsg = '未检测到可用的 kubectl 上下文或集群当前不可达';
          state.lastProbe = {
            ok: false,
            error: errMsg,
            updatedAt,
          };
          const rendered = await slots.panel.render({ ...ctx, state });
          return {
            ...rendered,
            state,
            toast: errMsg,
          };
        }

        let podCount = null;
        let abnormalPods = 0;
        let items = [];

        try {
          const podsRes = await tools.list_pods({ namespace: targetNs });
          if (Array.isArray(podsRes?.pods)) {
            podCount = podsRes.count ?? podsRes.pods.length;
            abnormalPods = podsRes.pods.filter((p) => p.phase !== 'Running' && p.phase !== 'Succeeded').length;
            items = podsRes.pods.slice(0, 8).map((p) => {
              const healthy = p.phase === 'Running' || p.phase === 'Succeeded';
              const tone = !healthy ? 'danger' : p.restarts > 0 ? 'warning' : 'success';
              return {
                title: p.name || 'unknown-pod',
                subtitle: `NS: ${p.namespace || targetNs} · 就绪 ${p.ready || '-'} · 重启 ${p.restarts ?? 0} 次`,
                meta: p.phase || 'Unknown',
                tone,
                prompt: `请使用 Kubernetes 插件查看命名空间 ${p.namespace || targetNs} 下 Pod ${p.name} 的 describe 详情与最近日志。`,
              };
            });
          }
        } catch {
          // 若当前权限或单测 mock 未覆盖 pods 查询，降级展示命名空间列表
        }

        if (items.length === 0) {
          items = namespaces.slice(0, 8).map((ns) => ({
            title: ns,
            subtitle: `集群上下文：${currentContext || '默认'}`,
            meta: 'Namespace',
            tone: ns === targetNs ? 'accent' : 'default',
            prompt: `请调用 plugin_kubernetes__list_pods 查看命名空间 ${ns} 下的所有 Pod 状态。`,
          }));
        }

        state.lastProbe = {
          ok: true,
          currentContext: currentContext || '默认上下文',
          namespaceCount: namespaces.length,
          namespace: targetNs,
          podCount,
          abnormalPods,
          items: items.slice(0, 8),
          updatedAt,
        };
        const rendered = await slots.panel.render({ ...ctx, state });
        return {
          ...rendered,
          state,
          toast: `已连接集群上下文 ${currentContext || '默认'}（命名空间 ${namespaces.length} 个）`,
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
          toast: `K8s 诊断失败：${errMsg.slice(0, 60)}`,
        };
      }
    },
  },
};
