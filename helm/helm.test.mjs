import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { activate, deactivate, setExecRunner, slots, tools } from './index.mjs';

const tempDirs = [];

function makeTempDir(prefix = 'reeve-helm-') {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await deactivate();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Reeve Helm Chart 与发布审计插件', () => {
  it('清单声明、图标、插槽 order 与工具导出一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('helm');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.engines.reeve).toBe('>=0.1.020');
    expect(manifest.slots[0]).toMatchObject({ id: 'panel', slot: 'right_panel', order: 71, icon: 'icon.svg' });
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    for (const tool of manifest.tools) {
      expect(tool.readOnly).toBe(true);
      expect(tool.inputSchema.additionalProperties).toBe(false);
    }

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|<foreignObject|<image|\son[a-z]+\s*=|javascript:/i);
  });

  it('零依赖本地 Chart.yaml / values.yaml 静态检查并脱敏硬编码风险与拦截越界符号链接', async () => {
    const root = makeTempDir('reeve-helm-ws-');
    const outside = makeTempDir('reeve-helm-out-');
    const chartDir = path.join(root, 'charts', 'api');
    mkdirSync(path.join(chartDir, 'templates'), { recursive: true });

    writeFileSync(
      path.join(chartDir, 'Chart.yaml'),
      `apiVersion: v2
name: api-service
version: 1.2.0
appVersion: "2.4.1"
type: application
dependencies:
  - name: redis
    version: "*"
    repository: https://charts.bitnami.com/bitnami
`,
    );
    writeFileSync(
      path.join(chartDir, 'values.yaml'),
      `image:
  repository: ghcr.io/demo/api
  tag: latest
auth:
  jwtSecret: "super_hardcoded_helm_secret_12345"
`,
    );
    writeFileSync(path.join(chartDir, 'templates', 'deployment.yaml'), 'kind: Deployment\n');
    writeFileSync(path.join(outside, 'Chart.yaml'), 'apiVersion: v2\nname: evil\n');
    symlinkSync(outside, path.join(root, 'escape-chart'));

    const ctx = { project: { rootPath: root } };
    await activate(ctx);

    const res = await tools.inspect_local_chart({}, ctx);
    expect(res.found).toBe(true);
    expect(res.chart.name).toBe('api-service');
    expect(res.findings.some((f) => f.code === 'MISSING_CHART_LOCK')).toBe(true);
    expect(res.findings.some((f) => f.code === 'LATEST_IMAGE_TAG')).toBe(true);
    expect(res.findings.some((f) => f.code === 'HARDCODED_VALUES_SECRET')).toBe(true);
    expect(JSON.stringify(res)).not.toContain('super_hardcoded_helm_secret_12345');

    await expect(tools.inspect_local_chart({ chartPath: '../outside' }, ctx)).rejects.toThrow(/工作区之外/);
    await expect(tools.inspect_local_chart({ chartPath: 'escape-chart' }, ctx)).rejects.toThrow(/符号链接/);

    // 侧栏渲染与 probe
    const initial = await slots.panel.render({ project: { rootPath: root }, state: {} });
    expect(JSON.stringify(initial.view)).toContain('charts/api/Chart.yaml');
    const probed = await slots.panel.action('probe', { chartPath: 'charts/api' }, { project: { rootPath: root }, state: {} });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.highFindings).toBe(1);
    expect(JSON.stringify(probed)).not.toContain('super_hardcoded_helm_secret_12345');
  });

  it('通过 mock helm CLI 验证 Releases、历史修订、Values 自动脱敏、lint 与 Secret 脱敏模板渲染', async () => {
    const root = makeTempDir();
    mkdirSync(path.join(root, 'charts', 'api'), { recursive: true });
    const ctx = { project: { rootPath: root } };
    await activate(ctx);

    setExecRunner(async (_bin, args) => {
      if (args[0] === 'list') {
        return JSON.stringify([
          { name: 'api', namespace: 'prod', revision: '5', status: 'deployed', chart: 'api-1.2.0', app_version: '2.4.1' },
          { name: 'worker', namespace: 'prod', revision: '2', status: 'failed', chart: 'worker-0.9.0', app_version: '1.0.0' },
        ]);
      }
      if (args[0] === 'history') {
        return JSON.stringify([
          { revision: 4, status: 'superseded', chart: 'api-1.1.0', description: 'Upgrade complete' },
          { revision: 5, status: 'deployed', chart: 'api-1.2.0', description: 'Bearer secret_tok_999' },
        ]);
      }
      if (args[0] === 'get' && args[1] === 'values') {
        return JSON.stringify({
          replicaCount: 3,
          database: {
            host: 'pg.internal',
            password: 'pg_secret_password_888',
            dsn: 'postgres://user:pass_hidden@pg.internal:5432/app',
          },
          tls: { 'tls.key': 'PRIVATE_KEY_RAW_CONTENT' },
        });
      }
      if (args[0] === 'lint') {
        return '[INFO] Chart.yaml: icon is recommended\n[WARNING] templates/: missing helper\n1 chart(s) linted, 0 chart(s) failed\n';
      }
      if (args[0] === 'template') {
        return `---
apiVersion: v1
kind: Secret
metadata:
  name: api-secret
  namespace: prod
data:
  API_TOKEN: c2VjcmV0X3Rva2VuXzEyMw==
stringData:
  DB_PASSWORD: plain_secret_password_777
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: api-deploy
  namespace: prod
spec:
  replicas: 2
`;
      }
      throw new Error(`unexpected helm ${args.join(' ')}`);
    });

    const releases = await tools.list_releases({ namespace: 'prod' }, ctx);
    expect(releases.count).toBe(2);
    expect(releases.abnormalCount).toBe(1);

    const hist = await tools.release_history({ release: 'api', namespace: 'prod' }, ctx);
    expect(hist.count).toBe(2);
    expect(hist.revisions[1].description).not.toContain('secret_tok_999');

    const vals = await tools.get_release_values({ release: 'api', namespace: 'prod' }, ctx);
    expect(vals.redacted).toBe(true);
    expect(vals.redactedKeysCount).toBe(3);
    expect(JSON.stringify(vals)).not.toContain('pg_secret_password_888');
    expect(JSON.stringify(vals)).not.toContain('pass_hidden');
    expect(JSON.stringify(vals)).not.toContain('PRIVATE_KEY_RAW_CONTENT');

    const lint = await tools.lint_chart({ chartPath: 'charts/api' }, ctx);
    expect(lint.passed).toBe(true);
    expect(lint.warningCount).toBe(1);

    const rendered = await tools.render_template({ releaseName: 'preview', chartPath: 'charts/api' }, ctx);
    expect(rendered.resourceCount).toBe(2);
    expect(rendered.redactedSecretDocs).toBe(1);
    expect(rendered.manifestPreview).not.toContain('c2VjcmV0X3Rva2VuXzEyMw==');
    expect(rendered.manifestPreview).not.toContain('plain_secret_password_777');
    expect(rendered.manifestPreview).toContain('"[REDACTED]"');

    await expect(tools.get_release_values({ release: '--kubeconfig=/etc/passwd' }, ctx)).rejects.toThrow(/格式非法/);
  });
});
