import { afterEach, describe, expect, it } from 'bun:test';
import crypto from 'node:crypto';
import http from 'node:http';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  activate,
  deactivate,
  decodeFirestoreValue,
  readLocalFirebaseConfig,
  signServiceAccountJwt,
  slots,
  tools,
} from './index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const servers = [];
const tempDirs = [];

const ENV_KEYS = [
  'FIREBASE_ACCESS_TOKEN',
  'GOOGLE_ACCESS_TOKEN',
  'FIREBASE_TOKEN',
  'FIREBASE_PROJECT_ID',
  'GCLOUD_PROJECT',
  'GOOGLE_CLOUD_PROJECT',
  'FIREBASE_SERVICE_ACCOUNT_JSON',
  'FIREBASE_SERVICE_ACCOUNT_PATH',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'FIREBASE_MANAGEMENT_API_BASE_URL',
  'FIRESTORE_API_BASE_URL',
  'FIREBASE_HOSTING_API_BASE_URL',
  'FIREBASE_REMOTE_CONFIG_API_BASE_URL',
  'FIREBASE_AUTH_API_BASE_URL',
  'FIREBASE_OAUTH_TOKEN_URL',
];

function startMockFirebaseServer(expectedToken = 'fb_oauth_access_token_123', expectedPublicKey = null) {
  let tokenExchangeHits = 0;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyRaw = Buffer.concat(chunks).toString('utf8');
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'POST' && url.pathname === '/oauth2/token') {
        tokenExchangeHits += 1;
        const params = new URLSearchParams(bodyRaw);
        const assertion = params.get('assertion') || '';
        const parts = assertion.split('.');
        if (parts.length !== 3) {
          res.writeHead(400).end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        if (expectedPublicKey) {
          const signingInput = `${parts[0]}.${parts[1]}`;
          const sigBuf = Buffer.from(parts[2], 'base64url');
          const verified = crypto.verify(
            'RSA-SHA256',
            Buffer.from(signingInput, 'utf8'),
            expectedPublicKey,
            sigBuf,
          );
          if (!verified) {
            res.writeHead(401).end(JSON.stringify({ error: 'invalid_signature' }));
            return;
          }
        }
        res.end(
          JSON.stringify({
            access_token: expectedToken,
            token_type: 'Bearer',
            expires_in: 3600,
          }),
        );
        return;
      }

      if (req.headers.authorization !== `Bearer ${expectedToken}`) {
        res.writeHead(401).end(
          JSON.stringify({
            error: { message: `Unauthorized Bearer ${expectedToken} token=secret_raw_val` },
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1beta1/projects/demo-mobile-app') {
        res.end(
          JSON.stringify({
            projectId: 'demo-mobile-app',
            projectNumber: '9988776655',
            displayName: 'Demo Mobile App',
            state: 'ACTIVE',
            resources: {
              hostingSite: 'demo-mobile-web',
              storageBucket: 'demo-mobile-app.appspot.com',
              locationId: 'asia-east1',
            },
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1beta1/projects/demo-mobile-app:searchApps') {
        res.end(
          JSON.stringify({
            apps: [
              {
                appId: '1:9988776655:ios:abcdef123456',
                displayName: 'Demo iOS',
                platform: 'IOS',
                namespace: 'com.acme.demo',
                state: 'ACTIVE',
              },
              {
                appId: '1:9988776655:android:654321fedcba',
                displayName: 'Demo Android',
                platform: 'ANDROID',
                namespace: 'com.acme.demo',
                state: 'ACTIVE',
              },
            ],
          }),
        );
        return;
      }

      if (
        req.method === 'GET' &&
        url.pathname === '/v1/projects/demo-mobile-app/databases/(default)/documents/users'
      ) {
        res.end(
          JSON.stringify({
            documents: [
              {
                name: 'projects/demo-mobile-app/databases/(default)/documents/users/u_001',
                createTime: '2026-10-01T10:00:00Z',
                updateTime: '2026-10-02T12:00:00Z',
                fields: {
                  nickname: { stringValue: 'Alice' },
                  level: { integerValue: '7' },
                  active: { booleanValue: true },
                  apiKey: { stringValue: 'sk_live_must_not_leak' },
                },
              },
            ],
            nextPageToken: 'next_cursor_2',
          }),
        );
        return;
      }

      if (
        req.method === 'GET' &&
        url.pathname === '/v1/projects/demo-mobile-app/databases/(default)/documents/users/u_001'
      ) {
        res.end(
          JSON.stringify({
            name: 'projects/demo-mobile-app/databases/(default)/documents/users/u_001',
            createTime: '2026-10-01T10:00:00Z',
            updateTime: '2026-10-02T12:00:00Z',
            fields: {
              nickname: { stringValue: 'Alice' },
              profile: {
                mapValue: {
                  fields: {
                    city: { stringValue: 'Shanghai' },
                    passwordHash: { stringValue: 'raw_hash_should_hide' },
                  },
                },
              },
              tags: {
                arrayValue: {
                  values: [{ stringValue: 'ios' }, { stringValue: 'beta' }],
                },
              },
            },
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/hosting/v1beta1/projects/demo-mobile-app/sites') {
        res.end(
          JSON.stringify({
            sites: [
              {
                name: 'projects/demo-mobile-app/sites/demo-mobile-web',
                defaultUrl: 'https://demo-mobile-web.web.app',
                type: 'DEFAULT_SITE',
              },
            ],
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/hosting/v1beta1/sites/demo-mobile-web/releases') {
        res.end(
          JSON.stringify({
            releases: [
              {
                name: 'sites/demo-mobile-web/releases/rel_100',
                type: 'DEPLOY',
                releaseTime: '2026-11-20T08:30:00Z',
                releaseUser: { email: 'release@acme.dev' },
                message: 'v2.4.0 production deploy',
                version: { status: 'FINALIZED', fileCount: '42' },
              },
            ],
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/rc/v1/projects/demo-mobile-app/remoteConfig') {
        res.end(
          JSON.stringify({
            version: {
              versionNumber: '18',
              updateTime: '2026-11-25T09:00:00Z',
              updateOrigin: 'CONSOLE',
              updateType: 'INCREMENTAL_UPDATE',
              updateUser: { email: 'pm@acme.dev' },
            },
            conditions: [
              { name: 'iOS Beta', expression: "app.id == '1:9988776655:ios:abcdef123456'", tagColor: 'BLUE' },
            ],
            parameters: {
              enable_new_checkout: {
                valueType: 'BOOLEAN',
                defaultValue: { value: 'true' },
                conditionalValues: { 'iOS Beta': { value: 'true' } },
              },
              stripe_secret_key: {
                valueType: 'STRING',
                defaultValue: { value: 'sk_live_very_secret_999' },
              },
            },
            parameterGroups: {
              paywall: {
                description: '支付弹窗配置',
                parameters: { paywall_variant: { defaultValue: { value: 'A' } } },
              },
            },
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/auth/v1/projects/demo-mobile-app/accounts:batchGet') {
        res.end(
          JSON.stringify({
            users: [
              {
                localId: 'uid_abc_1',
                email: 'alice@acme.dev',
                emailVerified: true,
                displayName: 'Alice',
                disabled: false,
                passwordHash: 'BASE64_SECRET_HASH',
                salt: 'SECRET_SALT',
                refreshToken: 'SECRET_REFRESH_TOKEN',
                providerUserInfo: [{ providerId: 'password' }, { providerId: 'apple.com' }],
                createdAt: '1730000000000',
              },
            ],
          }),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/auth/v1/projects/demo-mobile-app/accounts:lookup') {
        const payload = JSON.parse(bodyRaw);
        res.end(
          JSON.stringify({
            users: [
              {
                localId: 'uid_abc_1',
                email: payload.email?.[0] || 'alice@acme.dev',
                emailVerified: true,
                passwordHash: 'MUST_BE_STRIPPED',
                providerUserInfo: [{ providerId: 'google.com' }],
              },
            ],
          }),
        );
        return;
      }

      res.writeHead(404).end(JSON.stringify({ error: { message: 'not found' } }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      servers.push(server);
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        getTokenExchangeHits: () => tokenExchangeHits,
      });
    });
  });
}

afterEach(async () => {
  await deactivate();
  for (const k of ENV_KEYS) {
    delete process.env[k];
  }
  while (servers.length > 0) {
    const s = servers.pop();
    await new Promise((resolve) => s.close(resolve));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Reeve Firebase 官方插件', () => {
  it('清单规范、工具导出、additionalProperties 与 icon.svg 全部合规', () => {
    const manifest = JSON.parse(readFileSync(path.join(HERE, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.id).toBe('firebase');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.kind).toBe('worker');
    expect(manifest.engines?.reeve).toBe('>=0.1.020');
    expect(manifest.entry).toBe('index.mjs');
    expect(manifest.icon).toBe('icon.svg');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());

    for (const t of manifest.tools) {
      expect(typeof t.readOnly).toBe('boolean');
      expect(t.inputSchema?.additionalProperties).toBe(false);
    }

    expect(manifest.slots).toHaveLength(1);
    expect(manifest.slots[0].slot).toBe('right_panel');
    expect(manifest.slots[0].order).toBe(84);
    expect(manifest.skills).toHaveLength(1);

    const iconPath = path.join(HERE, 'icon.svg');
    const iconSvg = readFileSync(iconPath, 'utf8');
    expect(statSync(iconPath).size).toBeLessThan(4096);
    expect(iconSvg).toContain('viewBox="0 0 24 24"');
    expect(iconSvg).not.toMatch(/<script|foreignObject|\son[a-z]+=/i);
  });

  it('安全解析本地 firebase.json 与 .firebaserc，并经 lstat/realpath 阻断符号链接越界', async () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), 'reeve-fb-ws-'));
    const outside = mkdtempSync(path.join(os.tmpdir(), 'reeve-fb-out-'));
    tempDirs.push(ws, outside);

    writeFileSync(
      path.join(ws, '.firebaserc'),
      JSON.stringify({ projects: { default: 'demo-mobile-app', staging: 'demo-mobile-stg' } }),
    );
    writeFileSync(
      path.join(ws, 'firebase.json'),
      JSON.stringify({
        firestore: { rules: 'firestore.rules', indexes: 'firestore.indexes.json' },
        hosting: [{ site: 'demo-mobile-web', public: 'dist', rewrites: [{ source: '**', destination: '/index.html' }] }],
        functions: { source: 'functions', runtime: 'nodejs20' },
        emulators: { firestore: { port: 8080 }, auth: { port: 9099 } },
      }),
    );
    writeFileSync(path.join(ws, 'firestore.rules'), 'rules_version = "2";');

    const local = await readLocalFirebaseConfig(ws);
    expect(local.found).toBe(true);
    expect(local.defaultProjectId).toBe('demo-mobile-app');
    expect(local.hostingSites).toEqual(['demo-mobile-web']);
    expect(local.emulators.firestore.port).toBe(8080);
    expect(local.warnings).toEqual([]);

    const staging = await readLocalFirebaseConfig(ws, 'staging');
    expect(staging.selectedProjectId).toBe('demo-mobile-stg');

    // 验证符号链接拦截
    const wsSymlink = mkdtempSync(path.join(os.tmpdir(), 'reeve-fb-sym-'));
    tempDirs.push(wsSymlink);
    const leakedRc = path.join(outside, 'secret.firebaserc');
    writeFileSync(leakedRc, JSON.stringify({ projects: { default: 'leaked-project' } }));
    symlinkSync(leakedRc, path.join(wsSymlink, '.firebaserc'));

    const symRes = await readLocalFirebaseConfig(wsSymlink);
    expect(symRes.defaultProjectId).toBe('');
    expect(symRes.warnings.some((w) => w.includes('符号链接'))).toBe(true);
  });

  it('动态 RSA 密钥签发 Service Account RS256 JWT、缓存 OAuth2 令牌并完成全部 6 个只读工具往返', async () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    const mock = await startMockFirebaseServer('fb_live_token_secret_xyz', publicKey);

    // 验证真实 RS256 JWT 签发与验签
    const signed = signServiceAccountJwt(
      {
        clientEmail: 'reeve-ci@demo-mobile-app.iam.gserviceaccount.com',
        privateKey: privatePem,
        privateKeyId: 'kid_rsa_01',
        tokenUri: `${mock.baseUrl}/oauth2/token`,
      },
      { nowMs: 1_760_000_000_000 },
    );
    const [hB64, pB64, sB64] = signed.jwt.split('.');
    expect(JSON.parse(Buffer.from(hB64, 'base64url').toString('utf8')).alg).toBe('RS256');
    expect(JSON.parse(Buffer.from(pB64, 'base64url').toString('utf8')).iss).toBe(
      'reeve-ci@demo-mobile-app.iam.gserviceaccount.com',
    );
    expect(
      crypto.verify('RSA-SHA256', Buffer.from(`${hB64}.${pB64}`, 'utf8'), publicKey, Buffer.from(sB64, 'base64url')),
    ).toBe(true);

    // 写入临时目录夹具与 Service Account 文件
    const ws = mkdtempSync(path.join(os.tmpdir(), 'reeve-fb-full-'));
    tempDirs.push(ws);
    writeFileSync(path.join(ws, '.firebaserc'), JSON.stringify({ projects: { default: 'demo-mobile-app' } }));
    writeFileSync(path.join(ws, 'firebase.json'), JSON.stringify({ hosting: { site: 'demo-mobile-web', public: 'dist' } }));

    const saFile = path.join(ws, 'sa-temp.json');
    writeFileSync(
      saFile,
      JSON.stringify({
        client_email: 'reeve-ci@demo-mobile-app.iam.gserviceaccount.com',
        private_key: privatePem,
        private_key_id: 'kid_rsa_01',
        project_id: 'demo-mobile-app',
        token_uri: `${mock.baseUrl}/oauth2/token`,
      }),
    );

    process.env.FIREBASE_SERVICE_ACCOUNT_PATH = saFile;
    process.env.FIREBASE_MANAGEMENT_API_BASE_URL = `${mock.baseUrl}/v1beta1`;
    process.env.FIRESTORE_API_BASE_URL = `${mock.baseUrl}/v1`;
    process.env.FIREBASE_HOSTING_API_BASE_URL = `${mock.baseUrl}/hosting/v1beta1`;
    process.env.FIREBASE_REMOTE_CONFIG_API_BASE_URL = `${mock.baseUrl}/rc/v1`;
    process.env.FIREBASE_AUTH_API_BASE_URL = `${mock.baseUrl}/auth/v1`;

    const ctx = { project: { rootPath: ws } };
    await activate(ctx);

    const localCfg = await tools.inspect_local_config({}, ctx);
    expect(localCfg.authConfigured).toBe(true);
    expect(localCfg.authMode).toBe('service_account');

    const overview = await tools.get_project_overview({}, ctx);
    expect(overview.projectId).toBe('demo-mobile-app');
    expect(overview.appsCount).toBe(2);

    const colRes = await tools.query_firestore({ collectionPath: 'users', pageSize: 10 }, ctx);
    expect(colRes.mode).toBe('collection');
    expect(colRes.documents[0].fields.nickname).toBe('Alice');
    expect(colRes.documents[0].fields.level).toBe(7);
    expect(colRes.documents[0].fields.apiKey).toBe('[REDACTED]');
    expect(JSON.stringify(colRes)).not.toContain('sk_live_must_not_leak');

    const docRes = await tools.query_firestore({ collectionPath: 'users', documentId: 'u_001' }, ctx);
    expect(docRes.mode).toBe('document');
    expect(docRes.document.fields.profile.city).toBe('Shanghai');
    expect(docRes.document.fields.profile.passwordHash).toBe('[REDACTED]');
    expect(docRes.document.fields.tags).toEqual(['ios', 'beta']);

    const hostingRes = await tools.list_hosting_releases({}, ctx);
    expect(hostingRes.siteId).toBe('demo-mobile-web');
    expect(hostingRes.releases[0].fileCount).toBe(42);

    const rcRes = await tools.get_remote_config({}, ctx);
    expect(rcRes.version.versionNumber).toBe('18');
    const secretParam = rcRes.parameters.find((p) => p.key === 'stripe_secret_key');
    expect(secretParam.defaultValue).toBe('[REDACTED]');
    expect(secretParam.redacted).toBe(true);
    expect(JSON.stringify(rcRes)).not.toContain('sk_live_very_secret_999');

    const usersRes = await tools.list_auth_users({}, ctx);
    expect(usersRes.count).toBe(1);
    expect(usersRes.users[0].email).toBe('alice@acme.dev');
    expect(JSON.stringify(usersRes)).not.toContain('BASE64_SECRET_HASH');
    expect(JSON.stringify(usersRes)).not.toContain('SECRET_REFRESH_TOKEN');

    const lookupRes = await tools.list_auth_users({ email: 'alice@acme.dev' }, ctx);
    expect(lookupRes.mode).toBe('lookup');
    expect(JSON.stringify(lookupRes)).not.toContain('MUST_BE_STRIPPED');

    // 验证 OAuth2 令牌内存缓存命中（整个往返仅换票 1 次）
    expect(mock.getTokenExchangeHits()).toBe(1);

    // 验证 decodeFirestoreValue 对 bytesValue 脱敏
    expect(decodeFirestoreValue({ bytesValue: 'AQID' })).toBe('[BYTES_REDACTED]');
  });

  it('拦截完整 SSRF 地址集、HTTP 200 非 JSON 响应并脱敏错误文本', async () => {
    process.env.FIREBASE_ACCESS_TOKEN = 'secret_bearer_xyz_999';
    process.env.FIREBASE_PROJECT_ID = 'demo-mobile-app';

    for (const badUrl of [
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
      process.env.FIREBASE_MANAGEMENT_API_BASE_URL = badUrl;
      await expect(tools.get_project_overview({})).rejects.toThrow('元数据地址');
    }

    const htmlSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>Firebase Sign In</html>');
    });
    const htmlBase = await new Promise((resolve) => {
      htmlSrv.listen(0, '127.0.0.1', () => {
        servers.push(htmlSrv);
        resolve(`http://127.0.0.1:${htmlSrv.address().port}`);
      });
    });
    process.env.FIREBASE_MANAGEMENT_API_BASE_URL = htmlBase;
    await expect(tools.get_project_overview({})).rejects.toThrow('非 JSON');

    // 验证 401 错误消息脱敏，不泄露 Bearer 与 token
    const mock = await startMockFirebaseServer('expected_other_token');
    process.env.FIREBASE_MANAGEMENT_API_BASE_URL = `${mock.baseUrl}/v1beta1`;
    let errText = '';
    try {
      await tools.get_project_overview({});
    } catch (e) {
      errText = String(e.message);
    }
    expect(errText).toContain('401');
    expect(errText).not.toContain('expected_other_token');
    expect(errText).not.toContain('secret_raw_val');
  });

  it('右侧栏面板首屏零阻塞（<50ms）且 probe 动作闭环不泄露令牌', async () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), 'reeve-fb-slot-'));
    tempDirs.push(ws);
    writeFileSync(path.join(ws, '.firebaserc'), JSON.stringify({ projects: { default: 'demo-mobile-app' } }));
    writeFileSync(path.join(ws, 'firebase.json'), JSON.stringify({ firestore: { rules: 'firestore.rules' } }));
    writeFileSync(path.join(ws, 'firestore.rules'), 'rules_version = "2";');

    process.env.FIREBASE_ACCESS_TOKEN = 'fb_slot_secret_token';
    const t0 = performance.now();
    const initial = await slots.panel.render({ project: { rootPath: ws }, state: {} });
    expect(performance.now() - t0).toBeLessThan(50);
    expect(initial.badgeText).toBe('已绑定');
    expect(JSON.stringify(initial)).toContain('demo-mobile-app');
    expect(JSON.stringify(initial)).not.toContain('fb_slot_secret_token');

    const mock = await startMockFirebaseServer('fb_slot_secret_token');
    process.env.FIREBASE_MANAGEMENT_API_BASE_URL = `${mock.baseUrl}/v1beta1`;
    process.env.FIREBASE_REMOTE_CONFIG_API_BASE_URL = `${mock.baseUrl}/rc/v1`;

    const probed = await slots.panel.action('probe', {}, { project: { rootPath: ws }, state: {} });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.appsCount).toBe(2);
    expect(probed.state.lastProbe.remoteConfigVersion).toBe('18');
    expect(probed.badgeText).toBe('已连通');
    expect(JSON.stringify(probed)).not.toContain('fb_slot_secret_token');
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
    const cli = auth.methods.find((m) => m.id === 'firebase');
    expect(cli.cli.loginArgs).toEqual(['login', '--no-localhost']);
    const tok = auth.methods.find((m) => m.id === 'api-token');
    const projField = tok.fields.find((f) => f.env === 'FIREBASE_PROJECT_ID');
    expect(projField.required).toBe(false);
    expect(tok.fields.some((f) => f.env === 'GOOGLE_APPLICATION_CREDENTIALS')).toBe(true);
    expect(tok.fields.some((f) => f.env === 'FIREBASE_ACCESS_TOKEN' && f.secret === true)).toBe(true);
  });
});

