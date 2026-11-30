import { afterEach, describe, expect, it } from 'bun:test';
import { readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { activate, deactivate, slots, tools } from './index.mjs';

const servers = [];

function startMockArgoCD() {
  const syncCalls = [];
  const refreshModes = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.headers.authorization !== 'Bearer argocd_jwt_secret_token_999') {
        res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: 'invalid session' }));
        return;
      }
      res.setHeader('Content-Type', 'application/json');

      const sampleApp = {
        metadata: { name: 'payments-api', namespace: 'argocd' },
        spec: {
          project: 'core',
          source: { repoURL: 'https://github.com/org/gitops.git', path: 'apps/payments', targetRevision: 'main' },
          destination: { server: 'https://kubernetes.default.svc', namespace: 'payments' },
          syncPolicy: { automated: {} },
        },
        status: {
          sync: { status: 'OutOfSync', revision: 'abc1234' },
          health: { status: 'Degraded', message: 'Pod CrashLoopBackOff' },
          conditions: [{ type: 'SyncError', message: 'failed to sync Bearer argocd_jwt_secret_token_999' }],
          resources: [
            { group: 'apps', kind: 'Deployment', namespace: 'payments', name: 'payments-api', status: 'OutOfSync', health: { status: 'Degraded' } },
          ],
          history: [
            { id: 1, revision: 'old111', deployedAt: '2026-11-29T10:00:00Z', source: { repoURL: 'https://github.com/org/gitops.git', path: 'apps/payments' } },
            { id: 2, revision: 'abc1234', deployedAt: '2026-11-30T08:00:00Z', source: { repoURL: 'https://github.com/org/gitops.git', path: 'apps/payments' } },
          ],
          operationState: {
            phase: 'Failed',
            message: 'one or more tasks failed',
            startedAt: '2026-11-30T08:00:00Z',
            finishedAt: '2026-11-30T08:01:00Z',
            syncResult: {
              revision: 'abc1234',
              resources: [{ kind: 'Deployment', namespace: 'payments', name: 'payments-api', status: 'SyncFailed', message: 'image pull error' }],
            },
          },
        },
      };

      if (req.method === 'GET' && url.pathname === '/api/v1/applications') {
        res.end(
          JSON.stringify({
            items: [
              sampleApp,
              {
                metadata: { name: 'docs-site', namespace: 'argocd' },
                spec: { project: 'web', source: { repoURL: 'https://github.com/org/docs.git', path: '.' }, destination: { namespace: 'docs' } },
                status: { sync: { status: 'Synced', revision: 'def5678' }, health: { status: 'Healthy' } },
              },
            ],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/applications/payments-api') {
        const ref = url.searchParams.get('refresh');
        if (ref) refreshModes.push(ref);
        res.end(JSON.stringify(sampleApp));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/applications/payments-api/resource-tree') {
        res.end(
          JSON.stringify({
            nodes: [
              { group: 'apps', kind: 'Deployment', namespace: 'payments', name: 'payments-api', health: { status: 'Degraded', message: 'unhealthy' } },
              { group: '', kind: 'Service', namespace: 'payments', name: 'payments-svc', health: { status: 'Healthy' } },
            ],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/applications/payments-api/managed-resources') {
        res.end(
          JSON.stringify({
            items: [
              {
                group: 'apps',
                kind: 'Deployment',
                namespace: 'payments',
                name: 'payments-api',
                liveState: JSON.stringify({ apiVersion: 'apps/v1', kind: 'Deployment', spec: { replicas: 1 } }),
                targetState: JSON.stringify({ apiVersion: 'apps/v1', kind: 'Deployment', spec: { replicas: 3 } }),
              },
              {
                group: '',
                kind: 'Secret',
                namespace: 'payments',
                name: 'payments-secret',
                liveState: JSON.stringify({ kind: 'Secret', data: { KEY: 'OLD_SECRET_RAW_VALUE' } }),
                targetState: JSON.stringify({ kind: 'Secret', data: { KEY: 'NEW_SECRET_RAW_VALUE' } }),
              },
            ],
          }),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/applications/payments-api/sync') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        syncCalls.push(body);
        res.end(
          JSON.stringify({
            status: {
              sync: { status: body.dryRun ? 'OutOfSync' : 'Synced' },
              health: { status: 'Progressing' },
              operationState: { phase: body.dryRun ? 'Succeeded' : 'Running', message: 'sync started' },
            },
          }),
        );
        return;
      }
      res.writeHead(404).end(JSON.stringify({ message: `not found: ${url.pathname}` }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      servers.push(server);
      resolve({ url: `http://127.0.0.1:${server.address().port}`, syncCalls, refreshModes });
    });
  });
}

afterEach(async () => {
  await deactivate();
  delete process.env.ARGOCD_SERVER;
  delete process.env.ARGOCD_URL;
  delete process.env.ARGOCD_AUTH_TOKEN;
  delete process.env.ARGOCD_TOKEN;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve ArgoCD GitOps 交付诊断插件', () => {
  it('清单声明、readOnly 分级、图标与插槽 order 一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('argocd');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.engines.reeve).toBe('>=0.1.020');
    expect(manifest.slots[0]).toMatchObject({ id: 'panel', slot: 'right_panel', order: 72, icon: 'icon.svg' });
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());

    const writeTools = new Set(['refresh_application', 'sync_application']);
    for (const tool of manifest.tools) {
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(tool.readOnly).toBe(!writeTools.has(tool.name));
    }

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|<foreignObject|<image|\son[a-z]+\s*=|javascript:/i);
  });

  it('完整支持应用巡检、资源树与 Secret 脱敏 Diff、同步历史以及受控 Refresh / Sync', async () => {
    const mock = await startMockArgoCD();
    process.env.ARGOCD_SERVER = mock.url;
    process.env.ARGOCD_AUTH_TOKEN = 'argocd_jwt_secret_token_999';
    await activate({});

    const list = await tools.list_applications({ onlyAbnormal: true });
    expect(list.total).toBe(1);
    expect(list.outOfSyncCount).toBe(1);
    expect(list.degradedCount).toBe(1);

    const detail = await tools.get_application({ name: 'payments-api' });
    expect(detail.autoSyncEnabled).toBe(true);
    expect(JSON.stringify(detail)).not.toContain('argocd_jwt_secret_token_999');

    const diff = await tools.get_resource_tree_diff({ name: 'payments-api' });
    expect(diff.unhealthyNodeCount).toBe(1);
    expect(diff.driftedCount).toBe(2);
    const secretDiff = diff.diffs.find((d) => d.kind === 'Secret');
    expect(secretDiff.diffSummary).toBe('[Secret Diff Redacted]');
    expect(JSON.stringify(diff)).not.toContain('OLD_SECRET_RAW_VALUE');
    expect(JSON.stringify(diff)).not.toContain('NEW_SECRET_RAW_VALUE');

    const history = await tools.get_sync_history({ name: 'payments-api' });
    expect(history.historyCount).toBe(2);
    expect(history.history[0].revision).toBe('abc1234');
    expect(history.latestOperation.phase).toBe('Failed');

    const refreshed = await tools.refresh_application({ name: 'payments-api', mode: 'hard' });
    expect(refreshed.refreshed).toBe(true);
    expect(mock.refreshModes).toEqual(['hard']);

    // dryRun 无需二次确认
    const drySync = await tools.sync_application({ name: 'payments-api', dryRun: true });
    expect(drySync.triggered).toBe(true);
    expect(drySync.dryRun).toBe(true);

    // 真实 sync 缺少二次确认被拦截
    await expect(tools.sync_application({ name: 'payments-api', dryRun: false })).rejects.toThrow(/安全拦截/);
    const realSync = await tools.sync_application({
      name: 'payments-api',
      confirmAppName: 'payments-api',
      dryRun: false,
      prune: false,
    });
    expect(realSync.triggered).toBe(true);
    expect(mock.syncCalls.length).toBe(2);
  });

  it('拦截 SSRF 地址、HTTP 200 非 JSON 响应并兼容 204，且侧栏渲染脱敏零阻塞', async () => {
    process.env.ARGOCD_AUTH_TOKEN = 'argocd_jwt_secret_token_999';
    for (const badUrl of [
      'https://169.254.169.254',
      'https://100.100.100.200',
      'https://metadata.google.internal',
      'https://metadata.goog',
      'https://0.0.0.0',
      'https://[::]',
      'https://[fe80::1]',
      'https://[::ffff:169.254.169.254]',
    ]) {
      process.env.ARGOCD_SERVER = badUrl;
      await expect(tools.list_applications({})).rejects.toThrow(/元数据地址|保留地址/);
    }

    let mode = 'html';
    const srv = http.createServer((_req, res) => {
      if (mode === '204') {
        res.writeHead(204).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>ArgoCD Login</html>');
    });
    const baseUrl = await new Promise((resolve) => {
      srv.listen(0, '127.0.0.1', () => {
        servers.push(srv);
        resolve(`http://127.0.0.1:${srv.address().port}`);
      });
    });
    process.env.ARGOCD_SERVER = baseUrl;
    await expect(tools.list_applications({})).rejects.toThrow(/非 JSON/);

    mode = '204';
    const emptyRes = await tools.list_applications({});
    expect(emptyRes.applications).toEqual([]);

    const mock = await startMockArgoCD();
    process.env.ARGOCD_SERVER = mock.url;
    const initial = await slots.panel.render({ state: {} });
    expect(initial.badgeText).toBe('已配置');

    const probed = await slots.panel.action('probe', {}, { state: {} });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.badgeText).toBe('1 降级');
    expect(JSON.stringify(probed)).not.toContain('argocd_jwt_secret_token_999');
  });
});
