import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { activate, deactivate, setExecRunner, slots, tools } from './index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const servers = [];

function startMockGcpServer(captured = []) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyRaw = Buffer.concat(chunks).toString('utf8');
      captured.push({
        method: req.method,
        path: url.pathname,
        query: url.search,
        auth: req.headers.authorization || '',
        bodyRaw,
      });

      res.setHeader('Content-Type', 'application/json');
      if (req.headers.authorization !== 'Bearer ya29.gcp_test_secret_token') {
        res.writeHead(401).end(JSON.stringify({ error: { code: 401, message: 'Invalid Credentials' } }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/tokeninfo') {
        res.end(
          JSON.stringify({
            email: 'sre-bot@demo-proj.iam.gserviceaccount.com',
            expires_in: '3599',
            scope: 'https://www.googleapis.com/auth/cloud-platform',
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v3/projects/demo-proj') {
        res.end(
          JSON.stringify({
            name: 'projects/9988776655',
            projectId: 'demo-proj',
            displayName: 'Demo Prod',
            state: 'ACTIVE',
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v2/projects/demo-proj/locations/-/services') {
        res.end(
          JSON.stringify({
            services: [
              {
                name: 'projects/demo-proj/locations/us-central1/services/billing-api',
                uri: 'https://billing-api-xyz.a.run.app',
                latestReadyRevision: 'projects/demo-proj/locations/us-central1/services/billing-api/revisions/billing-api-00012',
                latestCreatedRevision: 'projects/demo-proj/locations/us-central1/services/billing-api/revisions/billing-api-00012',
                updateTime: '2026-11-30T06:00:00Z',
                conditions: [{ type: 'Ready', state: 'CONDITION_SUCCEEDED' }],
              },
            ],
          }),
        );
        return;
      }

      if (
        req.method === 'GET' &&
        url.pathname === '/v2/projects/demo-proj/locations/us-central1/services/billing-api/revisions'
      ) {
        res.end(
          JSON.stringify({
            revisions: [
              {
                name: 'projects/demo-proj/locations/us-central1/services/billing-api/revisions/billing-api-00012',
                service: 'projects/demo-proj/locations/us-central1/services/billing-api',
                containers: [{ image: 'gcr.io/demo-proj/billing:v12' }],
                conditions: [{ type: 'Ready', state: 'CONDITION_SUCCEEDED' }],
                createTime: '2026-11-30T05:55:00Z',
              },
            ],
          }),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v2/entries:list') {
        res.end(
          JSON.stringify({
            entries: [
              {
                insertId: 'log-1',
                timestamp: '2026-11-30T08:10:00Z',
                severity: 'ERROR',
                logName: 'projects/demo-proj/logs/run.googleapis.com%2Fstderr',
                resource: { type: 'cloud_run_revision' },
                textPayload: 'Request failed with Bearer ya29.gcp_test_secret_token and access_token=leak123',
              },
            ],
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/projects/demo-proj/locations/-/clusters') {
        res.end(
          JSON.stringify({
            clusters: [
              {
                name: 'prod-gke-main',
                location: 'us-central1',
                status: 'RUNNING',
                currentMasterVersion: '1.31.2-gke.100',
                currentNodeCount: 6,
                endpoint: '34.120.1.10',
                autopilot: { enabled: true },
              },
            ],
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/compute/v1/projects/demo-proj/aggregated/instances') {
        res.end(
          JSON.stringify({
            items: {
              'zones/us-central1-a': {
                instances: [
                  {
                    id: '100001',
                    name: 'worker-vm-01',
                    zone: 'https://www.googleapis.com/compute/v1/projects/demo-proj/zones/us-central1-a',
                    machineType: 'https://www.googleapis.com/compute/v1/projects/demo-proj/zones/us-central1-a/machineTypes/e2-standard-4',
                    status: 'RUNNING',
                    networkInterfaces: [
                      {
                        networkIP: '10.128.0.5',
                        accessConfigs: [{ natIP: '34.120.2.20' }],
                      },
                    ],
                  },
                ],
              },
            },
          }),
        );
        return;
      }

      res.writeHead(404).end(JSON.stringify({ error: { message: 'Not Found' } }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      servers.push(server);
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

afterEach(async () => {
  await deactivate();
  setExecRunner(null);
  for (const key of [
    'GCP_ACCESS_TOKEN',
    'GOOGLE_CLOUD_ACCESS_TOKEN',
    'GCP_PROJECT',
    'GOOGLE_CLOUD_PROJECT',
    'GCLOUD_PROJECT',
    'GCP_REGION',
    'GOOGLE_CLOUD_REGION',
    'GCP_ZONE',
    'GCP_API_BASE_URL',
    'GCP_OAUTH_BASE_URL',
    'GCP_CRM_BASE_URL',
    'GCP_RUN_BASE_URL',
    'GCP_LOGGING_BASE_URL',
    'GCP_CONTAINER_BASE_URL',
    'GCP_COMPUTE_BASE_URL',
  ]) {
    delete process.env[key];
  }
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve GCP 双路径诊断连接器', () => {
  it('清单声明、图标合规性与插件导出完全一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(__dirname, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('gcp');
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.slots[0].order).toBe(74);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    expect(manifest.slots.map((s) => s.id)).toEqual(Object.keys(slots));
    for (const tool of manifest.tools) {
      expect(typeof tool.readOnly).toBe('boolean');
      expect(tool.inputSchema.additionalProperties).toBe(false);
    }
    const svg = readFileSync(path.join(__dirname, manifest.icon), 'utf8');
    expect(svg).toContain('<svg');
    expect(svg).not.toMatch(/<script|javascript:|onload=/i);
  });

  it('REST API 路径完成项目身份、Cloud Run、Cloud Logging、GKE、Compute 往返与脱敏', async () => {
    const captured = [];
    const baseUrl = await startMockGcpServer(captured);
    process.env.GCP_ACCESS_TOKEN = 'ya29.gcp_test_secret_token';
    process.env.GCP_PROJECT = 'demo-proj';
    process.env.GCP_API_BASE_URL = baseUrl;
    await activate({});

    const idRes = await tools.project_identity_check({});
    expect(idRes.source).toBe('rest');
    expect(idRes.account).toBe('sre-bot@demo-proj.iam.gserviceaccount.com');
    expect(idRes.project.projectNumber).toBe('9988776655');
    expect(captured[0].auth).toBe('Bearer ya29.gcp_test_secret_token');

    const services = await tools.list_cloud_run_services({});
    expect(services.count).toBe(1);
    expect(services.services[0].name).toBe('billing-api');
    expect(services.services[0].conditionStatus).toBe('CONDITION_SUCCEEDED');

    const revisions = await tools.list_cloud_run_revisions({ region: 'us-central1', service: 'billing-api' });
    expect(revisions.count).toBe(1);
    expect(revisions.revisions[0].ready).toBe(true);

    const logs = await tools.query_cloud_logging({ severity: 'ERROR' });
    expect(logs.count).toBe(1);
    expect(logs.entries[0].message).not.toContain('gcp_test_secret_token');
    expect(logs.entries[0].message).not.toContain('leak123');

    const clusters = await tools.list_gke_clusters({});
    expect(clusters.clusters[0].name).toBe('prod-gke-main');
    expect(clusters.clusters[0].autopilot).toBe(true);

    const vms = await tools.list_compute_instances({});
    expect(vms.instances[0].name).toBe('worker-vm-01');
    expect(vms.instances[0].externalIp).toBe('34.120.2.20');

    const rendered = await slots.panel.render({ state: {} });
    expect(rendered.view.type).toBe('column');
    const probed = await slots.panel.action('probe', {}, { state: rendered.state });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.serviceCount).toBe(1);
  });

  it('gcloud CLI 路径完成双路径回退与参数注入防护', async () => {
    const cliCalls = [];
    setExecRunner(async (bin, args) => {
      cliCalls.push({ bin, args });
      if (args[0] === 'config') {
        return JSON.stringify({
          core: { account: 'dev@example.com', project: 'cli-proj' },
          compute: { region: 'asia-east1', zone: 'asia-east1-b' },
        });
      }
      if (args[0] === 'auth') {
        return JSON.stringify([{ account: 'dev@example.com', status: 'ACTIVE' }]);
      }
      if (args[0] === 'run' && args[1] === 'services') {
        return JSON.stringify([
          {
            metadata: { name: 'edge-svc', labels: { 'cloud.googleapis.com/location': 'asia-east1' } },
            status: { url: 'https://edge-svc.run.app', conditions: [{ type: 'Ready', status: 'True' }] },
          },
        ]);
      }
      if (args[0] === 'logging') {
        return JSON.stringify([
          { insertId: 'cli-log-1', severity: 'WARNING', textPayload: 'disk high' },
        ]);
      }
      if (args[0] === 'container') {
        return JSON.stringify([{ name: 'cli-gke', location: 'asia-east1', status: 'RUNNING', currentNodeCount: 3 }]);
      }
      if (args[0] === 'compute') {
        return JSON.stringify([
          {
            id: '202',
            name: 'cli-vm',
            zone: 'asia-east1-b',
            machineType: 'n2-standard-2',
            status: 'RUNNING',
            networkInterfaces: [{ networkIP: '10.0.0.2' }],
          },
        ]);
      }
      return '[]';
    });

    const idRes = await tools.project_identity_check({});
    expect(idRes.source).toBe('gcloud');
    expect(idRes.project.projectId).toBe('cli-proj');

    const runRes = await tools.list_cloud_run_services({});
    expect(runRes.source).toBe('gcloud');
    expect(runRes.services[0].name).toBe('edge-svc');

    const logRes = await tools.query_cloud_logging({ filter: '-NOT severity=DEBUG', severity: 'WARNING' });
    expect(logRes.source).toBe('gcloud');
    const loggingCall = cliCalls.find((c) => c.args[0] === 'logging');
    expect(loggingCall.args[2].startsWith('(')).toBe(true);

    const gkeRes = await tools.list_gke_clusters({ location: 'asia-east1-b' });
    expect(gkeRes.clusters[0].name).toBe('cli-gke');

    const vmRes = await tools.list_compute_instances({});
    expect(vmRes.instances[0].name).toBe('cli-vm');

    await expect(tools.list_cloud_run_services({ project: '--evil-flag' })).rejects.toThrow('格式非法');
  });

  it('纵深拦截 SSRF 元数据/保留地址与 HTTP 200 非 JSON 响应，并脱敏错误信息', async () => {
    process.env.GCP_ACCESS_TOKEN = 'ya29.super_secret_gcp_tok';
    process.env.GCP_PROJECT = 'demo-proj';

    for (const badUrl of [
      'https://169.254.169.254',
      'https://169.254.170.2',
      'https://100.100.100.200',
      'https://metadata.google.internal',
      'https://metadata.goog',
      'https://0.0.0.0',
      'https://0.2.3.4',
      'https://[::]',
      'https://[fe80::1]',
      'https://[febf::1]',
      'https://[::ffff:169.254.169.254]',
    ]) {
      process.env.GCP_API_BASE_URL = badUrl;
      await expect(tools.project_identity_check({ mode: 'rest' })).rejects.toThrow('元数据地址');
    }

    process.env.GCP_API_BASE_URL = 'http://evil.example.com';
    await expect(tools.project_identity_check({ mode: 'rest' })).rejects.toThrow('HTTPS');

    const htmlSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>GCP Proxy Error</html>');
    });
    const htmlBase = await new Promise((resolve) => {
      htmlSrv.listen(0, '127.0.0.1', () => {
        servers.push(htmlSrv);
        resolve(`http://127.0.0.1:${htmlSrv.address().port}`);
      });
    });
    process.env.GCP_API_BASE_URL = htmlBase;
    await expect(tools.project_identity_check({ mode: 'rest' })).rejects.toThrow('非 JSON');

    const errSrv = http.createServer((_req, res) => {
      res.writeHead(403, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({ error: { message: 'Forbidden for Bearer ya29.super_secret_gcp_tok' } }),
      );
    });
    const errBase = await new Promise((resolve) => {
      errSrv.listen(0, '127.0.0.1', () => {
        servers.push(errSrv);
        resolve(`http://127.0.0.1:${errSrv.address().port}`);
      });
    });
    process.env.GCP_API_BASE_URL = errBase;
    try {
      await tools.project_identity_check({ mode: 'rest' });
      expect.unreachable();
    } catch (err) {
      expect(err.message).not.toContain('super_secret_gcp_tok');
    }
  });

  it('manifest.auth 声明式授权配置合规且环境变量名与源码一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    const src = readFileSync(path.join(import.meta.dir, 'index.mjs'), 'utf8');
    const auth = manifest.auth;
    expect(auth && typeof auth === 'object').toBe(true);
    expect(Array.isArray(auth.methods)).toBe(true);
    expect(auth.methods.length).toBeGreaterThanOrEqual(1);
    expect(auth.methods.length).toBeLessThanOrEqual(6);
    if (auth.docsUrl) {
      expect(new URL(auth.docsUrl).protocol).toBe('https:');
    }
    const ids = new Set();
    const providers = new Set(['wrangler', 'gh', 'vercel', 'supabase', 'gcloud', 'railway', 'flyctl', 'firebase', 'eas']);
    for (const m of auth.methods) {
      expect(m.id).toMatch(/^[a-z0-9][a-z0-9_-]{0,47}$/);
      expect(ids.has(m.id)).toBe(false);
      ids.add(m.id);
      expect(['cli_session', 'oauth2', 'token']).toContain(m.type);
      if (m.setupUrl) expect(new URL(m.setupUrl).protocol).toBe('https:');
      if (m.type === 'cli_session') {
        expect(providers.has(m.cli?.provider)).toBe(true);
        expect(m.cli?.targetEnv).toMatch(/^[A-Z][A-Z0-9_]{1,63}$/);
        expect(src).toContain(m.cli.targetEnv);
      }
      if (m.type === 'oauth2') {
        expect(new URL(m.oauth2?.authUrl).protocol).toBe('https:');
        expect(new URL(m.oauth2?.tokenUrl).protocol).toBe('https:');
        expect(m.oauth2?.accessTokenEnv).toMatch(/^[A-Z][A-Z0-9_]{1,63}$/);
        expect(src).toContain(m.oauth2.accessTokenEnv);
      }
      for (const f of m.fields || []) {
        expect(f.key).toMatch(/^[a-z0-9][a-z0-9_-]{0,47}$/);
        expect(f.env).toMatch(/^[A-Z][A-Z0-9_]{1,63}$/);
        expect(src).toContain(f.env);
      }
    }
    if (auth.defaultMethod) {
      expect(ids.has(auth.defaultMethod)).toBe(true);
    }
  });
});

