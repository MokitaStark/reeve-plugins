import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { activate, buildAcs3Headers, deactivate, slots, tools } from './index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const servers = [];

function startMockAliyunServer(captured = []) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const action = String(req.headers['x-acs-action'] || '');
      const version = String(req.headers['x-acs-version'] || '');
      const auth = String(req.headers.authorization || '');
      captured.push({
        method: req.method,
        path: url.pathname,
        query: url.search,
        action,
        version,
        auth,
        acsDate: req.headers['x-acs-date'] || '',
        nonce: req.headers['x-acs-signature-nonce'] || '',
        contentSha256: req.headers['x-acs-content-sha256'] || '',
        securityToken: req.headers['x-acs-security-token'] || '',
      });

      res.setHeader('Content-Type', 'application/json');
      if (!auth.startsWith('ACS3-HMAC-SHA256 Credential=LTAI_TEST_AK_123456,')) {
        res.writeHead(403).end(JSON.stringify({ Code: 'InvalidAccessKeyId.NotFound', Message: 'Bad ACS3 auth' }));
        return;
      }

      if (action === 'GetCallerIdentity') {
        res.end(
          JSON.stringify({
            AccountId: '1987654321000001',
            Arn: 'acs:ram::1987654321000001:user/ops',
            PrincipalId: '20001',
            UserId: '20001',
            IdentityType: 'RAMUser',
            RequestId: 'req-ali-sts-1',
          }),
        );
        return;
      }

      if (action === 'DescribeInstances') {
        res.end(
          JSON.stringify({
            TotalCount: 1,
            Instances: {
              Instance: [
                {
                  InstanceId: 'i-bp1abcdef12345',
                  InstanceName: 'hz-gateway-01',
                  Status: 'Running',
                  InstanceType: 'ecs.c7.large',
                  ZoneId: 'cn-hangzhou-h',
                  Cpu: 2,
                  Memory: 4096,
                  OSName: 'Alibaba Cloud Linux 3',
                  VpcAttributes: { PrivateIpAddress: { IpAddress: ['172.16.0.10'] } },
                  EipAddress: { IpAddress: '47.99.10.20' },
                },
              ],
            },
          }),
        );
        return;
      }

      if (action === 'ListFunctions' && url.pathname === '/2023-03-30/functions') {
        res.end(
          JSON.stringify({
            functions: [
              {
                functionName: 'img-resize',
                functionId: 'fc-001',
                runtime: 'nodejs20',
                handler: 'index.handler',
                cpu: 0.5,
                memorySize: 512,
                timeout: 30,
                state: 'Active',
              },
            ],
          }),
        );
        return;
      }

      if (action === 'GetLogs' && url.pathname === '/logstores/app-prod/logs') {
        res.end(
          JSON.stringify([
            {
              __time__: '1764000123',
              __source__: '172.16.0.10',
              level: 'ERROR',
              message: 'upstream failed with ALI_SECRET_TEST_VALUE_888 and LTAI5tAbCdEfGhIjKlMnOpQr',
            },
          ]),
        );
        return;
      }

      if (action === 'DescribeDomains') {
        res.end(
          JSON.stringify({
            TotalCount: 1,
            Domains: {
              Domain: [{ DomainId: 'dom-1', DomainName: 'example.cn', RecordCount: 8, AliDomain: true }],
            },
          }),
        );
        return;
      }

      if (action === 'DescribeDomainRecords') {
        res.end(
          JSON.stringify({
            TotalCount: 1,
            DomainRecords: {
              Record: [
                { RecordId: 'rec-1', RR: 'api', Type: 'A', Value: '47.99.10.20', TTL: 600, Status: 'ENABLE' },
              ],
            },
          }),
        );
        return;
      }

      if (action === 'DescribeUserDomains') {
        res.end(
          JSON.stringify({
            TotalCount: 1,
            Domains: {
              PageData: [
                {
                  DomainName: 'cdn.example.cn',
                  Cname: 'cdn.example.cn.w.kunlunle.com',
                  DomainStatus: 'online',
                  CdnType: 'web',
                  SslProtocol: 'on',
                  Coverage: 'domestic',
                },
              ],
            },
          }),
        );
        return;
      }

      res.writeHead(404).end(JSON.stringify({ Code: 'InvalidAction', Message: `Unknown action ${action}` }));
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
    'ALIBABA_CLOUD_ACCESS_KEY_ID',
    'ALIYUN_ACCESS_KEY_ID',
    'ALIBABA_CLOUD_ACCESS_KEY_SECRET',
    'ALIYUN_ACCESS_KEY_SECRET',
    'ALIBABA_CLOUD_SECURITY_TOKEN',
    'ALIYUN_SECURITY_TOKEN',
    'ALIBABA_CLOUD_REGION_ID',
    'ALIYUN_REGION',
    'ALIBABA_CLOUD_ACCOUNT_ID',
    'ALIYUN_ACCOUNT_ID',
    'ALIYUN_ENDPOINT_URL',
    'ALIYUN_STS_ENDPOINT',
    'ALIYUN_ECS_ENDPOINT',
    'ALIYUN_FC_ENDPOINT',
    'ALIYUN_SLS_ENDPOINT',
    'ALIYUN_DNS_ENDPOINT',
    'ALIYUN_CDN_ENDPOINT',
  ]) {
    delete process.env[key];
  }
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve 阿里云 ACS3 诊断连接器', () => {
  it('清单声明、图标合规性与插件导出完全一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(__dirname, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('aliyun');
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.slots[0].order).toBe(75);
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

  it('生成标准阿里云 ACS3-HMAC-SHA256 签名头（含 SecurityToken 参与签名）', () => {
    const fixedDate = new Date('2026-11-30T08:00:00.000Z');
    const headers = buildAcs3Headers(
      {
        accessKeyId: 'LTAI_UNIT_KEY',
        accessKeySecret: 'ALI_UNIT_SECRET',
        securityToken: 'STS_TOK_001',
      },
      {
        action: 'GetCallerIdentity',
        version: '2015-04-01',
        method: 'POST',
        fullUrl: 'https://sts.cn-hangzhou.aliyuncs.com/',
        payload: '',
        now: fixedDate,
        nonce: '0123456789abcdef',
      },
    );
    expect(headers['x-acs-date']).toBe('2026-11-30T08:00:00Z');
    expect(headers['x-acs-action']).toBe('GetCallerIdentity');
    expect(headers['x-acs-version']).toBe('2015-04-01');
    expect(headers['x-acs-signature-nonce']).toBe('0123456789abcdef');
    expect(headers['x-acs-security-token']).toBe('STS_TOK_001');
    expect(headers.Authorization).toMatch(
      /^ACS3-HMAC-SHA256 Credential=LTAI_UNIT_KEY,SignedHeaders=host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-security-token;x-acs-signature-nonce;x-acs-version,Signature=[0-9a-f]{64}$/,
    );
    expect(headers.Authorization).not.toContain('ALI_UNIT_SECRET');
  });

  it('完成本地 Mock 往返：STS / ECS / FC / SLS / DNS / CDN 与右侧面板自检', async () => {
    const captured = [];
    const endpoint = await startMockAliyunServer(captured);
    process.env.ALIBABA_CLOUD_ACCESS_KEY_ID = 'LTAI_TEST_AK_123456';
    process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET = 'ALI_SECRET_TEST_VALUE_888';
    process.env.ALIBABA_CLOUD_SECURITY_TOKEN = 'ALI_STS_TOKEN_777';
    process.env.ALIBABA_CLOUD_REGION_ID = 'cn-hangzhou';
    process.env.ALIYUN_ENDPOINT_URL = endpoint;
    await activate({});

    const idRes = await tools.account_self_check({});
    expect(idRes.accountId).toBe('1987654321000001');
    expect(idRes.usingSecurityToken).toBe(true);
    expect(captured[0].auth).toContain('ACS3-HMAC-SHA256 Credential=LTAI_TEST_AK_123456,');
    expect(captured[0].securityToken).toBe('ALI_STS_TOKEN_777');

    const ecs = await tools.describe_ecs_instances({ status: 'Running' });
    expect(ecs.count).toBe(1);
    expect(ecs.instances[0].instanceId).toBe('i-bp1abcdef12345');
    expect(ecs.instances[0].publicIp).toBe('47.99.10.20');

    const fc = await tools.list_fc_functions({ prefix: 'img-' });
    expect(fc.count).toBe(1);
    expect(fc.functions[0].functionName).toBe('img-resize');

    const sls = await tools.query_sls_logs({ project: 'prod-proj', logstore: 'app-prod', query: 'ERROR' });
    expect(sls.count).toBe(1);
    expect(sls.logs[0].message).not.toContain('ALI_SECRET_TEST_VALUE_888');
    expect(sls.logs[0].message).not.toContain('LTAI5tAbCdEfGhIjKlMnOpQr');

    const dnsDomains = await tools.describe_dns_domains({});
    expect(dnsDomains.mode).toBe('domains');
    expect(dnsDomains.items[0].domainName).toBe('example.cn');

    const dnsRecords = await tools.describe_dns_domains({ domainName: 'example.cn', recordType: 'A' });
    expect(dnsRecords.mode).toBe('records');
    expect(dnsRecords.items[0].rr).toBe('api');

    const cdn = await tools.describe_cdn_domains({ domainStatus: 'online' });
    expect(cdn.count).toBe(1);
    expect(cdn.domains[0].domainName).toBe('cdn.example.cn');

    const rendered = await slots.panel.render({ state: {} });
    expect(rendered.view.type).toBe('column');
    const probed = await slots.panel.action('probe', {}, { state: rendered.state });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.ecsCount).toBe(1);
  });

  it('纵深拦截 SSRF 元数据/保留地址与 HTTP 200 非 JSON 响应，并严格脱敏错误', async () => {
    process.env.ALIBABA_CLOUD_ACCESS_KEY_ID = 'LTAI_TEST_AK_123456';
    process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET = 'ALI_SUPER_SECRET_LEAK_XYZ';

    for (const badEndpoint of [
      'https://169.254.169.254',
      'https://169.254.170.2',
      'https://100.100.100.200',
      'https://metadata.google.internal',
      'https://metadata.goog',
      'https://0.0.0.0',
      'https://0.9.8.7',
      'https://[::]',
      'https://[fe80::1]',
      'https://[febf::1]',
      'https://[::ffff:169.254.169.254]',
    ]) {
      process.env.ALIYUN_ENDPOINT_URL = badEndpoint;
      await expect(tools.account_self_check({})).rejects.toThrow('元数据地址');
    }

    process.env.ALIYUN_ENDPOINT_URL = 'http://evil.example.com';
    await expect(tools.account_self_check({})).rejects.toThrow('HTTPS');

    const htmlSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>Aliyun Gateway HTML</html>');
    });
    const htmlBase = await new Promise((resolve) => {
      htmlSrv.listen(0, '127.0.0.1', () => {
        servers.push(htmlSrv);
        resolve(`http://127.0.0.1:${htmlSrv.address().port}`);
      });
    });
    process.env.ALIYUN_ENDPOINT_URL = htmlBase;
    await expect(tools.account_self_check({})).rejects.toThrow('非 JSON');

    const errSrv = http.createServer((_req, res) => {
      res.writeHead(403, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          Code: 'SignatureDoesNotMatch',
          Message: 'Rejected ALI_SUPER_SECRET_LEAK_XYZ Signature=deadbeef1234',
        }),
      );
    });
    const errBase = await new Promise((resolve) => {
      errSrv.listen(0, '127.0.0.1', () => {
        servers.push(errSrv);
        resolve(`http://127.0.0.1:${errSrv.address().port}`);
      });
    });
    process.env.ALIYUN_ENDPOINT_URL = errBase;
    try {
      await tools.account_self_check({});
      expect.unreachable();
    } catch (err) {
      expect(err.message).not.toContain('ALI_SUPER_SECRET_LEAK_XYZ');
      expect(err.message).not.toContain('deadbeef1234');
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
    const tok = auth.methods.find((m) => m.id === 'api-token');
    expect(tok.fields.some((f) => f.env === 'ALIBABA_CLOUD_ACCOUNT_ID')).toBe(true);
  });
});

