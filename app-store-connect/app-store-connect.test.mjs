import { afterEach, describe, expect, it } from 'bun:test';
import crypto from 'node:crypto';
import http from 'node:http';
import {
  mkdtempSync,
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
  createAppStoreConnectJwt,
  deactivate,
  slots,
  tools,
} from './index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const servers = [];
const tempDirs = [];

const ENV_KEYS = [
  'APP_STORE_CONNECT_ISSUER_ID',
  'APP_STORE_CONNECT_KEY_ID',
  'APP_STORE_CONNECT_PRIVATE_KEY',
  'APP_STORE_CONNECT_PRIVATE_KEY_BASE64',
  'APP_STORE_CONNECT_PRIVATE_KEY_PATH',
  'APP_STORE_CONNECT_DEFAULT_APP_ID',
  'APP_STORE_CONNECT_API_BASE_URL',
];

function verifyIncomingAscJwt(authHeader, expectedPublicKey, expectedIssuer, expectedKeyId) {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return false;
  const token = authHeader.slice('Bearer '.length).trim();
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (header.alg !== 'ES256' || header.typ !== 'JWT' || header.kid !== expectedKeyId) {
      return false;
    }
    if (payload.iss !== expectedIssuer || payload.aud !== 'appstoreconnect-v1') {
      return false;
    }
    const sigBuf = Buffer.from(parts[2], 'base64url');
    if (sigBuf.byteLength !== 64) return false;
    return crypto.verify(
      'sha256',
      Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8'),
      { key: expectedPublicKey, dsaEncoding: 'ieee-p1363' },
      sigBuf,
    );
  } catch {
    return false;
  }
}

function startMockAscServer(expectedPublicKey, expectedIssuer, expectedKeyId) {
  const seenTokens = new Set();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyRaw = Buffer.concat(chunks).toString('utf8');
      res.setHeader('Content-Type', 'application/json');

      const authHeader = String(req.headers.authorization || '');
      if (!verifyIncomingAscJwt(authHeader, expectedPublicKey, expectedIssuer, expectedKeyId)) {
        res.writeHead(401).end(
          JSON.stringify({
            errors: [
              {
                status: '401',
                title: 'NOT_AUTHORIZED',
                detail: `Invalid credentials ${authHeader}`,
              },
            ],
          }),
        );
        return;
      }
      seenTokens.add(authHeader);

      if (req.method === 'GET' && url.pathname === '/v1/apps') {
        res.end(
          JSON.stringify({
            data: [
              {
                type: 'apps',
                id: 'app_6440001',
                attributes: {
                  name: 'Reeve Mobile',
                  bundleId: 'com.acme.reeve',
                  sku: 'REEVE-IOS-01',
                  primaryLocale: 'zh-Hans',
                },
              },
            ],
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/builds') {
        res.end(
          JSON.stringify({
            data: [
              {
                type: 'builds',
                id: 'bld_901',
                attributes: {
                  version: '142',
                  processingState: 'VALID',
                  expired: false,
                  uploadedDate: '2026-11-28T10:00:00Z',
                  expirationDate: '2027-02-26T10:00:00Z',
                  minOsVersion: '16.0',
                  usesNonExemptEncryption: false,
                },
                relationships: {
                  preReleaseVersion: { data: { type: 'preReleaseVersions', id: 'prv_1' } },
                  buildBetaDetail: { data: { type: 'buildBetaDetails', id: 'bbd_1' } },
                },
              },
              {
                type: 'builds',
                id: 'bld_902',
                attributes: {
                  version: '143',
                  processingState: 'FAILED',
                  expired: false,
                  uploadedDate: '2026-11-29T11:00:00Z',
                },
                relationships: {},
              },
            ],
            included: [
              {
                type: 'preReleaseVersions',
                id: 'prv_1',
                attributes: { version: '2.5.0', platform: 'IOS' },
              },
              {
                type: 'buildBetaDetails',
                id: 'bbd_1',
                attributes: {
                  autoNotifyEnabled: true,
                  internalBuildState: 'IN_BETA_TESTING',
                  externalBuildState: 'READY_FOR_BETA_TESTING',
                },
              },
            ],
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/builds/bld_901') {
        res.end(
          JSON.stringify({
            data: {
              type: 'builds',
              id: 'bld_901',
              attributes: {
                version: '142',
                processingState: 'VALID',
                expired: false,
                usesNonExemptEncryption: false,
              },
              relationships: {
                preReleaseVersion: { data: { type: 'preReleaseVersions', id: 'prv_1' } },
                buildBetaDetail: { data: { type: 'buildBetaDetails', id: 'bbd_1' } },
                betaGroups: { data: [{ type: 'betaGroups', id: 'bg_ext_1' }] },
              },
            },
            included: [
              {
                type: 'preReleaseVersions',
                id: 'prv_1',
                attributes: { version: '2.5.0', platform: 'IOS' },
              },
              {
                type: 'buildBetaDetails',
                id: 'bbd_1',
                attributes: {
                  internalBuildState: 'IN_BETA_TESTING',
                  externalBuildState: 'READY_FOR_BETA_TESTING',
                  autoNotifyEnabled: true,
                },
              },
              {
                type: 'betaGroups',
                id: 'bg_ext_1',
                attributes: {
                  name: 'External Early Access',
                  isInternalGroup: false,
                  publicLinkEnabled: true,
                },
              },
            ],
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/apps/app_6440001/appStoreVersions') {
        res.end(
          JSON.stringify({
            data: [
              {
                type: 'appStoreVersions',
                id: 'ver_501',
                attributes: {
                  platform: 'IOS',
                  versionString: '2.5.0',
                  appStoreState: 'WAITING_FOR_REVIEW',
                  releaseType: 'MANUAL',
                  createdDate: '2026-11-28T12:00:00Z',
                },
                relationships: {
                  build: { data: { type: 'builds', id: 'bld_901' } },
                },
              },
            ],
            included: [
              {
                type: 'builds',
                id: 'bld_901',
                attributes: { version: '142', processingState: 'VALID' },
              },
            ],
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/apps/app_6440001/betaGroups') {
        res.end(
          JSON.stringify({
            data: [
              {
                type: 'betaGroups',
                id: 'bg_int_1',
                attributes: {
                  name: 'Core Engineers',
                  isInternalGroup: true,
                  hasAccessToAllBuilds: true,
                  publicLinkEnabled: false,
                },
              },
              {
                type: 'betaGroups',
                id: 'bg_ext_1',
                attributes: {
                  name: 'External Early Access',
                  isInternalGroup: false,
                  hasAccessToAllBuilds: false,
                  publicLinkEnabled: true,
                  publicLinkLimit: 500,
                },
              },
            ],
          }),
        );
        return;
      }

      if (req.method === 'PATCH' && url.pathname === '/v1/builds/bld_902') {
        const body = JSON.parse(bodyRaw);
        expect(body.data.attributes.expired).toBe(true);
        res.end(
          JSON.stringify({
            data: {
              type: 'builds',
              id: 'bld_902',
              attributes: {
                version: '143',
                expired: true,
                processingState: 'FAILED',
              },
            },
          }),
        );
        return;
      }

      res.writeHead(404).end(JSON.stringify({ errors: [{ detail: 'Not found' }] }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      servers.push(server);
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
        getUniqueTokenCount: () => seenTokens.size,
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

describe('Reeve App Store Connect 官方插件', () => {
  it('清单规范、工具导出、readOnly 分级、additionalProperties 与 icon.svg 全部合规', () => {
    const manifest = JSON.parse(readFileSync(path.join(HERE, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.id).toBe('app-store-connect');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.kind).toBe('worker');
    expect(manifest.engines?.reeve).toBe('>=0.1.020');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());

    const byName = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));
    expect(byName.expire_build.readOnly).toBe(false);
    expect(byName.list_apps.readOnly).toBe(true);
    for (const t of manifest.tools) {
      expect(typeof t.readOnly).toBe('boolean');
      expect(t.inputSchema?.additionalProperties).toBe(false);
    }

    expect(manifest.slots).toHaveLength(1);
    expect(manifest.slots[0].slot).toBe('right_panel');
    expect(manifest.slots[0].order).toBe(85);
    expect(manifest.skills).toHaveLength(1);

    const iconPath = path.join(HERE, 'icon.svg');
    const iconSvg = readFileSync(iconPath, 'utf8');
    expect(statSync(iconPath).size).toBeLessThan(4096);
    expect(iconSvg).toContain('viewBox="0 0 24 24"');
    expect(iconSvg).not.toMatch(/<script|foreignObject|\son[a-z]+=/i);
  });

  it('动态生成 P-256 密钥签发 ES256 JWT（IEEE P1363 64B）并通过 crypto.verify 验签，拒绝非 P-256 密钥与符号链接 .p8', () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    const signed = createAppStoreConnectJwt({
      issuerId: '69a6de70-1111-2222-3333-444455556666',
      keyId: 'AB12CD34EF',
      privateKeyPem: pem,
      nowMs: 1_760_000_000_000,
      ttlSec: 1800, // 超过 1200s 应被自动钳制在 1200s
    });

    const parts = signed.token.split('.');
    expect(parts).toHaveLength(3);
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    expect(header).toEqual({ alg: 'ES256', kid: 'AB12CD34EF', typ: 'JWT' });
    expect(payload.iss).toBe('69a6de70-1111-2222-3333-444455556666');
    expect(payload.aud).toBe('appstoreconnect-v1');
    expect(payload.exp - payload.iat).toBe(1200);

    const sigBuf = Buffer.from(parts[2], 'base64url');
    expect(sigBuf.byteLength).toBe(64);
    expect(
      crypto.verify(
        'sha256',
        Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8'),
        { key: publicKey, dsaEncoding: 'ieee-p1363' },
        sigBuf,
      ),
    ).toBe(true);

    // 拒绝非 P-256（如 P-384 / RSA）私钥
    const { privateKey: p384Key } = crypto.generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
    expect(() =>
      createAppStoreConnectJwt({
        issuerId: 'iss',
        keyId: 'kid',
        privateKeyPem: p384Key.export({ type: 'pkcs8', format: 'pem' }).toString(),
      }),
    ).toThrow('P-256');

    const { privateKey: rsaKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    expect(() =>
      createAppStoreConnectJwt({
        issuerId: 'iss',
        keyId: 'kid',
        privateKeyPem: rsaKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      }),
    ).toThrow('ECDSA');
  });

  it('通过临时 .p8 文件完成 ES256 签名鉴权、JWT 缓存与全量 Mock App Store Connect API 往返', async () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const issuerId = '69a6de70-aaaa-bbbb-cccc-ddddeeeeffff';
    const keyId = 'KEY1234567';

    const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-asc-'));
    tempDirs.push(dir);
    const p8Path = path.join(dir, 'AuthKey_KEY1234567.p8');
    writeFileSync(p8Path, pem, { mode: 0o600 });

    const mock = await startMockAscServer(publicKey, issuerId, keyId);
    process.env.APP_STORE_CONNECT_ISSUER_ID = issuerId;
    process.env.APP_STORE_CONNECT_KEY_ID = keyId;
    process.env.APP_STORE_CONNECT_PRIVATE_KEY_PATH = p8Path;
    process.env.APP_STORE_CONNECT_API_BASE_URL = mock.baseUrl;

    await activate({});

    const authRes = await tools.check_auth_status();
    expect(authRes.ok).toBe(true);
    expect(authRes.selfSignVerified).toBe(true);
    expect(JSON.stringify(authRes)).not.toContain('BEGIN PRIVATE KEY');
    expect(JSON.stringify(authRes)).not.toContain('eyJ');

    const appsRes = await tools.list_apps({ bundleId: 'com.acme.reeve' });
    expect(appsRes.count).toBe(1);
    expect(appsRes.apps[0].id).toBe('app_6440001');

    const buildsRes = await tools.list_builds({ appId: 'app_6440001' });
    expect(buildsRes.count).toBe(2);
    expect(buildsRes.builds[0].marketingVersion).toBe('2.5.0');
    expect(buildsRes.builds[0].externalBuildState).toBe('READY_FOR_BETA_TESTING');
    expect(buildsRes.builds[1].processingState).toBe('FAILED');

    const betaDetail = await tools.get_build_beta_detail({ buildId: 'bld_901' });
    expect(betaDetail.betaGroupsCount).toBe(1);
    expect(betaDetail.betaGroups[0].name).toBe('External Early Access');

    const versionsRes = await tools.list_app_store_versions({ appId: 'app_6440001', platform: 'IOS' });
    expect(versionsRes.versions[0].appStoreState).toBe('WAITING_FOR_REVIEW');
    expect(versionsRes.versions[0].build.version).toBe('142');

    const groupsRes = await tools.list_beta_groups({ appId: 'app_6440001' });
    expect(groupsRes.count).toBe(2);
    expect(groupsRes.betaGroups[1].publicLinkLimit).toBe(500);

    const expireRes = await tools.expire_build({ buildId: 'bld_902' });
    expect(expireRes.ok).toBe(true);
    expect(expireRes.expired).toBe(true);

    // 验证内存 JWT 缓存生效（多次 API 调用复用同一个签发 JWT）
    expect(mock.getUniqueTokenCount()).toBe(1);

    // 验证符号链接 .p8 文件被拒绝
    const linkP8 = path.join(dir, 'link.p8');
    symlinkSync(p8Path, linkP8);
    await deactivate();
    process.env.APP_STORE_CONNECT_PRIVATE_KEY_PATH = linkP8;
    const symCheck = await tools.check_auth_status();
    expect(symCheck.ok).toBe(false);
    expect(symCheck.error).toContain('符号链接');
  });

  it('拦截 SSRF 地址、HTTP 200 非 JSON 响应并脱敏错误与右侧栏面板', async () => {
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const { publicKey: wrongPublicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    process.env.APP_STORE_CONNECT_ISSUER_ID = '69a6de70-1111-2222-3333-444455556666';
    process.env.APP_STORE_CONNECT_KEY_ID = 'KEY9999999';
    process.env.APP_STORE_CONNECT_PRIVATE_KEY = pem;

    for (const badUrl of [
      'https://169.254.169.254/v1',
      'https://100.100.100.200/v1',
      'https://metadata.google.internal/v1',
      'https://metadata.goog/v1',
      'https://0.0.0.0/v1',
      'https://[::]/v1',
      'https://[fe80::1]/v1',
      'https://[fe9f::1]/v1',
      'https://[::ffff:169.254.169.254]/v1',
    ]) {
      process.env.APP_STORE_CONNECT_API_BASE_URL = badUrl;
      await expect(tools.list_apps({})).rejects.toThrow('元数据地址');
    }

    const htmlSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>Apple ID Login</html>');
    });
    const htmlBase = await new Promise((resolve) => {
      htmlSrv.listen(0, '127.0.0.1', () => {
        servers.push(htmlSrv);
        resolve(`http://127.0.0.1:${htmlSrv.address().port}/v1`);
      });
    });
    process.env.APP_STORE_CONNECT_API_BASE_URL = htmlBase;
    await expect(tools.list_apps({})).rejects.toThrow('非 JSON');

    // 验证 401 响应中回显的 Bearer JWT 被彻底脱敏
    const mockWrong = await startMockAscServer(wrongPublicKey, '69a6de70-1111-2222-3333-444455556666', 'KEY9999999');
    process.env.APP_STORE_CONNECT_API_BASE_URL = mockWrong.baseUrl;
    let errMsg = '';
    try {
      await tools.list_apps({});
    } catch (e) {
      errMsg = String(e.message);
    }
    expect(errMsg).toContain('401');
    expect(errMsg).not.toContain('eyJ');

    // 验证右侧栏面板首屏零阻塞 (<50ms) 及 probe 闭环
    const t0 = performance.now();
    const initial = await slots.panel.render({ state: {} });
    expect(performance.now() - t0).toBeLessThan(50);
    expect(initial.badgeText).toBe('ES256 就绪');
    expect(JSON.stringify(initial)).not.toContain('BEGIN PRIVATE KEY');

    const { publicKey: rightPublicKey } = crypto.createPublicKey(pem)
      ? { publicKey: crypto.createPublicKey(pem) }
      : { publicKey: null };
    const mockOk = await startMockAscServer(
      rightPublicKey,
      '69a6de70-1111-2222-3333-444455556666',
      'KEY9999999',
    );
    process.env.APP_STORE_CONNECT_API_BASE_URL = mockOk.baseUrl;

    const probed = await slots.panel.action('probe', {}, { state: {} });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.failedBuilds).toBe(1);
    expect(probed.badgeText).toBe('1 异常包');
    expect(JSON.stringify(probed)).not.toContain('BEGIN PRIVATE KEY');
    expect(JSON.stringify(probed)).not.toContain('eyJ');
  });
});
