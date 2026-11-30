import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { activate, deactivate, googleDocToMarkdown, parseGoogleDriveRef, slots, tools } from './index.mjs';

const servers = [];
let tempDirs = [];

function startMockGoogle() {
  let acceptedTokens = new Set(['env_google_tok']);
  let force401OnceToken = null;
  let tokenCallCount = 0;

  let lastDriveQuery = null;
  let lastSheetValueInputOption = null;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'POST' && url.pathname === '/oauth2/token') {
        tokenCallCount += 1;
        const form = new URLSearchParams(rawBody);
        if (form.get('client_id') !== 'g_cid' || form.get('client_secret') !== 'g_csec') {
          res.writeHead(401).end(JSON.stringify({ error: 'invalid_client' }));
          return;
        }
        if (form.get('grant_type') === 'authorization_code' && form.get('code') === 'g_code_1') {
          acceptedTokens.add('g_access_1');
          res.end(JSON.stringify({ access_token: 'g_access_1', refresh_token: 'g_refresh_1', expires_in: 3600 }));
          return;
        }
        if (form.get('grant_type') === 'refresh_token' && form.get('refresh_token') === 'g_refresh_1') {
          acceptedTokens.add('g_access_refreshed');
          res.end(JSON.stringify({ access_token: 'g_access_refreshed', expires_in: 3600 }));
          return;
        }
        res.writeHead(400).end(JSON.stringify({ error: 'invalid_grant' }));
        return;
      }

      const authHeader = String(req.headers.authorization || '');
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
      if (force401OnceToken && token === force401OnceToken) {
        force401OnceToken = null;
        res.writeHead(401).end(JSON.stringify({ error: { message: `expired ${token}` } }));
        return;
      }
      if (!acceptedTokens.has(token)) {
        res.writeHead(401).end(JSON.stringify({ error: { message: 'Unauthorized' } }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/drive/v3/files') {
        lastDriveQuery = url.searchParams.get('q');
        res.end(JSON.stringify({ files: [{ id: 'doc_1', name: 'Product RFC', mimeType: 'application/vnd.google-apps.document' }] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/docs/v1/documents/doc_1') {
        res.end(
          JSON.stringify({
            documentId: 'doc_1',
            title: 'Product RFC',
            revisionId: 'rev_1',
            body: {
              content: [
                {
                  endIndex: 12,
                  paragraph: {
                    paragraphStyle: { namedStyleType: 'HEADING_2' },
                    elements: [{ textRun: { content: 'Goals\n' } }],
                  },
                },
                {
                  endIndex: 28,
                  paragraph: {
                    bullet: {},
                    elements: [{ textRun: { content: 'Zero dependencies\n' } }],
                  },
                },
              ],
            },
          }),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/docs/v1/documents/doc_1:batchUpdate') {
        res.end(JSON.stringify({ documentId: 'doc_1', replies: [{}] }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/docs/v1/documents') {
        const body = JSON.parse(rawBody);
        res.end(JSON.stringify({ documentId: 'doc_new', title: body.title }));
        return;
      }
      const decodedPath = decodeURIComponent(url.pathname);
      if (req.method === 'GET' && decodedPath === '/sheets/v4/spreadsheets/sht_1/values/Sheet1!A1:B2') {
        res.end(JSON.stringify({ range: 'Sheet1!A1:B2', values: [['Task', 'Status'], ['Sync', 'Done']] }));
        return;
      }
      if (req.method === 'POST' && decodedPath === '/sheets/v4/spreadsheets/sht_1/values/Sheet1!A:B:append') {
        lastSheetValueInputOption = url.searchParams.get('valueInputOption');
        res.end(JSON.stringify({ updates: { updatedRange: 'Sheet1!A3:B3', updatedRows: 1 } }));
        return;
      }

      res.writeHead(404).end(JSON.stringify({ error: { message: `not found: ${url.pathname}` } }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      servers.push(server);
      const base = `http://127.0.0.1:${server.address().port}`;
      resolve({
        base,
        getTokenCallCount: () => tokenCallCount,
        getLastDriveQuery: () => lastDriveQuery,
        getLastSheetValueInputOption: () => lastSheetValueInputOption,
        setForce401Once: (t) => {
          force401OnceToken = t;
        },
      });
    });
  });
}

beforeEach(() => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'reeve-gd-'));
  tempDirs.push(dir);
  process.env.GOOGLE_DRIVE_CREDENTIALS_FILE = path.join(dir, 'creds', 'google-drive.json');
  process.env.GOOGLE_OAUTH_PORT = '0';
});

afterEach(async () => {
  await deactivate();
  delete process.env.GOOGLE_ACCESS_TOKEN;
  delete process.env.GOOGLE_CLIENT_ID;
  delete process.env.GOOGLE_CLIENT_SECRET;
  delete process.env.GOOGLE_REFRESH_TOKEN;
  delete process.env.GOOGLE_DRIVE_CREDENTIALS_FILE;
  delete process.env.GOOGLE_OAUTH_PORT;
  delete process.env.GOOGLE_OAUTH_TOKEN_URL;
  delete process.env.GOOGLE_DRIVE_API_BASE_URL;
  delete process.env.GOOGLE_DOCS_API_BASE_URL;
  delete process.env.GOOGLE_SHEETS_API_BASE_URL;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Reeve Google Drive / Docs / Sheets 连接器', () => {
  it('清单声明、图标与模块导出完全一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('google-drive');
    expect(manifest.slots[0].order).toBe(39);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    expect(manifest.tools.length).toBe(10);

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|foreignObject|on[a-z]+\s*=/i);
  });

  it('正确解析 Google Drive/Docs/Sheets 链接并转换为 Markdown', () => {
    expect(parseGoogleDriveRef('https://docs.google.com/document/d/doc_1/edit')).toEqual({
      fileId: 'doc_1',
      kind: 'doc',
    });
    expect(parseGoogleDriveRef('https://docs.google.com/spreadsheets/d/sht_1/edit#gid=0')).toEqual({
      fileId: 'sht_1',
      kind: 'sheet',
    });
    expect(() => parseGoogleDriveRef('https://evil.example/document/d/doc_1')).toThrow('docs.google.com');

    const md = googleDocToMarkdown({
      title: 'Test',
      body: {
        content: [{ endIndex: 10, paragraph: { elements: [{ textRun: { content: 'Hello' } }] } }],
      },
    });
    expect(md.markdown).toBe('Hello');
    expect(md.endIndex).toBe(10);
  });

  it('支持 OAuth 2.0 回调、0600 落盘、401 自动刷新与 Drive/Docs/Sheets 全工具', async () => {
    const mock = await startMockGoogle();
    process.env.GOOGLE_OAUTH_TOKEN_URL = `${mock.base}/oauth2/token`;
    process.env.GOOGLE_DRIVE_API_BASE_URL = `${mock.base}/drive/v3`;
    process.env.GOOGLE_DOCS_API_BASE_URL = `${mock.base}/docs/v1`;
    process.env.GOOGLE_SHEETS_API_BASE_URL = `${mock.base}/sheets/v4`;
    await activate({});

    const started = await tools.start_oauth_login({ clientId: 'g_cid', clientSecret: 'g_csec' });
    expect(started.loopbackListening).toBe(true);
    const authUrl = new URL(started.authorizeUrl);
    const state = authUrl.searchParams.get('state');
    expect(authUrl.searchParams.get('code_challenge')).toBeTruthy();
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');

    const badCb = await fetch(`${started.redirectUri}?code=g_code_1&state=wrong`);
    expect(badCb.status).toBe(400);

    const okCb = await fetch(`${started.redirectUri}?code=g_code_1&state=${encodeURIComponent(state)}`);
    expect(okCb.status).toBe(200);
    const credPath = process.env.GOOGLE_DRIVE_CREDENTIALS_FILE;
    expect(existsSync(credPath)).toBe(true);
    expect(statSync(credPath).mode & 0o777).toBe(0o600);

    // 模拟 401 自动 refresh_token 重试
    mock.setForce401Once('g_access_1');
    const files = await tools.search_files({ query: 'RFC' });
    expect(files.files[0].id).toBe('doc_1');
    expect(mock.getTokenCallCount()).toBe(2);

    const doc = await tools.read_doc({ documentIdOrUrl: 'https://docs.google.com/document/d/doc_1/edit' });
    expect(doc.markdown).toContain('## Goals');
    expect(doc.markdown).toContain('- Zero dependencies');

    const appendedDoc = await tools.append_doc_text({ documentIdOrUrl: 'doc_1', text: 'Appended line' });
    expect(appendedDoc.insertIndex).toBe(27);

    const createdDoc = await tools.create_doc({ title: 'New Spec' });
    expect(createdDoc.documentId).toBe('doc_new');

    const sheet = await tools.read_sheet({ spreadsheetIdOrUrl: 'https://docs.google.com/spreadsheets/d/sht_1/edit', range: 'Sheet1!A1:B2' });
    expect(sheet.rowCount).toBe(2);

    const appSheet = await tools.append_sheet_rows({ spreadsheetIdOrUrl: 'sht_1', range: 'Sheet1!A:B', values: [['A', 'B']] });
    expect(appSheet.updatedRows).toBe(1);
  });

  it('右侧栏 OAuth 表单脱敏且不回显密钥明文', async () => {
    const mock = await startMockGoogle();
    process.env.GOOGLE_OAUTH_TOKEN_URL = `${mock.base}/oauth2/token`;
    process.env.GOOGLE_DRIVE_API_BASE_URL = `${mock.base}/drive/v3`;

    const actionRes = await slots.panel.action(
      'oauth_login',
      { oauthClientId: 'g_cid', oauthClientSecret: 'g_csec' },
      { state: {} },
    );
    expect(actionRes.openUrl).toContain('access_type=offline');
    expect(actionRes.state.oauthClientSecret).toBe('');
    expect(JSON.stringify(actionRes)).not.toContain('g_csec');

    const st = new URL(actionRes.openUrl).searchParams.get('state');
    await expect(
      slots.panel.action(
        'oauth_complete',
        { oauthCodeOrUrl: 'http://127.0.0.1/callback?code=g_code_1' },
        { state: actionRes.state },
      ),
    ).resolves.toMatchObject({ toast: expect.stringContaining('state') });

    const doneRes = await slots.panel.action(
      'oauth_complete',
      { oauthCodeOrUrl: `http://127.0.0.1/callback?code=g_code_1&state=${st}` },
      { state: actionRes.state },
    );
    expect(doneRes.state.oauthCodeOrUrl).toBe('');
    expect(JSON.stringify(doneRes)).not.toContain('g_access_1');

    const probe = await slots.panel.action('probe', {}, { state: doneRes.state });
    expect(probe.badgeText).toBe('已连通');
    expect(JSON.stringify(probe)).not.toContain('g_csec');
    expect(JSON.stringify(probe)).not.toContain('g_access_1');
  });

  it('拒绝非法 redirectUri 落盘，且安全转义 Drive 查询与默认 RAW 写表', async () => {
    const mock = await startMockGoogle();
    process.env.GOOGLE_ACCESS_TOKEN = 'env_google_tok';
    process.env.GOOGLE_DRIVE_API_BASE_URL = `${mock.base}/drive/v3`;
    process.env.GOOGLE_SHEETS_API_BASE_URL = `${mock.base}/sheets/v4`;

    await expect(
      tools.start_oauth_login({
        clientId: 'cid',
        clientSecret: 'csec',
        redirectUri: 'http://evil.example.com/callback',
      }),
    ).rejects.toThrow('redirectUri');
    expect(existsSync(process.env.GOOGLE_DRIVE_CREDENTIALS_FILE)).toBe(false);

    const res = await tools.search_files({ query: "Sales and 'Quotes' \\ v1" });
    expect(res.count).toBe(1);
    expect(mock.getLastDriveQuery()).toBe("trashed = false and name contains 'Sales and \\'Quotes\\' \\\\ v1'");
    const sheet = await tools.append_sheet_rows({ spreadsheetIdOrUrl: 'sht_1', range: 'Sheet1!A:B', values: [['=1+1', 'ok']] });
    expect(sheet.updatedRows).toBe(1);
    expect(mock.getLastSheetValueInputOption()).toBe('RAW');
  });

  it('拦截 SSRF 元数据/保留地址、200 非 JSON 响应以及凭据符号链接写入', async () => {
    process.env.GOOGLE_ACCESS_TOKEN = 'ya29.direct_test_tok';
    for (const badUrl of [
      'https://169.254.170.2/drive/v3',
      'https://100.100.100.200/drive/v3',
      'https://[fe80::1]/drive/v3',
      'https://[::ffff:169.254.169.254]/drive/v3',
    ]) {
      process.env.GOOGLE_DRIVE_API_BASE_URL = badUrl;
      await expect(tools.search_files({ query: 'hello' })).rejects.toThrow('元数据地址');
    }

    const htmlSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>Google SSO</html>');
    });
    const htmlBase = await new Promise((resolve) => {
      htmlSrv.listen(0, '127.0.0.1', () => {
        servers.push(htmlSrv);
        resolve(`http://127.0.0.1:${htmlSrv.address().port}`);
      });
    });
    process.env.GOOGLE_DRIVE_API_BASE_URL = htmlBase;
    await expect(tools.search_files({ query: 'hello' })).rejects.toThrow('非 JSON');

    // 验证 OAuth 凭据路径为悬空符号链接时拒绝落盘
    const outside = mkdtempSync(path.join(os.tmpdir(), 'reeve-gdrive-out-'));
    const linkDir = mkdtempSync(path.join(os.tmpdir(), 'reeve-gdrive-link-'));
    tempDirs.push(outside, linkDir);
    const danglingTarget = path.join(outside, 'nonexistent-cred.json');
    const symCred = path.join(linkDir, 'google-drive.json');
    symlinkSync(danglingTarget, symCred);
    process.env.GOOGLE_DRIVE_CREDENTIALS_FILE = symCred;
    process.env.GOOGLE_OAUTH_TOKEN_URL = 'https://169.254.170.2/token';
    await expect(
      tools.start_oauth_login({
        clientId: 'cid',
        clientSecret: 'csec',
        redirectUri: 'https://example.com/cb',
      }),
    ).rejects.toThrow('符号链接');
    expect(existsSync(danglingTarget)).toBe(false);
  });
});
