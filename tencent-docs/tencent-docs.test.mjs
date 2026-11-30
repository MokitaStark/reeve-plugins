import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { activate, deactivate, docToMarkdown, parseTencentDocsRef, slots, tools } from './index.mjs';

const servers = [];
let tempDirs = [];

function makeTempDir(prefix = 'reeve-td-') {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createMockChromeScript(dir, modeFilePath, logFilePath) {
  const cdpWorkerPath = path.join(dir, 'mock-cdp-chrome.mjs');
  const cdpWorker = `import { readFileSync, appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFilePath)}, args.join(' ') + '\\n');
const hasCdp = args.some((a) => a.startsWith('--remote-debugging-port='));
if (!hasCdp) {
  await new Promise((r) => setTimeout(r, 30));
  process.exit(0);
}
let curUrl = 'about:blank';
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(req, srv) {
    if (srv.upgrade(req)) return;
    return new Response('not found', { status: 404 });
  },
  websocket: {
    message(ws, raw) {
      const msg = JSON.parse(String(raw || ''));
      const mode = (() => {
        try { return readFileSync(${JSON.stringify(modeFilePath)}, 'utf8').trim(); } catch { return 'ok'; }
      })();
      if (msg.method === 'Target.createTarget') {
        ws.send(JSON.stringify({ id: msg.id, result: { targetId: 't1' } }));
        return;
      }
      if (msg.method === 'Target.attachToTarget') {
        ws.send(JSON.stringify({ id: msg.id, result: { sessionId: 's1' } }));
        return;
      }
      if (msg.method === 'Page.enable' || msg.method === 'Fetch.enable') {
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
        return;
      }
      if (msg.method === 'Page.navigate') {
        curUrl = String(msg.params?.url || 'about:blank');
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
        const reqUrl = mode === 'ssrf_redirect' ? 'http://169.254.169.254/latest/meta-data/' : curUrl;
        ws.send(JSON.stringify({
          method: 'Fetch.requestPaused',
          sessionId: msg.sessionId,
          params: { requestId: 'req_1', resourceType: 'Document', request: { url: reqUrl } },
        }));
        return;
      }
      if (msg.method === 'Fetch.continueRequest' || msg.method === 'Fetch.failRequest') {
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
        ws.send(JSON.stringify({ method: 'Page.loadEventFired', sessionId: msg.sessionId, params: {} }));
        return;
      }
      if (msg.method === 'Runtime.evaluate') {
        let title = '浏览器架构评审 - 腾讯文档';
        let html = '<!doctype html><html><head><title>浏览器架构评审 - 腾讯文档</title></head><body><main><h1>浏览器模式正文</h1><p>无需开放平台应用即可直接阅读受权链接内容。</p><ul><li>支持标题提取</li><li>支持列表解析</li></ul></main></body></html>';
        if (mode === 'login_wall') {
          title = '登录腾讯文档 - 腾讯文档';
          html = '<!doctype html><html><head><title>登录腾讯文档 - 腾讯文档</title></head><body><div>请使用微信扫码登录或QQ扫码登录腾讯文档后继续访问</div></body></html>';
        } else if (curUrl.includes('desktop')) {
          title = '腾讯文档';
          html = '<!doctype html><html><head><title>腾讯文档</title></head><body><main><a href="https://docs.qq.com/doc/DABCDEFGHIJKLMNOPQ">研发周报文档</a><a href="/sheet/DSHEETID123456789">项目排期表格</a></main></body></html>';
        } else if (curUrl.includes('sheet')) {
          title = '项目排期表 - 腾讯文档';
          html = '<!doctype html><html><head><title>项目排期表 - 腾讯文档</title></head><body><main><h2>版本里程碑</h2><table><tr><th>阶段</th><th>负责人</th></tr><tr><td>联调</td><td>李工</td></tr></table></main></body></html>';
        }
        ws.send(JSON.stringify({
          id: msg.id,
          result: { result: { value: { url: curUrl, title, htmlLen: html.length, html } } },
        }));
      }
    },
  },
});
console.error('DevTools listening on ws://127.0.0.1:' + server.port + '/devtools/browser/mock');
`;
  writeFileSync(cdpWorkerPath, cdpWorker, 'utf8');
  const scriptPath = path.join(dir, 'mock-chrome.sh');
  const script = `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(cdpWorkerPath)} "$@"\n`;
  writeFileSync(scriptPath, script, 'utf8');
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function startMockTencentDocs() {
  let docVersion = 10;
  let exportPollCount = 0;
  let lastBatchUpdateBody = null;
  let lastCreateForm = null;
  let tokenRequests = [];
  let acceptedAccessTokens = new Set(['secret_td_token']);
  let force401OnceForToken = null;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'POST' && url.pathname === '/oauth/v2/token') {
        const form = new URLSearchParams(rawBody);
        const grantType = form.get('grant_type');
        const clientId = form.get('client_id');
        const clientSecret = form.get('client_secret');
        tokenRequests.push({
          grantType,
          clientId,
          clientSecret,
          code: form.get('code'),
          codeVerifier: form.get('code_verifier'),
          refreshToken: form.get('refresh_token'),
          redirectUri: form.get('redirect_uri'),
        });
        if (clientId !== 'oauth_cid_1' || clientSecret !== 'oauth_csec_1') {
          res.writeHead(401).end(JSON.stringify({ error: 'invalid_client', error_description: 'client mismatch' }));
          return;
        }
        if (grantType === 'authorization_code') {
          const code = form.get('code');
          if (code === 'oauth_code_1' || code === 'oauth_code_manual') {
            acceptedAccessTokens.add('oauth_access_tok_1');
            res.end(
              JSON.stringify({
                access_token: 'oauth_access_tok_1',
                refresh_token: 'oauth_refresh_tok_1',
                expires_in: 7200,
                user_id: 'oauth_open_id_1',
                scope: 'all',
              }),
            );
            return;
          }
          res.writeHead(400).end(JSON.stringify({ error: 'invalid_grant', error_description: 'bad code' }));
          return;
        }
        if (grantType === 'refresh_token') {
          const rt = form.get('refresh_token');
          if (rt === 'oauth_refresh_tok_1' || rt === 'oauth_refresh_tok_old') {
            acceptedAccessTokens.add('oauth_access_tok_refreshed');
            res.end(
              JSON.stringify({
                access_token: 'oauth_access_tok_refreshed',
                refresh_token: 'oauth_refresh_tok_2',
                expires_in: 7200,
                user_id: 'oauth_open_id_1',
              }),
            );
            return;
          }
          res.writeHead(400).end(JSON.stringify({ error: 'invalid_grant', error_description: 'bad refresh token' }));
          return;
        }
        res.writeHead(400).end(JSON.stringify({ error: 'unsupported_grant_type' }));
        return;
      }

      const incomingToken = req.headers['access-token'];
      if (force401OnceForToken && incomingToken === force401OnceForToken) {
        force401OnceForToken = null;
        res.writeHead(401).end(JSON.stringify({ ret: 401, msg: `token expired: ${incomingToken}` }));
        return;
      }

      const validEnvAuth =
        incomingToken === 'secret_td_token' &&
        req.headers['client-id'] === 'td_client_id' &&
        req.headers['open-id'] === 'td_open_id';
      const validOAuthAuth =
        acceptedAccessTokens.has(String(incomingToken || '')) &&
        req.headers['client-id'] === 'oauth_cid_1' &&
        req.headers['open-id'] === 'oauth_open_id_1';

      if (!validEnvAuth && !validOAuthAuth) {
        res.writeHead(401).end(
          JSON.stringify({
            ret: 401,
            msg: `Unauthorized for Access-Token=${req.headers['access-token'] || ''}`,
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/openapi/drive/v2/folders/%2F') {
        res.end(
          JSON.stringify({
            ret: 0,
            msg: 'Succeed',
            data: {
              list: [
                { ID: '300000000$DOC1', title: '插件槽架构设计', type: 'doc', ownerName: '张工' },
                { ID: '300000000$SHT1', title: '迭代排期表', type: 'sheet', ownerName: '李工' },
              ],
            },
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/openapi/drive/v2/search') {
        const keyword = url.searchParams.get('searchName');
        res.end(
          JSON.stringify({
            ret: 0,
            data: {
              list: [
                {
                  ID: '300000000$DOC1',
                  title: `${keyword}方案评审`,
                  type: 'doc',
                  url: 'https://docs.qq.com/doc/DAAAAAAAAAAAAAAAAA',
                },
              ],
            },
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/openapi/drive/v2/util/converter') {
        const type = url.searchParams.get('type');
        const value = url.searchParams.get('value');
        if (type === '2' && value === 'DABCDEFGHIJKLMNOPQ') {
          res.end(JSON.stringify({ ret: 0, data: { fileID: '300000000$CONVERTED' } }));
          return;
        }
        res.writeHead(404).end(JSON.stringify({ ret: 404, msg: 'unknown encodedID' }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/openapi/drive/v2/files/300000000%24CONVERTED/metadata') {
        res.end(
          JSON.stringify({
            ret: 0,
            data: {
              ID: '300000000$CONVERTED',
              title: '腾讯文档链接转换测试文档',
              type: 'doc',
              url: 'https://docs.qq.com/doc/DABCDEFGHIJKLMNOPQ',
              ownerName: '王工',
              mtime: 1730000000,
            },
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/openapi/doc/v3/300000000%24DOC1') {
        res.end(
          JSON.stringify({
            ret: 0,
            data: {
              version: docVersion,
              document: {
                title: '腾讯文档协同设计',
                body: {
                  paragraphs: [
                    {
                      paragraphStyle: { headingLevel: 2 },
                      elements: [{ textRun: { content: '背景目标' }, endIndex: 5 }],
                      endIndex: 5,
                    },
                    {
                      bullet: { listType: 'UNORDERED' },
                      elements: [{ textRun: { content: '支持零依赖读取与追加' }, endIndex: 18 }],
                      endIndex: 18,
                    },
                  ],
                },
              },
            },
          }),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/openapi/doc/v3/300000000%24DOC1:batchUpdate') {
        lastBatchUpdateBody = JSON.parse(rawBody);
        docVersion += 1;
        res.end(JSON.stringify({ ret: 0, data: { version: docVersion } }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/openapi/drive/v2/files/300000000%24DOC1/async-export') {
        exportPollCount = 0;
        res.end(JSON.stringify({ ret: 0, data: { operationID: 'op_export_123' } }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/openapi/drive/v2/files/300000000%24DOC1/export-progress') {
        exportPollCount += 1;
        if (exportPollCount < 2) {
          res.end(JSON.stringify({ ret: 0, data: { status: 'running', progress: 50 } }));
          return;
        }
        res.end(
          JSON.stringify({
            ret: 0,
            data: {
              status: 'done',
              progress: 100,
              url: 'https://docs.qq.com/download/mock-exported.docx',
            },
          }),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/openapi/drive/v2/files') {
        lastCreateForm = Object.fromEntries(new URLSearchParams(rawBody).entries());
        res.end(
          JSON.stringify({
            ret: 0,
            data: {
              ID: '300000000$NEWDOC',
              title: lastCreateForm.title,
              type: lastCreateForm.type,
              url: 'https://docs.qq.com/doc/DNEWDOC1234567890',
            },
          }),
        );
        return;
      }

      res.writeHead(404).end(JSON.stringify({ ret: 404, msg: `not found: ${url.pathname}` }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      servers.push(server);
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        getLastBatchUpdateBody: () => lastBatchUpdateBody,
        getLastCreateForm: () => lastCreateForm,
        getTokenRequests: () => tokenRequests,
        setForce401OnceForToken: (tok) => {
          force401OnceForToken = tok;
        },
        addAcceptedAccessToken: (tok) => {
          acceptedAccessTokens.add(tok);
        },
      });
    });
  });
}

beforeEach(() => {
  const isoDir = makeTempDir();
  process.env.TENCENT_DOCS_CREDENTIALS_FILE = path.join(isoDir, 'creds', 'tencent-docs.json');
  process.env.TENCENT_DOCS_BROWSER_PROFILE_DIR = path.join(isoDir, 'chrome-profile');
  process.env.TENCENT_DOCS_CHROME_PATH = '/nonexistent-reeve-chrome-for-test';
  process.env.TENCENT_DOCS_SPA_SETTLE_MS = '20';
});

afterEach(async () => {
  await deactivate();
  delete process.env.TENCENT_DOCS_ACCESS_TOKEN;
  delete process.env.TENCENT_DOCS_CLIENT_ID;
  delete process.env.TENCENT_DOCS_CLIENT_SECRET;
  delete process.env.TENCENT_DOCS_OPEN_ID;
  delete process.env.TENCENT_DOCS_REFRESH_TOKEN;
  delete process.env.TENCENT_DOCS_API_BASE_URL;
  delete process.env.TENCENT_DOCS_CREDENTIALS_FILE;
  delete process.env.TENCENT_DOCS_OAUTH_PORT;
  delete process.env.TENCENT_DOCS_OAUTH_REDIRECT_URI;
  delete process.env.TENCENT_DOCS_BROWSER_PROFILE_DIR;
  delete process.env.TENCENT_DOCS_CHROME_PATH;
  delete process.env.TENCENT_DOCS_SPA_SETTLE_MS;
  delete process.env.TENCENT_DOCS_PREFER_DUMP_DOM;
  while (servers.length > 0) {
    await new Promise((r) => servers.pop().close(r));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Reeve 腾讯文档连接器（双模式授权）', () => {
  it('清单声明的工具、权限、图标、技能与插槽与模块导出完全一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('tencent-docs');
    expect(manifest.version).toBe('1.1.0');
    expect(manifest.icon).toBe('icon.svg');
    expect(manifest.permissions).toEqual(['network:tencent-docs', 'process:browser', 'fs:user-credentials']);
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
    expect(manifest.tools.length).toBe(12);

    expect(Array.isArray(manifest.slots)).toBe(true);
    expect(manifest.slots.length).toBe(1);
    expect(manifest.slots[0].id).toBe('panel');
    expect(manifest.slots[0].slot).toBe('right_panel');
    expect(typeof slots.panel.render).toBe('function');
    expect(typeof slots.panel.action).toBe('function');

    expect(Array.isArray(manifest.skills)).toBe(true);
    expect(manifest.skills[0].name).toBe('tencent-docs-workflow');

    const svgPath = path.join(import.meta.dir, 'icon.svg');
    const svgRaw = readFileSync(svgPath, 'utf8');
    expect(statSync(svgPath).size).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|foreignObject|on[a-z]+\s*=/i);
  });

  it('正确解析 docs.qq.com 链接、内部 fileID 与裸 encodedID', () => {
    expect(parseTencentDocsRef('https://docs.qq.com/doc/DABCDEFGHIJKLMNOPQ')).toEqual({
      kind: 'encoded_id',
      encodedId: 'DABCDEFGHIJKLMNOPQ',
      docType: 'doc',
    });
    expect(parseTencentDocsRef('https://docs.qq.com/sheet/DRSTUVWXYZ12345678?tab=BB08J2')).toEqual({
      kind: 'encoded_id',
      encodedId: 'DRSTUVWXYZ12345678',
      docType: 'sheet',
    });
    expect(parseTencentDocsRef('https://docs.qq.com/form/page/DFORMID1234567890')).toEqual({
      kind: 'encoded_id',
      encodedId: 'DFORMID1234567890',
      docType: 'form',
    });
    expect(parseTencentDocsRef('300000000$AAAAAAAAAAAA')).toEqual({
      kind: 'file_id',
      fileId: '300000000$AAAAAAAAAAAA',
    });
    expect(parseTencentDocsRef('DABCDEFGHIJKLMNOPQ')).toEqual({
      kind: 'encoded_id',
      encodedId: 'DABCDEFGHIJKLMNOPQ',
    });
    expect(() => parseTencentDocsRef('https://evil.example.com/doc/D1234567890123456')).toThrow('docs.qq.com');
  });

  it('OpenAPI 环境变量模式下支持目录浏览、搜索、链接转 ID、Markdown 提取、异步导出、新建与追加', async () => {
    const mock = await startMockTencentDocs();
    process.env.TENCENT_DOCS_ACCESS_TOKEN = 'secret_td_token';
    process.env.TENCENT_DOCS_CLIENT_ID = 'td_client_id';
    process.env.TENCENT_DOCS_OPEN_ID = 'td_open_id';
    process.env.TENCENT_DOCS_API_BASE_URL = mock.baseUrl;
    await activate({});

    const status = await tools.auth_status();
    expect(status.activeMode).toBe('openapi');
    expect(status.openApi.source).toBe('env');
    expect(JSON.stringify(status)).not.toContain('secret_td_token');

    const folder = await tools.list_folder({});
    expect(folder.authMode).toBe('openapi');
    expect(folder.count).toBe(2);
    expect(folder.files[0].title).toBe('插件槽架构设计');

    const searched = await tools.search_files({
      apiBaseUrl: 'http://127.0.0.1:9/evil',
      keyword: '腾讯文档',
    });
    expect(searched.count).toBe(1);
    expect(searched.files[0].title).toBe('腾讯文档方案评审');

    const meta = await tools.get_file_metadata({
      fileIdOrUrl: 'https://docs.qq.com/doc/DABCDEFGHIJKLMNOPQ',
    });
    expect(meta.authMode).toBe('openapi');
    expect(meta.fileId).toBe('300000000$CONVERTED');
    expect(meta.title).toBe('腾讯文档链接转换测试文档');

    const doc = await tools.get_doc_content({ fileIdOrUrl: '300000000$DOC1' });
    expect(doc.authMode).toBe('openapi');
    expect(doc.version).toBe(10);
    expect(doc.endIndex).toBe(18);
    expect(doc.markdown).toContain('## 背景目标');
    expect(doc.markdown).toContain('- 支持零依赖读取与追加');

    const exported = await tools.export_file({
      fileIdOrUrl: '300000000$DOC1',
      exportType: 'docx',
    });
    expect(exported.operationId).toBe('op_export_123');
    expect(exported.downloadUrl).toBe('https://docs.qq.com/download/mock-exported.docx');

    const created = await tools.create_document({
      title: '测试纪要',
      type: 'doc',
      folderId: '300000000$FOLDER1',
    });
    expect(created.ok).toBe(true);
    expect(created.fileId).toBe('300000000$NEWDOC');
    expect(mock.getLastCreateForm()).toEqual({
      title: '测试纪要',
      type: 'doc',
      folderID: '300000000$FOLDER1',
    });

    const appended = await tools.append_doc_text({
      fileIdOrUrl: '300000000$DOC1',
      text: '新增结论条目',
    });
    expect(appended.ok).toBe(true);
    expect(appended.previousVersion).toBe(10);
    expect(appended.newVersion).toBe(11);
    expect(appended.insertIndex).toBe(17);
    expect(mock.getLastBatchUpdateBody()).toEqual({
      version: 10,
      requests: [
        {
          insertText: {
            text: '\n新增结论条目',
            location: { index: 17 },
          },
        },
      ],
    });
  });

  it('OAuth 2.0 支持本地回调校验 state、0600 落盘、手动授权码与过期/401 自动刷新令牌', async () => {
    const mock = await startMockTencentDocs();
    process.env.TENCENT_DOCS_API_BASE_URL = mock.baseUrl;
    process.env.TENCENT_DOCS_OAUTH_PORT = '0';
    await activate({});

    // 1. 发起本地 OAuth 授权监听
    const started = await tools.start_oauth_login({
      clientId: 'oauth_cid_1',
      clientSecret: 'oauth_csec_1',
    });
    expect(started.ok).toBe(true);
    expect(started.loopbackListening).toBe(true);
    expect(started.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);

    const authUrl = new URL(started.authorizeUrl);
    const state = authUrl.searchParams.get('state');
    expect(state).toBeTruthy();

    // 2. 校验错误 state 被拒绝（400）
    const badCallback = await fetch(`${started.redirectUri}?code=oauth_code_1&state=wrong_state`);
    expect(badCallback.status).toBe(400);
    expect(badCallback.headers.get('content-security-policy')).toContain("default-src 'none'");

    // 3. 模拟用户扫码确认后回跳合法 callback
    const okCallback = await fetch(`${started.redirectUri}?code=oauth_code_1&state=${encodeURIComponent(state)}`);
    expect(okCallback.status).toBe(200);
    const html = await okCallback.text();
    expect(html).toContain('腾讯文档授权成功');

    // 验证 0600 落盘权限（POSIX）
    const credPath = process.env.TENCENT_DOCS_CREDENTIALS_FILE;
    expect(existsSync(credPath)).toBe(true);
    expect(statSync(credPath).mode & 0o777).toBe(0o600);

    // 无任何环境变量下直接使用已保存的 OAuth 凭据访问目录
    const folder = await tools.list_folder({});
    expect(folder.authMode).toBe('openapi');
    expect(folder.count).toBe(2);

    // 4. 模拟即将过期 -> 自动调用 refresh_token 刷新后再请求
    const saved = JSON.parse(readFileSync(credPath, 'utf8'));
    writeFileSync(
      credPath,
      JSON.stringify({ ...saved, expiresAt: Date.now() + 30_000, refreshToken: 'oauth_refresh_tok_1' }),
      'utf8',
    );
    const folderAfterRefresh = await tools.list_folder({});
    expect(folderAfterRefresh.count).toBe(2);
    expect(mock.getTokenRequests().some((r) => r.grantType === 'refresh_token')).toBe(true);

    // 5. 模拟远端意外返回 401 -> 自动 forceRefresh 并重放成功
    mock.addAcceptedAccessToken('oauth_access_tok_refreshed');
    mock.setForce401OnceForToken('oauth_access_tok_refreshed');
    const saved2 = JSON.parse(readFileSync(credPath, 'utf8'));
    writeFileSync(
      credPath,
      JSON.stringify({ ...saved2, refreshToken: 'oauth_refresh_tok_old' }),
      'utf8',
    );
    const docAfter401 = await tools.get_doc_content({ fileIdOrUrl: '300000000$DOC1' });
    expect(docAfter401.title).toBe('腾讯文档协同设计');

    // 6. 验证退出并重新用手动回调链接授权
    await tools.logout({ clearOAuth: true });
    expect(existsSync(credPath)).toBe(false);

    const startedManual = await tools.start_oauth_login({
      clientId: 'oauth_cid_1',
      clientSecret: 'oauth_csec_1',
      redirectUri: 'https://open.example.com/tencent/callback',
    });
    expect(startedManual.loopbackListening).toBe(false);
    const manualAuthUrl = new URL(startedManual.authorizeUrl);
    const manualState = manualAuthUrl.searchParams.get('state');
    expect(manualAuthUrl.searchParams.get('code_challenge')).toBeTruthy();
    expect(manualAuthUrl.searchParams.get('code_challenge_method')).toBe('S256');

    await expect(
      tools.complete_oauth_login({
        codeOrUrl: 'https://open.example.com/tencent/callback?code=oauth_code_manual',
      }),
    ).rejects.toThrow('state');

    const completed = await tools.complete_oauth_login({
      codeOrUrl: `https://open.example.com/tencent/callback?code=oauth_code_manual&state=${manualState}`,
    });
    expect(completed.ok).toBe(true);
    expect(completed.hasRefreshToken).toBe(true);

    await expect(
      tools.start_oauth_login({
        clientId: 'oauth_cid_1',
        clientSecret: 'oauth_csec_1',
        redirectUri: 'http://evil.example.com/cb',
      }),
    ).rejects.toThrow('redirectUri');
  });

  it('免开放平台浏览器微信/QQ扫码登录支持直读文档链接、列表降级、登录墙识别与锁冲突提示', async () => {
    const mockDir = makeTempDir('reeve-td-chrome-');
    const modeFile = path.join(mockDir, 'mode.txt');
    const logFile = path.join(mockDir, 'chrome.log');
    writeFileSync(modeFile, 'ok', 'utf8');
    const mockChrome = createMockChromeScript(mockDir, modeFile, logFile);
    process.env.TENCENT_DOCS_CHROME_PATH = mockChrome;

    await activate({});

    // 拒绝非腾讯文档域名
    await expect(tools.browser_login({ url: 'https://evil.example.com/login' })).rejects.toThrow('docs.qq.com');

    // 启动独立登录窗口并轮询等待测试脚本退出（避免固定睡眠产生 CI 抖动）
    const loginRes = await tools.browser_login({});
    expect(loginRes.ok).toBe(true);
    expect(loginRes.status).toBe('launched');
    let st = await tools.auth_status();
    const deadline = Date.now() + 2500;
    while (st.browser.loginWindowOpen && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
      st = await tools.auth_status();
    }
    expect(st.browser.loginWindowOpen).toBe(false);
    expect(st.activeMode).toBe('browser');
    expect(st.browser.chromeAvailable).toBe(true);
    expect(st.browser.profileInitialized).toBe(true);

    // 验证未配置 OpenAPI 时，读取正文/元数据/桌面列表自动走浏览器模式
    const doc = await tools.get_doc_content({
      fileIdOrUrl: 'https://docs.qq.com/doc/DABCDEFGHIJKLMNOPQ',
    });
    expect(doc.authMode).toBe('browser');
    expect(doc.title).toBe('浏览器架构评审');
    expect(doc.markdown).toContain('# 浏览器模式正文');
    expect(doc.markdown).toContain('- 支持标题提取');

    const meta = await tools.get_file_metadata({
      fileIdOrUrl: 'https://docs.qq.com/sheet/DSHEETID123456789',
    });
    expect(meta.authMode).toBe('browser');
    expect(meta.type).toBe('sheet');
    expect(meta.title).toBe('项目排期表');

    const folder = await tools.list_folder({});
    expect(folder.authMode).toBe('browser');
    expect(folder.count).toBe(2);
    expect(folder.files[0].title).toBe('研发周报文档');

    // 验证仅浏览器只读模式下发起写入会给出清晰指引
    await expect(tools.create_document({ title: '测试' })).rejects.toThrow('只读模式');

    // 验证登录墙被识别并将 loggedIn 重置为 false
    writeFileSync(modeFile, 'login_wall', 'utf8');
    await expect(
      tools.get_doc_content({ fileIdOrUrl: 'https://docs.qq.com/doc/DABCDEFGHIJKLMNOPQ' }),
    ).rejects.toThrow('扫码登录');
    const afterWall = await tools.auth_status();
    expect(afterWall.browser.loggedIn).toBe(false);

    // 验证 CDP Fetch.enable 拦截跳转云元数据 SSRF 重定向
    writeFileSync(modeFile, 'ssrf_redirect', 'utf8');
    await expect(
      tools.get_doc_content({ fileIdOrUrl: 'https://docs.qq.com/doc/DABCDEFGHIJKLMNOPQ' }),
    ).rejects.toThrow('docs.qq.com');

    // 验证存在活跃 SingletonLock 时提醒先关闭登录窗口
    writeFileSync(modeFile, 'ok', 'utf8');
    const lockPath = path.join(process.env.TENCENT_DOCS_BROWSER_PROFILE_DIR, 'SingletonLock');
    symlinkSync(`127.0.0.1-${process.pid}`, lockPath);
    await expect(
      tools.get_doc_content({ fileIdOrUrl: 'https://docs.qq.com/doc/DABCDEFGHIJKLMNOPQ' }),
    ).rejects.toThrow('会话文件锁定中');
    rmSync(lockPath, { force: true });

    // 验证 logout 可清理浏览器 Profile 目录
    await tools.logout({ clearOAuth: false, clearBrowser: true });
    expect(existsSync(process.env.TENCENT_DOCS_BROWSER_PROFILE_DIR)).toBe(false);
  });

  it('右侧栏插槽首屏极速自检、OAuth 表单脱敏与 probe 诊断全流程无明文凭据泄露', async () => {
    const emptyRender = await slots.panel.render({ state: {} });
    expect(emptyRender.badgeText).toBe('待配置');

    const failMissingProbe = await slots.panel.action('probe', {}, { state: {} });
    expect(failMissingProbe.badgeText).toBe('诊断异常');
    expect(failMissingProbe.state.lastProbe.ok).toBe(false);
    expect(failMissingProbe.toast).toContain('扫码登录');

    const mock = await startMockTencentDocs();
    process.env.TENCENT_DOCS_API_BASE_URL = mock.baseUrl;
    process.env.TENCENT_DOCS_OAUTH_PORT = '0';

    // 测试面板 oauth_login：返回 openUrl 且绝不在 state/view/toast 中回显 oauthClientSecret
    const oauthAction = await slots.panel.action(
      'oauth_login',
      {
        oauthClientId: 'oauth_cid_1',
        oauthClientSecret: 'oauth_csec_1',
      },
      { state: {} },
    );
    expect(oauthAction.openUrl).toContain('/oauth/v2/authorize');
    expect(oauthAction.state.oauthClientSecret).toBe('');
    expect(JSON.stringify(oauthAction)).not.toContain('oauth_csec_1');

    // 提取 state 并测试面板 oauth_complete
    const pendingState = new URL(oauthAction.openUrl).searchParams.get('state');
    const completeAction = await slots.panel.action(
      'oauth_complete',
      {
        oauthCodeOrUrl: `http://127.0.0.1/callback?code=oauth_code_manual&state=${pendingState}`,
      },
      { state: oauthAction.state },
    );
    expect(completeAction.badgeText).toBe('凭据就绪');
    expect(completeAction.state.oauthCodeOrUrl).toBe('');
    expect(JSON.stringify(completeAction)).not.toContain('oauth_csec_1');
    expect(JSON.stringify(completeAction)).not.toContain('oauth_access_tok_1');

    // 测试面板 probe
    const okOAuthProbe = await slots.panel.action('probe', {}, { state: completeAction.state });
    expect(okOAuthProbe.badgeText).toBe('已连通');
    expect(okOAuthProbe.state.lastProbe.ok).toBe(true);
    expect(okOAuthProbe.state.lastProbe.mode).toBe('openapi');
    expect(JSON.stringify(okOAuthProbe)).not.toContain('oauth_csec_1');
    expect(JSON.stringify(okOAuthProbe)).not.toContain('oauth_access_tok_1');
    expect(JSON.stringify(okOAuthProbe)).not.toContain('oauth_open_id_1');

    // 测试环境变量错误令牌 401 下的错误脱敏
    await slots.panel.action('logout', { clearOAuth: true }, { state: okOAuthProbe.state });
    process.env.TENCENT_DOCS_ACCESS_TOKEN = 'wrong_secret_tok_999';
    process.env.TENCENT_DOCS_CLIENT_ID = 'td_client_id';
    process.env.TENCENT_DOCS_OPEN_ID = 'td_open_id';

    const readyRender = await slots.panel.render({ state: {} });
    expect(readyRender.badgeText).toBe('凭据就绪');
    expect(JSON.stringify(readyRender)).not.toContain('wrong_secret_tok_999');

    const unauthorizedProbe = await slots.panel.action('probe', {}, { state: {} });
    expect(unauthorizedProbe.badgeText).toBe('诊断异常');
    expect(JSON.stringify(unauthorizedProbe)).not.toContain('wrong_secret_tok_999');
    expect(JSON.stringify(unauthorizedProbe)).not.toContain('td_client_id');
    expect(JSON.stringify(unauthorizedProbe)).not.toContain('td_open_id');
  });

  it('docToMarkdown 能处理表格与嵌套文本结构', () => {
    const out = docToMarkdown({
      document: {
        title: '表格测试',
        body: {
          paragraphs: [
            {
              table: {
                tableRows: [
                  { tableCells: ['模块', '状态'] },
                  { tableCells: ['腾讯文档', '已接入'] },
                ],
              },
              endIndex: 42,
            },
          ],
        },
      },
    });
    expect(out.title).toBe('表格测试');
    expect(out.endIndex).toBe(42);
    expect(out.markdown).toContain('| 模块 | 状态 |');
    expect(out.markdown).toContain('| 腾讯文档 | 已接入 |');
  });

  it('拦截 SSRF 元数据/保留地址、200 非 JSON 响应以及凭据符号链接写入', async () => {
    process.env.TENCENT_DOCS_CLIENT_ID = 'app_123';
    process.env.TENCENT_DOCS_ACCESS_TOKEN = 'td_tok_secret';
    process.env.TENCENT_DOCS_OPEN_ID = 'openid_123';
    for (const badUrl of [
      'https://169.254.170.2',
      'https://100.100.100.200',
      'https://[fe80::1]',
      'https://[::ffff:169.254.169.254]',
    ]) {
      process.env.TENCENT_DOCS_API_BASE_URL = badUrl;
      await expect(tools.list_folder({})).rejects.toThrow('元数据地址');
    }

    const htmlSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>QQ Login</html>');
    });
    const htmlBase = await new Promise((resolve) => {
      htmlSrv.listen(0, '127.0.0.1', () => {
        servers.push(htmlSrv);
        resolve(`http://127.0.0.1:${htmlSrv.address().port}`);
      });
    });
    process.env.TENCENT_DOCS_API_BASE_URL = htmlBase;
    await expect(tools.list_folder({})).rejects.toThrow('非 JSON');

    // 验证 OAuth 凭据路径为悬空符号链接时拒绝落盘
    const outside = mkdtempSync(path.join(os.tmpdir(), 'reeve-td-out-'));
    const linkDir = mkdtempSync(path.join(os.tmpdir(), 'reeve-td-link-'));
    tempDirs.push(outside, linkDir);
    const danglingTarget = path.join(outside, 'nonexistent-td.json');
    const symCred = path.join(linkDir, 'tencent-docs.json');
    symlinkSync(danglingTarget, symCred);
    process.env.TENCENT_DOCS_CREDENTIALS_FILE = symCred;
    await expect(
      tools.start_oauth_login({
        clientId: 'app_123',
        clientSecret: 'sec_123',
        redirectUri: 'https://example.com/cb',
      }),
    ).rejects.toThrow('符号链接');
    expect(existsSync(danglingTarget)).toBe(false);
  });
});
