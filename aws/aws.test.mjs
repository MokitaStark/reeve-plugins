import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { activate, buildAwsSigV4Headers, deactivate, slots, tools } from './index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const servers = [];

function startMockAwsServer(captured = []) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyRaw = Buffer.concat(chunks).toString('utf8');
      const auth = String(req.headers.authorization || '');
      captured.push({
        method: req.method,
        path: url.pathname,
        query: url.search,
        target: req.headers['x-amz-target'] || '',
        auth,
        amzDate: req.headers['x-amz-date'] || '',
        contentSha256: req.headers['x-amz-content-sha256'] || '',
        securityToken: req.headers['x-amz-security-token'] || '',
        bodyRaw,
      });

      if (!auth.startsWith('AWS4-HMAC-SHA256 Credential=AKIA_AWS_TEST/')) {
        res.writeHead(403, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({ __type: 'UnrecognizedClientException', message: 'Invalid SigV4 header' }),
        );
        return;
      }

      // STS GetCallerIdentity
      if (req.method === 'POST' && bodyRaw.includes('Action=GetCallerIdentity')) {
        res.writeHead(200, { 'Content-Type': 'application/xml' }).end(
          `<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
            <GetCallerIdentityResult>
              <Arn>arn:aws:iam::123456789012:user/devops</Arn>
              <UserId>AIDAEXAMPLEUSERID</UserId>
              <Account>123456789012</Account>
            </GetCallerIdentityResult>
            <ResponseMetadata><RequestId>req-sts-001</RequestId></ResponseMetadata>
          </GetCallerIdentityResponse>`,
        );
        return;
      }

      // EC2 DescribeInstances
      if (req.method === 'POST' && bodyRaw.includes('Action=DescribeInstances')) {
        res.writeHead(200, { 'Content-Type': 'application/xml' }).end(
          `<DescribeInstancesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/">
            <requestId>req-ec2-001</requestId>
            <reservationSet>
              <item>
                <instancesSet>
                  <item>
                    <instanceId>i-0123456789abcdef0</instanceId>
                    <instanceType>t3.medium</instanceType>
                    <instanceState><code>16</code><name>running</name></instanceState>
                    <placement><availabilityZone>us-west-2a</availabilityZone></placement>
                    <privateIpAddress>10.0.1.12</privateIpAddress>
                    <ipAddress>54.12.34.56</ipAddress>
                    <vpcId>vpc-12345</vpcId>
                    <launchTime>2026-11-01T08:00:00.000Z</launchTime>
                    <tagSet>
                      <item><key>Name</key><value>api-prod-01</value></item>
                    </tagSet>
                  </item>
                </instancesSet>
              </item>
            </reservationSet>
          </DescribeInstancesResponse>`,
        );
        return;
      }

      // Lambda ListFunctions
      if (req.method === 'GET' && url.pathname === '/2015-03-31/functions') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            Functions: [
              {
                FunctionName: 'order-worker',
                FunctionArn: 'arn:aws:lambda:us-west-2:123456789012:function:order-worker',
                Runtime: 'nodejs22.x',
                Handler: 'index.handler',
                MemorySize: 512,
                Timeout: 30,
                State: 'Active',
                LastModified: '2026-11-20T10:00:00.000+0000',
              },
            ],
          }),
        );
        return;
      }

      // Lambda GetFunctionConfiguration
      if (req.method === 'GET' && url.pathname === '/2015-03-31/functions/order-worker/configuration') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            FunctionName: 'order-worker',
            FunctionArn: 'arn:aws:lambda:us-west-2:123456789012:function:order-worker',
            Runtime: 'nodejs22.x',
            Handler: 'index.handler',
            MemorySize: 512,
            Timeout: 30,
            State: 'Active',
            Architectures: ['arm64'],
            Environment: {
              Variables: {
                DB_PASSWORD: 'super-secret-db-password',
                NODE_ENV: 'production',
              },
            },
          }),
        );
        return;
      }

      // CloudWatch Logs DescribeLogGroups
      if (req.headers['x-amz-target'] === 'Logs_20140328.DescribeLogGroups') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            logGroups: [
              {
                logGroupName: '/aws/lambda/order-worker',
                storedBytes: 4096,
                retentionInDays: 14,
                creationTime: 1764000000000,
              },
            ],
          }),
        );
        return;
      }

      // CloudWatch Logs FilterLogEvents
      if (req.headers['x-amz-target'] === 'Logs_20140328.FilterLogEvents') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            events: [
              {
                eventId: 'ev-1',
                logStreamName: '2026/11/30/[$LATEST]abc',
                timestamp: 1764000100000,
                message: 'ERROR timeout with AWS_SECRET_TEST_VALUE_999 and token=secret_xyz',
              },
            ],
          }),
        );
        return;
      }

      // ECS ListClusters / DescribeClusters / ListServices / DescribeServices
      if (req.headers['x-amz-target'] === 'AmazonEC2ContainerServiceV20141113.ListClusters') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            clusterArns: ['arn:aws:ecs:us-west-2:123456789012:cluster/prod-core'],
          }),
        );
        return;
      }
      if (req.headers['x-amz-target'] === 'AmazonEC2ContainerServiceV20141113.DescribeClusters') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            clusters: [
              {
                clusterName: 'prod-core',
                clusterArn: 'arn:aws:ecs:us-west-2:123456789012:cluster/prod-core',
                status: 'ACTIVE',
                runningTasksCount: 4,
                pendingTasksCount: 0,
                activeServicesCount: 1,
              },
            ],
          }),
        );
        return;
      }
      if (req.headers['x-amz-target'] === 'AmazonEC2ContainerServiceV20141113.ListServices') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            serviceArns: ['arn:aws:ecs:us-west-2:123456789012:service/prod-core/checkout-api'],
          }),
        );
        return;
      }
      if (req.headers['x-amz-target'] === 'AmazonEC2ContainerServiceV20141113.DescribeServices') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            services: [
              {
                serviceName: 'checkout-api',
                status: 'ACTIVE',
                launchType: 'FARGATE',
                desiredCount: 4,
                runningCount: 4,
                pendingCount: 0,
                taskDefinition: 'arn:aws:ecs:us-west-2:123456789012:task-definition/checkout:12',
              },
            ],
          }),
        );
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: 'Not Found' }));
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
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_SESSION_TOKEN',
    'AWS_REGION',
    'AWS_DEFAULT_REGION',
    'AWS_ENDPOINT_URL',
    'AWS_ENDPOINT_URL_STS',
    'AWS_ENDPOINT_URL_LAMBDA',
    'AWS_ENDPOINT_URL_LOGS',
    'AWS_ENDPOINT_URL_ECS',
    'AWS_ENDPOINT_URL_EC2',
  ]) {
    delete process.env[key];
  }
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
});

describe('Reeve AWS 云诊断连接器', () => {
  it('清单声明、图标合规性与插件导出完全一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(__dirname, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('aws');
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.slots[0].order).toBe(73);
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

  it('生成标准 AWS SigV4 签名头（含 Session Token 参与签名）', () => {
    const fixedDate = new Date('2026-11-30T08:00:00.000Z');
    const headers = buildAwsSigV4Headers(
      {
        accessKeyId: 'AKIA_UNIT_TEST',
        secretAccessKey: 'SECRET_UNIT_TEST',
        sessionToken: 'SESSION_TOK_123',
        region: 'us-west-2',
      },
      {
        service: 'sts',
        method: 'POST',
        fullUrl: 'https://sts.us-west-2.amazonaws.com/',
        payload: 'Action=GetCallerIdentity&Version=2011-06-15',
        extraHeaders: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
        now: fixedDate,
      },
    );
    expect(headers['x-amz-date']).toBe('20261130T080000Z');
    expect(headers['x-amz-security-token']).toBe('SESSION_TOK_123');
    expect(headers.Authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIA_UNIT_TEST\/20261130\/us-west-2\/sts\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/,
    );
    expect(headers.Authorization).not.toContain('SECRET_UNIT_TEST');
  });

  it('完成本地 Mock 往返：STS / Lambda / CloudWatch Logs / ECS / EC2 与右侧面板自检', async () => {
    const captured = [];
    const endpoint = await startMockAwsServer(captured);
    process.env.AWS_ACCESS_KEY_ID = 'AKIA_AWS_TEST';
    process.env.AWS_SECRET_ACCESS_KEY = 'AWS_SECRET_TEST_VALUE_999';
    process.env.AWS_SESSION_TOKEN = 'AWS_SESS_TOKEN_888';
    process.env.AWS_REGION = 'us-west-2';
    process.env.AWS_ENDPOINT_URL = endpoint;
    await activate({});

    const idRes = await tools.get_caller_identity({ endpoint: 'http://127.0.0.1:9/evil' });
    expect(idRes.account).toBe('123456789012');
    expect(idRes.usingSessionToken).toBe(true);
    expect(captured[0].auth).toContain('/us-west-2/sts/aws4_request');
    expect(captured[0].securityToken).toBe('AWS_SESS_TOKEN_888');

    const fnList = await tools.list_lambda_functions({});
    expect(fnList.count).toBe(1);
    expect(fnList.functions[0].functionName).toBe('order-worker');

    const fnCfg = await tools.get_lambda_config({ functionName: 'order-worker' });
    expect(fnCfg.envVarKeys).toEqual(['DB_PASSWORD', 'NODE_ENV']);
    expect(fnCfg.envValuesRedacted).toBe(true);
    expect(JSON.stringify(fnCfg)).not.toContain('super-secret-db-password');

    const logGroups = await tools.list_log_groups({ prefix: '/aws/lambda/' });
    expect(logGroups.logGroups[0].logGroupName).toBe('/aws/lambda/order-worker');

    const logEvents = await tools.filter_log_events({
      logGroupName: '/aws/lambda/order-worker',
      filterPattern: 'ERROR',
    });
    expect(logEvents.count).toBe(1);
    expect(logEvents.events[0].message).not.toContain('AWS_SECRET_TEST_VALUE_999');
    expect(logEvents.events[0].message).not.toContain('secret_xyz');

    const ecs = await tools.list_ecs_overview({});
    expect(ecs.clusterCount).toBe(1);
    expect(ecs.services[0].serviceName).toBe('checkout-api');
    expect(ecs.services[0].runningCount).toBe(4);

    const ec2 = await tools.describe_ec2_instances({ state: 'running' });
    expect(ec2.count).toBe(1);
    expect(ec2.instances[0].instanceId).toBe('i-0123456789abcdef0');
    expect(ec2.instances[0].name).toBe('api-prod-01');
    expect(ec2.instances[0].state).toBe('running');

    const rendered = await slots.panel.render({ state: {} });
    expect(rendered.view.type).toBe('column');
    const probed = await slots.panel.action('probe', {}, { state: rendered.state });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.account).toBe('123456789012');
    expect(probed.state.lastProbe.lambdaCount).toBe(1);
  });

  it('纵深拦截 SSRF 元数据/保留地址，并对 HTTP 200 非 JSON 与非法 XML 载荷抛出脱敏错误', async () => {
    process.env.AWS_ACCESS_KEY_ID = 'AKIA_AWS_TEST';
    process.env.AWS_SECRET_ACCESS_KEY = 'AWS_SECRET_SUPER_LEAK_KEY';

    for (const badEndpoint of [
      'https://169.254.169.254',
      'https://169.254.170.2',
      'https://100.100.100.200',
      'https://metadata.google.internal',
      'https://metadata.goog',
      'https://0.0.0.0',
      'https://0.1.2.3',
      'https://[::]',
      'https://[fe80::1]',
      'https://[febf::1]',
      'https://[::ffff:169.254.169.254]',
    ]) {
      process.env.AWS_ENDPOINT_URL = badEndpoint;
      await expect(tools.get_caller_identity({})).rejects.toThrow('元数据地址');
    }

    process.env.AWS_ENDPOINT_URL = 'http://evil.example.com';
    await expect(tools.get_caller_identity({})).rejects.toThrow('HTTPS');

    const badSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>Blocked by WAF</html>');
    });
    const badBase = await new Promise((resolve) => {
      badSrv.listen(0, '127.0.0.1', () => {
        servers.push(badSrv);
        resolve(`http://127.0.0.1:${badSrv.address().port}`);
      });
    });
    process.env.AWS_ENDPOINT_URL = badBase;
    await expect(tools.list_lambda_functions({})).rejects.toThrow('非 JSON');
    await expect(tools.get_caller_identity({})).rejects.toThrow('非法 XML 载荷');

    const errSrv = http.createServer((_req, res) => {
      res.writeHead(403, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          __type: 'AccessDenied',
          message: 'Denied for AWS_SECRET_SUPER_LEAK_KEY Signature=abcdef1234',
        }),
      );
    });
    const errBase = await new Promise((resolve) => {
      errSrv.listen(0, '127.0.0.1', () => {
        servers.push(errSrv);
        resolve(`http://127.0.0.1:${errSrv.address().port}`);
      });
    });
    process.env.AWS_ENDPOINT_URL = errBase;
    try {
      await tools.list_lambda_functions({});
      expect.unreachable();
    } catch (err) {
      expect(err.message).not.toContain('AWS_SECRET_SUPER_LEAK_KEY');
      expect(err.message).not.toContain('abcdef1234');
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

