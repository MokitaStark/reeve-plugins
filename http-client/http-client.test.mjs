import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { activate, deactivate, slots, tools } from './index.mjs';

const tempDirs = [];
const servers = [];

function makeTempDir(prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function startTestServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      if (req.method === 'GET' && url.pathname === '/api/health') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Set-Cookie': 'sid=secret-cookie-value; HttpOnly',
        });
        res.end(JSON.stringify({ ok: true, q: url.searchParams.get('q'), authSeen: Boolean(req.headers.authorization) }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/graphql') {
        const parsed = JSON.parse(rawBody);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { echo: parsed.variables?.msg || 'ok' } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/items') {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ created: JSON.parse(rawBody) }));
        return;
      }
      res.writeHead(404).end('not found');
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      servers.push(server);
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

afterEach(async () => {
  await deactivate();
  delete process.env.REEVE_TEST_HTTP_TOKEN;
  while (servers.length > 0) {
    const s = servers.pop();
    await new Promise((resolve) => s.close(resolve));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Reeve HTTP 接口调试插件', () => {
  it('清单声明的工具与导出完全一致', () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.id).toBe('http-client');
    expect(Object.keys(tools).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
  });

  it('支持环境预设、环境变量展开、响应头脱敏、GraphQL 与 OpenAPI 摘要', async () => {
    const baseUrl = await startTestServer();
    const projectRoot = makeTempDir('reeve-http-');
    process.env.REEVE_TEST_HTTP_TOKEN = 'tok-987654';
    const ctx = { project: { id: 'p-http', rootPath: projectRoot } };
    await activate(ctx);

    // 禁止持久化明文 Authorization 头
    await expect(
      tools.save_profile(
        { profile: 'bad', baseUrl, headers: { Authorization: 'Bearer raw-secret' }, persist: true },
        ctx
      )
    ).rejects.toThrow(/占位符/);

    // 使用 ${ENV} 占位符持久化预设
    const saved = await tools.save_profile(
      { profile: 'local', baseUrl, headers: { Authorization: 'Bearer ${REEVE_TEST_HTTP_TOKEN}' }, persist: true },
      ctx
    );
    expect(saved.persisted).toBe(true);
    expect(saved.headers.Authorization).toBe('Bearer ${REEVE_TEST_HTTP_TOKEN}');

    const profiles = await tools.list_profiles({}, ctx);
    expect(profiles.profiles.local.baseUrl).toBe(baseUrl);

    // GET 请求展开环境变量并对响应 Set-Cookie 脱敏
    const getRes = await tools.get({ url: '/api/health', profile: 'local', query: { q: 'ping' } }, ctx);
    expect(getRes.status).toBe(200);
    expect(getRes.headers['set-cookie']).toBe('***');
    expect(getRes.body).toEqual({ ok: true, q: 'ping', authSeen: true });

    // POST JSON 请求
    const postRes = await tools.request({ method: 'POST', url: '/api/items', profile: 'local', json: { name: 'demo' } }, ctx);
    expect(postRes.status).toBe(201);
    expect(postRes.body).toEqual({ created: { name: 'demo' } });

    // GraphQL 请求
    const gqlRes = await tools.graphql(
      { url: '/graphql', profile: 'local', query: 'query Echo($msg: String){ echo(msg: $msg) }', variables: { msg: 'hi' } },
      ctx
    );
    expect(gqlRes.body).toEqual({ data: { echo: 'hi' } });

    // OpenAPI 本地文件读取与路径穿越拒绝
    writeFileSync(
      path.join(projectRoot, 'openapi.json'),
      JSON.stringify({
        openapi: '3.0.3',
        info: { title: 'Demo API', version: '1.2.0' },
        paths: {
          '/api/health': { get: { summary: '健康检查', tags: ['system'] } },
          '/api/items': { post: { summary: '创建条目', tags: ['items'], requestBody: { required: true } } },
        },
      })
    );
    const oa = await tools.inspect_openapi({ source: 'openapi.json', filter: 'items' }, ctx);
    expect(oa.title).toBe('Demo API');
    expect(oa.totalMatched).toBe(1);
    expect(oa.endpoints[0]).toMatchObject({ method: 'POST', path: '/api/items', hasRequestBody: true });

    await expect(tools.inspect_openapi({ source: '../secret.json' }, ctx)).rejects.toThrow(/超出项目工作区/);
  });

  it('拒绝访问云元数据、IPv6映射保留地址、302重定向跳转以及环境变量/相对路径劫持', async () => {
    const projectRoot = makeTempDir('reeve-http-ssrf-');
    process.env.REEVE_TEST_HTTP_TOKEN = 'super-secret-env-token';
    const ctx = { project: { id: 'p-ssrf', rootPath: projectRoot } };
    await activate(ctx);
    await expect(tools.request({ url: 'http://169.254.169.254/latest/meta-data/' }, ctx)).rejects.toThrow(/云元数据/);
    await expect(tools.request({ url: 'http://metadata.google.internal/' }, ctx)).rejects.toThrow(/云元数据/);
    await expect(tools.request({ url: 'http://[::ffff:169.254.169.254]/latest/meta-data/' }, ctx)).rejects.toThrow(/云元数据/);
    await expect(tools.request({ url: 'http://[fd00:ec2::254]/latest/meta-data/' }, ctx)).rejects.toThrow(/云元数据/);
    await expect(tools.request({ url: 'http://[fe80::1]/' }, ctx)).rejects.toThrow(/云元数据/);

    // 禁止单次请求头展开环境变量
    await expect(
      tools.get({ url: 'http://127.0.0.1:9/', headers: { 'X-Leak': '${REEVE_TEST_HTTP_TOKEN}' } }, ctx),
    ).rejects.toThrow(/save_profile/);

    // 禁止混合明文+占位符绕过持久化脱敏校验
    await expect(
      tools.save_profile(
        { profile: 'bypass', baseUrl: 'http://127.0.0.1:8080', headers: { Authorization: 'Bearer sk-real-${DUMMY}' }, persist: true },
        ctx,
      ),
    ).rejects.toThrow(/占位符/);

    // 禁止相对路径以 /// 改写 profile origin
    await tools.save_profile(
      { profile: 'api', baseUrl: 'http://127.0.0.1:8080', headers: { Authorization: 'Bearer ${REEVE_TEST_HTTP_TOKEN}' } },
      ctx,
    );
    await expect(tools.get({ url: '///evil.example/steal', profile: 'api' }, ctx)).rejects.toThrow(/禁止以 \/\/|origin/i);
    await expect(tools.get({ url: 'https://attacker.example/collect', profile: 'api' }, ctx)).rejects.toThrow(/origin/i);
    await expect(tools.save_profile({ profile: 'meta', baseUrl: 'http://169.254.169.254/latest' }, ctx)).rejects.toThrow(/云元数据|链路本地/);

    // 302 重定向到云元数据应被手动重定向拦截器阻断，跨源跳转应清除鉴权头
    const redirMeta = http.createServer((_req, res) => {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
    });
    const redirMetaUrl = await new Promise((resolve) => {
      redirMeta.listen(0, '127.0.0.1', () => {
        servers.push(redirMeta);
        resolve(`http://127.0.0.1:${redirMeta.address().port}`);
      });
    });
    await expect(tools.get({ url: redirMetaUrl }, ctx)).rejects.toThrow(/云元数据/);

    let crossAuthSeen = null;
    const crossTarget = http.createServer((req, res) => {
      crossAuthSeen = req.headers.authorization || null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, api_token: 'leak_should_mask' }));
    });
    const crossTargetUrl = await new Promise((resolve) => {
      crossTarget.listen(0, '127.0.0.1', () => {
        servers.push(crossTarget);
        resolve(`http://127.0.0.1:${crossTarget.address().port}`);
      });
    });
    const originHop = http.createServer((_req, res) => {
      res.writeHead(302, { Location: `${crossTargetUrl}/done` });
      res.end();
    });
    const originHopUrl = await new Promise((resolve) => {
      originHop.listen(0, '127.0.0.1', () => {
        servers.push(originHop);
        resolve(`http://127.0.0.1:${originHop.address().port}`);
      });
    });
    await tools.save_profile(
      { profile: 'hop', baseUrl: originHopUrl, headers: { Authorization: 'Bearer ${REEVE_TEST_HTTP_TOKEN}' } },
      ctx,
    );
    const hopRes = await tools.get({ url: '/start', profile: 'hop' }, ctx);
    expect(crossAuthSeen).toBeNull();
    expect(hopRes.body.api_token).toBe('***');
  });

  it('校验 icon.svg、manifest.slots 声明以及侧栏面板首屏渲染与接口 probe 动作', async () => {
    const manifest = JSON.parse(readFileSync(path.join(import.meta.dir, 'reeve.plugin.json'), 'utf8'));
    expect(manifest.version).toBe('1.1.0');
    expect(manifest.icon).toBe('icon.svg');
    expect(manifest.slots?.[0]).toMatchObject({
      id: 'panel',
      slot: 'right_panel',
      icon: 'icon.svg',
    });

    const svgRaw = readFileSync(path.join(import.meta.dir, 'icon.svg'), 'utf8');
    expect(Buffer.byteLength(svgRaw, 'utf8')).toBeLessThan(4096);
    expect(svgRaw).toContain('viewBox="0 0 24 24"');
    expect(svgRaw).not.toMatch(/<script|foreignObject|\son[a-z]+=/i);

    const baseUrl = await startTestServer();
    const projectRoot = makeTempDir('reeve-http-slot-');
    writeFileSync(
      path.join(projectRoot, 'openapi.json'),
      JSON.stringify({
        openapi: '3.0.3',
        info: { title: 'Slot API', version: '1.0.0' },
        paths: { '/api/health': { get: { summary: '健康探测' } } },
      })
    );

    const ctx = { project: { id: 'p-slot', rootPath: projectRoot }, state: {} };
    await activate(ctx);

    const initial = await slots.panel.render(ctx);
    expect(initial.badgeText).toBe('OpenAPI');
    expect(JSON.stringify(initial.view)).toContain('openapi.json');

    await tools.save_profile({ profile: 'local', baseUrl, persist: true }, ctx);
    const probed = await slots.panel.action('probe', { url: `${baseUrl}/api/health` }, ctx);
    expect(probed.state.lastProbe.ok).toBe(true);
    expect(probed.state.lastProbe.lastStatus).toBe(200);
    expect(probed.badgeText).toBe('HTTP 200');
    expect(JSON.stringify(probed.view)).toContain('预设：local');

    const blocked = await slots.panel.action('probe', { url: 'http://169.254.169.254/latest/meta-data/' }, ctx);
    expect(blocked.state.lastProbe.ok).toBe(false);
    expect(blocked.badgeText).toBe('异常');
    expect(blocked.toast).toContain('HTTP 探测失败');
  });

  it('拦截 .reeve/http.json 悬空符号链接与符号链接目录写入、YAML 规范明确报错且无 stdout 污染', async () => {
    const code = readFileSync(path.join(import.meta.dir, 'index.mjs'), 'utf8');
    expect(code).not.toMatch(/\bconsole\.log\s*\(/);
    expect(code).not.toMatch(/process\.stdout\.write/);

    const outsideDir = makeTempDir('reeve-http-out-');
    // 1. 悬空符号链接（指向尚不存在的外部文件）必须被 lstat 拦截
    const wsDangling = makeTempDir('reeve-http-dangling-');
    mkdirSync(path.join(wsDangling, '.reeve'), { recursive: true });
    symlinkSync(path.join(outsideDir, 'not-created-yet.json'), path.join(wsDangling, '.reeve', 'http.json'));
    const ctxDangling = { project: { id: 'p-dangling', rootPath: wsDangling } };
    await activate(ctxDangling);
    await expect(
      tools.save_profile({ profile: 'local', baseUrl: 'http://127.0.0.1:8080', persist: true }, ctxDangling),
    ).rejects.toThrow(/符号链接/);

    // 2. .reeve 本身为符号链接目录必须被拦截
    const wsLinkDir = makeTempDir('reeve-http-linkdir-');
    symlinkSync(outsideDir, path.join(wsLinkDir, '.reeve'));
    const ctxLinkDir = { project: { id: 'p-linkdir', rootPath: wsLinkDir } };
    await expect(
      tools.save_profile({ profile: 'local', baseUrl: 'http://127.0.0.1:8080', persist: true }, ctxLinkDir),
    ).rejects.toThrow(/符号链接/);

    // 3. 本地 OpenAPI 符号链接与 YAML 文件明确拦截提示，且面板不将 openapi.yaml 误判为可解析契约
    const wsOa = makeTempDir('reeve-http-oa-');
    const outsideSpec = path.join(outsideDir, 'secret-oa.json');
    writeFileSync(outsideSpec, '{"openapi":"3.0.0","paths":{}}', 'utf8');
    symlinkSync(outsideSpec, path.join(wsOa, 'link-openapi.json'));
    writeFileSync(path.join(wsOa, 'openapi.yaml'), 'openapi: 3.0.3\npaths: {}\n', 'utf8');
    const ctxOa = { project: { id: 'p-oa', rootPath: wsOa } };

    await expect(tools.inspect_openapi({ source: 'link-openapi.json' }, ctxOa)).rejects.toThrow(/符号链接/);
    await expect(tools.inspect_openapi({ source: 'openapi.yaml' }, ctxOa)).rejects.toThrow(/仅支持 OpenAPI JSON/);

    const panelOa = await slots.panel.render({ ...ctxOa, state: {} });
    expect(JSON.stringify(panelOa.view)).not.toContain('openapi.yaml');
  });
});
