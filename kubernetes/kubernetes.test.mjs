import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { activate, deactivate, setExecRunner, slots, tools } from './index.mjs';

afterEach(async () => {
  await deactivate();
});

describe('Reeve Kubernetes 集群诊断连接器', () => {
  it('清单声明的工具与插件导出完全一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('kubernetes');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
  });

  it('通过 mock kubectl 完成上下文、Pod、日志脱敏、事件与重启校验', async () => {
    await activate({});
    setExecRunner(async (_bin, args) => {
      if (args[0] === 'config' && args[1] === 'current-context') return 'prod-cluster\n';
      if (args[0] === 'get' && args[1] === 'namespaces') {
        return JSON.stringify({ items: [{ metadata: { name: 'default' } }, { metadata: { name: 'api' } }] });
      }
      if (args[0] === 'get' && args[1] === 'pods') {
        return JSON.stringify({
          items: [
            {
              metadata: { name: 'api-0', namespace: 'default' },
              spec: { nodeName: 'node-1' },
              status: { phase: 'Running', podIP: '10.0.0.5', containerStatuses: [{ ready: true, restartCount: 2 }] },
            },
          ],
        });
      }
      if (args[0] === 'logs') return 'INFO ok\nERR Bearer secret_k8s_tok\n';
      if (args[0] === 'describe') return 'Name: api-0\nStatus: Running';
      if (args[0] === 'get' && args[1] === 'events') {
        return JSON.stringify({
          items: [
            { type: 'Normal', reason: 'Scheduled', involvedObject: { kind: 'Pod', name: 'api-0' }, message: 'ok' },
            { type: 'Warning', reason: 'BackOff', involvedObject: { kind: 'Pod', name: 'api-0' }, message: 'CrashLoop' },
          ],
        });
      }
      if (args[0] === 'rollout' && args[1] === 'restart') return 'deployment.apps/api restarted\n';
      throw new Error(`unexpected args: ${args.join(' ')}`);
    });

    const ctx = await tools.cluster_context({});
    expect(ctx.currentContext).toBe('prod-cluster');
    expect(ctx.namespaces).toEqual(['default', 'api']);

    const pods = await tools.list_pods({});
    expect(pods.pods[0].restarts).toBe(2);

    const logs = await tools.get_pod_logs({ pod: 'api-0' });
    expect(logs.logs).toContain('Bearer ***');

    const desc = await tools.describe_resource({ kind: 'pod', name: 'api-0' });
    expect(desc.output).toContain('Name: api-0');

    const events = await tools.list_events({ onlyWarnings: true });
    expect(events.count).toBe(1);
    expect(events.events[0].reason).toBe('BackOff');

    const restarted = await tools.rollout_restart({ deployment: 'api' });
    expect(restarted.ok).toBe(true);
  });

  it('拒绝以连字符开头的标志注入参数及 Secret 资源读取', async () => {
    await activate({});
    await expect(tools.get_pod_logs({ pod: '--kubeconfig=/tmp/evil' })).rejects.toThrow(/格式非法/);
    await expect(tools.describe_resource({ kind: 'secret', name: 'db-creds' })).rejects.toThrow(/Secret/);
  });

  it('校验 icon.svg、manifest.slots 声明以及侧栏面板渲染与 probe 动作', async () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.version).toBe('1.1.0');
    expect(manifest.icon).toBe('icon.svg');
    expect(manifest.slots?.[0]).toMatchObject({
      id: 'panel',
      slot: 'right_panel',
      icon: 'icon.svg',
    });

    const svgRaw = readFileSync(path.join(import.meta.dir, 'icon.svg'), 'utf8');
    expect(Buffer.byteLength(svgRaw, 'utf8')).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|foreignObject|\son[a-z]+=/i);

    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'reeve-k8s-ws-'));
    try {
      mkdirSync(path.join(tmpRoot, 'k8s'), { recursive: true });
      writeFileSync(path.join(tmpRoot, 'Chart.yaml'), 'apiVersion: v2\nname: demo\n');

      const ctx = { project: { rootPath: tmpRoot }, state: {} };
      const initial = await slots.panel.render(ctx);
      expect(initial.view?.type).toBe('column');
      expect(JSON.stringify(initial.view)).toContain('k8s/');
      expect(JSON.stringify(initial.view)).toContain('Chart.yaml');

      setExecRunner(async (_bin, args) => {
        if (args[0] === 'config' && args[1] === 'current-context') return 'staging-cluster\n';
        if (args[0] === 'get' && args[1] === 'namespaces') {
          return JSON.stringify({ items: [{ metadata: { name: 'default' } }, { metadata: { name: 'payments' } }] });
        }
        if (args[0] === 'get' && args[1] === 'pods') {
          return JSON.stringify({
            items: [
              {
                metadata: { name: 'pay-svc-0', namespace: 'payments' },
                spec: { nodeName: 'node-a' },
                status: { phase: 'Running', podIP: '10.1.0.9', containerStatuses: [{ ready: true, restartCount: 0 }] },
              },
            ],
          });
        }
        throw new Error(`unexpected: ${args.join(' ')}`);
      });

      const okRes = await slots.panel.action('probe', { namespace: 'payments' }, ctx);
      expect(okRes.state.lastProbe.ok).toBe(true);
      expect(okRes.state.lastProbe.currentContext).toBe('staging-cluster');
      expect(okRes.toast).toContain('staging-cluster');
      expect(JSON.stringify(okRes.view)).toContain('pay-svc-0');

      setExecRunner(async () => {
        throw new Error('connection refused');
      });
      const failRes = await slots.panel.action('probe', {}, { project: { rootPath: tmpRoot }, state: {} });
      expect(failRes.state.lastProbe.ok).toBe(false);
      expect(failRes.badgeText).toBe('不可达');
      expect(failRes.toast).toContain('未检测到可用的 kubectl 上下文');
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
