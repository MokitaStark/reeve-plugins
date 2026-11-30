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
  createGoogleServiceAccountJwt,
  deactivate,
  slots,
  tools,
} from './index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const servers = [];
const tempDirs = [];

const ENV_KEYS = [
  'GOOGLE_PLAY_SERVICE_ACCOUNT_JSON',
  'GOOGLE_PLAY_SERVICE_ACCOUNT_PATH',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_PLAY_ACCESS_TOKEN',
  'GOOGLE_PLAY_PACKAGE_NAME',
  'GOOGLE_PLAY_API_BASE_URL',
  'GOOGLE_PLAY_OAUTH_TOKEN_URL',
];

function startMockPlayServer(expectedPublicKey, expectedToken = 'gp_oauth_secret_token_999') {
  let tokenExchangeHits = 0;
  let nextEditSeq = 1;
  const createdEdits = [];
  const deletedEdits = [];
  const committedEdits = [];

  const tracksState = [
    {
      track: 'production',
      releases: [
        {
          name: '2.5.0 (150)',
          status: 'inProgress',
          versionCodes: ['150'],
          userFraction: 0.25,
          releaseNotes: [{ language: 'zh-CN', text: '修复冷启动性能问题' }],
        },
        {
          name: '2.4.9 (148)',
          status: 'completed',
          versionCodes: ['148'],
        },
      ],
    },
    {
      track: 'beta',
      releases: [
        {
          name: '2.6.0-beta.1',
          status: 'completed',
          versionCodes: ['155'],
        },
      ],
    },
    {
      track: 'internal',
      releases: [
        {
          name: '2.6.0-rc.2',
          status: 'draft',
          versionCodes: ['160'],
        },
      ],
    },
  ];

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyRaw = Buffer.concat(chunks).toString('utf8');

      if (req.method === 'POST' && url.pathname === '/oauth2/token') {
        tokenExchangeHits += 1;
        res.setHeader('Content-Type', 'application/json');
        const params = new URLSearchParams(bodyRaw);
        const assertion = params.get('assertion') || '';
        const parts = assertion.split('.');
        if (parts.length !== 3) {
          res.writeHead(400).end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        if (expectedPublicKey) {
          const ok = crypto.verify(
            'RSA-SHA256',
            Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8'),
            expectedPublicKey,
            Buffer.from(parts[2], 'base64url'),
          );
          if (!ok) {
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
        res.setHeader('Content-Type', 'application/json');
        res.writeHead(401).end(
          JSON.stringify({
            error: { message: `Invalid token Bearer ${expectedToken}` },
          }),
        );
        return;
      }

      const editCreateMatch = url.pathname.match(/^\/v3\/applications\/([^/]+)\/edits$/);
      if (req.method === 'POST' && editCreateMatch) {
        const editId = `edit_${nextEditSeq++}`;
        createdEdits.push(editId);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ id: editId, expiryTimeSeconds: String(Math.floor(Date.now() / 1000) + 600) }));
        return;
      }

      const editDeleteMatch = url.pathname.match(/^\/v3\/applications\/([^/]+)\/edits\/([^/:]+)$/);
      if (req.method === 'DELETE' && editDeleteMatch) {
        deletedEdits.push(editDeleteMatch[2]);
        res.writeHead(204).end();
        return;
      }

      const editCommitMatch = url.pathname.match(/^\/v3\/applications\/([^/]+)\/edits\/([^/:]+):commit$/);
      if (req.method === 'POST' && editCommitMatch) {
        committedEdits.push(editCommitMatch[2]);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ id: editCommitMatch[2] }));
        return;
      }

      const tracksMatch = url.pathname.match(/^\/v3\/applications\/([^/]+)\/edits\/([^/]+)\/tracks$/);
      if (req.method === 'GET' && tracksMatch) {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ kind: 'androidpublisher#tracksListResponse', tracks: tracksState }));
        return;
      }

      const singleTrackMatch = url.pathname.match(/^\/v3\/applications\/([^/]+)\/edits\/([^/]+)\/tracks\/([^/]+)$/);
      if (singleTrackMatch) {
        const trackName = decodeURIComponent(singleTrackMatch[3]);
        const found = tracksState.find((t) => t.track === trackName);
        res.setHeader('Content-Type', 'application/json');
        if (!found) {
          res.writeHead(404).end(JSON.stringify({ error: { message: `Track ${trackName} not found` } }));
          return;
        }
        if (req.method === 'GET') {
          res.end(JSON.stringify(found));
          return;
        }
        if (req.method === 'PUT') {
          const updated = JSON.parse(bodyRaw);
          found.releases = updated.releases;
          res.end(JSON.stringify(found));
          return;
        }
      }

      const bundlesMatch = url.pathname.match(/^\/v3\/applications\/([^/]+)\/edits\/([^/]+)\/bundles$/);
      if (req.method === 'GET' && bundlesMatch) {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            bundles: [
              { versionCode: 150, sha1: 'aaa111', sha256: 'sha256_150_abcdef' },
              { versionCode: 160, sha1: 'bbb222', sha256: 'sha256_160_123456' },
            ],
          }),
        );
        return;
      }

      const detailsMatch = url.pathname.match(/^\/v3\/applications\/([^/]+)\/edits\/([^/]+)\/details$/);
      if (req.method === 'GET' && detailsMatch) {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            defaultLanguage: 'zh-CN',
            contactEmail: 'support@acme.dev',
            contactWebsite: 'https://acme.dev',
          }),
        );
        return;
      }

      res.setHeader('Content-Type', 'application/json');
      res.writeHead(404).end(JSON.stringify({ error: { message: 'not found' } }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      servers.push(server);
      const origin = `http://127.0.0.1:${server.address().port}`;
      resolve({
        apiBaseUrl: `${origin}/v3`,
        tokenUrl: `${origin}/oauth2/token`,
        getTokenExchangeHits: () => tokenExchangeHits,
        createdEdits,
        deletedEdits,
        committedEdits,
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

describe('Reeve Google Play 官方插件', () => {
  it('清单规范、工具导出、readOnly 分级、additionalProperties 与 icon.svg 全部合规', () => {
    const manifest = JSON.parse(readFileSync(path.join(HERE, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.id).toBe('google-play');
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.kind).toBe('worker');
    expect(manifest.engines?.reeve).toBe('>=0.1.020');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());

    const byName = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));
    expect(byName.halt_track_release.readOnly).toBe(false);
    expect(byName.inspect_edit_overview.readOnly).toBe(true);
    for (const t of manifest.tools) {
      expect(typeof t.readOnly).toBe('boolean');
      expect(t.inputSchema?.additionalProperties).toBe(false);
    }

    expect(manifest.slots).toHaveLength(1);
    expect(manifest.slots[0].slot).toBe('right_panel');
    expect(manifest.slots[0].order).toBe(86);
    expect(manifest.skills).toHaveLength(1);

    const iconPath = path.join(HERE, 'icon.svg');
    const iconSvg = readFileSync(iconPath, 'utf8');
    expect(statSync(iconPath).size).toBeLessThan(4096);
    expect(iconSvg).toContain('viewBox="0 0 24 24"');
    expect(iconSvg).not.toMatch(/<script|foreignObject|\son[a-z]+=/i);
  });

  it('动态 RSA 密钥签发 Service Account RS256 JWT、换取并缓存 OAuth2 令牌，并验证只读 Edit 自动清理与受控灰度暂停', async () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    const mock = await startMockPlayServer(publicKey, 'gp_live_secret_access_token');

    // 直接校验 RS256 JWT 签发与验签
    const jwtRes = createGoogleServiceAccountJwt(
      {
        clientEmail: 'play-ci@demo-android.iam.gserviceaccount.com',
        privateKey: privatePem,
        privateKeyId: 'gp_kid_01',
        tokenUri: mock.tokenUrl,
      },
      { nowMs: 1_760_000_000_000 },
    );
    const [hB64, pB64, sB64] = jwtRes.assertion.split('.');
    expect(JSON.parse(Buffer.from(hB64, 'base64url').toString('utf8')).alg).toBe('RS256');
    expect(JSON.parse(Buffer.from(pB64, 'base64url').toString('utf8')).scope).toBe(
      'https://www.googleapis.com/auth/androidpublisher',
    );
    expect(
      crypto.verify('RSA-SHA256', Buffer.from(`${hB64}.${pB64}`, 'utf8'), publicKey, Buffer.from(sB64, 'base64url')),
    ).toBe(true);

    // 写入临时目录 Service Account 文件
    const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-gp-'));
    tempDirs.push(dir);
    const saPath = path.join(dir, 'play-sa.json');
    writeFileSync(
      saPath,
      JSON.stringify({
        client_email: 'play-ci@demo-android.iam.gserviceaccount.com',
        private_key: privatePem,
        private_key_id: 'gp_kid_01',
        token_uri: mock.tokenUrl,
      }),
      { mode: 0o600 },
    );

    process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_PATH = saPath;
    process.env.GOOGLE_PLAY_PACKAGE_NAME = 'com.acme.reeve';
    process.env.GOOGLE_PLAY_API_BASE_URL = mock.apiBaseUrl;
    process.env.GOOGLE_PLAY_OAUTH_TOKEN_URL = mock.tokenUrl;

    await activate({});

    const checkRes = await tools.check_service_account();
    expect(checkRes.ok).toBe(true);
    expect(checkRes.selfSignVerified).toBe(true);
    expect(JSON.stringify(checkRes)).not.toContain('BEGIN PRIVATE KEY');

    const tracksRes = await tools.list_tracks({ tracks: ['production', 'beta'] });
    expect(tracksRes.count).toBe(2);
    expect(tracksRes.editDeleted).toBe(true);

    const singleTrack = await tools.get_track({ track: 'production' });
    expect(singleTrack.releases[0].userFraction).toBe(0.25);

    const codesRes = await tools.inspect_version_codes({});
    expect(codesRes.highestVersionCode).toBe(160);
    expect(codesRes.suggestedNextVersionCode).toBe(161);
    expect(codesRes.activeRollouts).toHaveLength(1);
    expect(codesRes.activeRollouts[0].track).toBe('production');

    const bundlesRes = await tools.list_bundles({});
    expect(bundlesRes.count).toBe(2);
    expect(bundlesRes.bundles[0].versionCode).toBe(160);

    const overviewRes = await tools.inspect_edit_overview({});
    expect(overviewRes.committed).toBe(false);
    expect(overviewRes.details.defaultLanguage).toBe('zh-CN');
    expect(overviewRes.highestVersionCode).toBe(160);

    // 验证上述 5 次只读操作全部清理了临时 Edit 且 0 次 commit
    expect(mock.createdEdits).toHaveLength(5);
    expect(mock.deletedEdits).toHaveLength(5);
    expect(mock.committedEdits).toHaveLength(0);

    // 验证 versionCode 不匹配时 halt_track_release 自动回滚删除 Edit
    await expect(tools.halt_track_release({ track: 'production', versionCode: 999 })).rejects.toThrow('versionCode=999');
    expect(mock.deletedEdits).toHaveLength(6);
    expect(mock.committedEdits).toHaveLength(0);

    // 验证受控暂停灰度并提交 Edit
    const haltRes = await tools.halt_track_release({ track: 'production', versionCode: 150 });
    expect(haltRes.ok).toBe(true);
    expect(haltRes.committed).toBe(true);
    expect(haltRes.haltedCount).toBe(1);
    expect(haltRes.releases[0].status).toBe('halted');
    expect(mock.committedEdits).toHaveLength(1);

    // 验证 OAuth2 令牌内存缓存命中（全程仅换票 1 次）
    expect(mock.getTokenExchangeHits()).toBe(1);

    // 拒绝符号链接 Service Account 文件
    const symSa = path.join(dir, 'link-sa.json');
    symlinkSync(saPath, symSa);
    await deactivate();
    process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_PATH = symSa;
    const symRes = await tools.check_service_account();
    expect(symRes.ok).toBe(false);
    expect(symRes.error).toContain('符号链接');
  });

  it('拦截完整 SSRF 地址集、HTTP 200 非 JSON 响应并脱敏错误与右侧栏面板', async () => {
    process.env.GOOGLE_PLAY_ACCESS_TOKEN = 'gp_direct_secret_token_777';
    process.env.GOOGLE_PLAY_PACKAGE_NAME = 'com.acme.reeve';

    for (const badUrl of [
      'https://169.254.169.254/v3',
      'https://169.254.170.2/v3',
      'https://100.100.100.200/v3',
      'https://metadata.google.internal/v3',
      'https://metadata.goog/v3',
      'https://0.0.0.0/v3',
      'https://[::]/v3',
      'https://[fe80::1]/v3',
      'https://[feb0::1]/v3',
      'https://[::ffff:169.254.169.254]/v3',
    ]) {
      process.env.GOOGLE_PLAY_API_BASE_URL = badUrl;
      await expect(tools.list_tracks({})).rejects.toThrow('元数据地址');
    }

    const htmlSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>Google Play Console</html>');
    });
    const htmlBase = await new Promise((resolve) => {
      htmlSrv.listen(0, '127.0.0.1', () => {
        servers.push(htmlSrv);
        resolve(`http://127.0.0.1:${htmlSrv.address().port}/v3`);
      });
    });
    process.env.GOOGLE_PLAY_API_BASE_URL = htmlBase;
    await expect(tools.list_tracks({})).rejects.toThrow('非 JSON');

    // 验证右侧栏首屏零阻塞 (<50ms) 及 probe 闭环脱敏
    const t0 = performance.now();
    const initial = await slots.panel.render({ state: {} });
    expect(performance.now() - t0).toBeLessThan(50);
    expect(initial.badgeText).toBe('SA 就绪');
    expect(JSON.stringify(initial)).not.toContain('gp_direct_secret_token_777');

    const mock = await startMockPlayServer(null, 'gp_direct_secret_token_777');
    process.env.GOOGLE_PLAY_API_BASE_URL = mock.apiBaseUrl;

    const probed = await slots.panel.action('probe', {}, { state: {} });
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.highestVersionCode).toBe(160);
    expect(probed.badgeText).toBe('已连通');
    expect(JSON.stringify(probed)).not.toContain('gp_direct_secret_token_777');
  });
});
