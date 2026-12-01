import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { activate, buildTc3Headers, deactivate, slots, tools } from './index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const servers = [];

function startMockTencentServer(captured = []) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyRaw = Buffer.concat(chunks).toString('utf8');
      const action = String(req.headers['x-tc-action'] || '');
      const version = String(req.headers['x-tc-version'] || '');
      const region = String(req.headers['x-tc-region'] || '');
      const auth = String(req.headers.authorization || '');
      captured.push({
        method: req.method,
        action,
        version,
        region,
        auth,
        timestamp: req.headers['x-tc-timestamp'] || '',
        token: req.headers['x-tc-token'] || '',
        bodyRaw,
      });

      res.setHeader('Content-Type', 'application/json');
      if (!auth.startsWith('TC3-HMAC-SHA256 Credential=AKID_TC_TEST_123456/')) {
        res.writeHead(401).end(
          JSON.stringify({ Response: { Error: { Code: 'AuthFailure.SignatureFailure', Message: 'Bad TC3 auth' } } }),
        );
        return;
      }

      if (action === 'GetCallerIdentity') {
        res.end(
          JSON.stringify({
            Response: {
              AccountId: '100012345678',
              Arn: 'qcs::cam::uin/100012345678:uin/100012345678',
              UserId: '100012345678',
              PrincipalId: '100012345678',
              Type: 'RootAccount',
              RequestId: 'req-tc-sts-1',
            },
          }),
        );
        return;
      }

      if (action === 'ListFunctions') {
        res.end(
          JSON.stringify({
            Response: {
              TotalCount: 1,
              Functions: [
                {
                  FunctionName: 'wechat-notify',
                  FunctionId: 'lam-abcdef',
                  Runtime: 'Nodejs18.15',
                  Status: 'Active',
                  Type: 'Event',
                  ModTime: '2026-11-28 10:00:00',
                },
              ],
              RequestId: 'req-tc-scf-1',
            },
          }),
        );
        return;
      }

      if (action === 'SearchLog') {
        res.end(
          JSON.stringify({
            Response: {
              ListOver: true,
              Results: [
                {
                  Time: 1764000200000,
                  TopicName: 'gateway-error',
                  Source: '10.0.2.8',
                  FileName: '/var/log/app.log',
                  LogJson: '{"msg":"auth failed TC_SECRET_TEST_VALUE_777 AKIDAbCdEfGhIjKlMnOpQrStUv"}',
                },
              ],
              RequestId: 'req-tc-cls-1',
            },
          }),
        );
        return;
      }

      if (action === 'DescribeInstances') {
        res.end(
          JSON.stringify({
            Response: {
              TotalCount: 1,
              InstanceSet: [
                {
                  InstanceId: 'ins-1234abcd',
                  InstanceName: 'gz-api-01',
                  InstanceState: 'RUNNING',
                  InstanceType: 'S5.MEDIUM4',
                  Placement: { Zone: 'ap-guangzhou-3' },
                  CPU: 2,
                  Memory: 4,
                  OsName: 'TencentOS Server 3.1',
                  PrivateIpAddresses: ['10.0.2.8'],
                  PublicIpAddresses: ['119.29.10.20'],
                  CreatedTime: '2026-10-01T00:00:00Z',
                },
              ],
              RequestId: 'req-tc-cvm-1',
            },
          }),
        );
        return;
      }

      if (action === 'DescribeDomainList') {
        res.end(
          JSON.stringify({
            Response: {
              DomainCountInfo: { AllTotal: 1 },
              DomainList: [
                { DomainId: 1001, Name: 'demo.cloud', Status: 'ENABLE', DNSStatus: '', Grade: 'DP_PLUS', RecordCount: 5 },
              ],
              RequestId: 'req-tc-dns-1',
            },
          }),
        );
        return;
      }

      if (action === 'DescribeRecordList') {
        res.end(
          JSON.stringify({
            Response: {
              RecordCountInfo: { TotalCount: 1 },
              RecordList: [
                {
                  RecordId: 5001,
                  Name: 'api',
                  Type: 'A',
                  Value: '119.29.10.20',
                  TTL: 600,
                  Line: '默认',
                  Status: 'ENABLE',
                },
              ],
              RequestId: 'req-tc-dns-2',
            },
          }),
        );
        return;
      }

      res.writeHead(404).end(
        JSON.stringify({ Response: { Error: { Code: 'UnsupportedOperation', Message: `Unknown ${action}` } } }),
      );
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
  for (const key of [
    'TENCENTCLOUD_SECRET_ID',
    'QCLOUD_SECRET_ID',
    'TENCENTCLOUD_SECRET_KEY',
    'QCLOUD_SECRET_KEY',
    'TENCENTCLOUD_TOKEN',
    'QCLOUD_TOKEN',
    'TENCENTCLOUD_REGION',
    'QCLOUD_REGION',
    'TENCENTCLOUD_ENDPOINT_URL',
    'TENCENTCLOUD_STS_ENDPOINT',
    'TENCENTCLOUD_SCF_ENDPOINT',
    'TENCENTCLOUD_CLS_ENDPOINT',
    'TENCENTCLOUD_CVM_ENDPOINT',
    'TENCENTCLOUD_DNSPOD_ENDPOINT',
  ]) {
    delete process.env[key];
  }
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve 腾讯云 TC3 诊断连接器', () => {
  it('清单声明、图标合规性与插件导出完全一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(__dirname, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('tencent-cloud');
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.slots[0].order).toBe(76);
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

  it('生成标准腾讯云 TC3-HMAC-SHA256 签名头（校验官方规范格式与确定性签名）', () => {
    const headers = buildTc3Headers(
      {
        secretId: 'AKID_UNIT_ID',
        secretKey: 'TC_UNIT_SECRET',
        token: 'TC_STS_TOK_9',
      },
      {
        service: 'cvm',
        action: 'DescribeInstances',
        version: '2017-03-12',
        region: 'ap-guangzhou',
        fullUrl: 'https://cvm.tencentcloudapi.com/',
        payload: '{"Limit":1}',
        timestampSec: 1764489600,
      },
    );
    expect(headers['X-TC-Action']).toBe('DescribeInstances');
    expect(headers['X-TC-Version']).toBe('2017-03-12');
    expect(headers['X-TC-Region']).toBe('ap-guangzhou');
    expect(headers['X-TC-Timestamp']).toBe('1764489600');
    expect(headers['X-TC-Token']).toBe('TC_STS_TOK_9');
    expect(headers.Authorization).toMatch(
      /^TC3-HMAC-SHA256 Credential=AKID_UNIT_ID\/2025-11-30\/cvm\/tc3_request, SignedHeaders=content-type;host;x-tc-action, Signature=[0-9a-f]{64}$/,
    );
    expect(headers.Authorization).not.toContain('TC_UNIT_SECRET');
  });

  it('完成本地 Mock 往返：STS / SCF / CLS / CVM / DNSPod 与右侧面板自检', async () => {
    const captured = [];
    const endpoint = await startMockTencentServer(captured);
    process.env.TENCENTCLOUD_SECRET_ID = 'AKID_TC_TEST_123456';
    process.env.TENCENTCLOUD_SECRET_KEY = 'TC_SECRET_TEST_VALUE_777';
    process.env.TENCENTCLOUD_TOKEN = 'TC_TEMP_TOKEN_555';
    process.env.TENCENTCLOUD_REGION = 'ap-guangzhou';
    process.env.TENCENTCLOUD_ENDPOINT_URL = endpoint;
    await activate({});

    const idRes = await tools.account_self_check({});
    expect(idRes.accountId).toBe('100012345678');
    expect(idRes.usingToken).toBe(true);
    expect(captured[0].auth).toContain('/sts/tc3_request, SignedHeaders=content-type;host;x-tc-action, Signature=');
    expect(captured[0].token).toBe('TC_TEMP_TOKEN_555');

    const scf = await tools.list_scf_functions({ searchKey: 'wechat' });
    expect(scf.count).toBe(1);
    expect(scf.functions[0].functionName).toBe('wechat-notify');

    const cls = await tools.search_cls_logs({ topicId: 'topic-001-abc', query: 'ERROR' });
    expect(cls.count).toBe(1);
    expect(cls.results[0].logJson).not.toContain('TC_SECRET_TEST_VALUE_777');
    expect(cls.results[0].logJson).not.toContain('AKIDAbCdEfGhIjKlMnOpQrStUv');

    const cvm = await tools.describe_cvm_instances({ zone: 'ap-guangzhou-3' });
    expect(cvm.count).toBe(1);
    expect(cvm.instances[0].instanceId).toBe('ins-1234abcd');
    expect(cvm.instances[0].publicIpAddresses).toEqual(['119.29.10.20']);

    const domains = await tools.diagnose_dnspod_records({});
    expect(domains.mode).toBe('domains');
    expect(domains.items[0].name).toBe('demo.cloud');

    const records = await tools.diagnose_dnspod_records({ domain: 'demo.cloud', recordType: 'A' });
    expect(records.mode).toBe('records');
    expect(records.items[0].name).toBe('api');

    const rendered = await slots.panel.render({ state: {} });
    expect(rendered.view.type).toBe('column');
    const probed = await slots.panel.action('probe', {}, { state: rendered.state });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.cvmCount).toBe(1);
  });

  it('纵深拦截 SSRF 元数据/保留地址与 HTTP 200 非 JSON / 业务错误，并严格脱敏凭据', async () => {
    process.env.TENCENTCLOUD_SECRET_ID = 'AKID_TC_TEST_123456';
    process.env.TENCENTCLOUD_SECRET_KEY = 'TC_SUPER_SECRET_LEAK_XYZ';

    for (const badEndpoint of [
      'https://169.254.169.254',
      'https://169.254.170.2',
      'https://100.100.100.200',
      'https://metadata.google.internal',
      'https://metadata.goog',
      'https://0.0.0.0',
      'https://0.4.5.6',
      'https://[::]',
      'https://[fe80::1]',
      'https://[febf::1]',
      'https://[::ffff:169.254.169.254]',
    ]) {
      process.env.TENCENTCLOUD_ENDPOINT_URL = badEndpoint;
      await expect(tools.account_self_check({})).rejects.toThrow('元数据地址');
    }

    process.env.TENCENTCLOUD_ENDPOINT_URL = 'http://evil.example.com';
    await expect(tools.account_self_check({})).rejects.toThrow('HTTPS');

    const htmlSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>Tencent Gateway Blocked</html>');
    });
    const htmlBase = await new Promise((resolve) => {
      htmlSrv.listen(0, '127.0.0.1', () => {
        servers.push(htmlSrv);
        resolve(`http://127.0.0.1:${htmlSrv.address().port}`);
      });
    });
    process.env.TENCENTCLOUD_ENDPOINT_URL = htmlBase;
    await expect(tools.account_self_check({})).rejects.toThrow('非 JSON');

    const bizErrSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          Response: {
            Error: {
              Code: 'AuthFailure.SecretIdNotFound',
              Message: 'Rejected TC_SUPER_SECRET_LEAK_XYZ Signature=9988776655',
            },
          },
        }),
      );
    });
    const bizErrBase = await new Promise((resolve) => {
      bizErrSrv.listen(0, '127.0.0.1', () => {
        servers.push(bizErrSrv);
        resolve(`http://127.0.0.1:${bizErrSrv.address().port}`);
      });
    });
    process.env.TENCENTCLOUD_ENDPOINT_URL = bizErrBase;
    try {
      await tools.account_self_check({});
      expect.unreachable();
    } catch (err) {
      expect(err.message).not.toContain('TC_SUPER_SECRET_LEAK_XYZ');
      expect(err.message).not.toContain('9988776655');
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

